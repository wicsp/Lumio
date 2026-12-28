import { expect, test } from "bun:test";
import { keyAction, lensPages } from "../../src/client/lens-input.ts";
import { LensCommand } from "@lumio/schema";

test("answers start at the beginning, preserve graphemes and fit text cards without ellipses", () => {
  const answer = "开头" + "回答abc👩🏽‍💻é".repeat(120) + "结束";
  const pages = lensPages(answer);
  expect(pages.length).toBeGreaterThan(10);
  expect(pages.flat().join("")).toBe(answer);
  expect(pages.flat().some((line) => line.startsWith("\u0301") || line.endsWith("‍"))).toBeFalse();
  pages.forEach((rows, i) =>
    LensCommand.parse({
      action: "show",
      seq: 1,
      session: "a".repeat(22),
      page: { number: i + 1, total: pages.length, rows },
    }),
  );
  expect(lensPages(" \r\n第一行\n第二\u202e行")).toEqual([["第一行", "第二行"]]);
});
test("only mapped foreground input actions", () => {
  expect(
    [
      "PageUp",
      "ArrowLeft",
      "ArrowUp",
      "PageDown",
      "ArrowRight",
      "ArrowDown",
      "Enter",
      " ",
      "MediaPlayPause",
      "Escape",
      "MediaStop",
      "VolumeUp",
      "a",
    ].map(keyAction),
  ).toEqual([
    "previous",
    "previous",
    "previous",
    "next",
    "next",
    "next",
    "confirm",
    "toggle",
    "toggle",
    "clear",
    "clear",
    undefined,
    undefined,
  ]);
});
