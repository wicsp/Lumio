import { test, expect } from "bun:test";
import { markdownDiff } from "../src/client/markdown-diff.ts";

test("configuration diff preserves whitespace, repeated lines, and huge replacements", () => {
  for (const [oldText, newText] of [
    ["first\nx\nkeep\nlast", "first\ny\nkeep\nmore\nlast"],
    ["\na\nb\na", "a\na\nb\n"],
    ["", "new"],
    ["a\n".repeat(4000), "b\n".repeat(3000)],
  ] as const) {
    const diff = markdownDiff(oldText, newText);
    expect(
      diff
        .filter((d) => d.op !== "+")
        .map((d) => d.text)
        .join("\n"),
    ).toBe(oldText);
    expect(
      diff
        .filter((d) => d.op !== "-")
        .map((d) => d.text)
        .join("\n"),
    ).toBe(newText);
  }
});
