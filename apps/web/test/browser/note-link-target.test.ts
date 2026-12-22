import { expect, test } from "bun:test";
import { LinksResult } from "@lumio/schema";
import { noteLinkTarget, renderMarkdown } from "../../src/client/utils/markdown.ts";

const path = "research/ideas/复盘.md";
const note = { type: "idea", title: "复盘", path };
const target = "研究假设.md";
const id = "idea_01JA0000000000000000000000";
const resolved = { ...note, id, title: "假设", path: "research/ideas/研究假设.md" };
const outgoing = [{ source: "markdown", note: resolved, target, dangling: false }];

function rendered(markdown: string) {
  const html = renderMarkdown(markdown);
  return { note: html.match(/data-note="([^"]+)"/)?.[1], relative: html.includes(" data-relative") ? "" : undefined };
}

test("a same-directory Markdown link opens before and after Hub link resolution", () => {
  const link = rendered(`[假设](${encodeURIComponent(target)}#依据)`);
  expect(noteLinkTarget(link, { path })).toBe(resolved.path);
  const links = LinksResult.parse({ note, outgoing, incoming: [] });
  expect(noteLinkTarget(link, { path, links })).toBe(id);
  expect(noteLinkTarget(link, { path: "other/index.md", links })).toBe("other/研究假设.md");
  const ai = LinksResult.parse({ note, outgoing: [], ai_outgoing: outgoing, incoming: [] });
  expect(noteLinkTarget(link, { path, links: ai })).toBe(id);
});

test("normalize relative paths inside the vault, decoding escaped filenames just once", () => {
  expect(noteLinkTarget(rendered("[数据](../results/./a%20%23%2520.md#详情)"), { path })).toBe("research/results/a #%20.md");
  expect(noteLinkTarget(rendered("[越界](../../../a.md)"), { path })).toBeUndefined();
  expect(noteLinkTarget(rendered("[根](a.md)"), { path: "index.md" })).toBe("a.md");
});

test("do not rebase wiki links, resolved note paths, or targets without a source document", () => {
  expect(noteLinkTarget(rendered("[[研究假设.md|假设]]"), { path })).toBe(target);
  expect(noteLinkTarget({ note: resolved.path }, { path })).toBe(resolved.path);
  expect(noteLinkTarget(rendered("[假设](研究假设.md)"))).toBe(target);
});

test("assistant links to saved notes open a note, while jobs and adopted files keep their own actions", () => {
  const html = renderMarkdown("[Read](lumio:" + id + ")");
  const resource = html.match(/data-resource="([^"]+)"/)?.[1];
  expect(noteLinkTarget({resource})).toBe(id);
  expect(noteLinkTarget({resource:"idea_untrusted"})).toBeUndefined();
  expect(noteLinkTarget({resource:id.replace("idea_", "job_")})).toBeUndefined();
  expect(noteLinkTarget({resource:id.replace("idea_", "art_")})).toBeUndefined();
});
