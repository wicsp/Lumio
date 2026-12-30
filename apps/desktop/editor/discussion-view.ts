import katex from "katex";

interface LinePayload {
  id: string;
  label: string;
  text: string;
  mine: boolean;
  deskID?: string | null;
  deskTitle?: string | null;
  badge?: string | null;
  isStreaming: boolean;
  isError: boolean;
}

interface StatePayload {
  lines: LinePayload[];
  hasOlder: boolean;
  loadingHistory: boolean;
}

declare global {
  interface Window {
    webkit?: {
      messageHandlers?: {
        lumio?: { postMessage(payload: unknown): void };
      };
    };
    lumioDiscussion?: {
      render(state: StatePayload): void;
      scrollToBottom(): void;
    };
  }
}

function post(payload: Record<string, unknown>) {
  window.webkit?.messageHandlers?.lumio?.postMessage(payload);
}

function esc(s: string): string {
  return s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function renderInline(raw: string): string {
  // Protect inline code and math first
  const tokens: string[] = [];
  const stash = (html: string) => {
    const idx = tokens.length;
    tokens.push(html);
    return `\uE000${idx}\uE000`;
  };

  let s = raw;
  // Inline code
  s = s.replace(/`([^`\n]+?)`/g, (_, code: string) => stash(`<code>${esc(code)}</code>`));
  // Inline math $...$
  s = s.replace(/(?<!\$|\\)\$([^\$\n]+?)\$(?!\$)/g, (_, tex: string) => {
    try {
      return stash(katex.renderToString(tex.trim(), { displayMode: false, throwOnError: false, trust: false }));
    } catch {
      return stash(`<code>${esc(tex)}</code>`);
    }
  });
  // Wiki links [[target|alias]]
  s = s.replace(/(?:\[\[|【【)([^\]\n】]{1,1024})(?:\]\]|】】)/g, (_, inner: string) => {
    const [rawT, rawA] = inner.split("|");
    const target = (rawT ?? "").split("#")[0]!.trim();
    const label = (rawA ?? rawT ?? "").trim();
    if (!target) return esc(inner);
    return stash(`<a class="md-link" href="#" data-target="${esc(target)}">${esc(label)}</a>`);
  });
  // Markdown links [label](url)
  s = s.replace(/\[([^\]\n]+)\]\(([^\)\n]+)\)/g, (_, label: string, url: string) => {
    const clean = url.trim();
    if (!/^(https?:\/\/|lumio:|[^:]+\.md$)/i.test(clean)) return esc(label);
    return stash(`<a class="md-link" href="#" data-target="${esc(clean)}">${esc(label)}</a>`);
  });

  s = esc(s);
  s = s.replace(/\*\*([^\*\n]+?)\*\*/g, "<strong>$1</strong>");
  s = s.replace(/(?<!\*)\*([^\*\n]+?)\*(?!\*)/g, "<em>$1</em>");
  s = s.replace(/~~([^~\n]+?)~~/g, "<del>$1</del>");
  s = s.replace(/\uE000(\d+)\uE000/g, (_, n: string) => tokens[Number(n)] ?? "");
  return s;
}

function renderMarkdown(source: string): string {
  const blocks: string[] = [];
  const lines = source.replace(/\r\n/g, "\n").split("\n");
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;

    // Fenced code block
    const fence = /^```([^\n]*)$/.exec(line.trim());
    if (fence) {
      const lang = (fence[1] ?? "").trim();
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !/^```/.test(lines[i]!.trim())) {
        codeLines.push(lines[i]!);
        i++;
      }
      i++; // skip closing ```
      const rawCode = codeLines.join("\n");
      const codeAttr = esc(rawCode);
      blocks.push(
        `<div class="code-card"><div class="code-head"><span>${esc(lang || "code")}</span><button class="copy-btn" data-code="${codeAttr}">复制</button></div><pre><code>${esc(rawCode)}</code></pre></div>`,
      );
      continue;
    }

    // Block math $$...$$
    if (line.trim().startsWith("$$")) {
      const mathLines: string[] = [];
      const trimmed = line.trim();
      if (trimmed.length > 4 && trimmed.endsWith("$$")) {
        mathLines.push(trimmed.slice(2, -2));
        i++;
      } else {
        mathLines.push(trimmed.slice(2));
        i++;
        while (i < lines.length) {
          const cur = lines[i]!;
          if (cur.trim().endsWith("$$")) {
            mathLines.push(cur.trim().slice(0, -2));
            i++;
            break;
          }
          mathLines.push(cur);
          i++;
        }
      }
      const tex = mathLines.join("\n").trim();
      try {
        blocks.push(`<div class="math-block">${katex.renderToString(tex, { displayMode: true, throwOnError: false, trust: false })}</div>`);
      } catch {
        blocks.push(`<pre><code>${esc(tex)}</code></pre>`);
      }
      continue;
    }

    // Table
    if (
      /^\|.+\|$/.test(line.trim()) &&
      i + 1 < lines.length &&
      /^\|[\s:\-\|]+\|$/.test(lines[i + 1]!.trim())
    ) {
      const splitRow = (r: string) => {
        let t = r.trim();
        if (t.startsWith("|")) t = t.slice(1);
        if (t.endsWith("|")) t = t.slice(0, -1);
        return t.split("|").map((c) => c.trim());
      };
      const headers = splitRow(line);
      i += 2;
      const bodyRows: string[][] = [];
      while (i < lines.length && /^\|.+\|$/.test(lines[i]!.trim())) {
        bodyRows.push(splitRow(lines[i]!));
        i++;
      }
      const headHtml = headers.map((h) => `<th>${renderInline(h)}</th>`).join("");
      const bodyHtml = bodyRows
        .map((r) => `<tr>${headers.map((_, idx) => `<td>${renderInline(r[idx] ?? "")}</td>`).join("")}</tr>`)
        .join("");
      blocks.push(`<div class="table-wrap"><table><thead><tr>${headHtml}</tr></thead><tbody>${bodyHtml}</tbody></table></div>`);
      continue;
    }

    // Heading
    const hm = /^(#{1,4})\s+(.+)$/.exec(line);
    if (hm) {
      const lvl = hm[1]!.length;
      blocks.push(`<h${lvl}>${renderInline(hm[2]!)}</h${lvl}>`);
      i++;
      continue;
    }

    // Blockquote
    if (/^>\s?/.test(line)) {
      const qLines: string[] = [];
      while (i < lines.length && /^>\s?/.test(lines[i]!)) {
        qLines.push(lines[i]!.replace(/^>\s?/, ""));
        i++;
      }
      blocks.push(`<blockquote>${qLines.map(renderInline).join("<br>")}</blockquote>`);
      continue;
    }

    // Unordered list
    if (/^[ \t]*[-*+]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^[ \t]*[-*+]\s+/.test(lines[i]!)) {
        items.push(`<li>${renderInline(lines[i]!.replace(/^[ \t]*[-*+]\s+/, ""))}</li>`);
        i++;
      }
      blocks.push(`<ul>${items.join("")}</ul>`);
      continue;
    }

    // Ordered list
    if (/^[ \t]*\d+\.\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^[ \t]*\d+\.\s+/.test(lines[i]!)) {
        items.push(`<li>${renderInline(lines[i]!.replace(/^[ \t]*\d+\.\s+/, ""))}</li>`);
        i++;
      }
      blocks.push(`<ol>${items.join("")}</ol>`);
      continue;
    }

    // Blank line
    if (line.trim() === "") {
      i++;
      continue;
    }

    // Paragraph
    const pLines: string[] = [];
    while (
      i < lines.length &&
      lines[i]!.trim() !== "" &&
      !/^(#{1,4}\s+|>\s?|```|\$\$|[ \t]*[-*+]\s+|[ \t]*\d+\.\s+|\|.+\|$)/.test(lines[i]!)
    ) {
      pLines.push(lines[i]!);
      i++;
    }
    blocks.push(`<p>${pLines.map(renderInline).join("<br>")}</p>`);
  }

  return blocks.join("");
}

