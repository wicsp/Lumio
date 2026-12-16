import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ReadingInvocation, JobSpec, SubmitJob } from "@lumio/schema";
import { readConfig } from "../src/config.ts";
import { Executor } from "../src/executor.ts";
import { Queue } from "../src/queue.ts";

test("reading runs only after acknowledgment and keeps the report out of the Runtime outbox", async () => {
  const dir = await mkdtemp(join(tmpdir(), "reading-runtime-"));
  const queue = new Queue(dir);
  let count = 0;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    expect(new URL(request.url).pathname).toBe("/v2/runtime/reading");
    const { job } = ReadingInvocation.parse(await request.json());
    count++;
    return Response.json({ job, accepted: true });
  } });
  const config = readConfig({ LUMIO_HUB_URL: server.url.href, LUMIO_TOKEN: "synthetic", LUMIO_RUNTIME_NAME: "server", LUMIO_RUNTIME_STATE_DIR: dir });
  const executor = new Executor(queue, config, {}, () => {});
  try {
    const spec = JobSpec.parse({ protocol_version: 2, id:"job_00000000000000000000000003",
      runtime:"act_00000000000000000000000002", lease:"synthetic_lease_01", run:{kind:"reading"},workdir:"~",
      timeout_seconds: 10, created:new Date().toISOString() });
    expect(SubmitJob.safeParse({runtime:"server",run:spec.run}).success).toBe(false);
    queue.receive([spec]);
    executor.pump();
    expect(queue.heartbeat().running).toHaveLength(0);
    queue.ack([spec.id]);
    executor.pump();
    for (let i=0; i<100 && !queue.outbox().length; i++) await Bun.sleep(10);
    expect(queue.outbox()[0]?.status).toBe("done");
    expect(queue.outbox()[0]?.report).toBeUndefined();
    expect(count).toBe(1);
  } finally {
    await executor.shutdown();
    server.stop(true);
    queue.close();
    await rm(dir,{recursive:true,force:true});
  }
});
