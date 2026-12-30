import { strict as assert } from "node:assert";
import { resolve } from "node:path";

const web = resolve(process.env.LUMIO_ROOT!, "apps/web");
const { renderMarkdown, loadMathRenderer } = await import(resolve(web, "src/client/utils/markdown.ts"));
const { EditorState } = await import(Bun.resolveSync("@codemirror/state", web));
const md = await Bun.file("fixtures/memo.md").text();
const raw = renderMarkdown(md);
await loadMathRenderer();
const html = renderMarkdown(md);
await Bun.write("out/web.html", html);

const state = EditorState.create({ doc: md });
const marker = "\n\n复查差异，保留原始样本。🌱\n";
const next = state.update({ changes: { from: state.doc.length, insert: marker } }).state;
await Bun.write("out/codemirror.md", next.doc.toString());
const saved = await Bun.file("out/codemirror.md").text();
const got = {
  chinese: html.includes("第二轮"),
  external: html.includes('href="https://example.org/'),
  wiki: html.includes('data-note="间隔练习"'),
  lumio: html.includes('data-resource="pap_01J00000000000000000000000"'),
  mathML: html.match(/<math\b/g)?.length ?? 0,
  beforeLoad: raw.match(/<lumio-math/g)?.length ?? 0,
  codeMirrorState: saved === md + marker && renderMarkdown(saved).includes("🌱"),
};
console.log(JSON.stringify(got, null, 2));
assert.ok(Object.values(got).every(Boolean));
assert.equal(got.mathML, 3);
