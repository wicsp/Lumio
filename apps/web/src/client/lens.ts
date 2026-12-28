import type { LensCommand, LensStatus } from "@lumio/schema";
import type { Client } from "./api.ts";
import { h, toast } from "./dom.ts";
import { t } from "./i18n.ts";
import { keyboardRing, lensPages, type LensAction, type LensInput } from "./lens-input.ts";
import { connections, type Connection } from "./lens-session.ts";

export function lensButton(client: Client, answer: string) {
  return h(
    "button",
    { type: "button", class: "lens-open", onclick: () => openLens(client, answer) },
    t("Send to glasses"),
  );
}

export function openLens(client: Client, answer: string, input: (panel: HTMLElement) => LensInput = keyboardRing) {
  let pages: string[][];
  try {
    pages = lensPages(answer);
  } catch {
    pages = [];
  }
  if (!pages.length) {
    toast(t("Cannot fit this answer on the lens."), "error");
    return;
  }
  const link: Connection = connections.get(client) ?? { seq: 0 };
  if (link.close) return;
  connections.set(client, link);
  let index = 0,
    active = false,
    busy = false,
    ended = false,
    error = "",
    checking = false;
  let generation = 0,
    stopPending = false;
  const dialog = h("dialog", { class: "lens-panel", "aria-label": t("Send to glasses") });
  const status = h("p", { role: "status" });
  const lastKey = h("small", { "aria-live": "polite" });
  const number = h("strong");
  const lines = h("div");
  const preview = h("div", { class: "lens-preview", tabindex: "0" }, number, lines);
  const button = (label: string, run: () => void) => h("button", { type: "button", onclick: run }, label);
  const invite = button(t("Get pairing code"), () => void command({ action: "invite" }));
  const code = h("code");
  const copy = button(t("Copy"), async () => {
    if (!link.code) return;
    try {
      await navigator.clipboard.writeText(link.code);
      copy.textContent = t("Copied");
    } catch {
      toast(t("Select the code to copy it."));
    }
  });
  const receiver = h("small");
  const pairing = h(
    "div",
    {},
    h("p", {}, t("Paste once in Lumio Lens within 2 minutes. Keep this code private.")),
    code,
    copy,
  );
  const stop = button(t("Disconnect"), () => {
    if (link.state) void command({ action: "stop", session: link.state.session });
  });
  const control = (label: string, action: LensAction) => button(label, () => dispatch(action));
  const prev = control(t("Previous page"), "previous"),
    next = control(t("Next page"), "next");
  const send = control(t("Confirm display"), "confirm"),
    clear = control(t("Clear lens"), "clear");
  const toggle = control(t("Start display"), "toggle");
  const close = button(t("Close"), () => dialog.close());
  function render() {
    const s = link.state;
    number.textContent = `Lumio    ${index + 1} / ${pages.length}`;
    lines.textContent = pages[index]!.join("\n");
    code.textContent = link.code ?? "";
    receiver.textContent = s?.paired ? t("Check receiver · {0}", s.session.slice(-6)) : "";
    pairing.hidden = !link.code;
    invite.hidden = !!s;
    invite.disabled = busy;
    stop.hidden = !s;
    stop.disabled = busy;
    prev.disabled = !index || busy;
    next.disabled = index + 1 === pages.length || busy;
    send.disabled = toggle.disabled = !s?.paired || busy;
    clear.disabled = !s?.paired || (busy && stopPending);
    toggle.textContent = active ? t("Stop display") : t("Start display");
    status.textContent = connectionLabel(s);
  }

  function connectionLabel(s?: LensStatus) {
    if (error) return error;
    if (busy) return t("Sending…");
    if (!s) return t("Preview only");
    if (!s.paired) return t("Waiting for receiver");
    if (!s.online) return t("Receiver offline. Reopen Lumio Lens.");
    if (s.applied !== s.seq) return t("Waiting for receiver acknowledgement");
    if (!s.showing) return t("Receiver ready · lens clear");
    return active ? t("Page applied by receiver") : t("Preview only · another page is on the receiver");
  }

  function accept(response: LensStatus) {
    link.state = response;
    link.seq = Math.max(link.seq, response.seq);
    if (response.code) {
      link.code = response.code;
      copy.textContent = t("Copy");
    }
    if (response.paired && link.code) {
      link.code = undefined;
      preview.focus();
    }
    if (!response.showing) active = false;
  }
  function reset() {
    link.state = undefined;
    link.code = undefined;
    active = false;
  }
  async function command(cmd: LensCommand) {
    const turn = ++generation;
    stopPending = cmd.action === "stop";
    busy = true;
    error = "";
    render();
    try {
      const result = await client.lens(cmd, AbortSignal.timeout(8000));
      if (turn !== generation || ended) return;
      if (cmd.action === "stop") reset();
      else {
        accept(result);
        if (cmd.action === "show") active = result.showing && result.seq === cmd.seq;
      }
    } catch {
      if (turn === generation && !ended) {
        active = false;
        error = t("Operation unconfirmed. Check the Hub and retry.");
      }
    } finally {
      if (turn === generation && !ended) {
        busy = false;
        render();
        preview.focus();
      }
    }
  }
  async function poll() {
    if (ended || document.hidden || busy || checking || !link.state) return;
    const turn = generation;
    checking = true;
    try {
      const result = await client.lens(
        { action: "status", session: link.state.session },
        AbortSignal.timeout(5000),
      );
      if (turn !== generation || ended) return;
      accept(result);
      error = "";
    } catch (cause) {
      if (turn !== generation || ended) return;
      if ((cause as { status?: number }).status === 404) {
        reset();
        error = t("Pairing expired. Pair again.");
      } else error = t("Hub unavailable. Retrying…");
    } finally {
      checking = false;
      if (!ended) render();
    }
  }
  function dispatch(action: LensAction) {
    if (ended || document.hidden || (busy && (action !== "clear" || stopPending))) return;
    const s = link.state;
    preview.focus();
    if (action === "clear" || (action === "toggle" && active)) {
      active = false;
      if (s?.paired) void command({ action: "clear", session: s.session, seq: ++link.seq });
      return;
    }
    if (action === "previous" || action === "next") {
      const to = index + (action === "previous" ? -1 : 1);
      if (!pages[to]) return;
      index = to;
      render();
      if (!active) return;
    }
    if (!s?.paired) return;
    void command({
      action: "show",
      session: s.session,
      seq: ++link.seq,
      page: { rows: pages[index]!, number: index + 1, total: pages.length },
    });
  }
  dialog.append(
    h("header", {}, h("strong", {}, t("Send to glasses")), close),
    preview,
    status,
    lastKey,
    receiver,
    pairing,
    h("div", { class: "lens-buttons" }, invite, prev, next, send, clear, toggle, stop),
    h(
      "p",
      {},
      t(
        "Confirm only after pairing your receiver. While displaying, turns send the selected page. Each page expires in 90 seconds. Closing this panel keeps the current page.",
      ),
    ),
    h("small", {}, t("Arrows turn pages · Enter confirms · Space starts/stops · Esc clears. Foreground only.")),
  );
  document.body.append(dialog);
  dialog.showModal();
  preview.focus();
  // The user can identify the ring's mapped actions before even creating an invite.
  const detach = input(dialog)((action) => {
    const labels = { previous: prev, next, confirm: send, clear, toggle };
    lastKey.textContent = t("Key detected · {0}", labels[action].textContent ?? "");
    dispatch(action);
  });
  const timer = setInterval(poll, 1800);
  const visibility = () => {
    if (!document.hidden) void poll();
  };
  document.addEventListener("visibilitychange", visibility);
  link.close = () => {
    ended = true;
    detach();
    clearInterval(timer);
    document.removeEventListener("visibilitychange", visibility);
    dialog.remove();
    dialog.replaceChildren();
    link.close = undefined;
  };
  dialog.addEventListener("close", () => link.close?.(), { once: true });
  render();
  void poll();
}
