import { expect, test } from "bun:test";
import {
  buildDeskMaterials, computeSplitWidths, GUTTER_WIDTH, isSinglePane, materialResourceRef,
  replaceFocusedSide, resolveDeskLayout, type PaperRef,
} from "../../src/client/desk/state.ts";
import { discussionWidth } from "../../src/client/desk/discussion-model.ts";

const papers: PaperRef[] = [{ kind: "note", id: "a" }, { kind: "note", id: "b" }];
const pair = buildDeskMaterials("free", papers);
const withRef = buildDeskMaterials("free", papers, {
  kind: "ref", paper: { kind: "note", id: "ref" }, sourceTitle: "Citation",
});
const split = { leftId: "note:a", rightId: "note:b", locked: true };

test("no status page or index when the whole desk fits, including an empty desk", () => {
  for (const width of [320, 820, 1024, 1440]) {
    expect(resolveDeskLayout([], width, undefined, undefined)).toMatchObject({
      mode: "empty", showIndex: false, visibleIds: [],
    });
    expect(resolveDeskLayout(pair.slice(0, 1), width, "note:gone", split)).toMatchObject({
      focusedId: "note:a", showIndex: false, visibleIds: ["note:a"],
    });
  }
  expect(resolveDeskLayout(pair, 1440, "note:b", undefined).showIndex).toBe(true);
  expect(resolveDeskLayout(pair, 1440, "note:b", split)).toMatchObject({
    mode: "split", showIndex: false, visibleIds: ["note:a", "note:b"], activeSide: "right",
  });
  expect(resolveDeskLayout(withRef, 1440, "note:b", split).showIndex).toBe(true);
});

test("folding during rotation or a discussion preserves the active pane and the intended split", () => {
  for (const width of [320, 390, 568, 667, 768, 820, 844, 859, 860, 879, 950, 1024, 1440]) {
    const folded = width < 880;
    expect(resolveDeskLayout(pair, width, "note:b", split)).toMatchObject({
      mode: width < 860 ? "touch-swipe" : folded ? "single" : "split",
      focusedId: "note:b", foldedSplit: folded, showIndex: folded,
      visibleIds: folded ? ["note:b"] : ["note:a", "note:b"],
    });
  }
  const temporary = { ...split, rightId: "reference", locked: false };
  expect(resolveDeskLayout(withRef, 969, "reference", temporary).visibleIds).toEqual(["reference"]);
  expect(resolveDeskLayout(withRef, 970, "reference", temporary)).toMatchObject({
    activeSide: "right", focusedId: "reference", visibleIds: ["note:a", "reference"],
  });
  expect(materialResourceRef(withRef.at(-1))).toMatchObject({ module: "knowledge", id: "ref" });
  expect(resolveDeskLayout(pair, 1440, "reference", temporary).focusedId).toBe("note:a");
});

test("the divider fills the available space and clamps extreme ratios", () => {
  expect(computeSplitWidths(950, 0.5)).toEqual({ left: 470, right: 470 });
  for (const width of [880, 950, 1023, 1440, 1920]) {
    for (const ratio of [-1, 0, 0.5, 0.73, 1.1, NaN]) {
      const { left, right } = computeSplitWidths(width, ratio);
      expect(left + right + GUTTER_WIDTH).toBe(width);
      expect(Math.min(left, right)).toBeGreaterThanOrEqual(320);
    }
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

test("a third document chosen while folded stays focused when the pair reopens", () => {
  const updated = replaceFocusedSide(split, "note:b", "reference");
  expect(resolveDeskLayout(withRef, 1360, "reference", updated)).toMatchObject({
    activeSide: "right", focusedId: "reference", visibleIds: ["note:a", "reference"],
  });
  expect(replaceFocusedSide(updated, "reference", "note:a")).toBe(updated);
  expect(replaceFocusedSide(updated, "note:a", "note:b").leftId).toBe("note:b");
});
