import type { AssistantToolSpec } from "@lumio/schema";
import { isRecall } from "./recall.ts";

export const projectCreate = "work__project__create";
const search = "knowledge__note__search";
const recall = "history__recall";
const save = "writing__save";
const projects = "work__project__list";

// Examples are model arguments only. The Hub supplies the actor and request envelope.
export const skillExamples: Record<string, Record<string, unknown>> = {
  [projectCreate]: { title: "Long context" },
  [projects]: {},
  [search]: { query: "RULER" },
  [save]: { op: "create", kind: "hypothesis", title: "Retrieval", text: "Exact words may help retrieval." },
  [recall]: { query: "RULER" },
};

const cards = {
  desk: {
    guide: "Check existing projects when needed. Create only on explicit request. A research question alone needs no project. Verify the returned ID. UI requests do not prove display.",
    names: [projects, "work__project__show", projectCreate],
  },
  read: {
    guide: "Search, then read the source before citing. Do not navigate for background reading.",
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
export type SkillMode = "legacy" | "examples" | "focused";
export function skillPlan(specs: readonly AssistantToolSpec[], text: string, focus: boolean) {
  const available = new Set(specs.map(s => s.name));
  const create = /(?:创建|新建|建|开|添加|新增|建立).{0,20}项目|(?:create|start|new|add|open|make|set up)\b.{0,32}\bproject\b/iu.test(text);
  const writing = /记下|记录|写入|写到|笔记|保存|改写|\b(note|notes|write|save|record|rewrite)\b/iu.test(text);
  const signals: Record<Skill, string | undefined> = {
    desk: create || /项目|书桌|桌面|展示|打开|摆到|放到|并排|\b(projects?|desk|display|open|show)\b/iu.test(text) ? "message" : undefined,
    read: /读|论文|文章|材料|检索|查找|搜索|对比|比较|\b(read|compare|papers?|articles?|search|find)\b/iu.test(text)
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
    if (!reason) continue;
    const card = describe(key);
    selected.push({ skill: key, reason });
    guides.push(key + ": " + card.guide + (card.example ? " Example " + card.example : ""));
    for (const name of card.names) if (name !== projectCreate || create) direct.add(name);
  }
  const work = /任务|委派|执行|待办|计划|代理|\b(task|tasks|todo|delegate|dispatch|plan|codex|claude)\b/iu.test(text);
  const personal = /日历|日程|提醒|待办|安排|约会|会议|行程|calendar|schedule|remind|todo|meeting/iu.test(text);
  const ui = /展示|打开|放到|标注|高亮|摆|并排|关闭|\b(display|place|open|show|highlight|clear|navigate)\b/iu.test(text);
  for (const name of available) {
    // Keep a local read path alongside provider search, including on follow-up turns.
    if (name === "web__search" || name === "work__task__list" || name.startsWith("capture__") || name.startsWith("glance__") || (personal && name.startsWith("personal_")) ||
        (ui && name.startsWith("ui__")) ||
        (work && /^(work__task__(list|show|create|update|comment|dispatch|plan__set)|execution__target__list)$/.test(name))) direct.add(name);
  }
  return {
    direct, catalog, selected,
    minimalDesk: create && selected.length === 1 && !/这篇|这段|当前|这里|根据|基于|选中|\b(this|current|selected|based on)\b/iu.test(text),
    lookup: (key: string) => catalog.includes(key as Skill) ? describe(key as Skill) : undefined,
    instructions: guides.length ? "\nBuilt-in methods (never grant permission):\n" + guides.join("\n") : "",
  };
}

// Reuse the real title definition. Non-minimal calls can retrieve the full contract by name.
export function projectSpec(spec: AssistantToolSpec): AssistantToolSpec {
  const properties = spec.input_schema.properties as Record<string, unknown> | undefined;
  if (!properties?.title) return spec;
  return { name: spec.name,
    description: 'Create a project only on explicit request. Example {"title":"Long context"}. No status or request ID. For extra fields look up the full definition by name.',
    input_schema: { type: "object", properties: { title: properties.title }, required: ["title"], additionalProperties: false } };
}
