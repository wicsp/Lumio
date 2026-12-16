import { ReadingAck, ReadingInvocation, type JobResult } from "@lumio/schema";
import type { Queue } from "./queue.ts";

/** Run under the normal outbox backoff. Never re-enter the model or send the output in a public JobResult. */
export async function uploadReading(
  queue: Queue,
  result: JobResult,
  send: (path: string, body: unknown) => Promise<Response>,
) {
  const output = queue.readingOutput(result.job);
  if (!output) return result;
  const { job, lease } = result;
  const response = await send("/v2/runtime/reading", ReadingInvocation.parse({ job, lease, output }));
  if (response.ok) {
    if (ReadingAck.parse(await response.json()).job !== job) throw new Error("Reading acknowledgement mismatch");
  } else if ([400, 403, 404, 409, 410, 413, 422].includes(response.status)) {
    result = { ...result, status: "failed", error: "Reading output rejected" };
  } else throw new Error("Reading upload interrupted");
  queue.settleReading(result);
  return result;
}
