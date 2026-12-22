import { AssistantError, type AssistantModel } from "@lumio/assistant";
import { AssistantModelRequest, AssistantModelResponse } from "@lumio/schema";
import { DEEPSEEK_FLASH, DEEPSEEK_ORIGIN, WEB_SEARCH_TOOL, deepSeekCitationLinks, deepSeekSearchFailed, deepSeekWebSearchInstructions, searchDeepSeekWeb } from "./assistant-web-search.ts";

export interface ModelConfiguration {
  baseUrl: string;
  model: string;
  /** Runtime-only credential lookup; serializing configuration cannot expose the key. */
  credential(): string | undefined;
}
export function modelConfiguration(env: NodeJS.ProcessEnv): ModelConfiguration | undefined {
  const base = env.LUMIO_ASSISTANT_BASE_URL, model = env.LUMIO_ASSISTANT_MODEL;
  if (base === undefined && model === undefined && !env.LUMIO_ASSISTANT_API_KEY) return;
  if (!base || !model?.trim()) throw new AssistantError("INVALID", { key: "assistant-model.configure_both_lumio_assistant_base_url_and_lumio_assistant_model_fo", args: [] });
  let url: URL;
  try {
    url = new URL(base);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error();
  } catch { throw new AssistantError("INVALID", { key: "assistant-model.assistant_model_url_must_be_http_s_without_credentials_query_or_frag", args: [] }); }
  const key = env.LUMIO_ASSISTANT_API_KEY;
  return { baseUrl: url.href.replace(/\/+$/, ""), model, credential: () => key || undefined };
}

const invalid = (retry = true) => new AssistantError("INVALID", { key: "assistant-model.model_returned_an_incomplete_or_unsupported_response_check_api_compa", args: [] }, retry ? "model_protocol" : undefined);
function deepSeekResponseProblem(kind: "generation" | "search" | "truncated" | "length" | "filtered"): AssistantError {
  return new AssistantError("INVALID", { key: `assistant-model.deepseek.${kind}`, args: [] }, kind==="truncated" ? "model_protocol" : undefined);
}

function checkDeepSeekFinish(finish: unknown) {
  if (finish === "length") throw deepSeekResponseProblem("length");
  if (finish === "content_filter") throw deepSeekResponseProblem("filtered");
}

const object = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalid();
  return value as Record<string, unknown>;
};
interface Call { id: string; name: string; arguments: string }
const MAX_BYTES = 4 * 1024 * 1024;
const DEEPSEEK_IMAGE_MODELS = new Set(["deepseek-flash", "deepseek-v4-flash", "deepseek-v4-flash-vision-exp"]);

/** Legacy requests keep their prior non-thinking default; Profiles explicitly opt in. */
export function modelRequestOptions(baseUrl:string,input?:Pick<AssistantModelRequest,"thinking"|"reasoning_effort">):Record<string,unknown>{
 const thinking=input?.thinking;const known=new URL(baseUrl).hostname==="api.deepseek.com";if(!known&&((thinking&&thinking!=="default")||input?.reasoning_effort))throw invalid(false);if(input?.reasoning_effort&&!["low","high","max"].includes(input.reasoning_effort))throw invalid(false);return {...(thinking&&thinking!=="default"?{thinking:{type:thinking==="on"?"enabled":"disabled"}}:new URL(baseUrl).hostname==="api.deepseek.com"?{thinking:{type:"disabled"}}:{}),...(input?.reasoning_effort?{reasoning_effort:input.reasoning_effort}:{})};
}

function rejected(status: number): AssistantError {
  const reason = status === 401 || status === 403 ? "auth"
    : status === 402 ? "balance"
    : status === 404 ? "endpoint"
    : status === 429 ? "rate_limit"
    : status === 408 || status === 504 ? "timeout"
    : status === 413 ? "size"
    : status === 400 || status === 422 ? "request"
    : status >= 500 ? "unavailable" : "rejected";
  // Only a numeric status and local guidance cross the boundary. Provider error
  // bodies/status text can contain credentials or echoed private request content.
  return new AssistantError("INVALID", { key: `assistant-model.http.${reason}`, args: [status] });
}

