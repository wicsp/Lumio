import { projectCreate, projectSpec, type skillPlan, type onDemandPlan } from "./skills.ts";
import type { AssistantToolSpec } from "@lumio/schema";

export interface DisclosableTool {
  spec: AssistantToolSpec;
  effect: "read" | "write";
  ownerPrivate?: boolean;
  execute(args: Record<string, unknown>, context: never): Promise<unknown>;
}

const CORE_TOOL_NAMES = new Set<string>([
  "history__recall",
  "knowledge__note__search",
  "knowledge__note__show",
  "writing__read", "writing__save",
  "knowledge__note__links",
  "knowledge__ainote__create",
  "knowledge__ainote__update",
  "work__project__list",
  "work__project__show",
  "work__task__list",
  "work__task__show",
  "work__task__create",
  "work__task__update",
  "work__task__comment",
  "work__task__dispatch",
  "work__task__plan__set",
  "web__search",
]);

function isAlwaysExposed(name: string): boolean {
  return CORE_TOOL_NAMES.has(name) || name.startsWith("ui__") || name.startsWith("capture__");
}

/** Omit only the root dialect declaration. Property maps, constraints,
 * examples and instructions must reach the model intact, including fields
 * whose names coincide with schema keywords. */
export function compactToolSchema(node: unknown): unknown {
  if (typeof node !== "object" || !node || Array.isArray(node)) return node;
  const { $schema: _dialect, ...schema } = node as Record<string, unknown>;
  return schema;
}

export function compactToolSpec(spec: AssistantToolSpec): AssistantToolSpec {
  return {
    name: spec.name,
    description: spec.description,
    input_schema: compactToolSchema(spec.input_schema) as Record<string, unknown>,
  };
}

export type ToolDomain = "work_admin" | "execution" | "approval" | "personal" | "ui_extra" | "other";

export function classifyToolDomain(name: string): ToolDomain {
  if (name.startsWith("personal_")) return "personal";
  if (name.startsWith("execution__")) return "execution";
  if (name.startsWith("approval__")) return "approval";
  if (name.startsWith("ui__")) return "ui_extra";
  if (name.startsWith("work__")) return "work_admin";
  return "other";
}

/** Keep the advertised set stable within the turn. Discovery never adds execution authority. */
export function prepareDisclosedTools<T extends DisclosableTool>(
  activeTools: readonly T[], smallWindow = false, plan?: ReturnType<typeof skillPlan | typeof onDemandPlan>, focused = true, stable = false,
): {
  exposedSpecs: AssistantToolSpec[];
  execTools: T[];
  deferredDomains: ToolDomain[];
} {
  const brief = smallWindow || !!plan;
  function expose({ spec }: T) {
    const compact = compactToolSpec(spec);
    return plan?.direct.has(projectCreate) && spec.name === projectCreate ? projectSpec(compact) : compact;
  }
  const question = focused && plan?.independentQuestion;
  if (!stable && !question && !smallWindow && activeTools.length <= 16 && !plan?.direct.has(projectCreate)) {
    return {
      exposedSpecs: activeTools.map(expose),
      execTools: [...activeTools],
      deferredDomains: [],
    };
  }

  const core: T[] = [];
  const deferred: T[] = [];
  for (const tool of activeTools) {
    const name = tool.spec.name;
    const include = stable ? plan?.direct.has(name) : question ? plan.direct.has(name)
      : smallWindow ? name === "time__now" || name === "history__recall" || name === "capture__import_link" || (name === projectCreate && plan?.direct.has(name))
      : plan && focused ? plan.direct.has(name) : isAlwaysExposed(name) || (name === projectCreate && plan?.direct.has(name));
    if (include) core.push(tool);
    else deferred.push(tool);
  }

  if (!stable && deferred.length === 0 && !plan?.direct.has(projectCreate)) {
    return {
      exposedSpecs: core.map(expose),
      execTools: [...activeTools],
      deferredDomains: [],
    };
  }

  if (stable) {
    const order = ["web__search", "history__recall", "skill__load"];
    core.sort((a, b) => order.indexOf(a.spec.name) - order.indexOf(b.spec.name));
  }
  const byDomain = new Map<ToolDomain, T[]>();
  for (const tool of deferred) {
    const domain = classifyToolDomain(tool.spec.name);
    const list = byDomain.get(domain) ?? [];
    list.push(tool);
    byDomain.set(domain, list);
  }
  const deferredDomains = [...byDomain.keys()];
  if (!deferredDomains.length) deferredDomains.push("work_admin");
  const deferredByName = new Map(deferred.map(t => [t.spec.name, t]));
  const allByName = new Map(activeTools.map(t => [t.spec.name, t]));

  const listTool = {
    spec: {
      name: "tools__list",
      description: stable ? "List permitted names, filter by domain or provide name for a single complete definition." : brief ? "List deferred names by domain, request a skill for its method and example, or supply name alone for one full definition. Then use tools__invoke." : `List on-demand tools and their compact input schemas by domain (${deferredDomains.join(", ")}).`,
      input_schema: {
        type: "object",
        properties: {
          domain: { type: "string", enum: stable ? ["work_admin", "execution", "approval", "personal", "ui_extra", "other"] : deferredDomains },
          ...(brief && { name: { type: "string" } }),
          ...(!stable && plan?.catalog.length && { skill: { type: "string", enum: plan.catalog } }),
        },
      },
    },
    effect: "read" as const,
    async execute(args: Record<string, unknown>) {
      const domain = typeof args.domain === "string" ? (args.domain as ToolDomain) : undefined;
      if (plan && typeof args.skill === "string") return plan.lookup(args.skill) ?? { error: "Method unavailable" };
      const items = brief && args.name ? activeTools.filter(t => t.spec.name === args.name && (!domain || classifyToolDomain(t.spec.name) === domain))
        : domain ? (byDomain.get(domain) ?? []) : deferred;
      if (brief && !args.name) return {
        domains: deferredDomains,
        tools: items.map(t => ({ name: t.spec.name, effect: t.effect, domain: classifyToolDomain(t.spec.name) })),
      };
      return {
        domains: deferredDomains,
        tools: items.map(tool => ({
          ...compactToolSpec(tool.spec),
          effect: tool.effect,
          domain: classifyToolDomain(tool.spec.name),
        })),
      };
    },
  } as unknown as T;

  const invokeTool = {
    spec: {
      name: "tools__invoke",
      description: "Invoke an authorized on-demand tool discovered via tools__list.",
      input_schema: {
        type: "object",
        required: ["name"], additionalProperties: false,
        properties: {
          name: { type: "string" },
          args: { type: "object" },
        },
      },
    },
    effect: "write" as const,
    async execute(args: Record<string, unknown>, context: never) {
      const targetName = typeof args.name === "string" ? args.name : "";
      const target = deferredByName.get(targetName) ?? allByName.get(targetName);
      if (!target) {
        return { error: `Unknown or unauthorized tool: ${targetName}` };
      }
      if (Object.keys(args).some(key => key !== "name" && key !== "args") ||
          (args.args !== undefined && (!args.args || typeof args.args !== "object" || Array.isArray(args.args)))) {
        return { error: "Expected name and an args object." };
      }
      const targetArgs = (args.args ?? {}) as Record<string, unknown>;
      return target.execute(targetArgs, context);
    },
  } as unknown as T;

  return {
    exposedSpecs: [
      ...core.map(expose),
      listTool.spec,
      invokeTool.spec,
    ],
    execTools: [...activeTools, listTool, invokeTool],
    deferredDomains,
  };
}