// MARK: - Smart Auto-Follow Scroll & Incremental DOM Render

const stream = document.getElementById("stream")!;
const list = document.getElementById("list")!;
const jumpBtn = document.getElementById("jump")!;

let followBottom = true;
let lastLines: LinePayload[] = [];

function isNearBottom(): boolean {
  return stream.scrollHeight - stream.scrollTop - stream.clientHeight < 48;
}

function updateJumpButton() {
  jumpBtn.classList.toggle("visible", !followBottom && lastLines.length > 0);
}

stream.addEventListener(
  "scroll",
  () => {
    followBottom = isNearBottom();
    updateJumpButton();
  },
  { passive: true },
);

jumpBtn.addEventListener("click", () => {
  followBottom = true;
  stream.scrollTo({ top: stream.scrollHeight, behavior: "smooth" });
  updateJumpButton();
});

list.addEventListener("click", (e) => {
  const target = e.target as HTMLElement | null;
  if (!target) return;
  const link = target.closest("a.md-link") as HTMLAnchorElement | null;
  if (link?.dataset.target) {
    e.preventDefault();
    post({ type: "openLink", target: link.dataset.target });
    return;
  }
  const deskBtn = target.closest("button.desk-chip") as HTMLButtonElement | null;
  if (deskBtn?.dataset.desk) {
    post({ type: "visitDesk", id: deskBtn.dataset.desk });
    return;
  }
  const copyBtn = target.closest("button.copy-btn") as HTMLButtonElement | null;
  if (copyBtn && copyBtn.dataset.code !== undefined) {
    post({ type: "copy", text: copyBtn.dataset.code });
    copyBtn.textContent = "已复制 ✓";
    setTimeout(() => {
      copyBtn.textContent = "复制";
    }, 1500);
    return;
  }
  const olderBtn = target.closest("button.older-btn") as HTMLButtonElement | null;
  if (olderBtn) {
    followBottom = false;
    post({ type: "loadOlder" });
  }
});

