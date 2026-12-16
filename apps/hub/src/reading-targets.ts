import { createHash } from "node:crypto";
import { ReadingTarget, type ReadingAPI, type ReadingWork, type NativeSession, type RuntimeInfo } from "@lumio/schema";
import type { HubStore } from "./store.ts";

export type Destination = {
  target: ReadingTarget;
  actor: string;
  route?: ReadingWork["route"];
};

/** The key is a selector for this exact version, never an authorization. */
export function destinations(
  hub: HubStore,
  now: Date,
  local: string | undefined,
  owner: string,
  profile: { model: string },
  native: NativeSession | undefined,
  endpoints: ReadingAPI[],
  split = true,
) {
  const result: Destination[] = [];
  const jobs = hub.executionStore.list({ open: true });
  function add(r: RuntimeInfo, model: string, revision: unknown, route?: ReadingWork["route"]) {
    const method = route?.method ?? "hub-api";
    const feature = method === "codex" ? "reading_codex" : method === "runtime-api" ? "reading_api" : "reading_split";
    const reg = r.registration;
    const key =
      "rd_" +
      createHash("sha256")
        .update(JSON.stringify([owner, r.actor, reg.version, reg.name, model, route, revision]))
        .digest("hex")
        .slice(0, 20);
    const capacity = r.concurrency?.effective ?? reg.max_concurrent;
    const busy = jobs.filter(
      (j) => j.spec.runtime === r.actor && (j.admitted || j.status === "running" || j.status === "assigned"),
    ).length;
    const accountAvailable = method === "codex" && native ? hub.agentConcurrency.nativeAvailable(native) : undefined;
    const unavailable =
      !r.online || now.getTime() - Date.parse(r.last_seen) > 45000
        ? "offline"
        : !reg.features?.includes("reading") || (split && (!reg.features.includes(feature) || !reg.features.includes("reading_split")))
          ? "upgrade required"
          : busy >= capacity
            ? "runtime busy"
            : accountAvailable === false
              ? "account busy"
              : undefined;
    result.push({
      actor: r.actor,
      route,
      target: ReadingTarget.parse({
        key,
        method,
        model,
        runtime: reg.name,
        seen: r.last_seen,
        capacity,
        busy,
        accountAvailable,
        unavailable,
      }),
    });
  }
  for (const r of hub.runtimes(now)) {
    if (r.registration.name === local) add(r, profile.model, profile);
    if (
      native?.connection_auth &&
      native.runtime === r.actor &&
      native.owner === owner &&
      native.connection.host === r.registration.name
    ) {
      const model = native.profile.model === "default" ? native.view.default_model : native.profile.model;
      if (model)
        add(r, model, [native.id, native.profile.revision, native.connection.revision], {
          method: "codex",
          owner,
          connection: native.connection.id,
          binding: native.connection_auth,
        });
    }
    for (const api of endpoints) {
      if (api.runtime === r.actor && api.owner === owner && api.fingerprint === r.registration.reading_api_fingerprint)
        add(r, api.model, api.fingerprint, { method: "runtime-api", fingerprint: api.fingerprint });
    }
  }
  return result;
}
