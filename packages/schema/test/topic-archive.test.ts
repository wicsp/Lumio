import { expect, test } from "bun:test";
import { DeskTopic, TopicAction, TopicCommand } from "@lumio/schema";

test("archive is explicit, reversible and absent from assistant actions", () => {
  const id = "desk_00000000000000000000000001";
  const topic = { id, title: "fixture", scope: "", home: "idea_00000000000000000000000001", excluded: [], watching: [] };
  expect(DeskTopic.parse(topic)).toEqual(topic);
  expect(DeskTopic.parse({ ...topic, archived: true }).archived).toBe(true);
  const command = { request_id: crypto.randomUUID(), expected_revision: 1 };
  const action = { op: "archive", id } as const;
  expect(TopicCommand.safeParse({ ...command, action }).success).toBe(false);
  for (const archived of [true, false]) {
    const input = { ...command, action: { ...action, archived } };
    expect(TopicCommand.parse(input)).toEqual(input);
    expect(TopicAction.safeParse(input.action).success).toBe(false);
    expect(TopicCommand.safeParse({ ...command, action: { ...input.action, purge: true } }).success).toBe(false);
  }
});
