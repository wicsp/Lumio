import { attach, asType, dictionary, f, HAS_NO_VALUE, HAS_VALUE, key, shortcutInput, text, variable, Workflow, type Ref } from "./workflow.ts";

/**
 * iPhone 上的全局捕获（ADR 0066 第 1 节提到的"轻点背面 + 快捷指令"弱化版）。
 *
 * 快捷指令全部只用系统自带动作：
 * - **配对**不单独成一个快捷指令：Lumio 设置页显示二维码，内容是
 *   `shortcuts://run-shortcut?name=Lumio%20收藏&input=text&text={"hub":…,"code":…}`；
 *   相机扫码后"Lumio 收藏"收到这段输入，换取 human 令牌，存到 iCloud 云盘 `快捷指令/Lumio/config.json`，提示已配对后结束（不截屏）。
 *   快捷指令共用这份配置。
 * - **Lumio 收藏**（建议绑轻点背面）：截屏 → 本机识字 → `POST /v2/glances` → `POST /v2/inbox/captures`，再让主对话处理明确的个人日程或待办。
 * - **Lumio 问一问**（建议绑操作按钮）：截屏 → 听写 → 上传所见 → 发给主对话，显示回复，等同桌面小助手的按住说话。
 *
 * 与桌面小助手的差别（iOS 拿不到）：没有前台 App 名、网址、选中文字和光标，识字没有位置。
 * 所以 `app.name` 固定为 "iPhone"，识字作为一块覆盖整张截图的文字送出，Hub 按"没有指向"（`pointing: none`）用整屏文字。
 * 捕获渠道用现有的 `share`（从别的 App 分享进 Lumio），不新增契约。
 */

export const CONFIG_PATH = "Lumio/config.json";
export const OCR_ENGINE = "ios-vision@1";
export const APP_NAME = "iPhone";
const SAVE_REVISION = 8;
const ASK_REVISION = 7;
/** 识字块单块上限是 5000 个 UTF-16 码元；正则按字符截，留出余量给表情等代理对。 */
export const OCR_MAX_CHARS = 2400;
/** 截图长边上限，与 GLANCE_LIMITS.max_image_edge 一致。 */
export const IMAGE_EDGE = 2048;

interface Config { hub: Ref; token: Ref; language: Ref; labels: Ref }

function notify(w: Workflow, title: string | Ref, ...body: (string | Ref)[]) {
  w.add("notification", { WFNotificationActionTitle: text(title), WFNotificationActionBody: text(...body), WFNotificationActionSound: true });
}

/** 配对时同步 Web 界面语言；旧链接和旧配置沿用中文。 */
function localeConfig(w: Workflow, source: Ref): Pick<Config, "language" | "labels"> {
  const languageName = "Lumio Language", labelsName = "Lumio Labels";
  const setLanguage = (value: string | Ref) => {
    const output = w.add("gettext", { WFTextActionText: text(value) }, "Text");
    w.add("setvariable", { WFVariableName: languageName, WFInput: attach(output) });
  };
  setLanguage("zh-CN");
  const valid = w.add("text.match", { WFMatchTextPattern: "^(zh-CN|en-US)$", WFMatchTextCaseSensitive: true, text: text(source) }, "Matches");
  w.when(valid, HAS_VALUE, () => { setLanguage(source); });
  const setLabels = (values: Record<string, string>) => {
    const labels = w.add("dictionary", { WFItems: dictionary(Object.entries(values).map(([name, value]) => [name, f.text(value)])) }, "Dictionary");
    w.add("setvariable", { WFVariableName: labelsName, WFInput: attach(labels) });
  };
  setLabels({ paired: "Lumio 已配对", failed: "Lumio 失败", saved: "已收藏", saved_body: "已存入 Lumio", idea_saved: "已记下想法", submitted: "已提交到 Lumio", processing: "正在处理" });
  const english = w.add("text.match", { WFMatchTextPattern: "^en-US$", WFMatchTextCaseSensitive: true, text: text(variable(languageName)) }, "Matches");
  w.when(english, HAS_VALUE, () => {
    setLabels({ paired: "Lumio paired", failed: "Lumio failed", saved: "Saved", saved_body: "Saved to Lumio", idea_saved: "Idea saved", submitted: "Submitted to Lumio", processing: "Processing" });
  });
  return { language: variable(languageName), labels: variable(labelsName) };
}

