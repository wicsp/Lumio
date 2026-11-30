import type { PersonalAssistantReceipt, PersonalProposal } from "@lumio/schema";
import { errorText, type HubExtras } from "./api.ts";
import { clear, h } from "./dom.ts";
import { t } from "./i18n.ts";
import { personalDateTime, personalReceiptStatus } from "./panes/personal.ts";

type Decision = Parameters<NonNullable<HubExtras["personalDecide"]>>[0]["decision"];
type TodoArgs = Extract<PersonalAssistantReceipt["operation"], { op: "personal.todo.create" }>["args"];
type Status = PersonalAssistantReceipt["result"]["status"] | Exclude<PersonalProposal["status"], "pending">;

interface Card {
  element: HTMLElement;
  update(status: Status): void;
  status: Status;
  busy: boolean;
}

/** Owner-only approvals from the saved conversation or its live Personal receipts. */
export class PersonalTodoApprovals {
  readonly element = h("div", { class: "chat-todo-approvals" });
  private readonly cards = new Map<string, Card>();
  private conversation?: string;
  private reading?: symbol;

  constructor(private readonly api: Pick<HubExtras, "personalView" | "personalDecide">, private readonly changed: () => void) {}

  open(conversation?: string): void {
    if (this.conversation === conversation) return;
    this.conversation = conversation;
    this.reading = undefined;
    for (const card of this.cards.values()) card.element.remove();
    this.cards.clear();
  }

  receive(receipt: PersonalAssistantReceipt, container = this.element): boolean {
    const { operation, result } = receipt;
    if (!this.conversation || !this.api.personalDecide || operation.op !== "personal.todo.create" || result.status !== "pending_approval") return false;
    if (!this.cards.has(result.proposal_id)) this.add(result.proposal_id, operation.args, result.status, container);
    return true;
  }

  get watching(): boolean {
    return [...this.cards.values()].some(card => card.status === "pending_approval" || card.status === "pending_sync");
  }

  async refresh(): Promise<void> {
    const conversation = this.conversation;
    if (!conversation || !this.api.personalView || !this.api.personalDecide || this.reading) return;
    const read = this.reading = Symbol();
    try {
      const view = await this.api.personalView();
      if (read !== this.reading) return;
      for (const proposal of view?.proposals.slice().reverse() ?? []) {
        const { operation, conversation: source } = proposal.operation.args;
        if (source !== conversation || operation.op !== "personal.todo.create") continue;
        const status = this.status(proposal);
        const card = this.cards.get(proposal.id);
        if (card) {
          if (!card.busy && card.status !== status) card.update(status);
        } else if (status === "pending_approval" || status === "pending_sync") {
          this.add(proposal.id, operation.args, status, this.element);
        }
      }
    } catch { /* A transient read failure leaves the previous state available. */ }
    finally { if (this.reading === read) this.reading = undefined; }
  }

  private status(proposal: PersonalProposal): Status {
    if (proposal.status === "approved") return proposal.result?.status ?? proposal.status;
    return proposal.status === "pending" ? "pending_approval" : proposal.status;
  }

  private add(id: string, args: TodoArgs, status: Status, container: HTMLElement): void {
    const state = h("div", { class: "muted", role: "status", tabindex: -1 });
    const error = h("div", { class: "chat-todo-error", role: "alert" });
    const approve = h("button", { type: "button", class: "btn btn-primary btn-small", onclick: () => void decide("approve") }, t("Approve"));
    const reject = h("button", { type: "button", class: "btn btn-small", onclick: () => void decide("reject") }, t("Reject"));
    const actions = h("div", { class: "personal-actions" }, approve, reject);
    const element = h("article", { class: "chat-todo-approval", "aria-label": t("Personal to-do") },
      h("strong", {}, args.title),
      args.due && h("div", { class: "muted" }, t("Due"), " ", personalDateTime(args.due)),
      state, actions, error);
    const card: Card = { element, status, busy: false, update: next => {
      card.status = next;
      state.textContent = next === "approved" ? t("Approved") : next === "rejected" ? t("Rejected") :
        next === "expired" ? t("Expired") : personalReceiptStatus(next);
      actions.hidden = next !== "pending_approval";
      if (actions.hidden) clear(error);
    } };
    const decide = async (decision: Decision) => {
      if (this.cards.get(id) !== card || card.busy || card.status !== "pending_approval" || !this.api.personalDecide) return;
      const focused = actions.contains(document.activeElement);
      this.reading = undefined;
      card.busy = approve.disabled = reject.disabled = true;
      clear(error);
      try {
        const proposal = await this.api.personalDecide({ proposal: id, decision });
        if (this.cards.get(id) !== card) return;
        this.reading = undefined;
        card.update(this.status(proposal));
        if (focused && actions.hidden && (actions.contains(document.activeElement) || document.activeElement === document.body)) state.focus();
        this.changed();
      } catch (cause) {
        if (this.cards.get(id) === card) error.textContent = errorText(cause);
      } finally {
        card.busy = approve.disabled = reject.disabled = false;
        if (this.cards.get(id) === card) void this.refresh();
      }
    };
    card.update(status);
    this.cards.set(id, card);
    container.append(element);
  }
}
