import { expect, test } from "bun:test";
import { DeviceFileResult } from "@lumio/schema";
import { renderMarkdown } from "../../src/client/utils/markdown.ts";
import { readFilePreview } from "../../src/client/file-preview.ts";

const device = "act_00000000000000000000000002";
const key = "a".repeat(64), revision = "d".repeat(64);
const ref = ["file", device, key, revision].join(":");
const source = "Lab", name = "slides/<test>.typ";
const scanned = "2026-12-12T00:00:00Z";

test("a cited path renders as a user-initiated file action without exposing a navigable URL", () => {
  const pair = "`Lab / slides/<test>.typ` · `" + ref + "`";
  const html = renderMarkdown("- See " + pair + " and " + pair);
  expect(html.split("data-device-file=")).toHaveLength(3);
  expect(html).toContain("slides/&lt;test&gt;.typ");
  expect(html).not.toContain("href=");
  expect(renderMarkdown(pair.replace(ref, "file:///tmp/file.typ"))).not.toContain("data-device-file");
  expect(renderMarkdown("```\n" + pair + "\n```")).not.toContain("data-device-file");
});

test("preview requests exactly the cited revision and never substitutes the latest text", async () => {
  const file = {name, source, key, revision, ref, verification:"content", bytes:10, modified:scanned, text:"<script>test</script>"};
  let state: "ok" | "offline" | "missing" | "changed" | "unavailable" = "ok", current = revision, calls = 0;
  const client = {deviceFiles:async(input: unknown) => {
    calls++;
    expect(input).toEqual({op:"read",device,key,revision});
    return DeviceFileResult.parse({devices:[], coverage:[{device, roots:[source], scanned, partial:false, state}],
      files:[{...file,revision:current}]});
  }};
  expect(await readFilePreview(client, "file:///tmp/file.typ")).toBeUndefined();
  expect(calls).toBe(0);
  expect((await readFilePreview(client, ref))?.file?.text).toBe(file.text);
  current = "f".repeat(64);
  expect(await readFilePreview(client, ref)).toBeUndefined();
  for (state of ["offline","missing","changed","unavailable"] as const) {
    expect(await readFilePreview(client,ref)).toEqual({state});
  }
});