/** HTTP stays in the Hub adapter. Requests use the configured provider without automatic retries. */
export class ChatCompletionsModel implements AssistantModel {
  constructor(private readonly config: ModelConfiguration, private readonly fetcher: typeof fetch = fetch) {}
  supportsImages(model = this.config.model): boolean {
    return new URL(this.config.baseUrl).origin === DEEPSEEK_ORIGIN && DEEPSEEK_IMAGE_MODELS.has(model);
  }
  searchWeb(query: string, signal?: AbortSignal, model = this.config.model) {
    const key = new URL(this.config.baseUrl).origin === DEEPSEEK_ORIGIN ? this.config.credential() : undefined;
    return searchDeepSeekWeb(query, key, this.fetcher, signal, model === DEEPSEEK_FLASH);
  }
  async complete(raw: AssistantModelRequest, options: Parameters<AssistantModel["complete"]>[1]): Promise<AssistantModelResponse> {
    const input = AssistantModelRequest.parse(raw);
    const signal = AbortSignal.any([...(options.signal ? [options.signal] : []), AbortSignal.timeout(120_000)]);
    const url = new URL(this.config.baseUrl);
    const model = input.model ?? this.config.model;
    const officialDeepSeek = url.origin === DEEPSEEK_ORIGIN;
    const showReasoning = officialDeepSeek && input.thinking === "on";
    // The foreground tool catalog controls whether this request may search at all.
    // Prefer client search on action turns. Its results have a Lumio receipt,
    // and the provider receives just one function catalog.
    // Do not add a provider-specific schema or append instructions to the
    // stable protocol. Its client search also supplies verifiable import URLs.
    const nativeSearch = officialDeepSeek && model === DEEPSEEK_FLASH &&
      (options.toolProtocol ? options.toolProtocol !== "stable" : !input.tools.some(t => t.name === "skill__load")) &&
      input.tools.some(tool => tool.name === WEB_SEARCH_TOOL) && !input.tools.some(t => t.name === "capture__import_link");
    const tools = [
      ...input.tools.map(tool => ({ type: "function", function: { name: tool.name, description: tool.description, parameters: tool.input_schema } })),
      ...(nativeSearch ? [{ type: "deepseek_web_search" }] : []),
    ];
    const allowedCalls = new Set(input.tools.map(tool => tool.name));
    const images = options.screenImages ?? [];
    const screenMessage = images.length && this.supportsImages(input.model)
      ? input.messages.findLastIndex(message => message.role === "user") : -1;
    let response: Response | undefined;
    try {
      const key = this.config.credential();
      const messages = input.messages.map((message, index) => ({
        role: message.role,
        content: index === screenMessage ? [
          { type: "text", text: message.content },
          ...images.map(url => ({ type: "image_url", image_url: { url } })),
        ] : message.content,
        ...message.continuation,
        ...(message.tool_call_id ? { tool_call_id: message.tool_call_id } : {}),
        ...(message.tool_calls?.length ? { tool_calls: message.tool_calls.map(call => ({ id: call.id, type: "function", function: { name: call.name, arguments: JSON.stringify(call.args) } })) } : {}),
      }));
      if (nativeSearch) {
        const system = messages[0];
        if (system?.role === "system" && typeof system.content === "string") system.content += `\n\n${deepSeekWebSearchInstructions}`;
        else messages.unshift({ role: "system", content: deepSeekWebSearchInstructions });
      }
      response = await this.fetcher(`${this.config.baseUrl}/chat/completions`, { method: "POST", redirect: "error", signal,
        headers: { "Content-Type": "application/json", Accept: "text/event-stream", ...(key ? { Authorization: `Bearer ${key}` } : {}) },
        body: JSON.stringify({ model, stream: true, ...modelRequestOptions(this.config.baseUrl, input), messages,
          ...(tools.length ? { tools } : {}),
        }),
      });
      if (!response.ok) throw rejected(response.status);
      if (!response.body) throw invalid();
      const reader = response.body.getReader(), decoder = new TextDecoder("utf-8", { fatal: true });
      let bytes = 0;
      try {
        const read = async (): Promise<string | undefined> => {
          const part = await reader.read(); bytes += part.value?.byteLength ?? 0;
          if (bytes > MAX_BYTES) throw invalid(false);
          if (part.done) { const last = decoder.decode(); return last || undefined; }
          return decoder.decode(part.value, { stream: true });
        };
        if (!response.headers.get("content-type")?.includes("text/event-stream")) {
          let text = "", part: string | undefined;
          while ((part = await read()) !== undefined) text += part;
          return this.json(JSON.parse(text), allowedCalls, options.token, officialDeepSeek, nativeSearch);
        }
        let buffer = "", data: string[] = [], content = "", finish: string | undefined, done = false;
        // Protocol fragments are never tools or display text. Hold a possible
        // delimiter across SSE chunks, without delaying ordinary Markdown.
        const marker = "<｜｜DSML｜｜";
        let held = "";
        let annotations: unknown, serverToolCalls: unknown;
        const calls = new Map<number, Call>();
        const continuation:NonNullable<AssistantModelResponse["continuation"]>={};
        const event = () => {
          if (!data.length) return;
          const payload = data.join("\n"); data = [];
          if (done) throw invalid();
          if (payload === "[DONE]") { if (!finish) throw invalid(); done = true; return; }
          const chunk = object(JSON.parse(payload));
          if (officialDeepSeek && chunk.error != null) throw deepSeekResponseProblem("generation");
          if (!Array.isArray(chunk.choices)) throw invalid();
          if (!chunk.choices.length) return;
          if (chunk.choices.length !== 1) throw invalid();
          const choice = object(chunk.choices[0]);
          if (choice.index !== 0 || finish) throw invalid();
          const delta = object(choice.delta);
          if (delta.refusal) throw invalid(false);
          for (const key of ["reasoning_content", "encrypted_content"] as const) {
            const fragment = delta[key];
            if (fragment === undefined || fragment === null) continue;
            if (typeof fragment !== "string") throw invalid();
            continuation[key] = (continuation[key] ?? "") + fragment;
            if (key === "reasoning_content" && fragment && showReasoning) options.reasoning?.(fragment);
          }
          if (nativeSearch) {
            // The streamed thinking spans all search steps. Only the final step belongs to reasoning_content in history.
            const progress = choice.server_tool_event as { type?: string } | undefined;
            if (showReasoning && progress?.type === "step_reasoning_done") continuation.reasoning_content = "";
            if (delta.annotations !== undefined) annotations = delta.annotations;
            if (delta.server_tool_calls !== undefined) serverToolCalls = delta.server_tool_calls;
          }
          if (delta.content !== undefined && delta.content !== null) {
            if (typeof delta.content !== "string") throw invalid();
            content += delta.content;
            held += delta.content;
            if (held.includes(marker)) throw invalid();
            let keep = Math.min(marker.length - 1, held.length);
            while (keep && !held.endsWith(marker.slice(0, keep))) keep--;
            const visible = held.slice(0, held.length - keep);
            if (visible) options.token(visible);
            held = held.slice(held.length - keep);
          }
          if (delta.tool_calls !== undefined) {
            if (!Array.isArray(delta.tool_calls)) throw invalid();
            for (const raw of delta.tool_calls) {
              const item = object(raw), index = item.index;
              if (!Number.isInteger(index) || (index as number) < 0 || (index as number) >= 16 || (item.type !== undefined && item.type !== "function")) throw invalid();
              const call = calls.get(index as number) ?? { id: "", name: "", arguments: "" };
              if (item.id !== undefined) { if (typeof item.id !== "string") throw invalid(); call.id += item.id; }
              if (item.function !== undefined) {
                const fn = object(item.function);
                if (fn.name !== undefined) { if (typeof fn.name !== "string") throw invalid(); call.name += fn.name; }
                if (fn.arguments !== undefined) { if (typeof fn.arguments !== "string") throw invalid(); call.arguments += fn.arguments; }
              }
              calls.set(index as number, call);
            }
          }
          if (choice.finish_reason !== undefined && choice.finish_reason !== null) {
            if (typeof choice.finish_reason !== "string") throw invalid(); finish = choice.finish_reason;
          }
        };
        let part: string | undefined;
        while (!done && (part = await read()) !== undefined) {
          buffer += part;
          // Accept LF and CRLF, preserving UTF-8 and JSON fragments across arbitrary reads.
          let end: number;
          while ((end = buffer.indexOf("\n")) !== -1) {
            const line = buffer.slice(0, end).replace(/\r$/, ""); buffer = buffer.slice(end + 1);
            if (!line) event(); else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
          }
        }
        if (!done && officialDeepSeek) throw deepSeekResponseProblem("truncated");
        if (buffer.trim() || data.length || !done) throw invalid();
        if (officialDeepSeek) checkDeepSeekFinish(finish);
        if (nativeSearch && deepSeekSearchFailed(serverToolCalls)) throw deepSeekResponseProblem("search");
        const sources = content.trim() ? deepSeekCitationLinks(annotations) : "";
        const result = this.result(content + sources, [...calls.entries()].sort(([a], [b]) => a - b).map(([, value]) => value), finish, allowedCalls);
        if (held) options.token(held);
        if (sources) options.token(sources);
        return { ...result, ...(Object.keys(continuation).length ? { continuation } : {}) };
      } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
    } catch (cause) {
      if (cause instanceof AssistantError) throw cause;
      if (signal.aborted) throw new AssistantError("INTERNAL", { key: "assistant-model.model_request_cancelled_or_timed_out", args: [] }, "model_timeout");
      throw new AssistantError("INTERNAL", { key: "assistant-model.could_not_connect_to_the_model_service_or_parse_its_response_check_c", args: [] }, "model_transport");
    } finally { if (response?.body && !response.body.locked) await response.body.cancel().catch(() => {}); }
  }
  private json(raw: unknown, allowedCalls: ReadonlySet<string>, token: (text: string) => void, officialDeepSeek: boolean, nativeSearch: boolean): AssistantModelResponse {
    const body = object(raw);
    if (officialDeepSeek && body.error != null) throw deepSeekResponseProblem("generation");
    if (!Array.isArray(body.choices) || body.choices.length !== 1) throw invalid();
    const choice = object(body.choices[0]), message = object(choice.message);
    if (officialDeepSeek) checkDeepSeekFinish(choice.finish_reason);
    if (nativeSearch && deepSeekSearchFailed(message.server_tool_calls)) throw deepSeekResponseProblem("search");
    if (message.refusal) throw invalid(false);
    if (message.role !== "assistant") throw invalid();
    const content = message.content ?? "";
    if (typeof content !== "string" || content.includes("<｜｜DSML｜｜")) throw invalid();
    const rawCalls = message.tool_calls ?? [];
    if (!Array.isArray(rawCalls)) throw invalid();
    const sources = nativeSearch && content.trim() ? deepSeekCitationLinks(message.annotations) : "";
    const result = this.result(content + sources, rawCalls.map(raw => {
      const call = object(raw), fn = object(call.function);
      if (call.type !== "function" || typeof call.id !== "string" || typeof fn.name !== "string" || typeof fn.arguments !== "string") throw invalid();
      return { id: call.id, name: fn.name, arguments: fn.arguments };
    }), choice.finish_reason, allowedCalls);
    if (result.content) token(result.content);
    const continuation:NonNullable<AssistantModelResponse["continuation"]>={};for(const key of ["reasoning_content","encrypted_content"] as const){if(message[key]!==undefined){if(message[key]!==null&&typeof message[key]!=="string")throw invalid();continuation[key]=message[key] as string|null;}}
    return {...result,...(Object.keys(continuation).length?{continuation}:{})};
  }
  private result(content: string, calls: Call[], finish: unknown, allowedCalls: ReadonlySet<string>): AssistantModelResponse {
    if (finish === "content_filter") throw invalid(false);
    const toolProblem = () => new AssistantError("INVALID", { key: "assistant-model.invalid_tool_response", args: [] }, "model_protocol");
    if ((calls.length ? finish !== "tool_calls" : finish !== "stop") || calls.length > 16) throw toolProblem();
    const ids = new Set<string>();
    return AssistantModelResponse.parse({ content, tool_calls: calls.map(call => {
      if (!call.id || ids.has(call.id) || !allowedCalls.has(call.name)) throw toolProblem();
      ids.add(call.id);
      let args;
      try { args = object(JSON.parse(call.arguments)); } catch { throw toolProblem(); }
      return { id: call.id, name: call.name, args };
    }) });
  }
}

export function configuredModel(config?: ModelConfiguration): AssistantModel {
  return config ? new ChatCompletionsModel(config) : { async complete() { throw new AssistantError("INVALID", { key: "assistant-model.assistant_model_url_and_name_are_not_configured", args: [] }); } };
}
