import type { AssistantChatRequest, PersonalAssistantReceipt, PersonalCommandResult, PersonalDateTime, PersonalSettings, PersonalJournalCommand, PersonalJournalEntry, PersonalProposal, PersonalTodo } from "@lumio/schema";
import { errorText, type HubExtras } from "../api.ts";
import { newRequestId } from "../commands.ts";
import { clear, field, h, icon, openDialog, select } from "../dom.ts";
import type { LiveSource } from "../live-data.ts";
import { locale, t } from "../i18n.ts";

type View = NonNullable<Awaited<ReturnType<NonNullable<HubExtras["personalView"]>>>>;
export const personalDateTime = (value: PersonalDateTime) => value.kind === "date" ? value.date : format(value.at, value.timezone);
const dateTimeFormat = (timeZone: string) => new Intl.DateTimeFormat(locale(), {
  dateStyle: "medium", timeStyle: "short", timeZone,
});
const format = (value: string, timeZone: string) => dateTimeFormat(timeZone).format(new Date(value));
const day = (value: number) => new Date(value).toISOString().slice(0, 10);

export function personalSchedule(value: View["events"][number]["schedule"]) {
  if (value.kind === "timed") return dateTimeFormat(value.timezone).formatRange(new Date(value.start), new Date(value.end));
  const last = day(Date.parse(value.end) - 86_400_000);
  return value.start === last ? value.start : `${value.start} – ${last}`;
}

export type PersonalChatContext = Pick<AssistantChatRequest, "journal_range" | "personal_edit">;

export function personalReceiptLabel({ operation, result }: PersonalAssistantReceipt): string {
  const name = ("title" in operation.args && operation.args.title) ||
    (operation.op.startsWith("personal.event.") ? t("Calendar event") :
      operation.op.startsWith("personal.todo.") ? t("Personal to-do") : t("Journal entry"));
  return `${name} · ${personalReceiptStatus(result.status)}`;
}

export function personalReceiptStatus(status: PersonalAssistantReceipt["result"]["status"]): string {
  switch (status) {
    case "pending_approval": return t("Pending approval");
    case "pending_sync": return t("Waiting for calendar sync");
    case "confirmed": return t("Confirmed");
    case "unverified": return t("Calendar write unverified");
    case "conflict": return t("Calendar changed. Refresh and try again.");
  }
}

export class PersonalPane {
  private view?: View;
  private reading?: symbol;
  private readonly todoRequests = new Map<string, { revision: number; requestId: string }>();
  private disposed = false;
  private settings?: PersonalSettings;
  private receipts: PersonalAssistantReceipt[] = [];
  private promotion?: HTMLDialogElement;
  private journalEditor?: HTMLDialogElement;
  private signature?: string;
  private readonly pendingItems = new Set<string>();
  private readonly history = h("div", { class: "personal-history", role: "log", "aria-live": "polite" });
  private readonly from = h("input", { type: "date", "aria-label": t("First journal date") });
  private readonly to = h("input", { type: "date", "aria-label": t("Last journal date") });
  private readonly status = h("p", { role: "status", class: "personal-status muted" }, t("Loading…"));
  private readonly content = h("div");
  private readonly chat = h("div", { class: "personal-actions" },
    h("button", { type: "button", class: "btn", onclick: () => this.openChat() }, t("Ask the assistant")),
    h("details", {}, h("summary", {}, t("Share journal dates for this message")),
      h("form", { class: "personal-actions", onsubmit: event => { event.preventDefault(); this.shareJournal(); } },
        this.from, this.to, h("button", { type: "submit", class: "btn" }, t("Ask the assistant")))),
  );

  constructor(private readonly root: HTMLElement, private readonly api: HubExtras,
    private readonly openChat: (context?: PersonalChatContext, label?: string) => void = () => {},
    private readonly changed: (sources?: readonly LiveSource[]) => void = () => {}) {
    this.root.append(
      h("header", { class: "bar" }, h("h1", { class: "bar-title" }, t("Personal")), h("span", { class: "bar-spacer" }),
        h("button", { type: "button", class: "icon-btn", title: t("Refresh"), "aria-label": t("Refresh"), onclick: () => void this.refresh() }, icon("refresh"))),
      h("div", { class: "personal-scroll" }, h("div", { class: "personal-layout" }, this.status, this.history, this.chat, this.content)));
    this.chat.hidden = true;
    void this.refresh();
  }