/** 扫码收到的快捷指令名，二维码按名字启动它；apps/web 的设置页用同一个名字。 */
export const PAIR_SHORTCUT_NAME = "Lumio 收藏";

/** 收到扫码输入时：用其中的 Hub 地址和配对码换取令牌并保存，提示后结束。没有输入时什么也不做。 */
function pairFromInput(w: Workflow) {
  w.when(shortcutInput, HAS_VALUE, () => {
    const pairing = w.add("text.match", { WFMatchTextPattern: "^\\s*\\{", WFMatchTextCaseSensitive: true, text: text(shortcutInput) }, "Matches");
    w.when(pairing, HAS_VALUE, () => pair(w));
  });
}

function pair(w: Workflow) {
    const payload = w.add("detect.dictionary", { WFInput: attach(shortcutInput) }, "Dictionary");
    const hub = w.add("text.replace", { WFInput: text(key(payload, "hub")), WFReplaceTextFind: "/+$", WFReplaceTextReplace: "", WFReplaceTextRegularExpression: true }, "Updated Text");
    const locale = localeConfig(w, key(payload, "language"));
    const response = w.add("downloadurl", {
      WFURL: text(hub, "/v2/setup/client/join"),
      WFHTTPMethod: "POST",
      WFHTTPBodyType: "JSON",
      ShowHeaders: true,
      WFHTTPHeaders: dictionary([["Accept-Language", f.text(locale.language)]]),
      WFJSONValues: dictionary([["code", f.text(key(payload, "code"))]]),
    }, "Contents of URL");
    failUnless(w, response, "token", locale.labels);
    const config = w.add("dictionary", { WFItems: dictionary([["hub", f.text(hub)], ["token", f.text(key(response, "token"))], ["language", f.text(locale.language)]]) }, "Dictionary");
    const json = w.add("gettext", { WFTextActionText: text(config) }, "Text");
    const file = w.add("setitemname", { WFInput: attach(json), WFName: "config.json", WFDontIncludeFileExtension: false }, "Renamed Item");
    w.add("documentpicker.save", { WFInput: attach(file), WFAskWhereToSave: false, WFFileDestinationPath: CONFIG_PATH, WFSaveFileOverwrite: true }, "Saved File");
    notify(w, key(locale.labels, "paired"), hub);
    w.add("exit", {});
}

/** 读配对时保存的地址与令牌；没有配对过时提示并结束。 */
function loadConfig(w: Workflow): Config {
  const file = w.add("documentpicker.open", { WFGetFilePath: CONFIG_PATH, WFFileErrorIfNotFound: false, WFShowFilePicker: false }, "File");
  w.when(file, HAS_NO_VALUE, () => {
    notify(w, "Lumio 还没有配对", "在 Lumio 设置 → iPhone 里生成配对二维码，用相机扫一下。");
    w.add("exit", {});
  });
  const config = w.add("detect.dictionary", { WFInput: attach(file) }, "Dictionary");
  return { hub: key(config, "hub"), token: key(config, "token"), ...localeConfig(w, key(config, "language")) };
}

/** 本次运行的请求 ID 前缀：`ios-<毫秒时间>-<随机数>`，各请求再加后缀，满足 RequestId 的格式。 */
function requestBase(w: Workflow): { id: Ref; captured: Ref } {
  const now = w.add("date", { WFDateActionMode: "Current Date" }, "Date");
  const stamp = w.add("format.date", { WFDate: text(now), WFDateFormatStyle: "Custom", WFDateFormat: "yyyyMMddHHmmssSSS" }, "Formatted Date");
  const captured = w.add("format.date", { WFDate: text(now), WFDateFormatStyle: "ISO 8601", WFISO8601IncludeTime: true }, "Formatted Date");
  const random = w.add("number.random", { WFRandomNumberMinimum: 100000, WFRandomNumberMaximum: 999999 }, "Random Number");
  const id = w.add("gettext", { WFTextActionText: text("ios-", stamp, "-", random) }, "Text");
  return { id, captured };
}

