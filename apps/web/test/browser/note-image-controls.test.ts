import { expect, mock, test } from "bun:test";
import { NoteImages } from "../../src/client/note-images.ts";

test("paste queues without waiting for hosting settings and still checks file size and editability", () => {
  const add = mock(() => {});
  const image = new File(["synthetic PNG"], "sample.png", { type: "image/png" });
  const state = { readOnly: false, doc: { lineAt: () => ({ from: 0, to: 12 }) } };
  const controls = Object.assign(Object.create(NoteImages.prototype), {
    upload: { queue: { add } }, status: { textContent: "" }, disposed: false, editor: () => ({ state }),
  }) as { start(files: File[], position: number): boolean };
  expect(controls.start([image], 4)).toBe(true);
  expect(add).toHaveBeenCalledWith([image], 12);
  expect(controls.start([new File([], "empty.png")], 4)).toBe(true);
  state.readOnly = true;
  expect(controls.start([image], 4)).toBe(false);
  expect(add).toHaveBeenCalledTimes(1);
});
