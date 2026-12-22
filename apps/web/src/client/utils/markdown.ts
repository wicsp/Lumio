import { parser } from "@lezer/markdown";
import { markdownImageAt, previewImageUrl } from "./markdown-images.ts";
/**
 * 安全 Markdown 渲染（ADR 0026）：生成 HTML，不依赖 DOM。公式模块载入前保留可读的原文。
 *
 * 支持安全的 Markdown 子集、管道表格及 LaTeX 公式。
 * 原文中的 HTML 一律转义；外部链接只允许 http(s)；图片仅在显式允许的来源加载；
 * 相对 .md 链接与 wikilink 变成工作台内的跳转（data-note），不是浏览器导航。
 * `lumio:<ID>` 链接变成资源跳转（data-resource，ADR 0051），由工作台按可见性打开。
 */
import { FileCitation, Id, KNOWLEDGE_ID_PREFIXES, idOfLumioLink, type LinksResult } from "@lumio/schema";
import { t } from "../i18n.ts";
import { mathAt, richBlocks, type RichBlock } from "./markdown-extra.ts";

export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

/** 只放行 http/https 的绝对地址；其他协议（javascript:、data: 等）返回 undefined。 */
export function safeExternalUrl(raw: string): string | undefined {
  try {
    const url = new URL(raw.trim());
    if ((url.protocol === "http:" || url.protocol === "https:") && !url.username && !url.password) return url.href;
  } catch { /* 不是绝对地址 */ }
  return undefined;
}

