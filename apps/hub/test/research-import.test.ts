import { expect, test } from "bun:test";
import { AssistantToolCall } from "@lumio/schema";
import { canonicalPaper, recentPaper, paperLinks, returnedBySearch } from "../src/research-import.ts";

test("only recognized paper identities in the reply or actual public search results are eligible", () => {
  const url = "https://arxiv.org/abs/2401.12345";
  expect(paperLinks("arXiv:2401.12345、[A](https://arxiv.org/pdf/2401.12345.pdf) 和 DOI:10.1111/synthetic。")).toEqual([url,"https://doi.org/10.1111/synthetic"]);
  expect(paperLinks("https://example.test/?q=https://arxiv.org/abs/2401.12345")).toEqual([]);
  for (const raw of ["https://fake-arxiv.org/abs/2401.12345","https://arxiv.org/abs/not-a-paper","https://arxiv.org/","https://user@doi.org/10.1111/abc","https://127.0.0.1/test"])
    expect(canonicalPaper(raw)).toBeUndefined();
  const call = AssistantToolCall.parse({ name:"web__search",args:{},status:"succeeded",result:{results:[{url}]},
    id:"tool_00000000000000000000000001",turn:"turn_00000000000000000000000001",created:"2026-12-15T00:00:00Z" });
  expect(returnedBySearch([call],url)).toBe(true);
  expect(returnedBySearch([call],"https://arxiv.org/abs/2401.99999")).toBe(false);
  for (const invalid of [{...call,name:"knowledge__note__show"},{...call,private_read:true},{...call,status:"failed" as const}])
    expect(returnedBySearch([invalid],url)).toBe(false);
});

test("headings and counts do not select papers, and clarification cannot cross a history barrier", async () => {
  const url = "https://arxiv.org/abs/2401.12345";
  const answer = "arXiv:2401.12345、arXiv:2401.12346\n**备选补位**\n- arXiv:2401.12347\n- arXiv:2401.12348";
  expect(paperLinks(answer)).toHaveLength(4);
  for (const [prior, allowed] of [[[answer], true], [["?", "?", answer], true],
    [["?", "?", "?", answer], false], [[undefined, answer], false]] as const)
    expect(await recentPaper(url, async (i=0) => prior[i])).toBe(allowed);
});
