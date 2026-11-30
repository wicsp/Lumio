import { expect, test } from "bun:test";
import { z } from "zod";
import { CONTRACTS, ProjectDeploymentApproval, ProjectOperationPolicy, ProjectOperationReceipt, ProjectOperationRequest } from "../src/index.ts";

const suffix = "00000000000000000000000001";
const request_id = "fixture-project-operation";
const revision = "a".repeat(40);
const repository = "https://example.invalid/project.git";
const runtime = `act_${suffix}`;
const entry = { runtime, entry: "check", entry_version: "fixture-1" };

test("project operations accept bounded data without argv or caller-selected execution identity", () => {
  const operation = { kind: "commit" as const, expected_head: revision, paths: ["src/file.ts"], message: "fixture: save file" };
  expect(ProjectOperationRequest.parse({ request_id, operation }).operation).toEqual(operation);
  for (const paths of [["../secret"], ["/etc/passwd"], ["src/../secret"], ["./file"], ["C:/root"], ["src\\file"], ["src/.GiT/config"], [":(glob)**"], ["a", "a"], ["dir/"]]) {
    expect(ProjectOperationRequest.safeParse({ request_id, operation: { ...operation, paths } }).success).toBe(false);
  }
  for (const untrusted of [{ argv: ["git", "commit"] }, { runtime }, { repository }, { branch: "main" }, { hooks: {} }]) {
    expect(ProjectOperationRequest.safeParse({ request_id, operation: { ...operation, ...untrusted } }).success).toBe(false);
  }
  expect(ProjectOperationRequest.safeParse({ request_id, operation: { kind: "check", commit: revision } }).success).toBe(true);
  expect(ProjectOperationRequest.safeParse({ request_id, operation: { kind: "check", commit: "aaaaaaa" } }).success).toBe(false);
  expect(ProjectOperationRequest.safeParse({ request_id, operation: { kind: "deploy", commit: revision, target: "fixture-mio" } }).success).toBe(true);
  const publish = { kind: "publish", commit: revision, title: "Fixture delivery" };
  expect(ProjectOperationRequest.safeParse({ request_id, operation: publish }).success).toBe(true);
  expect(ProjectOperationRequest.safeParse({ request_id, operation: { ...publish, branch: "main", repository } }).success).toBe(false);
  expect(ProjectOperationRequest.safeParse({ request_id, operation: { kind: "merge", commit: revision, delivery: `job_${suffix}` } }).success).toBe(true);
  expect(ProjectOperationRequest.safeParse({ request_id, operation: { kind: "merge", commit: revision, delivery: 1 } }).success).toBe(false);
});

test("project policy uses registered entries and deployment approval freezes its target and version", () => {
  const target = { ...entry, target: "fixture-mio" };
  const policy = { repository, revision: 2, allow_task_commit: true, check: entry, deploy: [target] };
  expect(ProjectOperationPolicy.parse(policy)).toEqual(policy);
  expect(ProjectOperationPolicy.safeParse({ ...policy, deploy: [target, target] }).success).toBe(false);
  for (const invalid of ["not a URL", "https://user:fixture@example.invalid/project", "https://fixture@example.invalid/project"]) {
    expect(ProjectOperationPolicy.safeParse({ ...policy, repository: invalid }).success).toBe(false);
  }
  expect(ProjectOperationPolicy.safeParse({ ...policy, check: { ...entry, argv: ["echo"] } }).success).toBe(false);
  const context = { repository, runtime, project: `prj_${suffix}`, task: `task_${suffix}`, job: `job_${suffix}`,
    requester: `act_${suffix}`, round: 2, policy_revision: 2 };
  const approval = { proposal: `prop_${suffix}`, request_id, context, entry: "fixture-deploy",
    entry_version: "fixture-1", target: "fixture-mio", executor: runtime, commit: revision, check: "passed" as const };
  expect(ProjectDeploymentApproval.parse(approval)).toEqual(approval);
  expect(ProjectDeploymentApproval.safeParse({ ...approval, entry_version: undefined }).success).toBe(false);
});

test("project operation receipts keep pending, verified and unknown outcomes separate", () => {
  const base = { request_id, at: "2026-11-30T00:00:00Z" };
  const result = { kind: "deploy", commit: revision, target: "fixture-mio", running_version: "fixture-mio.aaaaaaa" };
  expect(ProjectOperationReceipt.parse({ ...base, status: "succeeded", result })).toMatchObject({ result });
  expect(ProjectOperationReceipt.safeParse({ ...base, status: "succeeded" }).success).toBe(false);
  expect(ProjectOperationReceipt.safeParse({ ...base, status: "queued", result }).success).toBe(false);
  expect(ProjectOperationReceipt.safeParse({ ...base, status: "unknown", reason: "receipt-missing" }).success).toBe(true);
  expect(ProjectOperationReceipt.safeParse({ ...base, status: "waiting_approval" }).success).toBe(false);
  expect(() => z.toJSONSchema(CONTRACTS["project-operation-request"])).not.toThrow();
});
