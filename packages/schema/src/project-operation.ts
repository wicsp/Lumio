import { z } from "zod";
import { RequestId, Revision, RuntimeName, Timestamp, idOf } from "./common.ts";
import { PlanStageId } from "./plan.ts";

const slug = z.string().regex(/^[a-z][a-z0-9-]{0,63}$/);
export const ProjectOperationRepository = z.url({ protocol: /^(https|ssh)$/ }).refine(value => {
  const url = URL.parse(value);
  return !!url && !url.password && !url.search && !url.hash && (url.protocol === "ssh:" || !url.username);
});
const repository = ProjectOperationRepository;
const relativeFile = z.string().min(1).max(1024)
  .refine(value => !/[\\\u0000-\u001F\u007F]/.test(value) && !/^(?::|[A-Za-z]:)/.test(value)
    && value.split("/").every(part => !!part && part !== "." && part !== ".." && part.toLowerCase() !== ".git"));
export const ProjectOperationCommit = z.string().regex(/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/);
const commit = ProjectOperationCommit;
const release = z.string().trim().min(1).max(120);
const mainBranch = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/);
const pullNumber = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const deliveryRef = z.string().regex(/^lumio\/pr\/task_[0-9A-HJKMNP-TV-Z]{26}\/[0-9a-f]{40}(?:[0-9a-f]{24})?$/);

const entry = z.strictObject({
  runtime: idOf("act"),
  entry: slug,
  entry_version: release,
});
const deployTarget = entry.extend({ target: slug });
export const ProjectOperationRegistration = z.strictObject({
  kind: z.enum(["commit", "check", "deploy", "publish"]),
  repository,
  entry: slug,
  entry_version: release,
  target: slug.optional(),
  main: mainBranch.optional(),
  github_app: z.literal(true).optional(),
  hub_delivery: z.literal(true).optional(),
  ready: z.boolean(),
}).refine(value => (value.kind === "deploy") === (value.target !== undefined)
  && (value.kind === "publish") === (value.main !== undefined)
  && (!value.hub_delivery || !value.github_app && value.kind !== "deploy")
  && (!value.github_app || value.kind === "publish" || value.kind === "check"));

/** ADR 0090. An unset operation is unavailable; entry IDs refer to registered Runtime operations. */
export const ProjectOperationPolicy = z.strictObject({
  revision: Revision,
  repository,
  allow_task_commit: z.boolean(),
  check: entry.optional(),
  delivery: entry.extend({ main: mainBranch, auto_merge: z.boolean(), merge_stage: PlanStageId.optional() }).optional(),
  deploy: z.array(deployTarget).max(20).refine(targets => new Set(targets.map(value => value.target)).size === targets.length),
});

/** Inputs from an agent carry neither authority nor executable commands. */
export const ProjectOperationRequest = z.strictObject({
  request_id: RequestId,
  operation: z.discriminatedUnion("kind", [
    z.strictObject({
      kind: z.literal("commit"),
      expected_head: commit,
      paths: z.array(relativeFile).min(1).max(256).refine(paths => new Set(paths).size === paths.length),
      message: z.string().min(1).max(512).refine(value => !!value.trim() && !/[\u0000-\u001F\u007F]/.test(value)),
    }),
    z.strictObject({ kind: z.literal("check"), commit }),
    z.strictObject({ kind: z.literal("deploy"), commit, target: slug }),
    z.strictObject({ kind: z.literal("publish"), commit, title: z.string().trim().min(1).max(200).regex(/^[^\r\n]+$/),
      body: z.string().max(16_000).optional() }),
    z.strictObject({ kind: z.literal("merge"), commit, delivery: idOf("job") }),
  ]),
});

/** The Hub binds the active round and policy to the request before approval or dispatch. */
export const ProjectOperationContext = z.strictObject({
  project: idOf("prj"),
  task: idOf("task"),
  job: idOf("job"),
  requester: idOf("act"),
  runtime: idOf("act"),
  stage: PlanStageId.optional(),
  round: z.number().int().positive(),
  repository,
  policy_revision: Revision,
});

export const ProjectDeploymentApproval = z.strictObject({
  proposal: idOf("prop"),
  request_id: RequestId,
  context: ProjectOperationContext,
  commit,
  target: slug,
  executor: idOf("act"),
  entry: slug,
  entry_version: release,
  check: z.enum(["not_run", "running", "passed", "failed"]),
});

export const ProjectPublishedDelivery = z.strictObject({
  kind: z.literal("publish"), delivery: idOf("job"), commit, head: commit, base: commit, branch: deliveryRef,
  pull: pullNumber, url: z.url({ protocol: /^https$/, hostname: /^github\.com$/ }),
});

