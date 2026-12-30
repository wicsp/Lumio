import { EditorState, RangeSetBuilder, StateField, type Extension } from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView, ViewPlugin, type ViewUpdate, WidgetType, keymap } from "@codemirror/view";
import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import { autocompletion, type CompletionContext, type CompletionResult } from "@codemirror/autocomplete";
import { markdown } from "@codemirror/lang-markdown";
import { GFM } from "@lezer/markdown";
import katex from "katex";

declare global {
  interface Window {
    webkit?: {
      messageHandlers?: {
        lumio?: { postMessage(payload: unknown): void };
      };
    };
    lumioEditor?: {
      load(payload: { id: string; text: string; editable: boolean; scrollY: number }): void;
      setScroll(y: number): void;
      getValue(): string;
      resolveWikiSearch(reqId: number, titles: string[]): void;
    };
  }
}

function post(payload: Record<string, unknown>) {
  window.webkit?.messageHandlers?.lumio?.postMessage(payload);
}

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function renderInlineCellHtml(text: string): string {
  let out = escapeHtml(text);
  // Render inline $...$ inside table cells with KaTeX
  out = out.replace(/(?<!\$|\\)\$([^\$\n]+?)\$(?!\$)/g, (_, tex: string) => {
    try {
      return katex.renderToString(tex.trim(), { displayMode: false, throwOnError: false, trust: false });
    } catch {
      return tex;
    }
  });
  out = out.replace(/`([^`\n]+)`/g, "<code>$1</code>");
  out = out.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>");
  out = out.replace(/(?<!\*)\*([^*\n]+)\*(?!\*)/g, "<em>$1</em>");
  return out;
}

// MARK: - Widgets (KaTeX Math, Real HTML Table, Bullet, Checkbox, Link)

class MathWidget extends WidgetType {
  constructor(
    readonly latex: string,
    readonly display: boolean,
    readonly from: number,
  ) {
    super();
  }
  eq(other: MathWidget) {
    return other.latex === this.latex && other.display === this.display;
  }
  toDOM(view: EditorView) {
    const el = document.createElement(this.display ? "div" : "span");
    el.className = this.display ? "cm-math-block" : "cm-math-inline";
    try {
      el.innerHTML = katex.renderToString(this.latex, {
        displayMode: this.display,
        throwOnError: false,
        trust: false,
      });
    } catch {
      el.textContent = this.latex;
    }
    el.addEventListener("mousedown", (e) => {
      e.preventDefault();
      view.dispatch({ selection: { anchor: Math.min(this.from + (this.display ? 2 : 1), view.state.doc.length) } });
      view.focus();
    });
    return el;
  }
  ignoreEvent() {
    return true;
  }
}

class TableWidget extends WidgetType {
  constructor(
    readonly raw: string,
    readonly from: number,
  ) {
    super();
  }
  eq(other: TableWidget) {
    return other.raw === this.raw;
  }
  toDOM(view: EditorView) {
    const wrap = document.createElement("div");
    wrap.className = "cm-table-wrap";
    const lines = this.raw
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0);
    const splitRow = (line: string) => {
      let s = line;
      if (s.startsWith("|")) s = s.slice(1);
      if (s.endsWith("|")) s = s.slice(0, -1);
      return s.split("|").map((c) => c.trim());
    };
    const headers = splitRow(lines[0] ?? "");
    const bodyRows = lines.slice(2).map(splitRow);
    const table = document.createElement("table");
    const thead = document.createElement("thead");
    const hr = document.createElement("tr");
    for (const h of headers) {
      const th = document.createElement("th");
      th.innerHTML = renderInlineCellHtml(h);
      hr.appendChild(th);
    }
    thead.appendChild(hr);
    table.appendChild(thead);

    const tbody = document.createElement("tbody");
    for (const cells of bodyRows) {
      const tr = document.createElement("tr");
      for (let i = 0; i < headers.length; i++) {
        const td = document.createElement("td");
        td.innerHTML = renderInlineCellHtml(cells[i] ?? "");
        tr.appendChild(td);
      }
      tbody.appendChild(tr);
    }
    table.appendChild(tbody);
    wrap.appendChild(table);

    wrap.addEventListener("dblclick", (e) => {
      e.preventDefault();
      view.dispatch({ selection: { anchor: Math.min(this.from + 1, view.state.doc.length) } });
      view.focus();
    });
    return wrap;
  }
  ignoreEvent() {
    return true;
  }
}

class BulletWidget extends WidgetType {
  eq() {
    return true;
  }
  toDOM() {
    const span = document.createElement("span");
    span.className = "cm-list-bullet";
    span.textContent = "• ";
    return span;
  }
}

class CheckboxWidget extends WidgetType {
  constructor(
    readonly checked: boolean,
    readonly pos: number,
  ) {
    super();
  }
  eq(other: CheckboxWidget) {
    return other.checked === this.checked && other.pos === this.pos;
  }
  toDOM(view: EditorView) {
    const input = document.createElement("input");
    input.type = "checkbox";
    input.checked = this.checked;
    input.className = "cm-task-checkbox";
    input.addEventListener("mousedown", (e) => {
      e.preventDefault();
      const next = this.checked ? "[ ]" : "[x]";
      view.dispatch({ changes: { from: this.pos, to: this.pos + 3, insert: next } });
    });
    return input;
  }
  ignoreEvent() {
    return true;
  }
}

class LinkWidget extends WidgetType {
  constructor(
    readonly label: string,
    readonly target: string,
  ) {
    super();
  }
  eq(other: LinkWidget) {
    return other.label === this.label && other.target === this.target;
  }
  toDOM() {
    const a = document.createElement("a");
    a.className = "cm-live-link";
    a.textContent = this.label;
    a.href = "#";
    a.dataset.target = this.target;
    a.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      post({ type: "openLink", target: this.target });
    });
    a.addEventListener("mouseenter", () => {
      const r = a.getBoundingClientRect();
      post({ type: "hoverLink", target: this.target, x: r.left, y: r.bottom, w: r.width, h: r.height });
    });
    a.addEventListener("mouseleave", () => {
      post({ type: "hoverEnd" });
    });
    return a;
  }
  ignoreEvent() {
    return true;
  }
}

// MARK: - Block Decorations StateField (Tables + Block $$...$$ Math)

const TABLE_RE = /^\|.+\|[ \t]*\n\|[\s:\-\|]+\|[ \t]*(?:\n\|.+\|[ \t]*)*/gm;
const BLOCK_MATH_RE = /\$\$([\s\S]+?)\$\$/g;

function selectionTouches(state: EditorState, from: number, to: number): boolean {
  for (const r of state.selection.ranges) {
    if (r.empty) {
      if (r.from >= from && r.from <= to) return true;
    } else if (r.from <= to && r.to >= from) {
      return true;
    }
  }
  return false;
}

function selectionStrictlyInside(state: EditorState, from: number, to: number): boolean {
  for (const r of state.selection.ranges) {
    if (r.empty) {
      if (r.from > from && r.from < to) return true;
    } else if (r.from < to && r.to > from) {
      return true;
    }
  }
  return false;
}

function buildBlockDecorations(state: EditorState): DecorationSet {
  const doc = state.doc.toString();
  const items: Array<{ from: number; to: number; deco: Decoration }> = [];

  TABLE_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = TABLE_RE.exec(doc)) !== null) {
    const from = m.index;
    const to = from + m[0].length;
    if (!selectionTouches(state, from, to)) {
      items.push({
        from,
        to,
        deco: Decoration.replace({ widget: new TableWidget(m[0], from), block: true }),
      });
    }
  }

  BLOCK_MATH_RE.lastIndex = 0;
  while ((m = BLOCK_MATH_RE.exec(doc)) !== null) {
    const from = m.index;
    const to = from + m[0].length;
    if (items.some((it) => from < it.to && to > it.from)) continue;
    if (!selectionTouches(state, from, to)) {
      const tex = (m[1] ?? "").trim();
      if (tex.length > 0) {
        items.push({
          from,
          to,
          deco: Decoration.replace({ widget: new MathWidget(tex, true, from), block: true }),
        });
      }
    }
  }

  items.sort((a, b) => a.from - b.from);
  const builder = new RangeSetBuilder<Decoration>();
  for (const it of items) builder.add(it.from, it.to, it.deco);
  return builder.finish();
}

const blockDecorationsField = StateField.define<DecorationSet>({
  create(state) {
    return buildBlockDecorations(state);
  },
  update(decos, tr) {
    if (tr.docChanged || tr.selection) {
      return buildBlockDecorations(tr.state);
    }
    return decos;
  },
  provide: (f) => EditorView.decorations.from(f),
});

// MARK: - Inline & Line Live Preview Plugin (Headings, Bold, Italic, Code, Lists, Links, Inline Math)

const HEADING_RE = /^(#{1,4})(\s+)(.*)$/;
const QUOTE_RE = /^(>\s?)(.*)$/;
const LIST_RE = /^([ \t]*)([-*+])\s+(.*)$/;
const TASK_RE = /^([ \t]*[-*+]\s+)(\[[ xX]\])\s+(.*)$/;
const FENCE_RE = /^```/;
const HR_RE = /^(?:---|\*\*\*|___)\s*$/;

