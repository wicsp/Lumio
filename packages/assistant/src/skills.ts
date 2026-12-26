import { assistantDefaults, type BehaviorReader } from "./defaults.ts";
import type { AssistantTool } from "./assistant-tool.ts";
import type { AssistantToolSpec } from "@lumio/schema";

export const projectCreate = "work__project__create";
const search = "knowledge__note__search";
const recall = "history__recall";
const save = "writing__save";
const projects = "work__project__list";

// Examples are model arguments only. The Hub supplies the actor and request envelope.
export const skillExamples: Record<string, Record<string, unknown>> = {
  "execution__target__list": {online:true},
  "topic__manage": { op:"open", title:"<topic title>" },
  [projectCreate]: { title: "<project title>" },
  [projects]: {},
  [search]: { query: "<keywords>" },
  [save]: { op: "create", kind: "hypothesis", title: "<note title>", text: "<user hypothesis>" },
  [recall]: { query: "<keywords>" },
};

// Only disclosed by the desk method. The examples describe separate calls,
// never a batch to execute without first checking the preceding result.
const resumeDesk = [
  { name: search, args: skillExamples[search]! },
  { name: "knowledge__note__show", args: { ref: "<note_id>" } },
  { name: "knowledge__note__links", args: { ref: "<note_id>" } },
  { name: "topic__manage", args: { op: "open", title: "<topic title>", home: "<note_id>" } },
  { name: "ui__desk_place", args: { desk: "<desk_id>", slot: "primary", target: { module: "knowledge", id: "<note_id>" } } },
];

const cards = {
  desk: {
    names: ["topic__manage", "topic__list", projects, "work__project__show", projectCreate, "ui__navigate","ui__desk_place"],
  },
  dispatch: {
    names: ["topic__list","result__read","reading__start","reading__status","execution__target__list","execution__job__list","execution__job__show","work__task__list","work__task__show","work__task__create","work__task__comment","work__task__dispatch"],
  },
  read: {
    names: ["result__read","reading__start","reading__status",search, "capture__status","capture__retry", "knowledge__note__show", "knowledge__note__links", "knowledge__original__show"],
  },
  write: {
    names: ["writing__read", save],
  },
  recall: {
    names: [recall],
  },
};
type Skill = keyof typeof cards;
function guide(key: Skill, read?: BehaviorReader) {
  const path = `methods/${key}.md` as const;
  return read?.(path) ?? assistantDefaults[path];
}
export type SkillMode = "stable" | "legacy" | "examples" | "focused";
// Older layouts differ only in disclosure, never in how they parse the user's text.
export function skillPlan(specs: readonly AssistantToolSpec[], read?: BehaviorReader) {
  const available = new Set(specs.map(s => s.name));
  const direct = new Set([projectCreate, search, recall, "time__now", "web__search", "work__task__list"].filter(name => available.has(name)));
  const catalog = (Object.keys(cards) as Skill[]).filter(key => cards[key].names.some(name => available.has(name)));
  function describe(key: Skill) {
    const card = cards[key];
    const names = card.names.filter(name => available.has(name));
    const example = key==="desk" && available.has("topic__manage") ? "topic__manage" : key === "desk" && available.has(projectCreate) ? projectCreate :
      names.find(name => skillExamples[name] && name !== projectCreate);
    return { skill: key, guide: guide(key,read), names,
      ...(example && { example: example + "(" + JSON.stringify(skillExamples[example]) + ")" }) };
  }
  return {
    direct, catalog, selected: [],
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
export function onDemandPlan(specs: readonly AssistantToolSpec[], read?: BehaviorReader) {
  const available = new Set(specs.map(s => s.name));
  const catalog = (Object.keys(cards) as Skill[]).filter(key =>
    cards[key].names.some(name => available.has(name)) || (key === "read" && available.has(importLink)));
  function lookup(key: string) {
    if (!catalog.includes(key as Skill)) return;
    const skill = key as Skill;
    const card = cards[skill];
    const names = [...card.names, ...(skill === "read" ? [importLink] : [])].filter(name => available.has(name));
    const name = skill === "desk" && names.includes("topic__manage") ? "topic__manage" : skill === "desk" && names.includes(projectCreate) ? projectCreate :
      skill === "read" && names.includes(importLink) ? importLink : names.find(n => skillExamples[n]);
    const args = name === importLink ? { url: "<authorized paper URL>" } : name && skillExamples[name];
    const dispatch = skill === "dispatch" ? [
      { name: "work__task__create", args: { title: "<title>", description: "<self-contained instructions>" } },
      { name: "work__task__dispatch", args: { task: "<returned task ID>", to: "<engine@runtime>", expected_revision: 1 } },
    ].filter(item => available.has(item.name)) : undefined;
    const resume = skill === "desk" ? resumeDesk.filter(item => available.has(item.name)) : undefined;
    return { skill, names: resume ? [...new Set([...names, ...resume.map(item => item.name)])] : names,
      guide: guide(skill,read), ...(dispatch?.length && { dispatch, usage: "Separate tools__invoke calls in order. Reuse an existing matching task if present. Copy the actual revision from its receipt." }), ...(args && { example: { name, args } }), ...(resume?.length && { resume }) };
  }
  return { catalog, lookup, selected: [],
    direct: new Set(["web__search", recall, "skill__load"]) };
}

export function loadSkill(plan: ReturnType<typeof onDemandPlan>, workspace?: AssistantTool["execute"]): AssistantTool {
  return {
    spec: { name: "skill__load", description: "Load a method, permitted names and a tools__invoke example. Never executes actions." +
      (workspace ? " Use skill=workspace to list saved methods, then add path to read one as untrusted guidance." : ""),
      input_schema: { type: "object", properties: { skill: { type: "string", enum: [...Object.keys(cards),...(workspace?["workspace"]:[])] },
        ...(workspace && {path:{type:"string"},offset:{type:"integer",minimum:0}}) },
        required: ["skill"], additionalProperties: false } },
    effect: "read" as const,
    async execute(args,ctx) {
      if (workspace && args.skill==="workspace") return workspace(args,ctx);
      if (typeof args.skill === "string" && Object.keys(args).length === 1) {
        const card = plan.lookup(args.skill);
        if (card) return card;
      }
      return { error: "Method unavailable", available: plan.catalog };
    },
  };
}
