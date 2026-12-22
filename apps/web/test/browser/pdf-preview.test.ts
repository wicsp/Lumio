import { expect, test } from "bun:test";
import { pdfText } from "../../src/client/pdf-preview.ts";
test("PDF search matches split Chinese runs, fullwidth percentages and Latin case", () => {
  expect(pdfText("青 岚\nQL-０９２ ５.２％")).toBe(pdfText("青岚 ql-092 5.2%"));
});
