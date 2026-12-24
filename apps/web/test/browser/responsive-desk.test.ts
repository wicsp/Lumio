import { expect, test } from "bun:test";
import {
  buildDeskMaterials, computeVisibleIdsFromGeometry, insertPrimaryPaperAt, materialResourceRef,
  referencePrimaryInsertIndex, reorderPrimaryPapers, resolveFallbackVisibleIds, resolveStripMode,
  type DeskReference, type PaperRef,
} from "../../src/client/desk/state.ts";
import { discussionWidth } from "../../src/client/desk/discussion-model.ts";
import { continuesWheelFling, glideDistance, glideStep } from "../../src/client/desk/desk-glide.ts";
import { receiptStatus } from "../../src/client/desk/input-progress.tsx";

const papers: PaperRef[] = ["a", "b", "c", "d"].map(id => ({ kind: "note", id }));

test("use the available space, always keeping neighbouring documents together", () => {
  const docs = buildDeskMaterials("free", papers);
  for (const width of [320, 390, 768, 820, 899, 900, 950, 1024, 1440]) {
    expect(resolveStripMode(0, width)).toBe("empty");
    expect(resolveStripMode(1, width)).toBe("single");
    const mode = resolveStripMode(docs.length, width);
    expect(mode).toBe(width < 900 ? "one-up" : "two-up");
    expect(resolveFallbackVisibleIds(docs, mode, "note:c", "note:c"))
      .toEqual(width < 900 ? ["note:c"] : ["note:c", "note:d"]);
    expect(resolveFallbackVisibleIds(docs, mode, undefined, "note:d"))
      .toEqual(width < 900 ? ["note:d"] : ["note:c", "note:d"]);
  }
  const moved = buildDeskMaterials("free", reorderPrimaryPapers(papers, 3, 1));
  expect(resolveFallbackVisibleIds(moved, "two-up", "note:a", "note:d")).toEqual(["note:a", "note:d"]);
});

test("ignore peeking sheets and bound context to the two most visible pages during scrolling", () => {
  const panes = papers.map(({ id }, i) => ({ id, width: 450, left: i * 460, right: i * 460 + 450 }));
  expect(computeVisibleIdsFromGeometry(panes, { left: 420, right: 1410 }, 2)).toEqual(["b", "c"]);
  expect(computeVisibleIdsFromGeometry(panes, { left: 460, right: 930 }, 1)).toEqual(["b"]);
  expect(computeVisibleIdsFromGeometry(panes, { left: 210, right: 1130 }, 2)).toEqual(["a", "b"]);
});

test("temporary references follow their source and keep their position on promotion", () => {
  const docs = papers.slice(0, 3);
  const ref = papers[3]!;
  const sheet: DeskReference = { afterId: "note:b", payload: { kind: "ref", paper: ref, sourceTitle: "b" } };
  const strip = buildDeskMaterials("free", docs, sheet);
  expect(strip.map(m => m.id)).toEqual(["note:a", "note:b", "reference", "note:c"]);
  expect(materialResourceRef(strip[2])?.id).toBe("d");
  const placed = insertPrimaryPaperAt(docs, ref, referencePrimaryInsertIndex(docs, sheet));
  expect(placed.list.map(m => m.id)).toEqual(["a", "b", "d", "c"]);
  expect(insertPrimaryPaperAt(papers, ref, 0).added).toBe(false);
  expect(insertPrimaryPaperAt(papers, { kind: "note", id: "e" }, 1).full).toBe(true);
});

test("only settled material is saved, actionable failures stay in the tray", () => {
  const group = { request_id: "test", created: "2026-12-17T10:01:00Z" };
  expect(receiptStatus()).toBeUndefined();
  expect(receiptStatus({ ...group, items: [{ kind: "discussion", state: "ready" }] })).toBeUndefined();
  const item = { kind: "link", state: "ready" } as const;
  expect(receiptStatus({ ...group, items: [item] })).toBe("saved");
  expect(receiptStatus({ ...group, items: [item, { kind: "note", state: "pending" }] })).toBeUndefined();
  expect(receiptStatus({ ...group, items: [item, { kind: "file", state: "failed" }] })).toBe("attention");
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
  expect(resolveStripMode(3, 1024 - discussionWidth(1024, 410).inset)).toBe("one-up");
  expect(resolveStripMode(3, 1440 - discussionWidth(1440, 410).inset)).toBe("two-up");
});

test("desk glide follows the pointer through the full height, with resistance only at the boundary", () => {
  expect(glideDistance(820, 844, false)).toBe(820);
  expect(glideDistance(-1000, 844, false)).toBe(-844);
  expect(glideDistance(900, 844, true)).toBeLessThan(65);
  expect(glideDistance(-45, 844, true)).toBe(-glideDistance(45, 844, true));
});

test("flicks, small accidental movements and reversals settle on the intended desk", () => {
  expect(glideStep(12, 2, 820)).toBe(0);
  expect(glideStep(50, .7, 820)).toBe(1);
  expect(glideStep(-60, 0, 820)).toBe(0);
  expect(glideStep(-130, 0, 820)).toBe(-1);
  expect(glideStep(-130, .9, 820)).toBe(0);
});

test("a wheel burst split by a slow frame stays on one desk without blocking the next flick", () => {
  // Captured after crossing the threshold on the first three wheel events.
  expect(continuesWheelFling(1, 195, 213, 115)).toBe(true);
  expect(continuesWheelFling(1, 213, 195, 76)).toBe(true);
  expect(continuesWheelFling(1, 195, 143, 127)).toBe(true);
  expect(continuesWheelFling(1, 143, 55, 18)).toBe(true);
  expect(continuesWheelFling(1, 55, 143, 20)).toBe(false);
  expect(continuesWheelFling(1, 55, -12, 18)).toBe(false);
  expect(continuesWheelFling(-1, -55, -55, 220)).toBe(false);
});
