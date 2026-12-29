import { PersonalProposal } from "@lumio/schema";
import fixture from "../fixtures/personal-todo-proposal.json";

export function deskApprovalFixtures() {
  const todo = PersonalProposal.parse(fixture);
  const event = PersonalProposal.parse({
    ...todo, id: "prop_00000000000000000000000002",
    operation: { op: "personal.command", args: { ...todo.operation.args, request_id: "fixture-event-approval",
      operation: { op: "personal.event.create", args: { title: "Design review",
        schedule: { kind: "all_day", start: "2027-01-08", end: "2027-01-09", timezone: "Asia/Singapore" } } } } },
  });
  return [event, todo] as const;
}