/** 截屏并整理成所见：缩到长边 2048、转 JPEG、本机识字。前面只允许不可见的判断，免得截到别的界面。 */
function glance(w: Workflow) {
  const screenshot = w.add("takescreenshot", {}, "Screenshot");
  const resized = w.add("image.resize", { WFImage: attach(screenshot), WFImageResizeKey: "Longest Edge", WFImageResizeLength: String(IMAGE_EDGE) }, "Resized Image");
  const jpeg = w.add("image.convert", { WFInput: attach(resized), WFImageFormat: "JPEG", WFImageCompressionQuality: 0.8, WFImagePreserveMetadata: false }, "Converted Image");
  const width = w.add("properties.images", { WFInput: attach(jpeg), WFContentItemPropertyName: "Width" }, "Width");
  const height = w.add("properties.images", { WFInput: attach(jpeg), WFContentItemPropertyName: "Height" }, "Height");
  const ocr = w.add("extracttextfromimage", { WFImage: attach(jpeg) }, "Text from Image");
  const matches = w.add("text.match", { WFMatchTextPattern: `[\\s\\S]{1,${OCR_MAX_CHARS}}`, WFMatchTextCaseSensitive: true, text: text(ocr) }, "Matches");
  const first = w.add("getitemfromlist", { WFInput: attach(matches), WFItemSpecifier: "First Item" }, "Item from List");
  return { jpeg, width, height, ocrText: first };
}

/** 生成 GlanceCreate 并上传，返回所见 ID。识字为空时不带 ocr。失败时提示 Hub 的错误并结束。 */
function uploadGlance(w: Workflow, config: Config, base: { id: Ref; captured: Ref }, shot: ReturnType<typeof glance>): Ref {
  const common: [string, ReturnType<typeof f.text>][] = [
    ["request_id", f.text(base.id, "-g")],
    ["captured", f.text(base.captured)],
    ["app", f.dict(["name", f.text(APP_NAME)])],
    ["image", f.dict(["format", f.text("jpeg")], ["width", f.number(shot.width)], ["height", f.number(shot.height)])],
  ];
  // Shortcuts can resolve the End If output to empty when a multipart field consumes it.
  // Save either branch's dictionary explicitly and convert it to JSON text before uploading.
  const metaName = "Glance Metadata";
  const setMeta = (fields: Parameters<typeof dictionary>[0]) => {
    const meta = w.add("dictionary", { WFItems: dictionary(fields) }, "Dictionary");
    w.add("setvariable", { WFVariableName: metaName, WFInput: attach(meta) });
  };
  setMeta(common);
  w.when(shot.ocrText, HAS_VALUE, () => {
    setMeta([
      ...common,
      ["ocr", f.array(f.dict(
        ["text", f.text(shot.ocrText)],
        ["box", f.dict(["x", f.number(0)], ["y", f.number(0)], ["w", f.number(shot.width)], ["h", f.number(shot.height)])],
      ))],
      ["ocr_engine", f.text(OCR_ENGINE)],
    ]);
  });
  const meta = w.add("detect.text", { WFInput: attach(variable(metaName)) }, "Text");
  const response = w.add("downloadurl", {
    WFURL: text(config.hub, "/v2/glances"),
    WFHTTPMethod: "POST",
    WFHTTPBodyType: "Form",
    ShowHeaders: true,
    WFHTTPHeaders: dictionary([["Authorization", f.text("Bearer ", config.token)], ["Accept-Language", f.text(config.language)]]),
    WFFormValues: dictionary([["meta", f.text(meta)], ["image", f.file(shot.jpeg)]]),
  }, "Contents of URL");
  failUnless(w, response, "id", config.labels);
  return key(response, "id");
}

/** 响应里没有 `field` 时，提示 Hub 返回的错误并结束。 */
function failUnless(w: Workflow, response: Ref, field: string, labels: Ref, errorField = "error.message") {
  w.when(key(response, field), HAS_NO_VALUE, () => {
    notify(w, key(labels, "failed"), key(response, errorField));
    w.add("exit", {});
  });
}

function postJson(w: Workflow, config: Config, path: string, body: [string, ReturnType<typeof f.text>][]): Ref {
  const headers: [string, ReturnType<typeof f.text>][] = [["Authorization", f.text("Bearer ", config.token)], ["Accept-Language", f.text(config.language)]];
  if (path === "/v2/assistant/chat") headers.push(["X-Lumio-Personal-Receipts", f.text("1")]);
  return w.add("downloadurl", {
    WFURL: text(config.hub, path),
    WFHTTPMethod: "POST",
    WFHTTPBodyType: "JSON",
    ShowHeaders: true,
    WFHTTPHeaders: dictionary(headers),
    WFJSONValues: dictionary(body),
  }, "Contents of URL");
}

