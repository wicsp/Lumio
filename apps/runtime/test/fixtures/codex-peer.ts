// Real pipe fixture. No user files, provider credentials or external services.
import { createInterface } from "node:readline";
import { spawn } from "node:child_process";
import { writeSync } from "node:fs";

const mode = process.argv[2];
if (mode === "slow") await Bun.sleep(300);
let writes = 0;
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (mode === "tool") {
    const send = (msg: unknown) => writeSync(1, JSON.stringify(msg) + "\n");
    const threadId = "thread",
      turnId = "turn";
    if (method === "turn/start") {
      send({ id, result: { turn: { id: turnId } } });
      send({
        method: "item/started",
        params: { threadId, turnId, item: { type: "commandExecution", id: "cmd" } },
      });
    } else if (method === "turn/steer") {
      if (params.threadId !== threadId || params.expectedTurnId !== turnId)
        send({ id, error: { code: -32600 } });
      else send({ id, result: { turnId } });
    } else if (method === "turn/interrupt") {
      send({ id, result: {} });
      send({ method: "turn/completed", params: { threadId, turn: { id: "stale", status: "interrupted" } } });
      await Bun.sleep(40);
      send({
        method: "item/completed",
        params: { threadId, turnId, item: { type: "commandExecution", id: "cmd", status: "failed" } },
      });
      send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "interrupted" } } });
    }
    continue;
  }
  if (method === "write") writes++;
  if (mode === "disconnect") {
    writeSync(1, JSON.stringify({ method: "acted", params: { writes } }) + "\n");
    process.exit(0);
  }
  if (mode === "overflow") {
    const chunk = Buffer.alloc(65536, 65);
    for (let i = 0; i < 65; i++) writeSync(1, chunk);
    await Bun.sleep(5000);
  }
  if (mode === "tail") {
    const bytes = Buffer.from(JSON.stringify({ id, result: { body: "中".repeat(1_500_000) } }));
    const cut = bytes.indexOf("中") + 1;
    writeSync(1, bytes.subarray(0, cut));
    await Bun.sleep(10);
    writeSync(1, bytes.subarray(cut));
    process.exit(0);
  }
  const data = JSON.stringify({ id, result: { writes, id } }) + "\r\n";
  if (mode === "delayed" || mode === "held") {
    const child = spawn(
      "/bin/sh",
      ["-c", mode === "held" ? "sleep 2" : 'sleep 0.08; printf "%s" "$1"', "fixture", data],
      { stdio: ["ignore", "inherit", "ignore"] },
    );
    child.unref();
    process.exit(0);
  }
  if (mode === "late" && id === 1) await Bun.sleep(200);
  writeSync(1, data);
}