  dispose() { this.disposed = true; this.journalEditor?.remove(); this.promotion?.remove(); }
  liveRefresh() { void this.refresh(); }
  refreshAfterWrite() { void this.refresh(true); }

  private async refresh(afterWrite = false) {
    if (this.disposed || this.reading && !afterWrite) return;
    const read = this.reading = Symbol();
    try {
      const view = await this.api.personalView?.();
      if (this.disposed || this.reading !== read) return;
      this.view = view;
      for (const todo of view?.todos ?? []) {
        const request = this.todoRequests.get(todo.id);
        if (request && request.revision !== todo.revision) this.todoRequests.delete(todo.id);
      }
      this.renderIfChanged();
      if (view) {
        const [settings, receipts] = await Promise.all([
          this.api.personalSettings?.().catch(() => this.settings),
          this.api.personalReceipts?.().catch(() => this.receipts),
        ]);
        if (this.disposed || this.reading !== read) return;
        this.settings = settings;
        this.receipts = receipts ?? [];
        this.renderIfChanged();
      }
    } catch {
      if (!this.disposed && this.reading === read) {
        this.signature = undefined;
        this.status.textContent = t("Unable to load personal activity.");
      }
    } finally {
      if (this.reading === read) this.reading = undefined;
    }
  }

  private renderIfChanged(): void {
    const signature = JSON.stringify([this.view ?? null, this.settings, this.receipts]);
    if (signature !== this.signature) this.render();
    this.signature = signature;
  }

  private applyView(update: (view: View) => View): void {
    if (this.disposed || !this.view) return;
    this.view = update(this.view);
    this.signature = undefined;
    this.render();
  }

  private applyTodo(todo: PersonalTodo, result: PersonalCommandResult, completed: boolean): void {
    if (result.status !== "confirmed" || result.resource.id !== todo.id) return;
    this.todoRequests.delete(todo.id);
    this.applyView(view => ({ ...view, todos: view.todos.map(current =>
      current.id === todo.id && current.revision <= result.revision
        ? { ...current, revision: result.revision, status: completed ? "completed" : "open", completed_at: undefined }
        : current) }));
  }

  private render() {
    const view = this.view;
    this.chat.hidden = !view?.model_ready;
    this.status.textContent = !view
      ? t("Personal scheduling is not configured for this account.")
      : !view.sync_ok ? t("Calendar sync is pending or unavailable.")
      : !view.model_ready ? t("Set up a Lumio API profile to use personal chat.") : "";
    if (!view) return clear(this.content);
    const list = (title: string, items: HTMLElement[], action?: HTMLElement) => h("section", { class: "personal-card" },
      h("div", { class: "personal-title" }, h("h2", {}, title), action), items.length ? h("ul", {}, ...items) : h("p", { class: "muted" }, t("Nothing to show.")));
    const amended = new Set(view.journal.flatMap(entry =>
      entry.kind === "correction" ? [entry.corrects] : entry.kind === "retraction" ? [entry.retracts] : []));
    clear(this.content,
      this.settings && this.api.setPersonalSettings ? h("label", { class: "personal-actions personal-write-setting" },
        h("input", { type: "checkbox", checked: this.settings.automatic_writes, onchange: (event: Event) => {
          const input = event.currentTarget as HTMLInputElement;
          const enabled = input.checked;
          void this.perform(input, () => this.api.setPersonalSettings?.({ automatic_writes: enabled }), settings => {
            this.settings = settings;
          }).then(result => {
            if (!result && !this.disposed) input.checked = this.settings?.automatic_writes ?? false;
          });
        } }), t("Automatically write personal calendar events and to-dos")) : null,
      h("div", { class: "personal-columns" },
        list(t("Next seven days"), view.events.map(event =>
          h("li", {}, h("strong", {}, event.title), h("div", { class: "muted" }, personalSchedule(event.schedule)), this.editWithAssistant(event)))),
        list(t("Personal to-dos"), view.todos.map(todo => this.todo(todo, view.timezone))),
        list(t("Journal · last seven days"), view.journal.map(entry => this.entry(entry, view.timezone, amended.has(entry.id))),
          h("button", { type: "button", class: "btn btn-small", onclick: () => this.editJournal("entry") }, t("New entry"))),
      ),
      this.receipts.length ? list(t("Automatic calendar updates"), this.receipts.map(receipt => h("li", {}, personalReceiptLabel(receipt)))) : null,
      view.proposals.length ? list(t("Personal proposals"), view.proposals.map(proposal => this.proposal(proposal))) : null,
    );
  }

