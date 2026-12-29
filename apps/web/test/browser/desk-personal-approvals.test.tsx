import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { PersonalProposal, PersonalView } from "@lumio/schema";
import { pendingPersonal, PersonalApproval } from "../../src/client/desk/personal-approvals.tsx";
import { t } from "../../src/client/i18n.ts";
import { deskApprovalFixtures } from "./desk-approval-fixtures.ts";

const [event, todo] = deskApprovalFixtures();
const view = (proposals: PersonalProposal[]) => PersonalView.parse({
  timezone: "Asia/Singapore", model_ready: true, sync_ok: true, events: [], todos: [], journal: [], proposals,
});

test("the desk lists only pending personal proposals without a work approval or recent input", async () => {
  const pending = await pendingPersonal({ personalView: async () => view([event, todo,
    { ...todo, id: "prop_00000000000000000000000003", status: "expired" },
    { ...todo, id: "prop_00000000000000000000000004", status: "approved" },
    { ...todo, id: "prop_00000000000000000000000005", status: "rejected" },
  ]) });
  expect(pending.map(p => p.proposal.id)).toEqual([event.id, todo.id]);
  const approvals = { pending, saving: undefined, message: "", loading: false, error: undefined, disabled: false,
    refresh() {}, async decide() { throw Error("Rendering must never submit a decision"); } };
  const rows = pending.map(item => renderToStaticMarkup(<PersonalApproval item={item} approvals={approvals} />));
  expect(rows[0]).toContain("Design review");
  expect(rows[0]).toContain("2027-01-08");
  expect(rows[1]).toContain("Send meeting agenda");
  expect(rows[1]).toContain("2026-12-03");
  for (const row of rows) {
    for (const label of [t("Approve"), t("Reject"), t("Details")]) expect(row).toContain(label);
    expect(row).not.toContain(todo.operation.args.owner);
    expect(row).not.toContain(todo.operation.args.conversation);
  }
});

test("an unavailable Personal module adds no approvals", async () => {
  expect(await pendingPersonal({})).toEqual([]);
  expect(await pendingPersonal({ personalView: async () => undefined })).toEqual([]);
});
