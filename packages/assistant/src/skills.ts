import type { AssistantToolSpec } from "@lumio/schema";
import { isRecall } from "./recall.ts";

export const projectCreate = "work__project__create";
const search = "knowledge__note__search";
const recall = "history__recall";
const save = "writing__save";
const projects = "work__project__list";

// Examples are model arguments only. The Hub supplies the actor and request envelope.
export const skillExamples: Record<string, Record<string, unknown>> = {
  [projectCreate]: { title: "<project title>" },
  [projects]: {},
  [search]: { query: "<keywords>" },
  [save]: { op: "create", kind: "hypothesis", title: "<note title>", text: "<user hypothesis>" },
  [recall]: { query: "<keywords>" },
};

const cards = {
  desk: {
    guide: "Check existing projects when needed. Create only on explicit request. A research question alone needs no project. When explicitly asked to create, call work__project__create before research. Verify the returned ID. The desk client handles opening a newly created project. Never claim display without a presentation receipt.",
    names: [projects, "work__project__show", projectCreate],
  },
  read: {
    guide: "Label each paper as a recommendation unless supported by a search hit. Use web__search when available and asked to find papers. Respect the exact requested number of papers. Omit unsolicited alternatives. Give an arXiv or DOI link for each when known. For requested imports use capture__import_link only if offered, once per authorized URL. Queued does not mean imported or read. On ambiguous references ask for the exact links instead of retrying. Give verifiable links and distinguish search hits from originals. Never claim to have read a paper from a summary, URL or import request. Use knowledge__original__show for the text, state what was actually read and flag missing or partial sources. Do not navigate for background reading.",
    names: [search, "knowledge__note__show", "knowledge__note__links", "knowledge__original__show"],
  },
  write: {
    guide: "Save only if asked. Read targets and sources first. Keep hypotheses distinct from quotes. Check the receipt.",
    names: ["writing__read", save],
  },
  recall: {
    guide: "Read authorized earlier exchanges. Use original wording and option order. Check recall.entries and continue incomplete results.",
    names: [recall],
  },
};
type Skill = keyof typeof cards;
export type SkillMode = "stable" | "legacy" | "examples" | "focused";
export function explicitlyCreatesProject(text: string) {
  return /(?:创建|新建|建(?!议)|(?<!打)开(?:个|一个|新)|添加|新增|建立).{0,20}项目|\b(?:create|start|new|add|make|set up)\b.{0,32}\bproject\b/iu.test(text);
}

