import { createHash } from "node:crypto";
import type { Database } from "bun:sqlite";
import { AssistantModelRequest, ContextAppend } from "@lumio/schema";

interface Row {
  turn: string;
  step: number;
  created: string;
  tool_actor: string | null;
  request: string;
}

export type ContextSnapshot = Omit<Row, "request"> & { request?: AssistantModelRequest };
const digest = (request: AssistantModelRequest) =>
  createHash("sha256").update(JSON.stringify(request)).digest("hex");

// Compare a candidate's prefix with the preceding full request fingerprint.
// Reading only the previous row keeps the cost independent of chain length.
export function encodeContext(db: Database, turn: string, step: number, actor: string | null, input: AssistantModelRequest) {
  const full = JSON.stringify(input);
  if (!step) return full;
  const row = db.query<{ request: string }, [string, number, string | null]>(
    "SELECT request FROM assistant_contexts WHERE turn=? AND step=? AND tool_actor IS ?"
  ).get(turn, step - 1, actor);
  if (!row) return full;
  const raw = JSON.parse(row.request);
  const delta = ContextAppend.safeParse(raw).data;
  const previous = delta ? undefined : AssistantModelRequest.safeParse(raw).data;
  const count = delta?.count ?? previous?.messages.length;
  if (!count || count > input.messages.length) return full;
  const hash = delta?.digest ?? digest(previous!);
  if (digest({ ...input, messages: input.messages.slice(0, count) }) !== hash) return full;
  const { tools, messages, ...settings } = input;
  const encoded = JSON.stringify(ContextAppend.parse({ ...settings, append_v: 1,
    count: messages.length, digest: digest(input), messages: messages.slice(count) }));
  return encoded.length < full.length ? encoded : full;
}

// An unreadable row remains countable. Never stitch across missing, corrupt or
// differently scoped snapshots. A later full request starts a new chain.
export function* contextSnapshots(db: Database, turn: string): Generator<ContextSnapshot> {
  let previous: ContextSnapshot | undefined;
  const rows = db.query<Row, [string]>(
    "SELECT turn,step,created,tool_actor,request FROM assistant_contexts WHERE turn=? ORDER BY step"
  );
  for (const { request, ...row } of rows.iterate(turn)) {
    const current: ContextSnapshot = row;
    try {
      const raw = JSON.parse(request);
      if (raw?.append_v === undefined) current.request = AssistantModelRequest.parse(raw);
      else if (previous?.request && previous.step + 1 === row.step && previous.tool_actor === row.tool_actor) {
        const { append_v, count, digest: expected, messages, ...settings } = ContextAppend.parse(raw);
        const restored = AssistantModelRequest.parse({ ...settings, tools: previous.request.tools,
          messages: [...previous.request.messages, ...messages] });
        if (restored.messages.length === count && digest(restored) === expected) current.request = restored;
      }
    } catch { /* Invalid or unsupported snapshot. */ }
    previous = current;
    yield current;
  }
}