export const ProjectOperationRun = z.strictObject({
  kind: z.literal("project-operation"),
  context: ProjectOperationContext,
  request: ProjectOperationRequest,
  registration: ProjectOperationRegistration,
  branch: z.string().regex(/^lumio\/task_[0-9A-HJKMNP-TV-Z]{26}$/),
  approval: idOf("prop").optional(),
  delivery: ProjectPublishedDelivery.optional(),
  previous: z.strictObject({ source: commit, main: commit }).optional(),
  previous_publishes: z.array(ProjectPublishedDelivery).max(8).optional(),
  check_delivery: deliveryRef.optional(),
});
export const ProjectOperationStart = z.strictObject({ job: idOf("job"), lease: z.string().min(16) });
export const ProjectOperationStartResult = z.strictObject({ ready: z.literal(true), github_credential: z.literal(true).optional() });
export const ProjectHubDeliveryRequest = ProjectOperationStart.extend({
  // Git pack of the proposed commit relative to an ancestor of the repository main branch.
  pack: z.base64().min(1).max(16 * 1024 * 1024).optional(),
});
export const ProjectCheckArchive = z.strictObject({ commit, archive: z.base64().min(1).max(64 * 1024 * 1024) });
// Private Runtime installation file. Only the registration projection is sent over HTTP.
const localPath = z.string().regex(/^\/.+/);
const localEntry = { entry: slug, repository, checkout: localPath };
export const ProjectOperationEntries = z.array(z.discriminatedUnion("kind", [
  z.strictObject({ ...localEntry, kind: z.literal("commit"), name: z.string().trim().min(1), email: z.email() }),
  z.strictObject({ ...localEntry, kind: z.literal("check"), bun: localPath, github_app: z.literal(true).optional() }),
  z.strictObject({ ...localEntry, kind: z.literal("publish"), main: mainBranch, name: z.string().trim().min(1), email: z.email(),
    github_app: z.literal(true).optional() }),
  z.strictObject({ ...localEntry, kind: z.literal("deploy"), target: slug, command: localPath,
    health: z.url({ protocol: /^https$/ }), version_files: z.array(localPath).min(1).max(32) }),
])).min(1).max(40);
export type ProjectOperationEntry = z.infer<typeof ProjectOperationEntries>[number];

export const ProjectOperationSettings = z.strictObject({
  policy: ProjectOperationPolicy.nullable(),
  runtimes: z.array(z.strictObject({
    runtime: idOf("act"), name: RuntimeName, online: z.boolean(), entries: z.array(ProjectOperationRegistration),
  })),
});
export const ProjectOperationPolicyUpdate = z.strictObject({
  expected_revision: z.number().int().nonnegative(),
  policy: ProjectOperationPolicy.omit({ revision: true }),
});
export const ProjectOperationResult = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("commit"), commit }),
  z.strictObject({ kind: z.literal("check"), commit, outcome: z.enum(["passed", "failed"]) }),
  z.strictObject({ kind: z.literal("deploy"), commit, target: slug, running_version: release }),
  ProjectPublishedDelivery,
  z.strictObject({ kind: z.literal("merge"), commit, delivery: idOf("job"), main: commit }),
]);
const receipt = z.strictObject({ request_id: RequestId, at: Timestamp });

/** The operation state is separate from its related development round. */
export const ProjectOperationReceipt = z.discriminatedUnion("status", [
  receipt.extend({ status: z.literal("waiting_approval"), proposal: idOf("prop") }),
  receipt.extend({ status: z.literal("queued") }),
  receipt.extend({ status: z.literal("running") }),
  receipt.extend({ status: z.literal("succeeded"), result: ProjectOperationResult }),
  receipt.extend({ status: z.literal("failed"), reason: slug }),
  receipt.extend({ status: z.literal("denied"), reason: slug }),
  receipt.extend({ status: z.literal("unknown"), reason: slug }),
]);

export type ProjectOperationPolicy = z.infer<typeof ProjectOperationPolicy>;
export type ProjectOperationRequest = z.infer<typeof ProjectOperationRequest>;
export type ProjectOperationContext = z.infer<typeof ProjectOperationContext>;
export type ProjectDeploymentApproval = z.infer<typeof ProjectDeploymentApproval>;
export type ProjectOperationReceipt = z.infer<typeof ProjectOperationReceipt>;

export type ProjectOperationRegistration = z.infer<typeof ProjectOperationRegistration>;
export type ProjectOperationRun = z.infer<typeof ProjectOperationRun>;
export type ProjectOperationResult = z.infer<typeof ProjectOperationResult>;

export const ProjectDeploymentView = z.strictObject({ ready: z.boolean(), receipt: ProjectOperationReceipt });
export type ProjectOperationPolicyUpdate = z.infer<typeof ProjectOperationPolicyUpdate>;
