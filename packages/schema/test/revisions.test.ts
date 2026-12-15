import { expect, test } from "bun:test";
import { MemorySetting, RevisionCommand, VersionPage } from "../src/index.ts";

test("revision contract rejects duplicated targets, invented permissions and missing preconditions", () => {
  const request_id = "rev-synthetic-0001",
    note = "idea_00000000000000000000000004";
  const change = { note, revision: "a".repeat(64), title: "Synthetic", body: "test" };
  const request: RevisionCommand = { op: "apply", request_id, changes: [change] };
  expect(RevisionCommand.parse(request)).toEqual(request);
  expect(RevisionCommand.safeParse({ ...request, changes: [change, change] }).success).toBe(false);
  expect(RevisionCommand.safeParse({ ...request, owner: "someone" }).success).toBe(false);
  expect(RevisionCommand.safeParse({ op: "restore", seq: 1, side: "after", request_id }).success).toBe(false);
  expect(VersionPage.safeParse({ versions: [], gap: true }).success).toBe(true);
  const rule: MemorySetting = { note, revision: change.revision, priority: 80, mode: "always", topics: [], resources: [], locked: true };
  expect(MemorySetting.parse(rule)).toEqual(rule);
  expect(MemorySetting.safeParse({ ...rule, priority: 101 }).success).toBe(false);
  expect(MemorySetting.safeParse({ ...rule, summary: "forged" }).success).toBe(false);
});
