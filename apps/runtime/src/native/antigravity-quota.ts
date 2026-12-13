import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { AntigravityResult, type AntigravityIssue } from "@lumio/schema";
import { ADAPTERS, versionSupported } from "../agents.ts";
import { parseVersion } from "../engines.ts";
import { ClaudeQuotaScreen } from "./claude-quota-screen.ts";
import { NativeProcessScope } from "./process-scope.ts";

const failed = (issue: AntigravityIssue): AntigravityResult => ({ status: "failed", issue });
const fingerprint = (email: string) => createHash("sha256").update(email.toLowerCase()).digest("hex");
const emailPattern = /[\w.+-]+@[\w.-]+\.[a-z]{2,}/ig;

function identity(text: string) {
  const emails = new Set(text.match(emailPattern)?.map(fingerprint));
  return emails.size === 1 ? [...emails][0] : undefined;
}

export function parseAntigravityUsage(output: string, account?: string, credits?: string): AntigravityResult {
  try {
    const envelope = JSON.parse(output);
    const command = envelope?.command;
    if (envelope?.status !== "SUCCESS" || command?.name !== "usage" || envelope.num_turns !== 0) return failed("parse_error");
    const data = command.data;
    if (data.email !== undefined) {
      const observed = typeof data.email === "string" && identity(data.email);
      if (!observed) return failed("account_unverified");
      if (account && account !== observed) return failed("account_changed");
      account = observed;
    }
    if (!account) return failed("account_unverified");
    const windows = [];
    for (const group of data.groups ?? []) {
      if (typeof group.name !== "string" || !group.name.trim()) return failed("parse_error");
      for (const bucket of group.buckets) {
        const period = bucket.window;
        if (typeof period !== "string" || !period || typeof bucket.id !== "string" || !bucket.id) return failed("parse_error");
        const minutes = period === "5h" ? 300 : period === "weekly" ? 10080 : undefined;
        const fraction = bucket.remaining_fraction;
        if (fraction != null && (typeof fraction !== "number" || fraction < 0 || fraction > 1)) return failed("parse_error");
        windows.push({
          id: group.name + ":" + bucket.id + ":" + period,
          label: minutes ? group.name : group.name + " · " + period, minutes,
          used_percent: fraction == null ? undefined : 100 - fraction * 100,
          remaining_count: bucket.remaining_amount ?? undefined, resets_at: bucket.reset_time ?? undefined,
        });
      }
    }
    const balance = data.credits_remaining ?? credits;
    if (typeof balance === "number" && (!Number.isFinite(balance) || balance < 0 || balance > Number.MAX_SAFE_INTEGER)) return failed("parse_error");
    const result = AntigravityResult.safeParse({ status: "ready", account, windows,
      credits_remaining: typeof balance === "number" ? String(balance) : balance });
    return result.success ? result.data : failed("parse_error");
  } catch { return failed("parse_error"); }
}

type Panel = { account?: string; credits?: string };

export class CreditsPanel {
  private state: "start" | "menu" | "panel" = "start";
  private account?: string;

  observe(screen: string, write: (text: string) => void): Panel | undefined {
    if (/trust (this|the)|sign in|permission|approve|allow access|press (enter|return) to continue/i.test(screen)) return {};
    const account = screen.match(/LumioAccount:([a-f0-9]{64})\b/)?.[1];
    if (account && this.account && account !== this.account) return {};
    this.account ??= account;
    if (!this.account) return;
    const balance = screen.match(/\bAI (?:Premium )?Credits\s*:\s*([0-9]+(?:\.[0-9]+)?)(?=\s|$)/i)
      ?? (this.state === "panel" && /\bAI (?:Premium )?Credits\b/i.test(screen)
        ? screen.match(/\b(?:Active balance|Remaining credits|Credit balance)\s*:\s*([0-9]+(?:\.[0-9]+)?)(?=\s|$)/i) : null);
    if (balance) return { account: this.account, credits: balance[1] };
    if (this.state === "start" && /^\s*[❯>]\s*$/m.test(screen)) {
      this.state = "menu";
      write("/credits");
    } else if (this.state === "menu" && /^\s*(?:❯\s*)?\/credits\s+(?:Show|View|Manage|Open)\b.*\bcredits\b/im.test(screen)) {
      this.state = "panel";
      write("\r");
    }
  }

  timeout(): Panel { return { account: this.account }; }
}

