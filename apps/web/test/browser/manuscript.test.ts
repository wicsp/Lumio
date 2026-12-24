import { expect, test } from "bun:test";
import { StoredArtifact } from "@lumio/schema";
import { firstEdition } from "../../src/client/desk/manuscript.tsx";
import { readingText } from "../../src/client/desk/paper-context.ts";

const pdf = "art_00000000000000000000000001";
const zip = "art_00000000000000000000000002";
const old = "art_00000000000000000000000003";

function library(source = "Paper-v2.zip", media = "application/pdf") {
  const reads: string[] = [];
  const artifact = async (id: string, query?: { includePrivate?: boolean }) => {
    expect(query?.includePrivate).toBe(true);
    reads.push(id);
    return StoredArtifact.parse({
      id, owner: { module: "library", id: "act_00000000000000000000000001", name: id === pdf ? "Paper-v2.pdf" : source },
      key: id + ".bin", status: "ready", private: true, size: 128, sha256: "0".repeat(64),
      created: "2026-12-20T08:00:00Z", media_type: id === pdf ? media : "application/octet-stream",
    });
  };
  return { reads, artifact };
}

test("the first published edition is the body, without loading history or relying on link labels", async () => {
  const client = library();
  expect(await firstEdition(client, [pdf, zip, old])).toEqual({ id: pdf, source: zip, name: "Paper-v2.pdf" });
  expect(client.reads).toEqual([pdf, zip]);
  expect((await firstEdition(client, [pdf]))?.id).toBe(pdf);
});

test("unrelated files and mismatched editions never become a manuscript pair", async () => {
  expect(await firstEdition(library("Paper-v1.zip"), [pdf, zip])).toEqual({id:pdf, name:"Paper-v2.pdf", source:undefined});
  expect((await firstEdition(library(), [zip, pdf]))?.id).toBe(pdf);
  expect(await firstEdition(library(undefined, "image/png"), [pdf])).toBeUndefined();
  expect(await firstEdition(library(), [])).toBeUndefined();
});

test("an appendix or unavailable sibling does not prevent continuous reading", async () => {
  expect(await firstEdition(library("Appendix.pdf"), [pdf, old])).toMatchObject({id:pdf, source:undefined});
  const client = library();
  expect(await firstEdition({ artifact: (id, q) => id === old ? Promise.reject(Error()) : client.artifact(id,q) }, [old,pdf,old]))
    .toMatchObject({id:pdf, source:undefined});
});

test("the assistant sees the page and visible portion of a zoomed column", () => {
  const pane = { top: 10, bottom: 300, left: 0, right: 200 } as DOMRect;
  const run = (textContent: string, left: number, top: number) => ({
    textContent, getBoundingClientRect: () => ({ left, top, right: left + 80, bottom: top + 12 }),
  });
  const line = {
    hasAttribute: () => true, getAttribute: () => "Page 3", closest: () => null,
    querySelectorAll: () => [run("above", 20, -30), run("column one", -98, 50),
      run("column two", 12, 50), run("below", 20, 320)],
  } as unknown as Element;
  expect(readingText(line, pane)).toBe("Page 3 column two");
});