function turnHtml(line: LinePayload): string {
  if (line.mine) {
    const deskChip =
      line.deskTitle && line.deskID
        ? `<button class="desk-chip" data-desk="${esc(line.deskID)}">${esc(line.deskTitle)}</button>`
        : "";
    const badge = line.badge
      ? `<span class="badge ${line.badge === "已接收" ? "ok" : "warn"}">${esc(line.badge)}</span>`
      : "";
    return `<div class="turn user" data-id="${esc(line.id)}"><div class="meta"><span class="who">你</span>${deskChip}<span class="spacer"></span>${badge}</div><div class="body">${renderMarkdown(line.text)}</div></div>`;
  }
  if (line.isError || line.badge === "已停止") {
    return `<div class="turn status ${line.isError ? "err" : ""}" data-id="${esc(line.id)}"><div class="status-title">${esc(line.badge ?? "提示")}</div><div class="status-text">${esc(line.text)}</div></div>`;
  }
  const pulse = line.isStreaming ? `<span class="pulse"></span>` : "";
  return `<div class="turn ai" data-id="${esc(line.id)}"><div class="meta"><span class="ai-mark">☀</span><span class="ai-name">Lumio</span>${pulse}</div><div class="body">${renderMarkdown(line.text)}</div></div>`;
}

window.lumioDiscussion = {
  render(state: StatePayload) {
    const wasFollowing = followBottom || lastLines.length === 0;
    const prevHeight = stream.scrollHeight;
    const prevTop = stream.scrollTop;
    const prepended =
      lastLines.length > 0 &&
      state.lines.length > lastLines.length &&
      state.lines[0]?.id !== lastLines[0]?.id &&
      state.lines.some((l) => l.id === lastLines[0]?.id);

    // Fast path: only the last streaming turn's text changed -> patch just that single DOM node!
    if (
      !prepended &&
      lastLines.length === state.lines.length &&
      lastLines.length > 0 &&
      lastLines.slice(0, -1).every((l, idx) => l.id === state.lines[idx]?.id && l.text === state.lines[idx]?.text)
    ) {
      const last = state.lines[state.lines.length - 1]!;
      const node = list.querySelector(`.turn[data-id="${CSS.escape(last.id)}"] .body`);
      if (node) {
        node.innerHTML = renderMarkdown(last.text);
        lastLines = state.lines;
        if (wasFollowing) {
          stream.scrollTop = stream.scrollHeight;
        }
        return;
      }
    }

    lastLines = state.lines;
    if (state.lines.length === 0) {
      list.innerHTML = `<div class="empty"><div class="empty-icon">☀</div><div class="empty-title">跨桌共享主讨论</div><div class="empty-sub">每次发言都会自动附带当前书桌与正在阅读的纸张上下文。</div></div>`;
      updateJumpButton();
      return;
    }

    const olderHtml = state.hasOlder
      ? `<div class="older-wrap"><button class="older-btn" ${state.loadingHistory ? "disabled" : ""}>${state.loadingHistory ? "加载中…" : "加载更早的消息"}</button></div>`
      : "";
    list.innerHTML = olderHtml + state.lines.map(turnHtml).join("");

    if (prepended) {
      stream.scrollTop = prevTop + (stream.scrollHeight - prevHeight);
    } else if (wasFollowing) {
      stream.scrollTop = stream.scrollHeight;
    }
    updateJumpButton();
  },
  scrollToBottom() {
    followBottom = true;
    stream.scrollTop = stream.scrollHeight;
    updateJumpButton();
  },
};

post({ type: "ready" });