async function readPanel(executable: string, cwd: string, env: NodeJS.ProcessEnv, signal: AbortSignal): Promise<Panel> {
  const command = 'email=$(/usr/bin/plutil -extract email raw -o - -) && case "$email" in *@*.*) printf "LumioAccount:"; printf "%s" "$email" | /usr/bin/tr A-Z a-z | /usr/bin/shasum -a 256 | /usr/bin/cut -c1-64;; esac';
  const settings = JSON.stringify({ statusLine: { type: "command", command, stack_with_default: true } });
  const screen = new ClaudeQuotaScreen();
  const panel = new CreditsPanel();
  const { promise, resolve } = Promise.withResolvers<Panel>();
  let bytes = 0, stopped = false;
  let quiet: ReturnType<typeof setTimeout> | undefined;
  const child = Bun.spawn([executable, "--sandbox", "--settings", settings], {
    cwd, env, terminal: { cols: screen.cols, rows: screen.rows, data(terminal, chunk) {
      if (stopped) return;
      if ((bytes += chunk.byteLength) > 262144) { resolve({}); return; }
      try {
        screen.feed(chunk);
        clearTimeout(quiet);
        quiet = setTimeout(() => {
          try {
            const result = panel.observe(screen.text(), text => terminal.write(text));
            if (result) resolve(result);
          } catch { resolve({}); }
        }, 120);
      } catch { resolve({}); }
    } },
  });
  const scope = new NativeProcessScope(child.pid);
  const abort = () => resolve({});
  const timer = setTimeout(() => resolve(panel.timeout()), 6000);
  signal.addEventListener("abort", abort, { once: true });
  if (signal.aborted) abort();
  void child.exited.then(abort, abort);
  try { return await promise; }
  finally {
    stopped = true;
    clearTimeout(timer);
    clearTimeout(quiet);
    signal.removeEventListener("abort", abort);
    child.terminal?.close();
    await scope.stop();
    if (child.exitCode === null) child.kill("SIGKILL");
    await child.exited.catch(() => {});
  }
}

export async function queryAntigravityQuota(stateDir: string, env: NodeJS.ProcessEnv, signal: AbortSignal, expected?: string): Promise<AntigravityResult> {
  const executable = Bun.which("agy", { PATH: env.PATH ?? "" });
  if (!executable) return failed("unsupported");
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(28000)]);
  const cwd = await mkdtemp(join(stateDir, "agy-usage-"));
  const clean = { HOME: env.HOME, PATH: env.PATH, LANG: "en_US.UTF-8", TMPDIR: cwd };
  async function run(args: string[], environment: NodeJS.ProcessEnv = clean) {
    const child = Bun.spawn([executable!, ...args], { env: environment, cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe",
      signal: deadline, killSignal: "SIGKILL" });
    async function read(stream: ReadableStream<Uint8Array>) {
      const chunks: Uint8Array[] = [];
      let size = 0;
      for await (const chunk of stream) {
        if ((size += chunk.byteLength) > 262144) { child.kill("SIGKILL"); throw new Error(); }
        chunks.push(chunk);
      }
      return Buffer.concat(chunks).toString("utf8");
    }
    const [output, error, code] = await Promise.all([read(child.stdout), read(child.stderr), child.exited]);
    return { output, error, code };
  }
  try {
    const version = await run(["--version"]);
    const actual = parseVersion(version.output.trim() || version.error.trim());
    if (version.code !== 0 || !actual || !versionSupported(ADAPTERS.antigravity, actual)) return failed("unsupported");
    const login = await run(["login", "--status"]);
    if (login.code !== 0) return failed("login_required");
    if (/api[ _-]?key/i.test(login.output + login.error)) return failed("unsupported");
    const account = identity(login.output + "\n" + login.error);
    if (expected && account && expected !== account) return failed("account_changed");
    const isolated = { ...clean, HOME: cwd, PATH: "/usr/bin:/bin", TERM: "xterm-256color" };
    const panel = process.platform === "darwin" && actual === "1.5.30" && (await run(["login", "--status"], isolated)).code === 0
      ? await readPanel(executable, cwd, isolated, deadline).catch((): Panel => ({})) : {};
    if (panel.account && account && panel.account !== account) return failed("account_changed");
    const usage = await run(["usage", "--json"], panel.account ? isolated : clean);
    if (deadline.aborted) return failed("timeout");
    if (usage.code !== 0) {
      const diagnostic = usage.error + usage.output;
      if (/429|rate limit|too many requests/i.test(diagnostic)) return failed("rate_limited");
      if (/api[ _-]?key|unsupported/i.test(diagnostic)) return failed("unsupported");
      if (/sign in|login required|not logged in/i.test(diagnostic)) return failed("login_required");
      return failed("parse_error");
    }
    const after = await run(["login", "--status"]);
    if (after.code !== 0) return failed("login_required");
    if (account !== identity(after.output + "\n" + after.error)) return failed("account_changed");
    const parsed = parseAntigravityUsage(usage.output, account ?? panel.account, panel.credits);
    return parsed.status === "ready" && expected && expected !== parsed.account ? failed("account_changed") : parsed;
  } catch { return failed(deadline.aborted ? "timeout" : "parse_error"); }
  finally { await rm(cwd, { recursive: true, force: true }); }
}
