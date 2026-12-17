import { expect, test } from "bun:test";
import { DiscussionPage, DiscussionItem, DiscussionQuery, MainInput } from "@lumio/schema";
import { timeline, pendingSpeech, speechKey, pendingReplies, workLabel, quickPreview, belongs, combinePages, discussionWidth } from "../../src/client/desk/discussion-model.ts";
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

test("background reports stay independent from the live answer and dismiss once per job",()=>{
  const report = {job:"first",task:"t",title:"Work",request_id:"a",status:"done" as const,round:1,finished:sent};
  const more = { ...report, job:"second", status:"waiting_for_human" as const,finished:"2026-12-17T09:10:00Z" };
  const rows = [report,more,{...report,job:"live",finished:undefined,status:"running" as const}];
  expect(pendingReplies(rows,[]).map(r=>r.job)).toEqual(["second","first"]);
  expect(pendingReplies(rows,["second"])).toEqual([report]);
  expect(pendingReplies(rows,["first","second"])).toEqual([]);
  expect(workLabel(more,true)).toContain("需要补充");
  expect(workLabel({...report,status:"failed"},false)).toContain("Failed");
});


test("unified follow-ups appear once when spoken even if they refer to an older turn", () => {
  const turn = (n: number) => DiscussionItem.parse({
    turn: "turn_" + String(n).padStart(26, "0"),
    request_id: "synthetic-fixture-turn-" + n,
    status: "done",
    question: { id: "amsg_" + String(n).padStart(26, "0"), content: "same", created: sent },
  });
  const older = turn(1), recent = turn(2);
  const speech = {
    id: "job_00000000000000000000000001", request_id: older.request_id, job: "job_00000000000000000000000001",
    created: "2026-12-17T10:00:00Z", content: "A correction",
  };
  const state = { ...DiscussionPage.parse({ items: [recent], utterances: [speech] }), top: 12, reading: true };
  const page = combinePages(state, { items: [older], utterances: [speech] }, true);
  expect(timeline(page).map(item => item.key)).toEqual([older.request_id, recent.request_id, speechKey(speech)]);
  expect(timeline(page, recent.request_id).map(item => item.key)).toEqual([older.request_id, speechKey(speech)]);
  expect(combinePages({ ...state, ...page }, { items: [older, recent], utterances: [] }).utterances).toEqual([]);
  expect(combinePages(state, { items: [recent] }).utterances).toBeUndefined();
  const late = { ...speech, id: "job_00000000000000000000000002", job: "job_00000000000000000000000002", created: "2026-12-17T11:00:00Z" };
  expect(pendingSpeech([speech, late, speech], [])).toEqual([late, speech]);
  expect(pendingSpeech([speech, late], [speechKey(late), speech.job])).toEqual([speech]);
  expect(pendingSpeech(undefined, [])).toEqual([]);
});
