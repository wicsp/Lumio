import { createHash } from "node:crypto";
import { ProjectHubDeliveryRequest, ProjectOperationResult } from "@lumio/schema";
import { DeliveryError, deliverProjectGit, deliveryCheckArchive, githubDelivery } from "@lumio/platform";
import { HubError } from "./errors.ts";
import type { ProjectDeliverySetup } from "./project-delivery-setup.ts";
import type { ProjectOperations } from "./project-operations.ts";
import type { HubStore, Identity } from "./store.ts";

const changed = () => new HubError("CONFLICT", { key: "project-operation.changed", args: [] });
export async function readHubDeliveryRequest(request: Request): Promise<unknown> {
  const limit = 16 * 1024 * 1024 + 4096;
  const invalid = () => new HubError("INVALID", { key: "project-operation.invalid", args: [] });
  if (!request.body || Number(request.headers.get("content-length")) > limit) throw invalid();
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) { await reader.cancel(); throw invalid(); }
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks, total).toString("utf8"));
  } catch { throw invalid(); }
  finally { reader.releaseLock(); }
}

export class HubGitDelivery {
  private readonly active = new Set<string>();
  constructor(private store: HubStore, private operations: ProjectOperations, private setup: ProjectDeliverySetup,
    private now: () => Date, private provider = githubDelivery) {
    store.db.exec("CREATE TABLE IF NOT EXISTS hub_git_deliveries(job TEXT PRIMARY KEY, digest TEXT NOT NULL, result TEXT)");
  }

  async execute(raw: unknown, identity: Identity, clientSignal: AbortSignal) {
    const request = ProjectHubDeliveryRequest.safeParse(raw);
    if (!request.success) throw new HubError("INVALID", { key: "project-operation.invalid", args: [] });
    const { job, lease, pack } = request.data;
    const leaseScope = () => this.operations.githubScope({ job, lease }, identity, this.now(), "hub");
    const target = leaseScope();
    const run = this.store.executionStore.get(job)?.spec.run;
    if (run?.kind !== "project-operation") throw changed();
    const op = run.request.operation;
    if ((op.kind === "publish") !== Boolean(pack) || !["publish", "merge", "check"].includes(op.kind)) throw changed();
    const authorize = () => this.setup.requireConnection(leaseScope());
    authorize();
    if (this.active.has(job)) throw changed();
    this.active.add(job);
    try {
      const hash = createHash("sha256").update(pack ?? "").digest("hex");
      if (op.kind !== "check") {
        const saved = this.store.db.query<{ digest: string; result: string | null }, [string]>(
          "SELECT digest,result FROM hub_git_deliveries WHERE job=?").get(job);
        if (saved && saved.digest !== hash) throw changed();
        if (saved?.result) return ProjectOperationResult.parse(JSON.parse(saved.result));
        this.store.db.query("INSERT OR IGNORE INTO hub_git_deliveries(job,digest) VALUES(?,?)").run(job, hash);
      }
      const credential = await this.setup.mint(target, this.now());
      authorize();
      const signal = AbortSignal.any([clientSignal, AbortSignal.timeout(180_000)]);
      const provider = this.provider(target.repository, credential.token, fetch);
      if (op.kind === "check" && run.check_delivery) {
        const archive = await deliveryCheckArchive(target.repository, run.check_delivery, op.commit, provider, process.env, signal);
        if (archive.length > 48 * 1024 * 1024) throw changed();
        authorize();
        return { commit: op.commit, archive: archive.toString("base64") };
      }
      if ((op.kind !== "publish" && op.kind !== "merge") || !target.registration.main) throw changed();
      const entry = { repository: target.repository, main: target.registration.main, name: "Lumio", email: "delivery@lumio.invalid" };
      const result = await deliverProjectGit(entry, { pack: Buffer.from(pack ?? "", "base64") }, { id: job }, run,
        process.env, provider, () => {}, signal, authorize);
      this.store.db.query("UPDATE hub_git_deliveries SET result=? WHERE job=? AND digest=?").run(JSON.stringify(result), job, hash);
      return result;
    } catch (cause) {
      if (cause instanceof DeliveryError) throw new HubError(cause.reason === "unknown" ? "INTERNAL" : "CONFLICT",
        { key: "project-operation.unavailable", args: [] }, { reason: "delivery-" + cause.reason });
      throw cause;
    } finally { this.active.delete(job); }
  }
}
