import type { AssistantToolSpec } from "@lumio/schema";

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
    guide: "Check existing projects when needed. Create only on explicit request. A research question alone needs no project. When explicitly asked to create, call work__project__create before research. Verify the returned ID. After creating, request ui__navigate with section work and the project target unless the user wants to stay. Never claim display without a presentation receipt.",
    names: [projects, "work__project__show", projectCreate, "ui__navigate"],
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
    guide: "Read authorized earlier exchanges. Use original wording and option order. Call history__recall with day, query or message. Continue incomplete results.",
    names: [recall],
  },
};
type Skill = keyof typeof cards;
export type SkillMode = "stable" | "legacy" | "examples" | "focused";
// Older layouts differ only in disclosure, never in how they parse the user's text.
export function skillPlan(specs: readonly AssistantToolSpec[]) {
  const available = new Set(specs.map(s => s.name));
  const direct = new Set([projectCreate, search, recall, "time__now", "web__search", "work__task__list"].filter(name => available.has(name)));
  const catalog = (Object.keys(cards) as Skill[]).filter(key => cards[key].names.some(name => available.has(name)));
  function describe(key: Skill) {
    const card = cards[key];
    const names = card.names.filter(name => available.has(name));
    const example = key === "desk" && available.has(projectCreate) ? projectCreate :
      names.find(name => skillExamples[name] && name !== projectCreate);
    return { skill: key, guide: card.guide, names,
      ...(example && { example: example + "(" + JSON.stringify(skillExamples[example]) + ")" }) };
  }
  return {
    direct, catalog, selected: [], instructions: "",
    lookup: (key: string) => catalog.includes(key as Skill) ? describe(key as Skill) : undefined,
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
  return { catalog, lookup, selected: [], instructions: "",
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
