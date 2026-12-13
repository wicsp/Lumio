import { expect, test } from "bun:test";
import { buildAssets } from "../../src/build.ts";
import { webInterface } from "../../src/client/browser-preferences.ts";
import {
  addPrimaryPaper,
  computePaneWidths,
  computeTargetScrollLeft,
  MAX_PRIMARY_DOCS,
  SPINE_WIDTH,
} from "../../src/client/desk/state.ts";

test("webInterface supports classic, react, and desk options", () => {
  expect(webInterface.options.map(o => o.value)).toEqual(["classic", "react", "desk"]);
});

test("invariant two-page width keeps primary paper width stable when a reference opens or closes", () => {
  const vw = 1440;
  const withoutRef = computePaneWidths(["summary", "primary", "primary"], vw);
  const withRef = computePaneWidths(["summary", "primary", "reference", "primary"], vw);

  // Summary stays capped at 380px
  expect(withoutRef[0]).toBe(380);
  expect(withRef[0]).toBe(380);

  // Primary paper width is INVARIANT whether a temporary reference is open or closed -> zero flash/drift
  expect(withoutRef[1]).toBe(withRef[1]);
  expect(withoutRef[1]).toBe(Math.floor((vw - SPINE_WIDTH) / 2));

  // Target scroll to primary 1 is identical before and after opening/closing a reference
  expect(computeTargetScrollLeft(withoutRef, 1, vw)).toBe(computeTargetScrollLeft(withRef, 1, vw));
});

test("single-pane and summary+single-primary desks fill the full viewport width", () => {
  const vw = 1440;
  expect(computePaneWidths(["primary"], vw)).toEqual([1440]);
  expect(computePaneWidths(["summary", "primary"], vw)).toEqual([380, 1060]);
});

test("primary paper list enforces the 4-document cognitive cap and deduplicates", () => {
  let list = addPrimaryPaper([], { kind: "note", id: "n1" }).list;
  list = addPrimaryPaper(list, { kind: "note", id: "n1" }).list;
  expect(list).toHaveLength(1);
  for (let i = 2; i <= MAX_PRIMARY_DOCS; i++) {
    list = addPrimaryPaper(list, { kind: "note", id: `n${i}` }).list;
  }
  expect(list).toHaveLength(MAX_PRIMARY_DOCS);
  const overflow = addPrimaryPaper(list, { kind: "note", id: "n5" });
  expect(overflow.full).toBe(true);
  expect(overflow.added).toBe(false);
  expect(overflow.list).toHaveLength(MAX_PRIMARY_DOCS);
});

test("buildAssets isolates classic CSS inside @layer classic so Paper Desk Tailwind utilities win", async () => {
  const assets = await buildAssets();
  expect(assets.css.startsWith("@layer classic, theme, base, components, utilities;\n@layer classic {\n")).toBe(true);
  expect(assets.css).toContain(".pd-whisper-pill");
  expect(assets.css).toContain(".pd-goal-input");
  expect(assets.css).toContain(".kind-job");
});

test("primary paper list supports project home papers alongside notes and tasks", () => {
  const first = addPrimaryPaper([], { kind: "home", id: "prj_1", title: "项目 · 主页" });
  expect(first.added).toBe(true);
  const dup = addPrimaryPaper(first.list, { kind: "home", id: "prj_1" });
  expect(dup.added).toBe(false);
  expect(dup.list).toHaveLength(1);
});
