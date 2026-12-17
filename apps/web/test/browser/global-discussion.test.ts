import { expect, test } from "bun:test";
import { DiscussionItem, DiscussionQuery, MainInput } from "@lumio/schema";
import { quickPreview, belongs, combinePages, discussionWidth } from "../../src/client/desk/discussion-model.ts";
import { computePaneWidths } from "../../src/client/desk/state.ts";

const desk = "desk_00000000000000000000000001";
const sent = "2026-12-17T09:00:00Z";
const conversation = "conv_00000000000000000000000001";
const paper = "idea_00000000000000000000000001";
test("parallel previews bound streamed text while preserving short replies and Unicode",()=>{
  expect(quickPreview("**42**")).toBe("**42**");
  expect(quickPreview("🧪".repeat(200))).toBe("🧪".repeat(144)+"…");
  expect(quickPreview("a\nb\nc\nd\ne")).toBe("a\nb\nc…");
});

test("docking uses remaining width, mobile overlays and preserves the original strip", () => {
  expect(discussionWidth(640, 410)).toEqual({ width: 640, inset: 0 });
  expect(discussionWidth(1440, 410)).toEqual({ width: 410, inset: 410 });
  expect(discussionWidth(1100, 900).inset).toBe(440);
  const view = 1440 - discussionWidth(1440, 410).inset;
  expect(computePaneWidths(["summary", "primary", "reference"], view).slice(1)).toEqual([494, 494]);
});
test("one reply can belong to its origin and another desk sharing a paper", () => {
  const input = MainInput.parse({
    conversation,
    request_id: "synthetic-fixture-request",
    message: "same",
    sent,
    attachments: 0,
    focus: {
      primary: { id: paper, module: "knowledge" },
      scene: { desk, displayed: [], revision: 3, captured_at: sent, timezone: "UTC" },
    },
  });
  expect(belongs(input, desk, [])).toBe(true);
  expect(belongs(input, "free", [paper])).toBe(true);
  expect(belongs(input, "free", [])).toBe(false);
  expect(DiscussionQuery.safeParse({ conversation, desk: "invented" }).success).toBe(false);
  expect(DiscussionQuery.safeParse({ conversation, extra: true }).success).toBe(false);
});
test("overlap replaces the running answer while equal words and earlier pages survive", () => {
  const row = (n: number) =>
    DiscussionItem.parse({
      turn: "turn_" + String(n).padStart(26, "0"),
      request_id: "synthetic-fixture-turn-" + n,
      status: "running",
      question: { id: "amsg_" + String(n).padStart(26, "0"), content: "same", created: sent },
    });
  const [a, b, c] = [row(1), row(2), row(3)] as const;
  const state = { items: [a, b], top: 12, reading: true };
  const refreshed = combinePages(state, { items: [{ ...b, status: "done" }, c], before: b.turn });
  expect(refreshed.items.map((v) => v.status)).toEqual(["running", "done", "running"]);
  expect(refreshed.before).toBeUndefined();
  expect(combinePages({ ...state, items: [b, c] }, { items: [a] }, true).items).toEqual([a, b, c]);
});
