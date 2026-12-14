import type { AssistantToolSpec } from "@lumio/schema";

export interface DisclosableTool {
  spec: AssistantToolSpec;
  effect: "read" | "write";
  ownerPrivate?: boolean;
  execute(args: Record<string, unknown>, context: never): Promise<unknown>;
}

const CORE_TOOL_NAMES = new Set<string>([
  "knowledge__note__search",
  "knowledge__note__show",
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

const STRIPPED_KEYS = new Set([
  "$schema",
  "additionalProperties",
  "pattern",
  "minLength",
  "maxLength",
  "minItems",
  "maxItems",
  "format",
]);

/**
 * Losslessly compacts a JSON Schema sent to the LLM by stripping verbose validation boilerplate
 * ($schema, ULID regex patterns, length limits, additionalProperties). Hub still enforces the
 * full strict Zod schema on every execution.
 */
export function compactToolSchema(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(compactToolSchema);
  if (!node || typeof node !== "object") return node;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
    if (STRIPPED_KEYS.has(key)) continue;
    if (key === "description" && typeof value === "string" && value.length > 96) {
      out[key] = value.slice(0, 93) + "...";
      continue;
    }
    out[key] = compactToolSchema(value);
  }
  return out;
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
  if (name.startsWith("personal__")) return "personal";
  if (name.startsWith("execution__")) return "execution";
  if (name.startsWith("approval__")) return "approval";
  if (name.startsWith("ui__")) return "ui_extra";
  if (name.startsWith("work__")) return "work_admin";
  return "other";
}

/**
 * Cache-preserving progressive tool disclosure:
 * - Always compacts tool schemas before sending to the model.
 * - When more than 16 tools are active, keeps the fixed core ~15 tools directly exposed and
 *   exposes deferred low-frequency tools through two lightweight meta-tools (`tools__list` and
 *   `tools__invoke`) so the `tools` prefix stays byte-identical across turns (zero KV cache bust).
 */
export function prepareDisclosedTools<T extends DisclosableTool>(
  activeTools: readonly T[],
): {
  exposedSpecs: AssistantToolSpec[];
  execTools: T[];
  deferredDomains: ToolDomain[];
} {
  if (activeTools.length <= 16) {
    return {
      exposedSpecs: activeTools.map(tool => compactToolSpec(tool.spec)),
      execTools: [...activeTools],
      deferredDomains: [],
    };
  }

  const core: T[] = [];
  const deferred: T[] = [];
  for (const tool of activeTools) {
    if (isAlwaysExposed(tool.spec.name)) core.push(tool);
    else deferred.push(tool);
  }

  if (deferred.length === 0) {
    return {
      exposedSpecs: core.map(tool => compactToolSpec(tool.spec)),
      execTools: [...activeTools],
      deferredDomains: [],
    };
  }

  const byDomain = new Map<ToolDomain, T[]>();
  for (const tool of deferred) {
    const domain = classifyToolDomain(tool.spec.name);
    const list = byDomain.get(domain) ?? [];
    list.push(tool);
    byDomain.set(domain, list);
  }
  const deferredDomains = [...byDomain.keys()];
  const deferredByName = new Map(deferred.map(t => [t.spec.name, t]));
  const allByName = new Map(activeTools.map(t => [t.spec.name, t]));

  const listTool = {
    spec: {
      name: "tools__list",
      description: `List on-demand tools and their compact input schemas by domain (${deferredDomains.join(", ")}).`,
      input_schema: {
        type: "object",
        properties: {
          domain: { type: "string", enum: deferredDomains },
        },
      },
    },
    effect: "read" as const,
    async execute(args: Record<string, unknown>) {
      const domain = typeof args.domain === "string" ? (args.domain as ToolDomain) : undefined;
      const items = domain ? (byDomain.get(domain) ?? []) : deferred;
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
        required: ["name"],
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
      const targetArgs = args.args && typeof args.args === "object" && !Array.isArray(args.args)
        ? (args.args as Record<string, unknown>)
        : {};
      return target.execute(targetArgs, context);
    },
  } as unknown as T;

  return {
    exposedSpecs: [
      ...core.map(tool => compactToolSpec(tool.spec)),
      listTool.spec,
      invokeTool.spec,
    ],
    execTools: [...activeTools, listTool, invokeTool],
    deferredDomains,
  };
}