/** 相对 Markdown 路径可以打开笔记，设备上的绝对路径只供复制。 */
function markdownFileTarget(raw: string) {
  let path: string;
  try { path = decodeURIComponent(raw.trim().replace(/#.*$/, "")); } catch { return; }
  if (!path.endsWith(".md") || path.startsWith("//")) return;
  if (/^(?:\/|~\/|[A-Za-z]:[\\/]|\\\\|file:\/\/\/)/i.test(path)) return { local: true, path };
  if (!/^[A-Za-z][A-Za-z0-9+.-]*:/.test(path)) return { local: false, path };
}

export interface NoteLinkContext { path: string; links?: LinksResult }

/** Only Markdown file links are relative. Their dataset already contains the decoded path. */
export function noteLinkTarget({ note, relative, resource }: Readonly<Record<string, string | undefined>>, context?: NoteLinkContext): string | undefined {
  if (!note && resource && Id.safeParse(resource).success &&
      KNOWLEDGE_ID_PREFIXES.some(prefix => resource.startsWith(prefix + "_"))) return resource;
  if (!note || relative === undefined || !context) return note;
  const { path, links } = context;
  if (links?.note.path === path) {
    const match = (link: LinksResult["outgoing"][number]) =>
      link.source === "markdown" && link.target === note && !link.dangling && link.note;
    const resolved = (links.outgoing.find(match) ?? links.ai_outgoing?.find(match))?.note;
    if (resolved) return resolved.id ?? resolved.path;
  }

  // The document can be displayed before its links arrive, or contain unsaved edits.
  const parts = path.split("/").slice(0, -1);
  for (const part of note.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (!parts.length) return;
      parts.pop();
    } else parts.push(part);
  }
  return parts.join("/");
}

/** wikilink 去掉别名与标题：[[名称#标题|别名]] → { target: 名称, label: 别名 }。 */
export function parseWikilink(inner: string): { target: string; label: string } {
  const [left, alias] = inner.split("|", 2);
  const target = (left ?? "").split("#")[0]!.trim();
  return { target, label: alias?.trim() || target };
}

const INLINE = /`([^`]+)`|\[\[([^\]\n]+)\]\]|!\[([^\]]*)\]\(([^)\s]+)\)|\[([^\]]+)\]\(([^)\s]+)\)|\*\*([^*]+)\*\*|【【([^】\n]+)】】|(?<!\*)\*(?![\s*])([^*\n]*?[^\s*])\*(?!\*)/y;
const mathCache = new Map<string, string | undefined>();
let katex: typeof import("katex").default | undefined;

export async function loadMathRenderer(): Promise<void> {
  if (!katex) katex = (await import("katex")).default;
}


/** Native MathML needs no remote fonts, inline styles or relaxed CSP. */
export function renderMath(tex: string, display: boolean, source = tex): string | undefined {
  if (tex.length > 4096) return;
  let depth = 0;
  for (const char of tex) { if (char === "{" && ++depth > 64) return; if (char === "}") depth--; }
  if (!katex) return `<lumio-math data-tex="${escapeHtml(tex)}"${display ? " data-display" : ""}>${escapeHtml(source)}</lumio-math>`;
  const key = `${display ? "block" : "inline"}:${tex}`;
  if (mathCache.has(key)) return mathCache.get(key);
  let result: string | undefined;
  try {
    result = katex.renderToString(tex, { displayMode: display, output: "mathml", trust: false,
      strict: "ignore", throwOnError: true, maxSize: 20, maxExpand: 1000, macros: {} });
  } catch { /* Preserve the source for unsupported or incomplete formulas. */ }
  if (mathCache.size >= 128) mathCache.delete(mathCache.keys().next().value!);
  mathCache.set(key, result);
  return result;
}

export function renderRichBlock(block: RichBlock, source: string, imageOrigins?: ReadonlySet<string>): string {
  if (block.kind === "math") {
    const math = renderMath(block.tex, true, source.slice(block.from, block.to));
    return math ? `<div class="math-display">${math}</div>` : `<pre class="math-source">${escapeHtml(source.slice(block.from, block.to))}</pre>`;
  }
  const cell = (value: string, index: number, tag: "th" | "td") => `<${tag}${tag === "th" ? ' scope="col"' : ""}${block.align[index] ? ` class="align-${block.align[index]}"` : ""}>${renderInline(value, imageOrigins)}</${tag}>`;
  return `<div class="markdown-table" tabindex="0" role="region" aria-label="${escapeHtml(t("Table"))}"><table><thead><tr>${block.header.map((value, index) => cell(value, index, "th")).join("")}</tr></thead><tbody>${block.rows.map(row => `<tr>${row.map((value, index) => cell(value, index, "td")).join("")}</tr>`).join("")}</tbody></table></div>`;
}

// Keep the original portable pair of Markdown code spans intact in the source.
export const fileCitationPattern = /`([^`\n]{1,576})` · `(file:act_[A-Za-z0-9:]{1,180})`/g;
const citationAt = new RegExp(fileCitationPattern.source, "y");

export function renderInline(text: string, imageOrigins?: ReadonlySet<string>): string {
  let out = "";
  for (let i = 0; i < text.length;) {
    const math = mathAt(text, i);
    if (math) {
      const html = renderMath(math.tex, math.display, text.slice(i, math.to));
      out += html ? `<span class="${math.display ? "math-display" : "math-inline"}">${html}</span>` : escapeHtml(text.slice(i, math.to));
      i = math.to; continue;
    }
    if (text[i] === "\\" && /[\\`*{}[\]()#+\-.!_$|>【】]/.test(text[i + 1] ?? "")) { out += escapeHtml(text[i + 1]!); i += 2; continue; }
    const image = text.startsWith("![", i) ? markdownImageAt(text, i) : undefined;
    if (image) {
      const stored = idOfLumioLink(image.url);
      if (stored?.startsWith("art_")) {
        out += `<button type="button" class="device-file-link" data-library-file="${escapeHtml(stored)}"><img class="note-image" data-library-image="${escapeHtml(stored)}" alt="${escapeHtml(image.alt || t("Untitled"))}" decoding="async"></button>`;
        i = image.to;
        continue;
      }
      const src = previewImageUrl(image.url, imageOrigins);
      out += src
        ? '<img class="note-image" src="' + escapeHtml(src) + '" alt="' + escapeHtml(image.alt) + '" loading="lazy" decoding="async" referrerpolicy="no-referrer">'
        : '<span class="img-placeholder">[' + escapeHtml(t("Image: {0}", image.alt || t("Untitled"))) + ']</span>';
      i = image.to;
      continue;
    }
    if (text[i] === "`") {
      citationAt.lastIndex = i;
      const pair = citationAt.exec(text);
      if (pair && FileCitation.safeParse(pair[2]).success) {
        out += `<button type="button" class="device-file-link" data-device-file="${escapeHtml(pair[2]!)}" title="${escapeHtml(t("Preview cited file"))}">${escapeHtml(pair[1]!)}</button>`;
        i = citationAt.lastIndex;
        continue;
      }
    }
    INLINE.lastIndex = i;
    const m = INLINE.exec(text);
    if (!m) { out += escapeHtml(text[i++]!); continue; }
    i += m[0].length;
    if (m[1] !== undefined) out += `<code>${escapeHtml(m[1])}</code>`;
    else if (m[2] !== undefined || m[8] !== undefined) {
      const { target, label } = parseWikilink((m[2] ?? m[8])!);
      out += target ? `<a href="#" class="note-link" data-note="${escapeHtml(target)}">${escapeHtml(label)}</a>` : escapeHtml(m[0]);
    } else if (m[4] !== undefined) out += `<span class="img-placeholder">[${escapeHtml(t("Image: {0}", m[3] || t("Untitled")))}]</span>`;
    else if (m[6] !== undefined) {
      const resource = idOfLumioLink(m[6].trim());
      const external = resource ? undefined : safeExternalUrl(m[6]); const file = external || resource ? undefined : markdownFileTarget(m[6]);
      if (resource?.startsWith("art_")) out += `<button type="button" class="device-file-link" data-library-file="${escapeHtml(resource)}">${escapeHtml(m[5]!)}</button>`;
      else if (resource) out += `<a href="#" class="resource-link" data-resource="${escapeHtml(resource)}">${escapeHtml(m[5]!)}</a>`;
      else if (external) out += `<a href="${escapeHtml(external)}" target="_blank" rel="noopener noreferrer nofollow">${escapeHtml(m[5]!)}</a>`;
      else if (file?.local) out += `${escapeHtml(m[5]!)} (${escapeHtml(t("Local file"))} <code>${escapeHtml(file.path)}</code>)`;
      else if (file) out += `<a href="#" class="note-link" data-note="${escapeHtml(file.path)}" data-relative>${escapeHtml(m[5]!)}</a>`;
      else out += escapeHtml(m[5]!);
    } else if (m[9] !== undefined) out += `<em>${renderInline(m[9], imageOrigins)}</em>`;
    else out += `<strong>${renderInline(m[7]!, imageOrigins)}</strong>`;
  }
  return out;
}

const LIST_ITEM = /^[ \t]*([-*+]|\d{1,9}[.)])[ \t]+/m;
type MarkdownNode = ReturnType<typeof parser.parse>["topNode"];

// Use the editor's CommonMark tree for list boundaries, indentation and continuation
// lines. Keep the same safe inline renderer (including Lumio links) at every depth.
function renderList(node: MarkdownNode, source: string, inline: (s: string) => string, depth = 0): string {
  if (depth >= 32) return escapeHtml(source.slice(node.from, node.to));
  const tag = node.name === "OrderedList" ? "ol" : "ul";
  const start = tag === "ol" ? Number.parseInt(source.slice(node.from, node.from + 9), 10) : 1;
  const items = node.getChildren("ListItem").map(item => {
    const body: string[] = [];
    for (let part = item.firstChild; part; part = part.nextSibling) {
      if (part.name === "ListMark") continue;
      if (part.name === "OrderedList" || part.name === "BulletList") {
        body.push(renderList(part, source, inline, depth + 1));
        continue;
      }
      const text = source.slice(part.from, part.to);
      if (part.name === "FencedCode" || part.name === "CodeBlock") {
        const code = part.getChildren("CodeText").map(t => source.slice(t.from, t.to)).join("\n");
        body.push("<pre><code>" + escapeHtml(code || text) + "</code></pre>");
      } else {
        const html = text.trimEnd().split("\n").map(line => inline(line.trimStart())).join("<br>");
        body.push(body.length ? "<p>" + html + "</p>" : html);
      }
    }
    return "<li>" + body.join("") + "</li>";
  });
  const attr = Number.isInteger(start) && start !== 1 ? ' start="' + start + '"' : "";
  return "<" + tag + attr + ">" + items.join("") + "</" + tag + ">";
}

function listBlocks(source: string) {
  const lists = new Map<number, MarkdownNode>();
  if (LIST_ITEM.test(source)) {
    const root = parser.parse(source).topNode;
    for (let node = root.firstChild; node; node = node.nextSibling)
      if (node.name === "OrderedList" || node.name === "BulletList") lists.set(node.from, node);
  }
  return lists;
}

export function renderMarkdown(source: string, imageOrigins?: ReadonlySet<string>): string {
  const inline = (text: string) => renderInline(text, imageOrigins);
  source = source.replace(/\r\n?/g, "\n");
  const lists = listBlocks(source);
  const lines = source.split("\n"), blocks = new Map(richBlocks(source).map(block => [block.from, block]));
  const offsets: number[] = []; let offset = 0;
  for (const line of lines) { offsets.push(offset); offset += line.length + 1; }
  const out: string[] = []; let paragraph: string[] = [];
  const flush = () => { if (paragraph.length) out.push(`<p>${paragraph.map(inline).join("<br>")}</p>`); paragraph = []; };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const block = blocks.get(offsets[i]!);
    if (block) {
      flush(); out.push(renderRichBlock(block, source, imageOrigins));
      while (i + 1 < lines.length && offsets[i + 1]! < block.to) i++;
      continue;
    }
    const fence = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (fence) {
      flush(); const code: string[] = [];
      const close = new RegExp(`^ {0,3}${fence[1]![0]}{${fence[1]!.length},}\\s*$`);
      while (++i < lines.length && !close.test(lines[i]!)) code.push(lines[i]!);
      out.push(`<pre><code>${escapeHtml(code.join("\n"))}</code></pre>`); continue;
    }
    // Indented code only starts after a blank line: an indented line can also continue a paragraph or a list item.
    if (/^(?: {4}|\t)/.test(line) && !paragraph.length && (i === 0 || !lines[i - 1]!.trim()) && !LIST_ITEM.test(line)) {
      flush(); const code: string[] = [];
      while (i < lines.length && /^(?: {4}|\t)/.test(lines[i]!)) code.push(lines[i++]!.replace(/^(?: {4}|\t)/, ""));
      i--; out.push(`<pre><code>${escapeHtml(code.join("\n"))}</code></pre>`); continue;
    }
    if (/^ {0,3}(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$/.test(line)) {
      flush(); out.push("<hr>"); continue;
    }
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) { flush(); const level = Math.min(heading[1]!.length + 1, 6); out.push(`<h${level}>${inline(heading[2]!)}</h${level}>`); continue; }
    const list = lists.get(offsets[i]! + line.length - line.trimStart().length);
    if (list) {
      flush();
      out.push(renderList(list, source, inline));
      while (i + 1 < lines.length && offsets[i + 1]! < list.to) i++;
      continue;
    }
    // The desk also accepts a stand-alone indented bullet as a pasted fragment.
    const fragment = LIST_ITEM.exec(line);
    if (fragment && /^([ \t]{4}|\t)/.test(line)) {
      flush();
      const tag = /\d/.test(fragment[1]!) ? "ol" : "ul";
      out.push("<" + tag + "><li>" + inline(line.slice(fragment[0].length)) + "</li></" + tag + ">");
      continue;
    }
    if (line.startsWith(">")) { flush(); out.push(`<blockquote>${inline(line.replace(/^>\s?/, ""))}</blockquote>`); continue; }
    if (!line.trim()) { flush(); continue; }
    paragraph.push(line);
  }
  flush();
  return out.join("\n");
}
