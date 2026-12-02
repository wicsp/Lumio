import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JobSpec } from "@lumio/schema";
import { readConfig } from "../src/config.ts";
import { Executor } from "../src/executor.ts";
import { Queue } from "../src/queue.ts";

test("Pi model failures override exit zero unless a retry recovers", async () => {
  const temp = await mkdtemp(join(tmpdir(), "lumio-pi-terminal-"));
  const originalEntry = process.argv[1];
  const queue = new Queue(temp);
  const config = readConfig({ LUMIO_HUB_URL: "http://localhost", LUMIO_TOKEN: "synthetic", LUMIO_RUNTIME_NAME: "test", LUMIO_RUNTIME_MAX_CONCURRENT: "2", LUMIO_RUNTIME_STATE_DIR: temp });
  const executor = new Executor(queue, config, { HOME: temp, PATH: temp }, () => {}, [{ name: "pi", version: "1.5.0", sandbox: "none" }]);
  try {
    await writeFile(join(temp, "pi"), `#!${process.execPath}
const emit = (event) => console.log(JSON.stringify(event));
const assistant = (stopReason, fields) => emit({ type: "message_end", message: { role: "assistant", stopReason, ...fields } });
emit({ type: "agent_start" });
assistant("error", { errorMessage: "Connection error. Synthetic provider detail." });
emit({ type: "auto_retry_start" });
if (process.argv.includes("recover")) assistant("stop", { content: [{ type: "text", text: "Successful retry" }] });
else assistant("error", { errorMessage: "Connection error. Synthetic provider detail." });
`, { mode: 0o700 });
    const created = new Date().toISOString();
    const jobs = ["fail", "recover"].map((prompt, index) => JobSpec.parse({
      protocol_version: 2, id: `job_0000000000000000000000000${index + 1}`, runtime: "act_00000000000000000000000001",
      lease: "synthetic-test-lease", workdir: temp, timeout_seconds: 20, created,
      run: { kind: "agent", engine: "pi", prompt, hooks: { after: {
        argv: [process.execPath, "-e", `await Bun.write(${JSON.stringify(join(temp, prompt + ".after"))}, Bun.file(process.env.LUMIO_REPORT_FILE))`],
      } } },
    }));
    queue.receive(jobs);
    queue.ack(jobs.map(job => job.id));
    process.argv[1] = new URL("../src/main.ts", import.meta.url).pathname;
    executor.pump();
    const deadline = Date.now() + 10_000;
    while (queue.outbox().length < 2 && Date.now() < deadline) await Bun.sleep(25);
    const results = new Map(queue.outbox().map(result => [result.job, result]));
    const failed = results.get(jobs[0]!.id);
    expect(failed).toMatchObject({ status: "failed", exit_code: 0, report: "" });
    expect(failed?.error).toMatch(/Pi could not connect to its model|Pi 无法连接模型/);
    expect(failed?.error).not.toContain("Synthetic provider detail");
    expect(results.get(jobs[1]!.id)).toMatchObject({ status: "done", exit_code: 0, report: "Successful retry" });
    expect(await Bun.file(join(temp, "fail.after")).exists()).toBe(false);
    expect(await readFile(join(temp, "recover.after"), "utf8")).toBe("Successful retry");
  } finally {
    process.argv[1] = originalEntry!;
    await executor.shutdown();
    queue.close();
    await rm(temp, { recursive: true, force: true });
  }
});
