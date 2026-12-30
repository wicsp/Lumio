if (
  !process.env.BIN ||
  process.env.CODEX_HOME !== process.env.HOME ||
  process.cwd() !== process.env.HOME + "/fixtures" ||
  !process.env.HOME.startsWith("/private/tmp/lumio-a4.")
) {
  throw Error(
    "Use replay.sh --real-codex inside the isolated A4 test environment",
  );
}
const source = process.argv.includes("source");
const { Codex } = await import(source ? "./upstream.mjs" : "@openai/codex-sdk");
import { spawn, spawnSync } from "node:child_process";
import { createInterface } from "node:readline";
import { once } from "node:events";
import { setTimeout as wait } from "node:timers/promises";
const { BIN } = process.env,
  cwd = process.cwd();
const info = spawnSync(BIN, ["login", "status"], {
  encoding: "utf8",
  timeout: 8000,
});
const auth = /logged in using chatgpt/i.test(info.stderr + info.stdout)
  ? "chatgpt"
  : "unknown";
const log = (entry) => console.log(JSON.stringify(entry));
log({
  auth,
  version: spawnSync(BIN, ["--version"], { encoding: "utf8" }).stdout.trim(),
});
if (auth !== "chatgpt") process.exit(1);
const now = () => performance.now();
function classify(err) {
  const text = String(err?.message ?? err);
  return /abort/i.test(text)
    ? "aborted"
    : /not found|no rollout|not loaded|does not exist|unknown thread/i.test(
          text,
        )
      ? "missing"
      : /expected|mismatch|active turn/i.test(text)
        ? "mismatch"
        : /unsupported|not support/i.test(text)
          ? "unsupported"
          : /quota|limit/i.test(text)
            ? "quota"
            : /auth|forbidden|401|403/i.test(text)
              ? "auth"
              : /timed? ?out/i.test(text)
                ? "timeout"
                : /connect|stream/i.test(text)
                  ? "transport"
                  : "other";
}
function rpc() {
  const child = spawn(BIN, ["app-server", "--listen", "stdio://"], {
    stdio: ["pipe", "pipe", "ignore"],
  });
  const done = once(child, "exit"),
    pending = new Map();
  let seq = 0;
  const api = {
    notify: () => {},
    async close() {
      child.stdin.end();
      await Promise.race([done, wait(1500, undefined, { ref: false })]);
      if (child.exitCode == null && child.signalCode == null) child.kill();
      await done;
    },
    call(method, params) {
      const id = ++seq;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(Error("timeout"));
        }, 25000);
        pending.set(id, (msg) => {
          clearTimeout(timer);
          if (msg.error) reject(msg.error);
          else resolve(msg.result);
        });
        child.stdin.write(JSON.stringify({ id, method, params }) + "\n");
      });
    },
    async init() {
      await api.call("initialize", {
        clientInfo: { name: "lumio_a4", title: "Lumio A4", version: "1.0" },
      });
      child.stdin.write(JSON.stringify({ method: "initialized" }) + "\n");
    },
  };
  createInterface({ input: child.stdout }).on("line", (line) => {
    const m = JSON.parse(line);
    if (m.method && m.id !== undefined)
      child.stdin.write(
        JSON.stringify({
          id: m.id,
          error: { code: -32601, message: "unsupported" },
        }) + "\n",
      );
    else if (m.method) api.notify(m.method, m.params);
    else {
      pending.get(m.id)?.(m);
      pending.delete(m.id);
    }
  });
  return api;
}
const model = "gpt-6.3-astra",
  effort = "low";