  private todo(todo: PersonalTodo, timezone: string) {
    const completed = todo.status === "completed";
    const click = async (event: Event) => {
      const button = event.currentTarget as HTMLButtonElement;
      if (this.pendingItems.has(todo.id)) return;
      this.pendingItems.add(todo.id);
      const previous = this.todoRequests.get(todo.id);
      const requestId = previous?.revision === todo.revision ? previous.requestId : newRequestId();
      this.todoRequests.set(todo.id, { revision: todo.revision, requestId });
      await this.perform(button, () => this.api.personalTodoStatus?.({
        request_id: requestId, operation: {
          op: completed ? "personal.todo.reopen" : "personal.todo.complete",
          args: { todo: todo.id, expected_revision: todo.revision },
        },
      }), result => {
        this.pendingItems.delete(todo.id);
        this.history.append(h("p", {}, this.outcome(result.status)));
        this.applyTodo(todo, result, !completed);
      });
      this.pendingItems.delete(todo.id);
    };
    return h("li", {},
      h("strong", {}, todo.title),
      h("div", { class: "muted" }, [
        completed && (todo.completed_at ? `${t("Completed")} ${format(todo.completed_at, timezone)}` : t("Completed")),
        todo.due && `${t("Due")} ${personalDateTime(todo.due)}`,
        todo.read_only && t("Read only"),
      ].filter(Boolean).join(" · ")),
      todo.read_only ? null : h("button", { type: "button", class: "btn btn-small", onclick: click }, completed ? t("Reopen") : t("Mark complete")),
      this.workAction(todo), this.editWithAssistant(todo));
  }

  private workAction(todo: PersonalTodo) {
    if (!this.view?.work_links) return null;
    const linked = this.view.work_links.find(link => link.todo === todo.id);
    if (linked) return h("a", { href: "#work/" + linked.task, class: "btn btn-small" }, t("Open project task"));
    return h("button", { type: "button", class: "btn btn-small", onclick: () => void this.promote(todo) }, t("Create project task"));
  }

  private async promote(todo: PersonalTodo) {
    if (this.promotion || !this.api.personalPromote || !this.api.ai) return;
    const projects = select("project", [["", t("Choose a project")]]);
    const summary = h("input", { type: "text", maxlength: 500, required: true, name: "summary" });
    const status = h("p", { class: "form-message form-error", role: "alert" });
    const submit = h("button", { type: "submit", class: "btn btn-primary", disabled: true }, t("Create project task"));
    let sending = false;
    const update = () => { submit.disabled = sending || !projects.value || !summary.value.trim(); };
    const form = h("form", { class: "form-stack", oninput: update }, field(t("Project"), projects), field(t("Summary shared with the project"), summary), status, submit);
    const dialog = this.promotion = openDialog(t("Create project task"), form, []);
    dialog.addEventListener("close", () => { this.promotion = undefined; }, { once: true });
    const request_id = newRequestId();
    form.onsubmit = async event => {
      event.preventDefault();
      if (submit.disabled || !this.api.personalPromote) return;
      sending = true;
      update();
      try {
        const link = await this.api.personalPromote({ request_id, todo: todo.id, expected_revision: todo.revision, project: projects.value, summary: summary.value.trim() });
        dialog.close();
        this.applyView(view => ({ ...view, work_links: [...(view.work_links ?? []).filter(item => item.todo !== link.todo), link] }));
        this.changed(["tasks"]);
        void this.refresh(true);
      } catch (cause) { status.textContent = errorText(cause); }
      finally { sending = false; update(); }
    };
    try {
      for (const project of await this.api.ai.workProjects()) {
        if (project.status !== "done") projects.add(new Option(project.title, project.id));
      }
      if (projects.length === 1) status.textContent = t("Create a project first.");
    } catch (cause) { status.textContent = errorText(cause); }
  }

