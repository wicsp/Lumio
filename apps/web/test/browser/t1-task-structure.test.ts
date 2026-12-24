import { describe, expect, test } from "bun:test";
import { WorkCommandRequest, type WorkTask } from "@lumio/schema";
import { isBlocked, turnGroup } from "../../src/client/turn.ts";
import { allTags, blockingTitles, childProgress, normalizeTag, parentCandidates, prerequisiteCandidates, prerequisiteState } from "../../src/client/task-structure.ts";
import { dispatchCommand, taskCreateCommand, workPatchCommand } from "../../src/client/commands.ts";

const at = "2026-11-08T00:00:00Z";
const id = (n: number) => `task_01JABCDEFGHJKMNPQRSTVWXY${String(n).padStart(2, "0")}`;
const task = (n: number, extra: Partial<WorkTask> = {}): WorkTask => ({
  schema_version: 3, type: "task", created_by: "act_00000000000000000000000001", updated_by: "act_00000000000000000000000001", id: id(n), title: `T${n}`, description: "", revision: 1, outcome: "open",
  turn: { holder: "human", reason: "todo", since: at }, created: at, updated: at, tags: [], dependencies: [], references: [], ...extra,
});

describe("T1-4 blocked group (ADR 0039)", () => {
  test("a human turn with open prerequisites is waiting on prerequisites", () => {
    const blocked = task(1, { dependencies: [id(2)], blocked_by: [id(2)] });
    expect(isBlocked(blocked)).toBe(true);
    expect(turnGroup(blocked)).toBe("blocked");
    expect(turnGroup(task(1, { dependencies: [id(2)], blocked_by: [] }))).toBe("todo");
    expect(turnGroup(task(1, { dependencies: [id(2)] }))).toBe("todo");
    for (const reason of ["answer", "review", "failed"] as const) {
      const turn = { holder: "human", reason, since: at } as const;
      expect(turnGroup(task(1, { blocked_by: [id(2)], turn }))).toBe("blocked");
      expect(turnGroup(task(1, { blocked_by: [], turn }))).toBe("needs");
    }
    expect(turnGroup(task(1, { blocked_by: [id(2)], turn: { holder: "external", reason: "waiting", since: at, note: "CI" } }))).toBe("external");
    expect(isBlocked(task(1, { blocked_by: [id(2)], outcome: "done", turn: { holder: "nobody", reason: "on_hold", since: at } }))).toBe(false);
  });
});