/** Submit both gestures to the same endpoint. An older Hub can still accept the legacy path. */
function collect(w: Workflow, config: Config, id: Ref, request: Ref, entry: "iphone-save" | "iphone-ask", instruction?: Ref): void {
  const fields: Parameters<typeof dictionary>[0] = [
    ["request_id", f.text(request, "-collection")], ["entry", f.text(entry)], ["glance", f.text(id)],
    ...(instruction ? [["instruction", f.text(instruction)] as [string, ReturnType<typeof f.text>]] : []),
  ];
  const urls = w.add("text.match", { WFMatchTextPattern: "^https?://[^\\s]+$", WFMatchTextCaseSensitive: false, text: text(shortcutInput) }, "Matches");
  const url = w.add("getitemfromlist", { WFInput: attach(urls), WFItemSpecifier: "First Item" }, "Item from List");
  const responseName = "Lumio Collection";
  const submit = (extra: Parameters<typeof dictionary>[0]) => {
    const response = postJson(w, config, "/v2/collections", [...fields, ...extra]);
    w.add("setvariable", { WFVariableName: responseName, WFInput: attach(response) });
  };
  w.when(url, HAS_VALUE, () => submit([["source", f.dict(["kind", f.text("link")], ["url", f.text(url)])]]), () => submit([]));
  const response = variable(responseName);
  const collection = key(response, "id");
  w.when(collection, HAS_VALUE, () => {
    w.add("vibrate", {});
    if (entry === "iphone-ask") {
      w.repeat(16, () => {
        const current = w.add("downloadurl", {
          WFURL: text(config.hub, "/v2/collections/", collection),
          WFHTTPMethod: "GET", ShowHeaders: true,
          WFHTTPHeaders: dictionary([["Authorization", f.text("Bearer ", config.token)], ["Accept-Language", f.text(config.language)]]),
        }, "Contents of URL");
        const settled = w.add("text.match", { WFMatchTextPattern: "^(completed|failed)$", WFMatchTextCaseSensitive: true, text: text(key(current, "state")) }, "Matches");
        w.when(settled, HAS_VALUE, () => {
          const answer = key(current, "answer");
          w.when(answer, HAS_VALUE, () => w.add("showresult", { Text: text(answer) }),
            () => notify(w, key(config.labels, "submitted"), key(current, "state")));
          w.add("exit", {});
        });
        w.add("delay", { WFDelayTime: 2 });
      });
    }
    notify(w, key(config.labels, "submitted"), key(config.labels, "processing"));
    w.add("exit", {});
  });
  const legacy = w.add("text.match", { WFMatchTextPattern: "^NOT_FOUND$", WFMatchTextCaseSensitive: true, text: text(key(response, "error.code")) }, "Matches");
  w.when(legacy, HAS_NO_VALUE, () => failUnless(w, response, "id", config.labels));
}

export function saveShortcut(): Workflow {
  const w = new Workflow(PAIR_SHORTCUT_NAME);
  w.add("comment", { WFCommentActionText: `Lumio iPhone · v${SAVE_REVISION}` });
  pairFromInput(w);
  const shot = glance(w);
  const config = loadConfig(w);
  const base = requestBase(w);
  const id = uploadGlance(w, config, base, shot);
  collect(w, config, id, base.id, "iphone-save");
  const result = postJson(w, config, "/v2/inbox/captures", [
    ["request_id", f.text(base.id, "-c")],
    ["channel", f.text("share")],
    ["glance", f.text(id)],
  ]);
  failUnless(w, result, "capture.id", config.labels);
  w.add("vibrate", {});
  notify(w, key(config.labels, "saved"), key(config.labels, "saved_body"));

  const instruction = "Lumio Capture Instruction";
  const request = (message: string) => {
    const value = w.add("gettext", { WFTextActionText: text(message) }, "Text");
    w.add("setvariable", { WFVariableName: instruction, WFInput: attach(value) });
  };
  const english = w.add("text.match", { WFMatchTextPattern: "^en-US$", WFMatchTextCaseSensitive: true, text: text(config.language) }, "Matches");
  w.when(english, HAS_VALUE, () => request("The screenshot is already saved. Consider only this screenshot. Use my personal settings to process clearly stated calendar events with a title and time, or to-dos with a concrete action. If anything is unclear or this is only reference material, leave it saved. Do not infer a commitment, ask follow-up questions, or take other actions."),
    () => request("截图已经收藏。只判断这张截图，按我的个人设置处理标题和时间明确的日程，或行动明确的待办。信息不明确或只是参考资料，就只保留收藏。不要推测我会参加、追问或执行其他操作。"));
  const main = postJson(w, config, "/v2/assistant/main", [["request_id", f.text(base.id, "-m")]]);
  failUnless(w, main, "conversation", config.labels);
  const reply = postJson(w, config, "/v2/assistant/chat", [
    ["request_id", f.text("capture-", key(result, "capture.id"))],
    ["conversation", f.text(key(main, "conversation"))],
    ["message", f.text(variable(instruction))],
    ["glance", f.text(id)],
    ["capture", f.text(key(result, "capture.id"))],
  ]);
  failUnless(w, reply, "turn.id", config.labels);
  w.when(key(reply, "turn.error"), HAS_VALUE, () => {
    w.add("showresult", { Text: text(key(config.labels, "saved"), "\n\n", key(reply, "turn.error")) });
    w.add("exit", {});
  });
  const summary = key(reply, "personal_summary");
  w.when(summary, HAS_VALUE, () => { w.add("showresult", { Text: text(summary) }); });
  return w;
}

