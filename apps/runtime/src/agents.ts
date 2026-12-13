import { codexGitOptions } from "./stage.ts";
import { JobOutput } from "./job-output.ts";
import type { AgentRun, RuntimeRegistration } from "@lumio/schema";

/**
 * 现成 agent 的非交互适配器（ADR 0019 第 7 节、P2-3）。
 *
 * 每个适配器只做翻译：把一轮 AgentRun 变成 argv，执行后从输出里取出最后的汇报与会话编号。
 * 它们不经过 shell，stdin 一律是 /dev/null（由 worker 保证）。
 *
 * 普通任务以支持所需 CLI 参数的最低版本为基线。结构化输出仍按各适配器的格式解析。
 */
export type EngineName = AgentRun["engine"];
export type Sandbox = RuntimeRegistration["engines"][number]["sandbox"];

export interface AgentContext {
  /** 这一轮的私有文件目录（执行器状态目录下），用于 agent 写出最后的回复。 */
  lastMessageFile: string;
  skillFile?: string;
  skillText?: string;
  gitPaths?: readonly string[];
  structuredProgress?: boolean;
}

export interface Adapter {
  engine: EngineName;
  command: string;
  sandbox: Sandbox;
  minimumVersion: string;
  argv(run: AgentRun, ctx: AgentContext): string[];
  /** 从 stdout 与（可选的）最后回复文件中取出汇报与会话编号。取不到汇报时返回 undefined。 */
  parse(stdout: string, lastMessage: string | undefined, run: AgentRun): { report?: string; sessionId?: string };
}

export const CODEX_GIT_MINIMUM_VERSION = "0.166.0";

const codex: Adapter = {
  engine: "codex", command: "codex", sandbox: "os",
  minimumVersion: "0.160.0",
  argv(run, ctx) {
    // exec resume accepts configuration overrides even when its flag set differs from exec.
    const access = run.permissions?.access ?? "write";
    const mode = access === "read" ? "read-only" : access === "full" ? "danger-full-access" : "workspace-write";
    const sandbox = access !== "full" && ctx.gitPaths?.length ? ["--strict-config", ...codexGitOptions(ctx.gitPaths, access === "read", true)]
      : run.session?.resume ? ["-c", `sandbox_mode="${mode}"`] : ["--sandbox", mode];
    const common = [...(ctx.skillText ? ["-c", `developer_instructions=${JSON.stringify(ctx.skillText)}`,
      "-c", 'shell_environment_policy.inherit="all"', "-c", "shell_environment_policy.ignore_default_excludes=true",
      "-c", "sandbox_workspace_write.network_access=true"] : []),
      ...(run.permissions?.secrets?.length && !ctx.skillText ? ["-c", "shell_environment_policy.ignore_default_excludes=true"] : []),
      "-c", 'approval_policy="never"', "--skip-git-repo-check", ...sandbox, "--json", "--output-last-message", ctx.lastMessageFile,
      ...(run.model ? ["-m", run.model] : [])];
    return run.session?.resume
      ? ["exec", "resume", ...common, run.session.id, run.prompt]
      : ["exec", ...common, run.prompt];
  },
  parse(stdout, lastMessage, run) {
    let sessionId: string | undefined;
    for (const line of stdout.split("\n")) {
      try {
        const event = JSON.parse(line) as { type?: string; thread_id?: string; session_id?: string };
        if (event.type === "thread.started" && event.thread_id) sessionId = event.thread_id;
        else if (!sessionId && event.session_id) sessionId = event.session_id;
      } catch { /* 非 JSON 行忽略 */ }
    }
    return { report: lastMessage?.trim() || undefined, sessionId: sessionId ?? (run.session?.resume ? run.session.id : undefined) };
  },
};

const claude: Adapter = {
  engine: "claude-code", command: "claude", sandbox: "none",
  minimumVersion: "2.0.0",
  argv(run, ctx) {
    const session = run.session ? (run.session.resume ? ["--resume", run.session.id] : ["--session-id", run.session.id]) : [];
    // 无人值守：不允许交互式确认，否则一遇到权限询问就卡住。隔离级别如实声明为 none。
    return ["-p", run.prompt, ...(ctx.skillText ? ["--append-system-prompt", ctx.skillText] : []), "--output-format", "stream-json", "--verbose", "--permission-mode", "bypassPermissions",
      ...(run.model ? ["--model", run.model] : []), ...session];
  },
  parse(stdout) {
    // 流式输出的最后一条 result 包含报告；兼容同格式的单条测试结果。
    for (const line of stdout.split("\n").reverse()) {
      try {
        const result = JSON.parse(line) as { type?: string; result?: unknown; session_id?: unknown };
        if (result.type === "result") {
          return { report: typeof result.result === "string" ? result.result : undefined,
            sessionId: typeof result.session_id === "string" ? result.session_id : undefined };
        }
      } catch { /* 继续向前找 */ }
    }
    return {};
  },
};

export const PI_ACTIVITY_VERSION = "1.5.0";

const pi: Adapter = {
  engine: "pi", command: "pi", sandbox: "none",
  minimumVersion: "1.4.0",
  argv(run, ctx) {
    // pi 的 --session-id：不存在则新建，存在则打开，所以新建与继续用同一个参数。
    return ["-p", run.prompt, ...(ctx.structuredProgress ? ["--mode", "json"] : []), ...(ctx.skillFile ? ["--skill", ctx.skillFile] : []), ...(run.model ? ["--model", run.model] : []), ...(run.session ? ["--session-id", run.session.id] : [])];
  },
  parse(stdout, _last, run) {
    return { report: stdout.trim() || undefined, sessionId: run.session?.id };
  },
};

const antigravity: Adapter = {
  engine: "antigravity", command: "agy", sandbox: "none",
  minimumVersion: "1.5.30",
  argv(run, ctx) {
    const prompt = ctx.skillText ? ctx.skillText + "\n\n" + run.prompt : run.prompt;
    return ["--disable-slash-commands", "--sandbox", "--output-format", "stream-json",
      ...(run.model ? ["--model", run.model] : []),
      ...(run.session?.resume ? ["--conversation", run.session.id] : []), "--print", prompt];
  },
  parse(stdout) {
    const output = new JobOutput("antigravity", "");
    output.push(Buffer.from(stdout), true);
    return { report: output.report, sessionId: output.sessionId };
  },
};

export const ADAPTERS: Record<EngineName, Adapter> = { codex, "claude-code": claude, pi, antigravity };

/** 比较 x.y.z（忽略预发布与构建后缀里的数字以外部分）。 */
export function compareVersions(a: string, b: string): number {
  const parse = (v: string) => v.split(/[-+]/)[0]!.split(".").map((n) => Number(n));
  const [x, y] = [parse(a), parse(b)];
  for (let i = 0; i < 3; i++) { const d = (x[i] ?? 0) - (y[i] ?? 0); if (d) return Math.sign(d); }
  return 0;
}

export function versionSupported(adapter: Adapter, version: string): boolean {
  return compareVersions(version, adapter.minimumVersion) >= 0;
}

/** 提问约定（P2-3）：agent 在最后的回复里用这个标记写出问题。 */
const QUESTION = /<lumio-question>([\s\S]*?)<\/lumio-question>/;

export function splitQuestion(report: string): { report: string; question?: string } {
  const match = QUESTION.exec(report);
  if (!match) return { report };
  const question = match[1]!.trim();
  return { report: report.replace(QUESTION, "").trim(), ...(question ? { question } : {}) };
}
