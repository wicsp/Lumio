import { parseArgs } from "node:util";
import { randomUUID } from "node:crypto";
import { createClient } from "@lumio/api-client";
import { language } from "@lumio/platform";
import { ProjectOperationRequest, RequestId } from "@lumio/schema";
import { hubCredentials } from "./config.ts";
import { text as msg } from "./messages.ts";

export async function runProjectOperation(args: string[], log: (line: string) => void) {
  const [action, ...rest] = args;
  const { values, positionals } = parseArgs({
    args: rest, allowPositionals: true, options: { file: { type: "string" }, "request-id": { type: "string" }, json: { type: "boolean" } },
  });
  if (action === "request" && values.file && !positionals.length) {
    const operation = await Bun.file(values.file).json();
    const input = ProjectOperationRequest.parse({ request_id: values["request-id"] ?? randomUUID(), operation });
    log(JSON.stringify(await createClient({ ...hubCredentials(), language: language() }).requestProjectOperation(input)));
    return 0;
  }
  if (action === "status" && positionals.length === 1 && !values.file && !values["request-id"]) {
    const id = RequestId.parse(positionals[0]);
    log(JSON.stringify(await createClient({ ...hubCredentials(), language: language() }).projectOperationReceipt(id)));
    return 0;
  }
  throw new Error(msg("project-operation.usage"));
}