export function askShortcut(): Workflow {
  const w = new Workflow("Lumio 问一问");
  w.add("comment", { WFCommentActionText: `Lumio iPhone · v${ASK_REVISION}` });
  pairFromInput(w);
  const shot = glance(w);
  const config = loadConfig(w);
  const transcriptName = "Lumio Dictation";
  const dictate = (language: string) => {
    const said = w.add("dictatetext", { WFSpeechLanguage: language, WFDictateTextStopListening: "After Pause" }, "Dictated Text");
    w.add("setvariable", { WFVariableName: transcriptName, WFInput: attach(said) });
  };
  const english = w.add("text.match", { WFMatchTextPattern: "^en-US$", WFMatchTextCaseSensitive: true, text: text(config.language) }, "Matches");
  w.when(english, HAS_VALUE, () => dictate("en-US"), () => dictate("zh-CN"));
  const said = variable(transcriptName);
  const base = requestBase(w);
  const id = uploadGlance(w, config, base, shot);
  collect(w, config, id, base.id, "iphone-ask", said);
  const main = postJson(w, config, "/v2/assistant/main", [["request_id", f.text(base.id, "-m")]]);
  failUnless(w, main, "conversation", config.labels);
  const reply = postJson(w, config, "/v2/assistant/chat", [
    ["request_id", f.text(base.id, "-t")],
    ["conversation", f.text(key(main, "conversation"))],
    ["message", f.text(said)],
    ["glance", f.text(id)],
    ["record_idea", f.boolean(true)],
  ]);
  failUnless(w, reply, "turn.id", config.labels);
  failUnless(w, reply, "turn.idea", config.labels, "turn.error");
  notify(w, key(config.labels, "idea_saved"), key(config.labels, "saved_body"));
  w.when(key(reply, "turn.error"), HAS_VALUE, () => {
    w.add("showresult", { Text: text(key(config.labels, "idea_saved"), "\n\n", key(reply, "turn.error")) });
    w.add("exit", {});
  });
  showReply(w, reply);
  return w;
}

function showReply(w: Workflow, reply: Ref) {
  const summary = key(reply, "personal_summary");
  const messages = w.add("getvalueforkey", { WFInput: attach(reply), WFDictionaryKey: "messages", WFGetDictionaryValueType: "Value" }, "Dictionary Value");
  w.when(messages, HAS_VALUE, () => {
    const last = w.add("getitemfromlist", { WFInput: attach(messages), WFItemSpecifier: "Last Item" }, "Item from List");
    const message = asType(last, "WFDictionaryContentItem");
    const assistant = w.add("text.match", { WFMatchTextPattern: "^assistant$", WFMatchTextCaseSensitive: true, text: text(key(message, "role")) }, "Matches");
    w.when(assistant, HAS_VALUE, () => {
      w.when(key(message, "content"), HAS_VALUE, () => {
        w.when(summary, HAS_VALUE, () => { w.add("showresult", { Text: text(key(message, "content"), "\n\n", summary) }); },
          () => { w.add("showresult", { Text: text(key(message, "content")) }); });
        w.add("exit", {});
      });
    });
  });
  w.when(summary, HAS_VALUE, () => { w.add("showresult", { Text: text(summary) }); });
}

export const SHORTCUTS = [
  { file: "Lumio 收藏.shortcut", build: saveShortcut, icon: { glyph: 59777, color: 4282601983 } },
  { file: "Lumio 问一问.shortcut", build: askShortcut, icon: { glyph: 59766, color: 4271458815 } },
] as const;
