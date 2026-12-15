import { expect, test } from "bun:test";
import { AssistantToolCall } from "@lumio/schema";
import { canonicalPaper, paperIntent, recommendedPapers, returnedBySearch } from "../src/research-import.ts";

test("paper authorization requires import intent and a bounded reference", () => {
  for (const input of ["把这两篇导入","请导入刚才推荐的两篇论文","import both papers"])
    expect(paperIntent(input)).toEqual({source:"reply",count:2});
  expect(paperIntent("帮我检索两篇论文并导入")).toEqual({source:"search",count:2});
  for (const input of ["读一下这两篇","不要把这两篇导入","怎么把这两篇导入？","只导入第一篇","请把这六篇导入","示例：把这两篇导入","don't import these papers"])
    expect(paperIntent(input)).toBeUndefined();
});

test("only recognized paper identities in the reply or actual public search results are eligible", () => {
  const url = "https://arxiv.org/abs/2401.12345";
  expect(recommendedPapers("arXiv:2401.12345、[A](https://arxiv.org/pdf/2401.12345.pdf) 和 DOI:10.1111/synthetic。")).toEqual([url,"https://doi.org/10.1111/synthetic"]);
  expect(recommendedPapers("https://example.test/?q=https://arxiv.org/abs/2401.12345")).toEqual([]);
  for (const raw of ["https://fake-arxiv.org/abs/2401.12345","https://arxiv.org/abs/not-a-paper","https://arxiv.org/","https://user@doi.org/10.1111/abc","https://127.0.0.1/test"])
    expect(canonicalPaper(raw)).toBeUndefined();
  const call = AssistantToolCall.parse({ name:"web__search",args:{},status:"succeeded",result:{results:[{url}]},
    id:"tool_00000000000000000000000001",turn:"turn_00000000000000000000000001",created:"2026-12-15T00:00:00Z" });
  expect(returnedBySearch([call],url)).toBe(true);
  expect(returnedBySearch([call],"https://arxiv.org/abs/2401.99999")).toBe(false);
  for (const invalid of [{...call,name:"knowledge__note__show"},{...call,private_read:true},{...call,status:"failed" as const}])
    expect(returnedBySearch([invalid],url)).toBe(false);
});

test("an exact primary set excludes clearly marked alternatives and rejects ambiguous selections", () => {
  const main = "arXiv:2401.12345、arXiv:2401.12346";
  const alternatives = "\n**两个可替换的备选**（如果你想换口味）\n- arXiv:2401.12347\n- arXiv:2401.12348";
  expect(recommendedPapers(main + alternatives, 2)).toEqual(recommendedPapers(main));
  expect(recommendedPapers(main + alternatives, 1)).toEqual([]);
  expect(recommendedPapers(main + alternatives, 4)).toEqual([]);
  expect(recommendedPapers(main + alternatives)).toEqual([]);
  expect(recommendedPapers(main + alternatives + "\n## More papers\narXiv:2401.12349", 2)).toEqual([]);
  expect(recommendedPapers(main + "、arXiv:2401.12347", 2)).toHaveLength(3);
});
