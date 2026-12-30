import { NativeRpc as Base } from "./rpc.ts";
import { NativeRpc as Candidate } from "./candidate.ts";
import { readFileSync, writeFileSync } from "node:fs";
const results: any = {
  bun: Bun.version,
  codex: Bun.spawnSync(["codex", "--version"]).stdout.toString().trim(),
};
const code = (e: any) =>
  e.reason ?? (e.message === "capacity" ? "capacity" : "error");
for (const [name, Cls] of Object.entries({
  base: Base,
  candidate: Candidate,
})) {
  const info: any = (results[name] = {});
  const rpc = (mode: string) =>
    new Cls(
      mode === "actual"
        ? ["codex", "app-server", "--listen", "stdio://"]
        : ["python3", "-I", "fixtures/peer.py", mode],
      process.cwd(),
      process.env,
      false,
    );
  for (const mode of [
    "normal",
    "delayed",
    "fragment",
    "ascii",
    "cjk",
    "unterminated",
    "tail",
    "disconnect",
  ]) {
    const counts: any = {};
    let oversized = 0,
      exitBeforeData = 0;
    if (mode === "disconnect") writeFileSync("marker", "");
    for (let i = 0; i < ({ normal: 12, delayed: 6 }[mode] ?? 1); i++) {
      const r = rpc(mode);
      let exited = false,
        first = true;
      r.child.on("exit", () => {
        exited = true;
      });
      r.child.stdout.on("data", () => {
        if (first && exited) exitBeforeData++;
        first = false;
      });
      let outcome;
      try {
        const v = await r.request(
          "probe",
          {},
          mode === "unterminated" ? 600 : 2000,
        );
        outcome =
          v.n === 1 &&
          v.payload === (mode === "cjk" ? "中".repeat(1500000) : "正常")
            ? "ok"
            : "unexpected";
      } catch (e) {
        outcome = code(e);
      }
      if ((r as any).oversized) oversized++;
      counts[outcome] = (counts[outcome] ?? 0) + 1;
      if (mode === "delayed") await Bun.sleep(100);
      await r.stop();
    }
    info[mode] = { counts, oversized, exitBeforeData };
    if (mode === "disconnect")
      info[mode].actions = readFileSync("marker", "utf8")
        .trim()
        .split("\n")
        .filter(Boolean).length;
  }
  for (const width of [32, 4]) {
    const r = rpc("pressure");
    let writes = 0,
      seenFalse = 0,
      blockedWrites = 0,
      blocked = false,
      peak = 0;
    const wr = r.child.stdin.write.bind(r.child.stdin);
    r.child.stdin.on("drain", () => (blocked = false));
    r.child.stdin.write = (...args: any[]) => {
      if (blocked) blockedWrites++;
      writes++;
      const ok = (wr as any)(...args);
      if (!ok) {
        seenFalse++;
        blocked = true;
      }
      peak = Math.max(peak, r.child.stdin.writableLength);
      return ok;
    };
    const counts: any = {},
      order: number[] = [];
    const invoke = async (n: number) => {
      let key;
      try {
        const v = await r.request(
          "buffer",
          { text: "x".repeat(128 * 1024) },
          4000,
        );
        order.push(v.n);
        key = v.n === n ? "ok" : "mismatch";
      } catch (e) {
        key = code(e);
      }
      counts[key] = (counts[key] ?? 0) + 1;
    };
    for (let batch = 0; batch < 32; batch += width)
      await Promise.all(
        Array.from({ length: width }, (_, i) => invoke(batch + i + 1)),
      );
    await r.stop();
    info["batch" + width] = {
      counts,
      writes,
      seenFalse,
      blockedWrites,
      peakWritableLength: peak,
      ascending: order.every((id, i) => i === 0 || id > order[i - 1]),
    };
  }
  for (const abort of name === "base" ? [false] : [false, true]) {
    writeFileSync("marker", "");
    const r = rpc("cancel");
    if (abort) (r as Candidate).abortQueued = true;
    const bulk = { text: "a".repeat(128 * 1024) };
    const first = Array.from({ length: 6 }, () =>
      r
        .request("buffer", bulk, 2000)
        .then((v) => v.n)
        .catch(code),
    );
    const tail = await r
      .request("action", {}, 50)
      .then((v) => "ok")
      .catch(code);
    const succeeded = (await Promise.all(first)).filter(
      (n) => typeof n === "number",
    ).length;
    const barrier = await r
      .request("barrier", {}, 2000)
      .then((v) => v.n)
      .catch(code);
    info[abort ? "abortQueued" : "noAbort"] = {
      succeeded,
      tail,
      barrier,
      actions: readFileSync("marker", "utf8").trim().split("\n").filter(Boolean)
        .length,
    };
    await r.stop();
  }
  const r = rpc("stale");
  try {
    await r.request("A", {}, 50).catch((e) => (info.first = code(e)));
    info.secondId = (await r.request("B", {}, 2000)).n;
  } finally {
    await r.stop();
  }
  const c = rpc("actual");
  const started = performance.now();
  try {
    await c.initialize();
    info.protocol = { init_ms: Math.round(performance.now() - started) };
    const v = await c.request("model/list", { limit: 20 }, 10000);
    info.protocol.count = Array.isArray(v.data) ? v.data.length : null;
  } catch (e) {
    info.protocolError = code(e);
  } finally {
    info.stopped = await c.stop();
  }
}
console.log(JSON.stringify(results, null, 2));