describe("T1-4 structure helpers", () => {
  const tasks = [
    task(1, { dependencies: [id(2), id(3), id(9)], blocked_by: [id(2)], tags: ["ui", "infra"] }),
    task(2, { title: "Schema", tags: ["infra"] }),
    task(3, { outcome: "cancelled", turn: { holder: "nobody", reason: "on_hold", since: at } }),
    task(4, { dependencies: [id(1)], parent: id(5) }),
    task(5),
    task(6, { parent: id(4), outcome: "done", turn: { holder: "nobody", reason: "on_hold", since: at } }),
  ];
  const byId = new Map(tasks.map(value => [value.id, value]));

  test("prerequisite states include deleted ones and blocking titles come from the list", () => {
    expect(prerequisiteState(id(2), byId)).toBe("open");
    expect(prerequisiteState(id(3), byId)).toBe("cancelled");
    expect(prerequisiteState(id(9), byId)).toBe("deleted");
    expect(blockingTitles(tasks[0]!, byId)).toEqual(["Schema"]);
    expect(blockingTitles(task(7, { blocked_by: [id(8)] }), byId)).toEqual([id(8)]);
  });

  test("prerequisite candidates exclude self, existing, cancelled and anything that would form a cycle", () => {
    const ids = prerequisiteCandidates(tasks[0]!, tasks).map(value => value.id);
    expect(ids).not.toContain(id(1));
    expect(ids).not.toContain(id(2));
    expect(ids).not.toContain(id(3));
    expect(ids).not.toContain(id(4)); // T4 depends on T1
    expect(ids).toEqual([id(5), id(6)]); // open before done
  });

  test("prerequisite candidates only include other tasks in the same project", () => {
    const project = "prj_01JABCDEFGHJKMNPQRSTVWXYZ0";
    const current = task(1, { project });
    const candidates = [
      current, task(2, { project }),
      task(3, { project: "prj_01JABCDEFGHJKMNPQRSTVWXYZ1" }),
      task(4),
    ];
    expect(prerequisiteCandidates(current, candidates).map(value => value.id)).toEqual([id(2)]);
    expect(prerequisiteCandidates(current, [current, candidates[2]!, candidates[3]!])).toEqual([]);
  });

  test("tasks without a project only offer other tasks without a project", () => {
    const current = task(1);
    const candidates = [current, task(2), task(3, { project: "prj_01JABCDEFGHJKMNPQRSTVWXYZ0" })];
    expect(prerequisiteCandidates(current, candidates).map(value => value.id)).toEqual([id(2)]);
  });

  test("cycle detection still follows existing dependencies through other projects", () => {
    const project = "prj_01JABCDEFGHJKMNPQRSTVWXYZ0";
    const current = task(1, { project });
    const candidates = [
      current,
      task(2, { project: "prj_01JABCDEFGHJKMNPQRSTVWXYZ1", dependencies: [id(1)] }),
      task(3, { project, dependencies: [id(2)] }),
      task(4, { project }),
    ];
    expect(prerequisiteCandidates(current, candidates).map(value => value.id)).toEqual([id(4)]);
  });

  test("parent candidates exclude self and every descendant", () => {
    const ids = parentCandidates(tasks[4]!, tasks).map(value => value.id); // T5 is parent of T4, T4 of T6
    expect(ids).not.toContain(id(5));
    expect(ids).not.toContain(id(4));
    expect(ids).not.toContain(id(6));
    expect(ids).not.toContain(id(3));
    expect(ids).toContain(id(1));
  });

  test("tags, progress and normalization", () => {
    expect(allTags(tasks)).toEqual(["infra", "ui"]);
    expect(childProgress([id(4), id(6), id(3), id(9)], byId)).toEqual({ done: 1, total: 2 });
    expect(normalizeTag("  #paper ")).toBe("paper");
    expect(normalizeTag(" ## ")).toBeUndefined();
  });

  test("subtask creation and structure patches satisfy the contract", () => {
    const create = taskCreateCommand({ title: " Child ", project: "prj_01JABCDEFGHJKMNPQRSTVWXYZ0", parent: id(5) }, "req_t1_create_subtask");
    expect(WorkCommandRequest.parse(create)).toEqual(create);
    expect(create.operation).toMatchObject({ op: "work.task.create", args: { title: "Child", parent: id(5) } });
    const patch = workPatchCommand(tasks[0]!, { dependencies: [id(2), id(3), id(9), id(5)] }, "req_t1_patch_dependencies")!;
    expect(WorkCommandRequest.parse(patch)).toEqual(patch);
    expect(patch.operation).toMatchObject({ op: "work.task.update", args: { patch: { dependencies: [id(2), id(3), id(9), id(5)] } } });
    expect(workPatchCommand(tasks[0]!, { tags: ["ui", "infra"] })).toBeUndefined();
  });
});

test("topic commands preserve the displayed revision and leave references intact", () => {
  const a = "desk_00000000000000000000000001", b = "desk_00000000000000000000000002";
  const current = task(1, { revision: 7, topic_ids: [a], references: [{module:"knowledge",id:"idea_00000000000000000000000001"}] });
  const create = taskCreateCommand({title:"Test",topic_ids:[a,b]});
  expect(WorkCommandRequest.parse(create).operation.args).toEqual({title:"Test",topic_ids:[a,b]});
  const clear = workPatchCommand(current, {topic_ids:[]});
  expect(WorkCommandRequest.parse(clear).operation.args).toEqual({task:current.id, expected_revision:7, patch:{topic_ids:[]}});
  expect(workPatchCommand(current, {topic_ids:[a]})).toBeUndefined();
  const dispatch = dispatchCommand(current,"codex@test",undefined,false,undefined,[b]);
  expect(WorkCommandRequest.parse(dispatch).operation.args).toMatchObject({topic_ids:[b], expected_revision:7});
  expect(WorkCommandRequest.safeParse(taskCreateCommand({title:"Test",topic_ids:[current.references[0]!.id]})).success).toBe(false);
});
