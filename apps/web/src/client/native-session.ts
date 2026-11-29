import type { NativeSession, NativeAction, NativeApproval, NativeEventRecord } from "@lumio/schema";
import type { Client } from "./api.ts";
import { errorText } from "./api.ts";
import { h, clear, failure, toast } from "./dom.ts";
import { t } from "./i18n.ts";
import { effortLabel } from "./labels.ts";
import { AnswerChoices } from "./answer-choices.ts";
const LABEL: Record<string, string> = { starting: "Starting Codex", login_required: "Sign in to Codex", ready: "Ready", running: "Working", awaiting_approval: "Waiting for your approval", recovering: "Restoring session", unknown: "Execution outcome needs review", failed: "Session unavailable", closed: "Session closed", offline: "Runtime disconnected" };
export class NativeSessionPanel {
    readonly element = h("div", { class: "native-panel", hidden: true });
    private status = h("div", { class: "native-status" });
    readonly controls = h("div", { class: "chat-turn-controls", hidden: true });
    readonly advanced = h("details", { class: "native-advanced", hidden: true });
    private restoreAttempted = false;
    private approvals = h("div", {});
    private history = h("div", { class: "native-history-list" });
    readonly activity = h("details", { class: "native-history", hidden: true },
        h("summary", {}, t("Codex activity")), this.history);
    private model = h("select", { "aria-label": t("Model") });
    private effort = h("select", { "aria-label": t("Thinking effort") });
    private id?: string;
    private active = true;
    private timer?: ReturnType<typeof setTimeout>;
    private generation = 0;
    private after = 0;
    private tools = new Map<string, { entry: HTMLDetailsElement; label: HTMLElement; body: HTMLElement }>();
    private optionsKey = "";
    private effortKey = "";
    private desiredModel = "";
    private desiredEffort = "";
    private busy = false;
    private configured = false;
    private formKey = "";
    session?: NativeSession;
    get bound(){return !!this.id;}
    constructor(private client: Client, private ready: (ready: boolean) => void, private openSettings: () => void,
        private onEvent: (record: NativeEventRecord) => void) {
        this.element.append(this.approvals, this.status);
        this.controls.append(this.model, this.effort);
        this.model.addEventListener("change", () => { this.desiredModel = this.model.value; this.efforts(); });
        this.effort.addEventListener("change", () => { this.desiredEffort = this.effort.value; this.efforts(); });
    }
    dispose() { this.active = false; clearTimeout(this.timer); this.generation++; }
    bind(id?: string, model = "") { if (id === this.id)
        return; this.generation++; clearTimeout(this.timer); this.busy = false; this.id = id; this.session = undefined; this.after = 0; this.tools.clear(); this.optionsKey = ""; this.effortKey = ""; this.desiredModel = model; this.restoreAttempted = false; this.desiredEffort = ""; this.configured = false; this.formKey = ""; clear(this.history); this.activity.hidden = true; this.activity.open = false; clear(this.status); clear(this.approvals); this.controls.hidden = true; this.advanced.hidden = true; this.advanced.open = false; this.element.hidden = !id; if (id) {
        this.ready(false);
        void this.poll(this.generation);
    }
    else
        this.ready(true); }
    settings() { return this.id ? { ...(this.model.value ? { model: this.model.value } : {}), effort: this.effort.value || "default" } : {}; }
    private async poll(generation: number) { if (!this.id || !this.active)
        return; try {
        const [s, events] = await Promise.all([this.client.nativeSession(this.id), this.client.nativeEvents(this.id, this.after)]);
        if (generation !== this.generation || !this.active)
            return;
        if (!this.configured) {
            this.desiredEffort = s.profile.effort ?? "";
            this.configured = true;
        }
        this.session = s;
        this.render(s);
        if (s.view.state === "ready") this.restoreAttempted = false;
        if (s.view.state === "offline" && !s.quarantined && !this.restoreAttempted) {
            this.restoreAttempted = true;
            void this.action({ action: "resume" }, true);
        }
        for (const e of events) {
            if (e.sequence <= this.after) continue;
            this.after = e.sequence;
            this.onEvent(e);
            this.event(e);
        }
    }
    catch (e) {
        if (generation === this.generation) {
            clear(this.status, failure(errorText(e)));
            this.ready(false);
        }
    }
    finally {
        if (this.active && generation === this.generation)
            this.timer = setTimeout(() => void this.poll(generation), 1000);
    } }
    private efforts() {
        const choices = this.session?.view.models.find(model => model.id === this.model.value)?.efforts ?? [];
        const valid = !this.desiredEffort || choices.includes(this.desiredEffort);
        const key = JSON.stringify([choices, this.desiredEffort]);
        if (key !== this.effortKey) {
            this.effortKey = key;
            clear(this.effort, h("option", { value: "" }, t("Default effort")),
                ...(!valid ? [h("option", { value: this.desiredEffort, selected: true, disabled: true }, t("Choose a supported effort"))] : []),
                ...choices.map(value => h("option", { value, selected: value === this.desiredEffort }, effortLabel(value))));
        }
        this.ready(valid && this.session?.view.state === "ready" && !this.session.quarantined);
    }
    private render(s: NativeSession) {
        const label = t(LABEL[s.view.state] ?? "Session unavailable");
        if (this.status.textContent !== label) this.status.textContent = label;
        this.status.dataset.state = s.view.state;
        this.status.hidden = s.view.state === "ready" || s.view.state === "running" || s.view.approval?.method === "input";
        const selected = [this.desiredModel, s.profile.model, s.view.model, s.view.default_model]
            .find(value => s.view.models.some(model => model.id === value));
        const optionsKey = JSON.stringify([s.view.models, selected]);
        if (optionsKey !== this.optionsKey) {
            this.optionsKey = optionsKey;
            clear(this.model, ...s.view.models.map(m => h("option", { value: m.id, selected: m.id === selected }, m.id)));
        }
        this.controls.hidden = !s.view.models.length;
        this.efforts();
        this.model.disabled = this.effort.disabled = s.quarantined || !["ready", "running", "awaiting_approval"].includes(s.view.state);
        if (!this.advanced.firstChild) this.advanced.append(h("summary", {}, t("Advanced")),
            h("button", { type: "button", class: "btn btn-small", onclick: () => {
                this.advanced.open = false;
                if (this.session?.view.state === "ready" && !this.session.quarantined) void this.action({ action: "compact" });
            } }, t("Compact context")));
        this.advanced.hidden = s.view.state !== "ready";
        const formKey = JSON.stringify([s.view.state, s.view.approval, s.view.error, s.quarantined, s.view.stopped]);
        if (formKey === this.formKey)
            return;
        this.formKey = formKey;
        clear(this.approvals);
        if (s.view.state === "failed" || s.view.state === "offline") {
            if (s.view.error === "native.connection_sign_in" || s.view.error === "native.login_required") {
                this.approvals.append(h("button", { type: "button", class: "btn btn-small", onclick: this.openSettings }, t("Open AI settings")));
            }
            if (!["native.account_changed", "native.rebuild_required", "native.context_expired", "native.state_lost"].includes(s.view.error ?? "")) {
                this.approvals.append(h("button", { type: "button", class: "btn btn-small", disabled: s.quarantined, onclick: () => void this.action({ action: "resume" }) }, t("Restore session")));
            }
        }
        if (s.view.state === "login_required")
            this.approvals.append(h("p", { class: "notice" }, t("Sign in to this Codex connection in AI settings.")),
                h("button", { type: "button", class: "btn btn-small", onclick: this.openSettings }, t("Open AI settings")));
        if (s.view.error)
            this.approvals.append(h("p", { class: "notice" }, t(({ "native.connection_sign_in": "Sign in to this Codex connection in AI settings.", "native.login_required": "Sign in to this Codex connection in AI settings.", "native.account_changed": "This chat belongs to a different Codex account.", "native.rebuild_required": "This chat’s connection changed. Start a new chat.", "native.context_expired": "Saved context changed. Start a new chat." } as Record<string, string>)[s.view.error] ?? "The session could not continue safely. Review the saved history before starting another operation.")));
        const approval = s.view.approval;
        if (approval) this.approvals.append(this.approvalCard(approval));
        if (s.quarantined) {
            const note = h("textarea", { placeholder: t("Describe what you checked and the outcome."), rows: 2 });
            const resolution = h("select", {}, h("option", { value: "verified-complete" }, t("Verified completed")), h("option", { value: "verified-not-executed" }, t("Verified not executed")), h("option", { value: "retry-at-own-risk" }, t("Outcome still unknown; accept duplicate risk")));
            const checked = h("input", { type: "checkbox" });
            const review = h("button", { class: "btn btn-small", disabled: true, onclick: () => { if (note.value.trim().length < 8) {
                    toast(t("Describe what you checked and the outcome."));
                    return;
                } void this.action({ action: "resolve", resolution: resolution.value as "verified-complete", note: note.value.trim(), processes_stopped: true }); } }, t("Record review"));
            checked.addEventListener("change", () => review.disabled = !checked.checked);
            this.approvals.append(h("p", {}, t("Nothing is retried automatically. Check tool results and stopped processes first. A new thread does not undo side effects.")), h("label", { class: "check-field" }, checked, t("I checked that this session’s processes are stopped.")), resolution, note, review);
        }
    }
    private approvalCard(approval: NativeApproval): HTMLElement {
        const reply = { action: "approval" as const, approval: approval.id, instance: approval.instance };
        const reject = h("button", { type: "button", class: "btn btn-small",
            onclick: () => void this.action({ ...reply, accept: false }) }, t("Reject"));
        if (approval.method !== "input") {
            const title = t({ command: "Approve command", file: "Approve file change", mcp: "Approve tool use" }[approval.method]);
            const allow = h("button", { type: "button", class: "btn btn-primary btn-small",
                onclick: () => void this.action({ ...reply, accept: true }) }, t("Allow once"));
            return h("article", { class: "native-approval", "aria-label": title },
                h("strong", {}, title), h("pre", {}, approval.description), h("div", { class: "button-row" }, allow, reject));
        }
        const title = t("The assistant has a question");
        const fields = (approval.questions ?? []).map(question => {
            const input = h("input", { type: "text", "aria-label": question.question, placeholder: t("Your answer…"), required: true });
            const choices = new AnswerChoices(input);
            choices.show(question.options ?? []);
            const field = h("fieldset", { class: "native-question" }, h("legend", {}, question.question), choices.element, input);
            return { id: question.id, input, field };
        });
        const send = h("button", { type: "submit", class: "btn btn-primary btn-small", disabled: fields.length > 0 }, t("Send"));
        const complete = () => fields.every(({ input }) => Boolean(input.value.trim()));
        const form = h("form", { class: "native-questions" }, ...fields.map(({ field }) => field),
            h("div", { class: "button-row" }, send, reject));
        form.addEventListener("input", () => { send.disabled = !complete(); });
        form.addEventListener("submit", event => {
            event.preventDefault();
            if (send.disabled || !complete()) return;
            const answers = Object.fromEntries(fields.map(({ id, input }) => [id, [input.value.trim()]]));
            void this.action({ ...reply, accept: true, ...(fields.length ? { answers } : {}) });
        });
        return h("article", { class: "native-approval", "aria-label": title }, h("strong", {}, title),
            (!fields.length || approval.description !== "Native tool request") && approval.description ? h("pre", {}, approval.description) : null, form);
    }
    private async action(input: NativeAction, silent = false) {
        if (!this.id || this.busy) return;
        const generation = this.generation;
        const controls = input.action === "approval"
            ? [...this.approvals.querySelectorAll<HTMLButtonElement | HTMLInputElement>("button:enabled, input:enabled")] : [];
        for (const control of controls) control.disabled = true;
        this.busy = true;
        try {
            await this.client.nativeAction(this.id, input);
            if (generation === this.generation && !silent && input.action !== "approval") toast(t("Request sent"));
        } catch (error) {
            if (generation === this.generation) {
                this.approvals.querySelector(".state-error")?.remove();
                this.approvals.append(failure(errorText(error)));
                for (const control of controls) control.disabled = false;
            }
        } finally {
            if (generation === this.generation) this.busy = false;
        }
    }

    private event(record: NativeEventRecord) {
        const event = record.event;
        if (event.type === "tool") {
            const key = `${record.turn ?? ""}:${event.id}`;
            let tool = this.tools.get(key);
            if (!tool) {
                const label = h("summary", {});
                const body = h("pre", {});
                const entry = h("details", {}, label, body);
                tool = { entry, label, body };
                this.tools.set(key, tool);
            }
            tool.label.textContent = `${event.name.replaceAll("__", " › ")} · ${t({
                running: "Running", completed: "Done", failed: "Failed", unknown: "Unknown result",
            }[event.status])}`;
            tool.body.textContent = event.description;
            if (!tool.entry.parentElement) this.history.append(tool.entry);
        } else return;
        this.activity.hidden = false;
    }
}
