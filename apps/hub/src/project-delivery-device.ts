import type { ProjectOperationRegistration, RuntimeInfo } from "@lumio/schema";
import { githubProjectRepo, type GitHubProjectBinding } from "./github-project-app.ts";

export type DeliveryRunner = { runtime: string; registration: ProjectOperationRegistration };

export function isDeliveryDevelopmentDevice(runtime: RuntimeInfo) {
  return runtime.registration.engines.some(engine => engine.name === "codex" && engine.sandbox === "os");
}

export function deliveryDeviceEntries(dev: RuntimeInfo, devices: RuntimeInfo[], binding: GitHubProjectBinding) {
  const repo = binding.repo.toLowerCase();
  const matching = (device: RuntimeInfo, kind: "commit" | "publish" | "check", repository?: string): DeliveryRunner | undefined => {
    if (!device.online) return;
    const registration = device.registration.project_operations?.find(entry => entry.ready && entry.kind === kind
      && (!repository || entry.repository === repository) && githubProjectRepo(entry.repository)?.toLowerCase() === repo
      && (kind === "commit" || entry.github_app) && (kind !== "publish" || entry.main === binding.main));
    if (registration) return { runtime: device.actor, registration };
  };

  const commit = matching(dev, "commit");
  if (!commit) return;
  const dedicated = (kind: "publish" | "check", suffix: string) => {
    const available = devices.filter(device => device.registration.name === dev.registration.name + suffix && !device.registration.engines.length)
      .flatMap(device => matching(device, kind, commit.registration.repository) ?? []);
    if (available.length === 1) return available[0];
  };
  const publish = dedicated("publish", "-delivery");
  const check = dedicated("check", "-check");
  if (publish && check && publish.runtime !== check.runtime) return { commit, publish, check };
}