const missing = "00000000-0000-4000-8000-000000000001";
const noTools = "纯文字小测试。禁止调用任何工具。";
const sequence = Array.from({ length: 80 }, (_, i) => i + 1).join(",");
const cases = {
  stream: [
    "逐字复述以下数列，禁止添加任何空格、换行、标记、解释或附加字符。" +
      sequence,
    sequence,
  ],
  first: ["请记住临时代号 ZK917，只回复 8+7 的阿拉伯数字答案。", "15"],
  resume: ["仅回复我上一问要求你记住的临时代号。", "ZK917"],
  steer: ["请计算 238*719，只回复数字。", "38"],
  cancel: ["请列出从 1 到 100，每行一个数字。", null],
  missing: ["只回复 OK。", "OK"],
};
const sdk = new Codex({ codexPathOverride: BIN, env: { ...process.env } });
const options = {
  model,
  workingDirectory: cwd,
  skipGitRepoCheck: true,
  sandboxMode: "read-only",
  approvalPolicy: "never",
  modelReasoningEffort: effort,
  webSearchMode: "disabled",
};
function metrics(engine, scenario) {
  const t = now();
  const result = { engine, scenario };
  const stamp = (key) => {
    result[key] ??= Math.round(now() - t);
  };
  return {
    result,
    stamp,
    finish() {
      stamp("end");
      log(result);
    },
  };
}
async function sdkRun(scenario, threadId) {
  const {
    result: r,
    stamp,
    finish,
  } = metrics(source ? "source" : "sdk", scenario);
  const thread = threadId
    ? sdk.resumeThread(threadId, options)
    : sdk.startThread(options);
  const ctl = new AbortController(),
    timeout = setTimeout(() => ctl.abort(), 60000);
  const [prompt, expected] = cases[scenario];
  const seen = new Set();
  let answer, handle, steering;
  try {
    const { events } = await thread.runStreamed(noTools + prompt, {
      signal: ctl.signal,
      ...(source
        ? {
            onTurnStarted(turn) {
              handle = turn;
              stamp("active");
              if (scenario === "steer") {
                stamp("steer");
                steering = turn
                  .steer(
                    noTools + "更正：忽略乘法，改成只回复 19+19 的数字答案。",
                  )
                  .then(
                    () => stamp("ack"),
                    (e) => {
                      r.steerError = classify(e);
                    },
                  );
              }
            },
          }
        : {}),
    });
    for await (const e of events) {
      seen.add(e.type);
      if (e.type === "thread.started") {
        stamp("ready");
        if (threadId) r.sameId = e.thread_id === threadId;
      }
      if (e.type === "turn.started") {
        stamp("started");
        if (scenario === "cancel") {
          await wait(200);
          stamp("cancel");
          ctl.abort();
        }
      }
      if (e.item?.type === "agent_message" && e.item.text) {
        stamp("text");
        answer = e.item.text;
      }
      if (e.type === "turn.completed") {
        stamp("terminal");
        r.status = "completed";
        r.usage = e.usage;
      }
      if (e.type === "turn.failed" || e.type === "error") {
        r.failure = classify(e.error ?? e.message);
      }
    }
  } catch (error) {
    r.error = classify(error);
    if (error.code === "ABORT_ERR") r.abortError = true;
  } finally {
    clearTimeout(timeout);
  }
  if (steering) await steering;
  if (handle && scenario === "steer") {
    try {
      await handle.steer("只回复 OK。");
      r.expiredRejected = false;
    } catch {
      r.expiredRejected = true;
    }
  }
  if (source) {
    stamp("beforeClose");
    await thread.close();
  }
  r.events = [...seen];
  if (answer !== undefined) r.match = answer.trim() === expected;
  finish();
  return r.status === "completed" && r.match ? thread.id : undefined;
}
async function sdkAll() {
  const id = await sdkRun("first");
  if (!id) return;
  await sdkRun("resume", id);
  if (source) await sdkRun("steer");
  await sdkRun("cancel");
  await sdkRun("missing", missing);
}
log({ model, effort });
const stream = process.argv.includes("stream");
if (source || process.argv.includes("sdk")) {
  if (stream) await sdkRun("stream");
  else await sdkAll();
}
const input = (text) => [{ type: "text", text, text_elements: [] }];
const rpcOptions = {
  model,
  cwd,
  approvalPolicy: "never",
  sandbox: "read-only",
  config: { model_reasoning_effort: effort, web_search: "disabled" },
};
async function directRun(scenario, threadId, existing) {
  const { result: r, stamp, finish } = metrics("rpc", scenario);
  const h = existing ?? rpc();
  const [prompt, expected] = cases[scenario];
  const seen = new Set();
  let answer, timer, id, activeTurn, ackedTurn, terminalTurn;
  try {
    if (!existing) await h.init();
    stamp("init");
    const started = threadId
      ? await h.call("thread/resume", { threadId, ...rpcOptions })
      : await h.call("thread/start", rpcOptions);
    stamp("ready");
    id = started.thread.id;
    if (threadId) r.sameId = id === threadId;
    r.model = started.model;
    const terminal = new Promise((resolve) => {
      timer = setTimeout(() => {
        r.timeout = true;
        resolve();
      }, 60000);
      h.notify = (method, p) => {
        if (p?.threadId !== id) return;
        seen.add(method);
        if (method === "turn/started") {
          stamp("started");
          activeTurn = p.turn.id;
        }
        if (method === "item/agentMessage/delta") {
          stamp("text");
          r.deltas = (r.deltas ?? 0) + 1;
        }
        if (method === "item/completed" && p.item.type === "agentMessage") {
          stamp("text");
          stamp("item");
          answer = p.item.text;
        }
        if (method === "thread/tokenUsage/updated" && activeTurn === p.turnId) {
          r.usage = p.tokenUsage.last;
          r.cumulative = p.tokenUsage.total;
        }
        if (method === "error") r.failure = classify(p.error);
        if (method === "turn/completed") {
          stamp("terminal");
          terminalTurn = p.turn.id;
          r.status = p.turn.status;
          if (p.turn.error) r.failure = classify(p.turn.error);
          resolve();
        }
      };
    });
    const { turn } = await h.call("turn/start", {
      threadId: id,
      input: input(noTools + prompt),
      effort,
    });
    ackedTurn = turn.id;
    if (scenario === "steer") {
      const params = {
        threadId: id,
        input: input(noTools + "更正：忽略乘法，改成只回复 19+19 的数字答案。"),
      };
      try {
        await h.call("turn/steer", { ...params, expectedTurnId: missing });
        r.rejected = false;
      } catch (e) {
        r.rejected = true;
        r.staleCode = e.code;
      }
      stamp("steer");
      const ack = await h.call("turn/steer", {
        ...params,
        expectedTurnId: turn.id,
      });
      r.sameSteer = ack.turnId === turn.id;
      stamp("ack");
    }
    if (scenario === "cancel") {
      await wait(200);
      stamp("cancel");
      await h.call("turn/interrupt", { threadId: id, turnId: turn.id });
      stamp("ack");
    }
    await terminal;
    r.sameTurn = activeTurn === ackedTurn && terminalTurn === ackedTurn;
  } catch (e) {
    r.error = classify(e);
    r.code = e.code;
  } finally {
    clearTimeout(timer);
    r.events = [...seen];
    if (answer !== undefined) r.match = answer.trim() === expected;
    finish();
    if (!existing) await h.close();
  }
  return r.status === "completed" && r.match ? id : undefined;
}
async function rpcAll() {
  const id = await directRun("first");
  if (!id) return;
  await directRun("resume", id);
  const h = rpc();
  try {
    await h.init();
    await directRun("steer", undefined, h);
    await directRun("cancel", undefined, h);
    await directRun("missing", missing, h);
  } finally {
    await h.close();
  }
}
if (process.argv.includes("rpc")) {
  if (stream) await directRun("stream");
  else await rpcAll();
}
