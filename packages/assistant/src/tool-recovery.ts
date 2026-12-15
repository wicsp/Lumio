import { projectCreate, skillExamples } from "./skills.ts";
import type { AssistantToolSpec } from "@lumio/schema";

type Issue = { code: string; path: readonly PropertyKey[]; keys?: readonly string[]; expected?: string };
type Obj = Record<string, unknown>;
function object(value: unknown): Obj {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Obj : {};
}

// Do not echo attacker-supplied keys, values, custom validator messages or arbitrary paths.
export function describeInput(issues: readonly Issue[], schema: Obj, raw: unknown) {
  const issue = issues[0]!;
  const parts: string[] = [];
  let node = schema, value = raw;
  // Discriminated unions (e.g. writing.create/edit) carry fields on the matching branch.
  function branch(schema: Obj, input: unknown) {
    const choices = schema.oneOf ?? schema.anyOf;
    if (!Array.isArray(choices)) return schema;
    return object(choices.find(choice => Object.entries(object(object(choice).properties)).some(([key, field]) =>
      Object.hasOwn(object(field), "const") && object(input)[key] === object(field).const)) ?? schema);
  }
  for (const key of issue.path.slice(0, 6)) {
    node = branch(node, value);
    if (typeof key === "number") {
      node = object(node.items);
      value = Array.isArray(value) ? value[key] : undefined;
      parts.push(String(key));
    } else if (typeof key === "string" && Object.hasOwn(object(node.properties), key)) {
      node = object(object(node.properties)[key]);
      value = object(value)[key];
      parts.push(key);
    } else break;
  }
  const allowed = Object.keys(object(branch(node, value).properties)).slice(0, 32);
  const extra = issue.keys?.find(k => ["status","request_id","requestId","args","operation","project","input","data","params"].includes(k));
  if (extra) parts.push(extra);
  const kind = issue.code === "unrecognized_keys" ? "unknown" : issue.code !== "invalid_type" ? "constraint"
    : value === undefined ? "missing" : "type";
  return { kind, path: parts.join(".") || "$", ...(allowed.length && { allowed }),
    ...(issue.expected && { expected: issue.expected }) };
}

export class ToolInputError extends Error {
  readonly code = "INVALID";
  constructor(readonly problem: ReturnType<typeof describeInput>) { super("Invalid tool input"); }
}

function key(name: string, args: Obj) {
  // Group misplaced envelope fields with the original target.
  const nested = object(args.args ?? args.input ?? args.data ?? args.params ?? object(args.operation).args ?? args.project);
  const keys = name === projectCreate ? ["title"] : ["task","note","ref","project","id","title","query"];
  for (const field of keys) {
    const value = args[field] ?? nested[field];
    if (typeof value === "string") return JSON.stringify([name, field, value.trim()]);
  }
  return JSON.stringify([name]);
}

/** Local to a single live turn. Unknown write outcomes never reach this path. */
export class ToolRecovery {
  private readonly attempts = new Map<string, number>();
  private readonly projects = new Set<string>();
  blocked(name: string, args: Obj) { return (this.attempts.get(key(name, args)) ?? 0) >= 3; }
  created(name: string, args: Obj) { return this.projects.has(key(name, args)); }
  success(name: string, args: Obj, result: unknown) {
    const id = key(name, args);
    this.attempts.delete(id);
    if (name === projectCreate && object(result).kind === "project") {
      this.projects.add(id);
    }
  }
  failure(name: string, args: Obj, error: ToolInputError, spec?: AssistantToolSpec) {
    const id = key(name, args);
    const attempt = Math.min(3, (this.attempts.get(id) ?? 0) + 1);
    this.attempts.set(id, attempt);
    return { code: "INVALID", validation: error.problem, attempt,
      reason: attempt === 3 ? "Stopped for this target. Do not retry. Report the failure and continue independent work." :
        "Correct the indicated field. Pass tool arguments directly. The system supplies request IDs.",
      ...(attempt < 3 && Object.hasOwn(skillExamples, name) && { example: skillExamples[name] }),
      ...(attempt === 2 && spec && { input_schema: spec.input_schema }) };
  }
}
