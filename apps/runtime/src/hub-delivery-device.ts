import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { hubProjectEntries } from "@lumio/platform";
import { ProjectDeliveryBinding, type ProjectDeliveryDeviceProbe, type ProjectOperationEntry, type ProjectOperationRegistration } from "@lumio/schema";

type Binding = ProjectDeliveryBinding;
type Entry = { local: ProjectOperationEntry; public: ProjectOperationRegistration };

export class HubDeliveryDevice {
  private readonly file: string;
  constructor(private readonly state: string, private readonly env: NodeJS.ProcessEnv) {
    this.file = join(state, "hub-delivery-projects.json");
  }
  private bindings(): Binding[] {
    if (!existsSync(this.file)) return [];
    return ProjectDeliveryBinding.array().max(13).parse(JSON.parse(readFileSync(this.file, "utf8")));
  }
  private resolve(binding: Binding): Entry[] {
    const { repository, project, main, workdir } = binding;
    const ids = hubProjectEntries(project, repository, workdir, main);
    const checkout = this.checkout(workdir);
    const base = { checkout, repository }, identity = { name: "Lumio", email: "delivery@lumio.invalid" };
    const bun = Bun.which("bun", { PATH: this.env.PATH ?? "" });
    return [
      { public: ids.commit, local: { ...base, ...identity, kind: "commit", entry: ids.commit.entry } },
      { public: ids.publish, local: { ...base, ...identity, kind: "publish", main, entry: ids.publish.entry } },
      ...(bun ? [{ public: ids.check, local: { ...base, kind: "check" as const, bun: realpathSync(bun), entry: ids.check.entry } }] : []),
    ];
  }
  checkout(input: string) {
    const absolute = input.startsWith("~/") ? join(this.env.HOME ?? homedir(), input.slice(2)) : input;
    if (!isAbsolute(absolute)) throw new Error("Invalid project checkout");
    return absolute;
  }
  entries() { return this.bindings().flatMap(binding => this.resolve(binding)); }

  candidate(probe: ProjectDeliveryDeviceProbe) {
    if (!probe.prepare || !probe.workdir) return;
    const binding = { ...probe.prepare, repository: probe.repository, workdir: probe.workdir };
    return this.resolve(binding).find(entry => entry.public.kind === probe.role &&
      entry.public.entry === probe.entry && entry.public.entry_version === probe.entry_version);
  }

  remember(probe: ProjectDeliveryDeviceProbe, legacyCount: number) {
    if (!probe.prepare || !probe.workdir) return;
    const bindings = this.bindings();
    const next = { ...probe.prepare, repository: probe.repository, workdir: probe.workdir };
    const existing = bindings.find(row => row.project === next.project);
    if (existing && JSON.stringify(existing) === JSON.stringify(next)) return;
    const selected = [...bindings.filter(row => row.project !== next.project), next];
    if (selected.length * 3 + legacyCount > 40) throw new Error("Project registration limit reached");
    mkdirSync(this.state, { recursive: true, mode: 0o700 });
    const temp = this.file + "." + crypto.randomUUID();
    writeFileSync(temp, JSON.stringify(selected), { mode: 0o600, flag: "wx", flush: true });
    renameSync(temp, this.file);
  }
}
