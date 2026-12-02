import { z } from "zod";
import { Timestamp, idOf } from "./common.ts";
import { ProjectOperationRepository } from "./project-operation.ts";

export const PROJECT_DELIVERY_SETUP_FEATURE = "project_delivery_setup";
export const HUB_GIT_DELIVERY_FEATURE = "hub_git_delivery";
const state = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const role = z.enum(["commit", "publish", "check"]);
const registration = z.strictObject({ entry: z.string().min(1).max(64), entry_version: z.string().min(1).max(120) });
const probeResult = z.enum(["ready", "missing-git", "checkout-unavailable", "repository-mismatch", "check-unavailable", "entry-changed"]);
export const ProjectDeliverySetupCommand = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("connect") }),
  z.strictObject({ action: z.literal("finish"), state, code: z.string().min(1).max(256).regex(/^[A-Za-z0-9_-]+$/) }),
  z.strictObject({ action: z.literal("prepare"), device: idOf("act") }),
  z.strictObject({ action: z.literal("enable"), auto_merge: z.boolean(), merge_stage: z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/).optional() }),
  z.strictObject({ action: z.literal("disconnect") }),
]);
const opaque = z.string().regex(/^[A-Za-z0-9_-]{1,256}$/);
const githubOwner = z.string().regex(/^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/i);
const appSlug = z.string().regex(/^[a-z0-9-]{1,100}$/);
export const GitHubAppImport = z.strictObject({
  slug: appSlug, client: opaque, secret: opaque, pem: z.string().min(1).max(16384),
});
export const InstanceGitHubCommand = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("register"), owner: githubOwner, organization: z.boolean().optional() }),
  z.strictObject({ action: z.literal("finish"), state, code: opaque }),
  z.strictObject({ action: z.literal("cancel"), state }),
  z.strictObject({ action: z.literal("import"), owner: githubOwner, credentials: GitHubAppImport }),
  z.strictObject({ action: z.literal("retry") }),
]);
export type InstanceGitHubCommand = z.infer<typeof InstanceGitHubCommand>;
export const InstanceGitHubView = z.strictObject({
  status: z.enum(["unconfigured", "waiting", "exchange-failed", "verify-failed", "save-pending", "configured", "busy"]),
  authorize_url: z.url({ protocol: /^https$/, hostname: /^github\.com$/ }).optional(),
  registration_state: state.optional(),
});
export type InstanceGitHubView = z.infer<typeof InstanceGitHubView>;
export const ProjectDeliverySetupView = z.strictObject({
  github: z.enum(["unavailable", "disconnected", "connected"]),
  repository: ProjectOperationRepository.optional(),
  instance_setup: z.literal(true).optional(),
  pairing_reference: z.string().regex(/^[a-f0-9]{32}$/).optional(),
  register_on_mac: z.literal(true).optional(),
  installation_required: z.literal(true).optional(),
  install_url: z.url({ protocol: /^https$/, hostname: /^github\.com$/ }).optional(),
  authorize_url: z.url({ protocol: /^https$/, hostname: /^github\.com$/ }).optional(),
  device_install_url: z.url({ protocol: /^https$/ }).optional(),
  devices: z.array(z.strictObject({ id: idOf("act"), name: z.string(), online: z.boolean() })),
  device: idOf("act").optional(),
  state: z.enum(["idle", "install-required", "probing", "failed", "ready", "enabled"]),
  checks: z.array(z.strictObject({ role, result: z.union([probeResult, z.literal("pending")]) })),
});
export const ProjectDeliveryBinding = z.strictObject({ project: idOf("prj"), main: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/),
  repository: ProjectOperationRepository, workdir: z.string().min(1) });
export type ProjectDeliveryBinding = z.infer<typeof ProjectDeliveryBinding>;
export const ProjectDeliveryDeviceProbe = z.strictObject({
  id: state, role, repository: ProjectOperationRepository, ...registration.shape,
  workdir: z.string().min(1).optional(),
  prepare: ProjectDeliveryBinding.pick({ project: true, main: true }).optional(),
});
export const ProjectDeliveryDeviceReport = z.strictObject({ id: state, result: probeResult });
export const ProjectGitHubCredential = z.strictObject({ token: z.string().min(1).max(1024), expires_at: Timestamp });
export type ProjectDeliverySetupCommand = z.infer<typeof ProjectDeliverySetupCommand>;
export type ProjectDeliverySetupView = z.infer<typeof ProjectDeliverySetupView>;
export type ProjectDeliveryDeviceProbe = z.infer<typeof ProjectDeliveryDeviceProbe>;
export type ProjectDeliveryDeviceReport = z.infer<typeof ProjectDeliveryDeviceReport>;
export type ProjectGitHubCredential = z.infer<typeof ProjectGitHubCredential>;

export const GitHubAccountCommand = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("connect") }),
  z.strictObject({ action: z.literal("finish"), state, code: opaque }),
  z.strictObject({ action: z.literal("disconnect"), fingerprint: state }),
  z.strictObject({ action: z.literal("invite") }),
  z.strictObject({ action: z.literal("join"), ticket: state }),
]);
export const GitHubAccountView = z.strictObject({
  status: z.enum(["owner-required","setup","disconnected","connected","reconnect","unavailable"]),
  login: githubOwner.optional(),
  repositories: z.array(z.strictObject({ id: z.number().int().positive(), name: z.string() })),
  projects: z.array(z.strictObject({ id: idOf("prj"), title: z.string() })),
  fingerprint: state.optional(), ticket: state.optional(),
  install_url: z.url({ protocol: /^https$/, hostname: /^github\.com$/ }).optional(),
  authorize_url: z.url({ protocol: /^https$/, hostname: /^github\.com$/ }).optional(),
});
export const GitHubProjectSelection = z.strictObject({
  repository_id: z.number().int().positive().nullable(), expected_revision: z.number().int().positive(),
});
export type GitHubAccountCommand = z.infer<typeof GitHubAccountCommand>;
export type GitHubAccountView = z.infer<typeof GitHubAccountView>;
export type GitHubProjectSelection = z.infer<typeof GitHubProjectSelection>;