  private entry(entry: PersonalJournalEntry, timezone: string, amended: boolean) {
    const when = "occurred" in entry ? personalDateTime(entry.occurred) :
      format(entry.kind === "todo_completed" ? entry.occurred_at ?? entry.recorded_at : entry.recorded_at, timezone);
    const source = entry.source.kind === "caldav" ? `${when} · CalDAV` : when;
    const action = (kind: "correction" | "retraction", label: string) =>
      h("button", { type: "button", class: "btn btn-small", onclick: () => this.editJournal(kind, entry) }, label);
    const kind = entry.kind === "todo_completed" ? t("Marked complete") : entry.kind === "todo_reopened" ? t("Completion undone") :
      entry.kind === "correction" ? t("Journal correction") : entry.kind === "retraction" ? t("Journal retraction") : "";
    return h("li", {}, h("div", {}, entry.content), h("div", { class: "muted" }, [source, kind, amended ? t("Amended") : ""].filter(Boolean).join(" · ")),
      !amended && entry.kind !== "retraction"
        ? h("div", { class: "personal-actions" }, action("correction", t("Correct")), action("retraction", t("Retract entry"))) : null);
  }

  private editJournal(kind: "entry" | "correction" | "retraction", target?: PersonalJournalEntry) {
    if (!this.view || !this.api.personalJournal || this.journalEditor) return;
    const timezone = this.view.timezone;
    const dateInput = h("input", { type: "date", name: "occurrence", required: kind !== "retraction" });
    const dateFormat = new Intl.DateTimeFormat("sv-SE", { dateStyle: "short", timeZone: timezone });
    dateInput.value = target && "occurred" in target && target.occurred.kind === "date"
      ? target.occurred.date : dateFormat.format(new Date(target && "occurred" in target && target.occurred.kind === "datetime"
        ? target.occurred.at : target?.recorded_at ?? Date.now()));
    const content = h("textarea", { rows: 4, name: "content", required: true, maxlength: 12000 });
    if (kind === "correction") content.value = target!.content;
    const submit = h("button", { type: "submit", class: "btn btn-primary" }, t("Save"));
    const title = kind === "entry" ? t("New entry") : kind === "correction" ? t("Correct") : t("Retract entry");
    const request = { id: newRequestId(), hash: "" };
    const dialog = h("dialog", { class: "dialog dialog-narrow", "aria-label": title });
    dialog.append(h("form", { class: "personal-journal-form", onsubmit: event => {
      event.preventDefault();
      const text = content.value.trim();
      if (!text) return;
      const occurred = { kind: "date" as const, date: dateInput.value };
      const operation: ReturnType<typeof PersonalJournalCommand.parse>["operation"] = kind === "entry"
        ? { kind, content: text, occurred }
        : kind === "correction" ? { kind, corrects: target!.id, content: text, occurred }
        : { kind, retracts: target!.id, content: text };
      const hash = JSON.stringify(operation);
      if (request.hash && request.hash !== hash) request.id = newRequestId();
      request.hash = hash;
      void this.perform(submit, () => this.api.personalJournal?.({ request_id: request.id, operation }), result => {
        this.applyView(view => ({ ...view, journal: [result, ...view.journal.filter(entry => entry.id !== result.id)] }));
        dialog.close();
      });
    } }, h("header", { class: "dialog-head" }, h("h2", {}, title)),
      h("div", { class: "dialog-body form-stack" }, target ? h("p", { class: "muted" }, target.content) : null,
        kind !== "retraction" ? h("label", { class: "field" }, t("Date"), dateInput) : null,
        h("label", { class: "field" }, kind === "retraction" ? t("Reason") : t("Journal entry"), content)),
      h("footer", { class: "dialog-foot" },
        h("button", { type: "button", class: "btn", onclick: () => dialog.close() }, t("Cancel")), submit)));
    dialog.addEventListener("close", () => { dialog.remove(); this.journalEditor = undefined; }, { once: true });
    this.journalEditor = dialog;
    this.root.append(dialog);
    dialog.showModal();
  }

