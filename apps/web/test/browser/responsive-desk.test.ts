import { expect, test } from "bun:test";
import {
  buildDeskSlots, computePaneWidths, computeTargetScrollLeft, currentDeskSlot, isSinglePane,
  resolveScrolledSlotId, resolveTargetSlotIndex, visibleSlotSpread, type PaperRef,
} from "../../src/client/desk/state.ts";
import { discussionWidth } from "../../src/client/desk/discussion-model.ts";

const papers: PaperRef[] = [{ kind: "note", id: "a" }, { kind: "note", id: "b" }];
const slots = buildDeskSlots("free", papers, {
  kind: "ref", afterPrimaryId: "note:a", paper: { kind: "note", id: "ref" }, sourceTitle: "Citation",
});
const roles = slots.map(s => s.kind);

test("phone swipes and rotation keep primary, summary and reference identities across widths", () => {
  expect(currentDeskSlot([])).toBe("summary");
  expect(currentDeskSlot(slots)).toBe("note:a");
  expect(currentDeskSlot(slots, "note:gone", "note:b")).toBe("note:b");
  expect(currentDeskSlot(slots, "note:gone", "note:gone")).toBe("note:a");
  expect(currentDeskSlot(slots, "summary", "note:b")).toBe("summary");
  expect(slots.map(s => s.id)).toEqual(["summary", "note:a", "reference", "note:b"]);
  for (const width of [320, 390, 568, 667, 768, 820, 844, 859]) {
    const widths = computePaneWidths(roles, width);
    expect(widths).toEqual(roles.map(() => width));
    for (const [index, slot] of slots.entries()) {
      const x = computeTargetScrollLeft(widths, index, width);
      expect(x).toBe(index * width);
      expect(resolveScrolledSlotId(slots, widths, x, width, "note:a")).toBe(slot.id);
      expect(resolveTargetSlotIndex(slots, slot.id, width)).toBe(index);
    }
    expect(resolveScrolledSlotId(slots, widths, -45, width)).toBe("summary");
    expect(resolveScrolledSlotId(slots, widths, width * 6, width)).toBe("note:b");
  }
});

test("rotation onto a wide spread pairs the reference with its source and preserves focus", () => {
  for (const width of [860, 900, 1024, 1180, 1440]) {
    const widths = computePaneWidths(roles, width);
    const index = resolveTargetSlotIndex(slots, "reference", width);
    expect(index).toBe(1);
    const left = computeTargetScrollLeft(widths, index, width);
    expect(visibleSlotSpread(widths, left, width)).toContain(2);
    expect(resolveScrolledSlotId(slots, widths, left, width, "reference")).toBe("reference");
    expect(resolveTargetSlotIndex(buildDeskSlots("free", papers), "reference", width, "note:b")).toBe(2);
  }
});

test("only dock when both reading and discussion fit, independent of orientation", () => {
  for (const width of [320, 568, 768, 820, 844, 932, 995])
    expect(discussionWidth(width, 410)).toEqual({ width, inset: 0 });
  for (const width of [996, 1024, 1060, 1180, 1366, 1440, 1920]) {
    for (const preferred of [270, 410, 800]) {
      const rail = discussionWidth(width, preferred);
      expect(rail.width).toBe(rail.inset);
      expect(rail.width).toBeGreaterThanOrEqual(336);
      expect(rail.width).toBeLessThanOrEqual(660);
      expect(width - rail.inset).toBeGreaterThanOrEqual(660);
    }
  }
  expect(isSinglePane(1024 - discussionWidth(1024, 410).inset)).toBe(true);
  expect(isSinglePane(1440 - discussionWidth(1440, 410).inset)).toBe(false);
});