const INLINE_BOLD_RE = /(\*\*)([^\*\n]+?)(\*\*)/g;
const INLINE_ITALIC_RE = /(?<!\*)(\*)([^\*\n]+?)(\*)(?!\*)/g;
const INLINE_CODE_RE = /`([^`\n]+?)`/g;
const INLINE_MATH_RE = /(?<!\$|\\)\$([^\$\n]+?)\$(?!\$)/g;
const WIKI_RE = /(?:\[\[|【【)([^\]\n】]{1,1024})(?:\]\]|】】)/g;
const MD_LINK_RE = /(?<!!)\[([^\]\n]+)\]\(([^\)\n]+)\)/g;

function buildInlineDecorations(view: EditorView): DecorationSet {
  const { state } = view;
  const builder: Array<{ from: number; to: number; deco: Decoration }> = [];
  const doc = state.doc;

  // Track fenced code blocks across the document
  let inFence = false;
  const fencedLines = new Set<number>();
  for (let n = 1; n <= doc.lines; n++) {
    const text = doc.line(n).text;
    if (FENCE_RE.test(text)) {
      fencedLines.add(n);
      inFence = !inFence;
    } else if (inFence) {
      fencedLines.add(n);
    }
  }

  for (const { from: vFrom, to: vTo } of view.visibleRanges) {
    let pos = vFrom;
    while (pos <= vTo) {
      const line = doc.lineAt(pos);
      const text = line.text;
      const lineActive = selectionTouches(state, line.from, line.to);

      if (fencedLines.has(line.number)) {
        builder.push({ from: line.from, to: line.from, deco: Decoration.line({ class: "cm-code-line" }) });
        if (FENCE_RE.test(text) && !lineActive) {
          builder.push({ from: line.from, to: line.to, deco: Decoration.mark({ class: "cm-fence-dim" }) });
        }
        pos = line.to + 1;
        continue;
      }

      if (HR_RE.test(text) && !lineActive) {
        builder.push({ from: line.from, to: line.from, deco: Decoration.line({ class: "cm-hr-line" }) });
      }

      // Headings
      const hm = HEADING_RE.exec(text);
      if (hm) {
        const level = hm[1]!.length;
        builder.push({ from: line.from, to: line.from, deco: Decoration.line({ class: `cm-h${level}` }) });
        const prefixLen = hm[1]!.length + hm[2]!.length;
        if (!lineActive) {
          builder.push({ from: line.from, to: line.from + prefixLen, deco: Decoration.replace({}) });
        } else {
          builder.push({ from: line.from, to: line.from + prefixLen, deco: Decoration.mark({ class: "cm-syntax-dim" }) });
        }
      }

      // Blockquotes
      const qm = QUOTE_RE.exec(text);
      if (qm) {
        builder.push({ from: line.from, to: line.from, deco: Decoration.line({ class: "cm-quote-line" }) });
        if (!lineActive) {
          builder.push({ from: line.from, to: line.from + qm[1]!.length, deco: Decoration.replace({}) });
        } else {
          builder.push({ from: line.from, to: line.from + qm[1]!.length, deco: Decoration.mark({ class: "cm-syntax-dim" }) });
        }
      }

      // Task lists & unordered lists
      const tm = TASK_RE.exec(text);
      if (tm) {
        const boxFrom = line.from + tm[1]!.length;
        const checked = tm[2]!.toLowerCase() === "[x]";
        if (!selectionStrictlyInside(state, line.from, boxFrom + 3)) {
          builder.push({ from: line.from, to: boxFrom, deco: Decoration.replace({}) });
          builder.push({
            from: boxFrom,
            to: boxFrom + 3,
            deco: Decoration.replace({ widget: new CheckboxWidget(checked, boxFrom) }),
          });
        }
      } else {
        const lm = LIST_RE.exec(text);
        if (lm) {
          const bulletFrom = line.from + lm[1]!.length;
          if (!selectionStrictlyInside(state, bulletFrom, bulletFrom + 2)) {
            builder.push({
              from: bulletFrom,
              to: bulletFrom + 2,
              deco: Decoration.replace({ widget: new BulletWidget() }),
            });
          }
        }
      }

      // Skip inline decorations on Markdown table lines (handled by block field)
      if (/^\|.+\|$/.test(text.trim())) {
        pos = line.to + 1;
        continue;
      }

      const covered: Array<[number, number]> = [];
      const overlapsCovered = (a: number, b: number) => covered.some(([s, e]) => a < e && b > s);

      // Inline Code (`code`)
      INLINE_CODE_RE.lastIndex = 0;
      let im: RegExpExecArray | null;
      while ((im = INLINE_CODE_RE.exec(text)) !== null) {
        const a = line.from + im.index;
        const b = a + im[0].length;
        covered.push([a, b]);
        const inside = selectionStrictlyInside(state, a, b);
        builder.push({ from: a + 1, to: b - 1, deco: Decoration.mark({ class: "cm-inline-code" }) });
        if (!inside) {
          builder.push({ from: a, to: a + 1, deco: Decoration.replace({}) });
          builder.push({ from: b - 1, to: b, deco: Decoration.replace({}) });
        } else {
          builder.push({ from: a, to: a + 1, deco: Decoration.mark({ class: "cm-syntax-dim" }) });
          builder.push({ from: b - 1, to: b, deco: Decoration.mark({ class: "cm-syntax-dim" }) });
        }
      }

      // Inline Math ($...$)
      INLINE_MATH_RE.lastIndex = 0;
      while ((im = INLINE_MATH_RE.exec(text)) !== null) {
        const a = line.from + im.index;
        const b = a + im[0].length;
        if (overlapsCovered(a, b)) continue;
        covered.push([a, b]);
        if (!selectionStrictlyInside(state, a, b)) {
          const tex = (im[1] ?? "").trim();
          if (tex.length > 0) {
            builder.push({
              from: a,
              to: b,
              deco: Decoration.replace({ widget: new MathWidget(tex, false, a) }),
            });
          }
        }
      }

      // Wiki Links ([[target]] or [[target|alias]]) — ONLY expands when cursor is strictly INSIDE!
      WIKI_RE.lastIndex = 0;
      while ((im = WIKI_RE.exec(text)) !== null) {
        const a = line.from + im.index;
        const b = a + im[0].length;
        if (overlapsCovered(a, b)) continue;
        covered.push([a, b]);
        const inner = im[1] ?? "";
        const [rawTarget, rawAlias] = inner.split("|");
        const target = (rawTarget ?? "").split("#")[0]!.trim();
        const label = (rawAlias ?? rawTarget ?? "").trim();
        if (!target) continue;
        if (!selectionStrictlyInside(state, a, b)) {
          builder.push({
            from: a,
            to: b,
            deco: Decoration.replace({ widget: new LinkWidget(label, target) }),
          });
        } else {
          builder.push({ from: a, to: b, deco: Decoration.mark({ class: "cm-link-editing" }) });
        }
      }

      // Markdown Links ([label](url)) — ONLY expands when cursor is strictly INSIDE!
      MD_LINK_RE.lastIndex = 0;
      while ((im = MD_LINK_RE.exec(text)) !== null) {
        const a = line.from + im.index;
        const b = a + im[0].length;
        if (overlapsCovered(a, b)) continue;
        covered.push([a, b]);
        const label = im[1] ?? "";
        const target = (im[2] ?? "").trim();
        if (!target) continue;
        if (!selectionStrictlyInside(state, a, b)) {
          builder.push({
            from: a,
            to: b,
            deco: Decoration.replace({ widget: new LinkWidget(label, target) }),
          });
        } else {
          builder.push({ from: a, to: b, deco: Decoration.mark({ class: "cm-link-editing" }) });
        }
      }

      // Bold (**text**)
      INLINE_BOLD_RE.lastIndex = 0;
      while ((im = INLINE_BOLD_RE.exec(text)) !== null) {
        const a = line.from + im.index;
        const b = a + im[0].length;
        if (overlapsCovered(a, b)) continue;
        const inside = selectionStrictlyInside(state, a, b);
        builder.push({ from: a + 2, to: b - 2, deco: Decoration.mark({ class: "cm-strong" }) });
        if (!inside) {
          builder.push({ from: a, to: a + 2, deco: Decoration.replace({}) });
          builder.push({ from: b - 2, to: b, deco: Decoration.replace({}) });
        } else {
          builder.push({ from: a, to: a + 2, deco: Decoration.mark({ class: "cm-syntax-dim" }) });
          builder.push({ from: b - 2, to: b, deco: Decoration.mark({ class: "cm-syntax-dim" }) });
        }
      }

      // Italic (*text*)
      INLINE_ITALIC_RE.lastIndex = 0;
      while ((im = INLINE_ITALIC_RE.exec(text)) !== null) {
        const a = line.from + im.index;
        const b = a + im[0].length;
        if (overlapsCovered(a, b)) continue;
        const inside = selectionStrictlyInside(state, a, b);
        builder.push({ from: a + 1, to: b - 1, deco: Decoration.mark({ class: "cm-em" }) });
        if (!inside) {
          builder.push({ from: a, to: a + 1, deco: Decoration.replace({}) });
          builder.push({ from: b - 1, to: b, deco: Decoration.replace({}) });
        } else {
          builder.push({ from: a, to: a + 1, deco: Decoration.mark({ class: "cm-syntax-dim" }) });
          builder.push({ from: b - 1, to: b, deco: Decoration.mark({ class: "cm-syntax-dim" }) });
        }
      }

      pos = line.to + 1;
    }
  }

  builder.sort((a, b) => a.from - b.from || a.to - b.to);
  const set = new RangeSetBuilder<Decoration>();
  let lastReplaceTo = -1;
  for (const item of builder) {
    // Guard against overlapping replace decorations
    if (item.deco.spec.widget || item.deco.spec.inclusive === false || item.from !== item.to) {
      if (item.from < lastReplaceTo && item.from !== item.to) continue;
    }
    set.add(item.from, item.to, item.deco);
    if (item.deco.spec.widget && item.from < item.to) {
      lastReplaceTo = Math.max(lastReplaceTo, item.to);
    }
  }
  return set.finish();
}

const livePreviewPlugin = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = buildInlineDecorations(view);
    }
    update(update: ViewUpdate) {
      if (update.docChanged || update.selectionSet || update.viewportChanged) {
        this.decorations = buildInlineDecorations(update.view);
      }
    }
  },
  { decorations: (v) => v.decorations },
);

// MARK: - Live [[ Wikilink Autocomplete (Swift Bridge) + Selection "Ask Lumio" Floating Pill

let wikiReqSeq = 0;
const wikiWaiters = new Map<number, (titles: string[]) => void>();

function wikiCompletionSource(context: CompletionContext): Promise<CompletionResult | null> | null {
  const match = context.matchBefore(/\[\[[^\]\n]{0,40}/);
  if (!match) return null;
  const query = match.text.slice(2);
  const reqId = ++wikiReqSeq;
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      wikiWaiters.delete(reqId);
      resolve(null);
    }, 2000);
    wikiWaiters.set(reqId, (titles) => {
      clearTimeout(timer);
      if (titles.length === 0) {
        resolve(null);
        return;
      }
      resolve({
        from: match.from + 2,
        options: titles.map((t) => ({
          label: t,
          apply: `${t}]]`,
          type: "text",
        })),
      });
    });
    post({ type: "wikiSearch", reqId, query });
  });
}

let askPill: HTMLButtonElement | null = null;
function ensureAskPill(): HTMLButtonElement {
  if (askPill) return askPill;
  const btn = document.createElement("button");
  btn.id = "ask-lumio-pill";
  btn.textContent = "✦ 问 Lumio";
  btn.addEventListener("mousedown", (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (!currentView) return;
    const sel = currentView.state.selection.main;
    const quote = currentView.state.sliceDoc(sel.from, sel.to).trim();
    if (quote.length > 0) {
      post({ type: "askLumio", id: currentID, quote });
    }
    btn.classList.remove("visible");
  });
  document.body.appendChild(btn);
  askPill = btn;
  return btn;
}

function updateAskPill(view: EditorView) {
  const pill = ensureAskPill();
  const sel = view.state.selection.main;
  if (sel.empty || sel.to - sel.from < 3) {
    pill.classList.remove("visible");
    return;
  }
  const coords = view.coordsAtPos(sel.to);
  if (!coords) {
    pill.classList.remove("visible");
    return;
  }
  const left = Math.max(12, Math.min(window.innerWidth - 110, coords.left));
  const top = Math.max(8, coords.top - 34);
  pill.style.left = `${left}px`;
  pill.style.top = `${top}px`;
  pill.classList.add("visible");
}

// MARK: - Mount & Swift Bridge

let currentView: EditorView | null = null;
let currentID = "";
let suppressEmit = false;
let scrollTimer: ReturnType<typeof setTimeout> | null = null;

function mount(payload: { id: string; text: string; editable: boolean; scrollY: number }) {
  const root = document.getElementById("editor");
  if (!root) return;
  currentID = payload.id;
  if (currentView) {
    currentView.destroy();
    currentView = null;
  }

  const extensions: Extension[] = [
    history(),
    keymap.of([...defaultKeymap, ...historyKeymap]),
    markdown({ extensions: [GFM] }),
    autocompletion({ override: [wikiCompletionSource], icons: false }),
    EditorView.lineWrapping,
    EditorState.readOnly.of(!payload.editable),
    EditorView.editable.of(payload.editable),
    blockDecorationsField,
    livePreviewPlugin,
    EditorView.updateListener.of((update) => {
      if (update.docChanged && !suppressEmit) {
        post({ type: "edit", id: currentID, body: update.state.doc.toString() });
      }
      if (update.selectionSet || update.docChanged) {
        updateAskPill(update.view);
      }
    }),
  ];

  suppressEmit = true;
  currentView = new EditorView({
    state: EditorState.create({ doc: payload.text, extensions }),
    parent: root,
  });
  suppressEmit = false;

  const scroller = currentView.scrollDOM;
  if (payload.scrollY > 0) {
    requestAnimationFrame(() => {
      scroller.scrollTop = payload.scrollY;
    });
  }
  scroller.addEventListener(
    "scroll",
    () => {
      ensureAskPill().classList.remove("visible");
      if (scrollTimer) clearTimeout(scrollTimer);
      scrollTimer = setTimeout(() => {
        post({ type: "scroll", id: currentID, y: scroller.scrollTop });
      }, 120);
    },
    { passive: true },
  );
}

window.lumioEditor = {
  load: mount,
  setScroll(y: number) {
    if (currentView) currentView.scrollDOM.scrollTop = y;
  },
  getValue() {
    return currentView?.state.doc.toString() ?? "";
  },
  resolveWikiSearch(reqId: number, titles: string[]) {
    const fn = wikiWaiters.get(reqId);
    if (fn) {
      wikiWaiters.delete(reqId);
      fn(titles);
    }
  },
};

post({ type: "ready" });