  private proposal(proposal: PersonalProposal) {
    const operation = proposal.operation.args.operation;
    const args = operation.args;
    const label = "title" in args ? args.title : "content" in args ? args.content : undefined;
    const resource = operation.op === "personal.event.update" ? operation.args.event :
      operation.op === "personal.todo.update" ? operation.args.todo : undefined;
    const current = resource && [...this.view!.events, ...this.view!.todos].find(item => item.id === resource)?.title;
    const when = "schedule" in args && args.schedule ? personalSchedule(args.schedule) :
      "due" in args && args.due ? personalDateTime(args.due) : "occurred" in args ? personalDateTime(args.occurred) : "";
    const kind = operation.op.startsWith("personal.event.") ? t("Calendar event") :
      operation.op.startsWith("personal.todo.") ? t("Personal to-do") : t("Journal entry");
    const state = proposal.result ? this.outcome(proposal.result.status) :
      proposal.status === "rejected" ? t("Rejected") : proposal.status === "expired" ? t("Expired")
        : proposal.status === "approved" ? t("Approved") : t("Pending approval");
    const button = (decision: "approve" | "reject", label: string) => h("button", {
      type: "button", class: decision === "approve" ? "btn btn-small btn-primary" : "btn btn-small",
      onclick: event => {
        if (this.pendingItems.has(proposal.id)) return;
        this.pendingItems.add(proposal.id);
        const button = event.currentTarget as HTMLButtonElement;
        const buttons = [...button.parentElement!.querySelectorAll("button")];
        for (const other of buttons) if (other !== button) other.disabled = true;
        void this.perform(button, () => this.api.personalDecide?.({ proposal: proposal.id, decision }), updated => {
          this.applyView(view => ({ ...view, proposals: view.proposals.map(item => item.id === updated.id ? updated : item) }));
        }).finally(() => {
          this.pendingItems.delete(proposal.id);
          for (const other of buttons) other.disabled = false;
        });
      },
    }, label);
    const links = "task" in args || "todo" in args && operation.op.startsWith("personal.event.")
      ? [("task" in args && args.task === null) ? t("Clear work task link") : ("task" in args && args.task) || "",
        ("todo" in args && args.todo === null) ? t("Clear to-do link") : ("todo" in args && args.todo) || ""]
      : [];
    if ("reference" in args && args.reference) links.push(args.reference.id);
    return h("li", {}, h("div", { class: "muted" }, kind), h("strong", {}, label ?? (current || resource) ?? kind),
      when ? h("div", {}, when) : null,
      links.some(Boolean) ? h("div", { class: "muted" }, links.filter(Boolean).join(" · ")) : null,
      "due" in args && args.due === null ? h("div", {}, t("Clear due date")) : null,
      h("div", { class: "muted" }, state),
      proposal.status === "pending" ? h("div", { class: "personal-actions" }, button("approve", t("Approve")), button("reject", t("Reject"))) : null);
  }

  private outcome(status: NonNullable<PersonalProposal["result"]>["status"]) {
    return personalReceiptStatus(status);
  }

  private async perform<T>(button: HTMLButtonElement | HTMLInputElement, action: () => Promise<T> | undefined, received?: (result: T) => void) {
    if (button.disabled || this.disposed) return;
    button.disabled = true;
    button.setAttribute("aria-busy", "true");
    const label = button.tagName === "BUTTON" ? button.textContent : undefined;
    if (label) button.textContent = t("Submitting…");
    try {
      const result = await action();
      if (result && !this.disposed) {
        received?.(result);
        this.changed();
      }
      return result;
    } catch {
      if (!this.disposed) this.history.append(h("p", {}, t("Personal request failed. Please try again.")));
    } finally {
      button.disabled = false;
      button.removeAttribute("aria-busy");
      if (label) button.textContent = label;
      void this.refresh(true);
    }
  }

  private editWithAssistant(item: { id: string; revision: number; title: string; read_only: boolean }) {
    if (item.read_only || !this.view?.model_ready || !this.settings) return null;
    return h("button", { type: "button", class: "btn btn-small",
      onclick: () => this.openChat({ personal_edit: { id: item.id, revision: item.revision } }, item.title) }, t("Edit with assistant"));
  }

  private shareJournal() {
    if (!this.view) return;
    const start = this.from.value, last = this.to.value;
    if (!(start && last && start <= last && last < "9999-12-31")) {
      this.history.append(h("p", {}, t("Choose both journal dates in order.")));
      return;
    }
    this.openChat({ journal_range: {
      start, end: day(Date.parse(last) + 86_400_000), timezone: this.view.timezone,
    } }, `${start} – ${last}`);
    this.from.value = "";
    this.to.value = "";
  }
}
