import { readingBody } from "../../src/client/desk/reading-body.ts";
import { expect, test } from "bun:test";
import { DeskState, DeskStateUpdate, WorkbenchAction } from "@lumio/schema";
import { buildAssets } from "../../src/build.ts";
import { webInterface } from "../../src/client/browser-preferences.ts";
import { deskColor } from "../../src/client/desk/current-desk.tsx";
import { snapSelection } from "../../src/client/desk/fuzzy-selection.ts";
import {
  addPrimaryPaper,
  buildDeskMaterials,
  nextMaterialId,
  MAX_PRIMARY_DOCS,
  reorderPrimaryPapers,
} from "../../src/client/desk/state.ts";

test("webInterface supports classic and desk options (old react interface removed)", () => {
  expect(webInterface.options.map(o => o.value)).toEqual(["classic", "desk"]);
});

test("desk colors distinguish adjacent topic IDs and stay stable on return", () => {
  const first = "desk_00000000000000000000000001";
  const color = deskColor(first);
  expect(deskColor("desk_00000000000000000000000002")).not.toBe(color);
  expect(deskColor("free")).not.toBe(color);
  expect(deskColor(first)).toBe(color);
});

test("material shortcuts skip the opposite pane and follow desk order without wrapping", () => {
  const docs = ["a", "b", "c"].map(id => ({ kind: "note" as const, id }));
  const materials = buildDeskMaterials("free", docs);
  expect(nextMaterialId(materials, "note:a", 1, "note:b")).toBe("note:c");
  expect(nextMaterialId(materials, "note:c", -1, "note:b")).toBe("note:a");
  expect(nextMaterialId(materials, "note:a", -1)).toBeUndefined();
  const reordered = buildDeskMaterials("free", reorderPrimaryPapers(docs, 1, 0));
  expect(reordered.map(m => m.key)).toEqual([materials[1]!.key, materials[0]!.key, materials[2]!.key]);
  expect(nextMaterialId(reordered, "note:a", -1)).toBe("note:b");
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

test("reorderPrimaryPapers moves papers smoothly and ignores out-of-bounds indices", () => {
  const papers = [
    { kind: "home" as const, id: "prj_1" },
    { kind: "note" as const, id: "n1" },
    { kind: "task" as const, id: "t1" },
  ];
  expect(reorderPrimaryPapers(papers, 0, 2).map(p => p.id)).toEqual(["n1", "t1", "prj_1"]);
  expect(reorderPrimaryPapers(papers, 2, 0).map(p => p.id)).toEqual(["t1", "prj_1", "n1"]);
  expect(reorderPrimaryPapers(papers, -1, 1).map(p => p.id)).toEqual(["prj_1", "n1", "t1"]);
});

test("DeskState and ui.desk_place contracts validate cleanly with @lumio/schema", () => {
  const update = DeskStateUpdate.parse({
    active_desk: "free",
    desks: { free: [{ kind: "note", id: "pap_01J00000000000000000000000", title: "Paper" }] },
  });
  const state = DeskState.parse({ ...update, updated: "2026-12-13T12:00:00.000Z" });
  expect(state.desks.free).toHaveLength(1);

  const action = WorkbenchAction.parse({
    action: "desk_place",
    slot: "primary",
    target: { module: "knowledge", id: "pap_01J00000000000000000000000" },
    note: "放在桌面上方便对照",
  });
  expect(action.action).toBe("desk_place");
});

test("snapSelection expands rough drags to clean word, sentence, and paragraph boundaries", () => {
  const doc = "第一段介绍背景。第二句讨论了动态路由机制，并给出了延迟对比。\n\n第二段描述新的实验方法。";
  const shortTerm = snapSelection(doc, "动态路由");
  expect(shortTerm.defaultGranularity).toBe("raw");
  expect(shortTerm.sentence).toBe("第二句讨论了动态路由机制，并给出了延迟对比。");
  expect(shortTerm.paragraph).toBe("第一段介绍背景。第二句讨论了动态路由机制，并给出了延迟对比。");

  const roughDrag = snapSelection(doc, "讨论了动态路由机制，并给出了延迟");
  expect(roughDrag.defaultGranularity).toBe("sentence");
  expect(roughDrag.sentence).toBe("第二句讨论了动态路由机制，并给出了延迟对比。");
});

test("only hide an exact duplicate leading title in the reading view", () => {
  expect(readingBody("\n# 观察记录  \r\n正文", "观察记录")).toBe("正文");
  expect(readingBody("# 观察记录", "观察记录")).toBe("");
  for (const body of ["## 观察记录", "# 观察记录（上）", "    # 观察记录", "前言\n# 观察记录", "# [观察记录](a.md)"]) {
    expect(readingBody(body, "观察记录")).toBe(body);
  }
});
