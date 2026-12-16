import { uploadReading } from "../src/reading-upload.ts";
import { readingAPI, runReader } from "../src/reader.ts";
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
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      expect(new URL(request.url).pathname).toBe("/v2/runtime/reading");
      const { job } = ReadingInvocation.parse(await request.json());
      count++;
      return Response.json({ job, accepted: true });
    },
  });
  const config = readConfig({
    LUMIO_HUB_URL: server.url.href,
    LUMIO_TOKEN: "synthetic",
    LUMIO_RUNTIME_NAME: "server",
    LUMIO_RUNTIME_STATE_DIR: dir,
  });
  const executor = new Executor(queue, config, {}, () => {});
  try {
    const spec = JobSpec.parse({
      protocol_version: 2,
      id: "job_00000000000000000000000003",
      runtime: "act_00000000000000000000000002",
      lease: "synthetic_lease_01",
      run: { kind: "reading" },
      workdir: "~",
      timeout_seconds: 10,
      created: new Date().toISOString(),
    });
    expect(SubmitJob.safeParse({ runtime: "server", run: spec.run }).success).toBe(false);
    queue.receive([spec]);
    executor.pump();
    expect(queue.heartbeat().running).toHaveLength(0);
    queue.ack([spec.id]);
    executor.pump();
    for (let i = 0; i < 100 && !queue.outbox().length; i++) await Bun.sleep(10);
    expect(queue.outbox()[0]?.status).toBe("done");
    expect(queue.outbox()[0]?.report).toBeUndefined();
    expect(count).toBe(1);
  } finally {
    await executor.shutdown();
    server.stop(true);
    queue.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("opt-in Runtime reading sends a bounded prompt only to its locally pinned API and returns citations under the lease", async () => {
  const dir = await mkdtemp(join(tmpdir(), "reading-api-"));
  const queue = new Queue(dir);
  const packet = {
    job: "job_00000000000000000000000004",
    model: "fixture",
    system: "No tools",
    input: "Synthetic article",
    route: { method: "runtime-api" as const, fingerprint: "" },
  };
  const output = JSON.stringify({ answer: "example", citations: [1] });
  let calls = 0,
    received = "";
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if (new URL(request.url).pathname === "/v1/chat/completions") {
        calls++;
        expect(request.headers.get("Authorization")).toBe("Bearer synthetic-provider");
        expect(((await request.json()) as { model: string }).model).toBe("fixture");
        return Response.json({ choices: [{ message: { content: output } }] });
      }
      const input = ReadingInvocation.parse(await request.json());
      expect(request.headers.get("Authorization")).toBe("Bearer synthetic-runtime");
      if (!input.output) return Response.json(packet);
      received = input.output;
      return Response.json({ job: input.job, accepted: true });
    },
  });
  const env = {
    LUMIO_READING_API_BASE: server.url.href + "v1",
    LUMIO_READING_API_MODEL: "fixture",
    LUMIO_READING_API_KEY: "synthetic-provider",
  };
  packet.route.fingerprint = readingAPI(env)!.fingerprint;
  const config = readConfig({
    LUMIO_HUB_URL: server.url.href,
    LUMIO_TOKEN: "synthetic-runtime",
    LUMIO_RUNTIME_NAME: "lab",
    LUMIO_RUNTIME_STATE_DIR: dir,
  });
  const executor = new Executor(queue, config, env, () => {});
  try {
    await expect(
      runReader(packet, { ...env, LUMIO_READING_API_REVISION: "2" }, dir, undefined, new AbortController().signal),
    ).rejects.toThrow();
    expect(calls).toBe(0);
    const spec = JobSpec.parse({
      protocol_version: 2,
      id: packet.job,
      runtime: "act_00000000000000000000000002",
      lease: "synthetic_lease_01",
      run: { kind: "reading", step: "worker" },
      workdir: "~",
      timeout_seconds: 10,
      created: new Date().toISOString(),
    });
    queue.receive([spec]);
    queue.ack([spec.id]);
    executor.pump();
    for (let i = 0; i < 100 && !queue.outbox().length; i++) await Bun.sleep(10);
    expect(queue.outbox()[0]?.status).toBe("done");
    expect(calls).toBe(1);
    expect(received).not.toBe(output);
    const result = queue.outbox()[0]!;
    await expect(uploadReading(queue,result,async()=>new Response(null,{status:503}))).rejects.toThrow();
    const reopened = new Queue(dir);
    try {
      expect(reopened.readingOutput(packet.job)).toBe(output);
      await expect(uploadReading(reopened,result,async()=>Response.json({job:"wrong",accepted:true}))).rejects.toThrow();
      const settled = await uploadReading(reopened,result,(path,body)=>fetch(new URL(path,server.url),{
        method:"POST",headers:{Authorization:"Bearer synthetic-runtime"},body:JSON.stringify(body)
      }));
      expect(settled.status).toBe("done");
      expect(queue.readingOutput(packet.job)).toBeUndefined();
      expect(await uploadReading(queue,settled,async()=>{ throw Error("duplicate"); })).toEqual(settled);
      expect(calls).toBe(1);
    } finally { reopened.close(); }
    expect(received).toBe(output);
    expect(JSON.stringify(queue.outbox())).not.toContain("Synthetic article");
  } finally {
    await executor.shutdown();
    server.stop(true);
    queue.close();
    await rm(dir, { recursive: true, force: true });
  }
});