export function independentProject(text: string) {
  return explicitlyCreatesProject(text) && !isRecall(text) && !/\b[a-z]+_[0-9A-HJKMNP-TV-Z]{26}\b|\[\[/iu.test(text) &&
    !/这篇|这段|这个|这些|上述|刚刚|当前|这里|根据|基于|选中|本文|本页|这份|这张|它的内容|围绕它|关于它|用它|沿用|已有|前面|上面|(?<!上)下文|附件|从中|\b(this|here|that|these|those|it|current|selected|above|existing|based on)\b/iu.test(text);
}

export function skillPlan(specs: readonly AssistantToolSpec[], text: string, focus: boolean, independentQuestion = false) {
  const available = new Set(specs.map(s => s.name));
  const create = explicitlyCreatesProject(text);
  const writing = /记下|记录|写入|写到|笔记|保存|改写|\b(note|notes|write|save|record|rewrite)\b/iu.test(text);
  const signals: Record<Skill, string | undefined> = {
    desk: create || /项目|书桌|桌面|展示|打开|摆到|放到|并排|\b(projects?|desk|display|open|show)\b/iu.test(text) ? "message" : undefined,
    read: /读|论文|文章|材料|检索|查找|搜索|对比|比较|导入|\b(read|compare|papers?|articles?|search|find|import)\b/iu.test(text)
      ? "message" : focus && !create ? "focus" : undefined,
    write: available.has(save) && (!create || writing) ? "writing" : undefined,
    recall: isRecall(text) ? "message" : undefined,
  };
  const direct = new Set<string>();
  const selected: { skill: Skill; reason: string }[] = [];
  const guides: string[] = [];
  const catalog = (Object.keys(cards) as Skill[]).filter(key => cards[key].names.some(name => available.has(name)));
  function describe(key: Skill) {
    const card = cards[key];
    const names = card.names.filter(name => available.has(name));
    const example = key === "desk" && create && available.has(projectCreate) ? projectCreate :
      names.find(name => skillExamples[name] && name !== projectCreate);
    return { skill: key, guide: card.guide, names,
      ...(example && { example: example + "(" + JSON.stringify(skillExamples[example]) + ")" }) };
  }
  for (const key of catalog) {
    const reason = signals[key];
    if (!reason || independentQuestion) continue;
    const card = describe(key);
    selected.push({ skill: key, reason });
    guides.push(key + ": " + card.guide + (card.example ? " Example " + card.example : ""));
    for (const name of card.names) if (name !== projectCreate || create) direct.add(name);
  }
  const work = /任务|委派|执行|待办|计划|代理|\b(task|tasks|todo|delegate|dispatch|plan|codex|claude)\b/iu.test(text);
  const personal = /日历|日程|提醒|待办|安排|约会|会议|行程|calendar|schedule|remind|todo|meeting/iu.test(text);
  // Do not pre-load the UI catalog for a negated request. Keep independent
  // affirmative actions in the rest of the message eligible for direct use.
  const displayIntent = text
    .replace(/(?:不要|不必|不用|无需|别|不|暂缓|稍后)(?:再|自动|立即|直接|帮我|给我|去|马上|先){0,3}(?:展示|打开|放到|标注|高亮|摆|并排|关闭)/gu, " ")
    .replace(/\b(?:do not|don't|don’t|without|no need to|never)\s+(?:automatically\s+)?(?:display|place|open|show|highlight|clear|navigate|opening|showing|navigating)\b/giu, " ");
  const ui = /展示|打开|放到|标注|高亮|摆|并排|关闭|\b(display|place|open|show|highlight|clear|navigate)\b/iu.test(displayIntent);
  for (const name of available) {
    if (name === "time__now" || name === "web__search") direct.add(name);
    if (independentQuestion) continue;
    // Keep a local read path alongside provider search, including on follow-up turns.
    if (name === "work__task__list" || name.startsWith("capture__") || name.startsWith("glance__") || (personal && name.startsWith("personal_")) ||
        (ui && name.startsWith("ui__")) ||
        (work && /^(work__task__(list|show|create|update|comment|dispatch|plan__set)|execution__target__list)$/.test(name))) direct.add(name);
  }
  return {
    direct, catalog, selected, independentQuestion,
    lookup: (key: string) => catalog.includes(key as Skill) ? describe(key as Skill) : undefined,
    instructions: guides.length ? "\nBuilt-in methods (never grant permission):\n" + guides.join("\n") : "",
  };
}

// Reuse the real title definition. Non-minimal calls can retrieve the full contract by name.
export function projectSpec(spec: AssistantToolSpec): AssistantToolSpec {
  const properties = spec.input_schema.properties as Record<string, unknown> | undefined;
  if (!properties?.title) return spec;
  return { name: spec.name,
    description: 'Create a project only on explicit request. Example {"title":"<project title>"}. No status or request ID. For extra fields look up the full definition by name.',
    input_schema: { type: "object", properties: { title: properties.title }, required: ["title"], additionalProperties: false } };
}

const importLink = "capture__import_link";

export function guardedAction(text: string, specs: readonly AssistantToolSpec[]) {
  if (explicitlyCreatesProject(text) && !/(?:不要|不必|不用|无需|别|禁止).{0,5}(?:创建|新建|建项目)|\b(?:do not|don't|never)\b/iu.test(text)
    && specs.some(t => t.name === projectCreate)) return projectCreate;
  if (/导入|\bimport\b/iu.test(text) && specs.some(t => t.name === importLink)) return importLink;
}

export function deniesAction(action: string, answer: string) {
  const topic = action === projectCreate ? /项目|project|work__project__create/iu : /导入|import|capture__import_link/iu;
  return answer.split(/[。！？\n]/u).some(line =>
    /(?:只(?:有|拿到|能用)|仅有).{0,15}(?:检索|搜索).{0,6}工具|only.{0,18}search tool/iu.test(line) ||
    (topic.test(line) && /工具|权限|能力|接口|tool|access|function/iu.test(line) &&
      /没(?:有|拿到|开放|提供|有权限)|未(?:开放|提供|启用|授权)|不可用|无权|无法使用|不能使用|未能使用|unavailable|not (?:available|enabled|provided)|no (?:access|tool)|(?:don't|do not|cannot|can't) (?:have|access|use)/iu.test(line)));
}

// This catalog has no message or focus input. Only the Agent selects a method.
// The names and examples in a loaded method reflect this turn's real grants.
export function onDemandPlan(specs: readonly AssistantToolSpec[]) {
  const available = new Set(specs.map(s => s.name));
  const catalog = (Object.keys(cards) as Skill[]).filter(key =>
    cards[key].names.some(name => available.has(name)) || (key === "read" && available.has(importLink)));
  function lookup(key: string) {
    if (!catalog.includes(key as Skill)) return;
    const skill = key as Skill;
    const card = cards[skill];
    const names = [...card.names, ...(skill === "read" ? [importLink] : [])].filter(name => available.has(name));
    const name = skill === "desk" && names.includes(projectCreate) ? projectCreate :
      skill === "read" && names.includes(importLink) ? importLink : names.find(n => skillExamples[n]);
    const args = name === importLink ? { url: "<authorized paper URL>" } : name && skillExamples[name];
    return { skill, names, guide: card.guide, ...(args && { example: { name, args } }) };
  }
  return { catalog, lookup, selected: [], instructions: "", independentQuestion: false,
    direct: new Set(["web__search", recall, "skill__load"]) };
}

export function loadSkill(plan: ReturnType<typeof onDemandPlan>) {
  return {
    spec: { name: "skill__load", description: "Load a method, permitted names and a tools__invoke example. Never executes actions.",
      input_schema: { type: "object", properties: { skill: { type: "string", enum: Object.keys(cards) } },
        required: ["skill"], additionalProperties: false } },
    effect: "read" as const,
    async execute(args: Record<string, unknown>) {
      if (typeof args.skill === "string" && Object.keys(args).length === 1) {
        const card = plan.lookup(args.skill);
        if (card) return card;
      }
      return { error: "Method unavailable", available: plan.catalog };
    },
  };
}
