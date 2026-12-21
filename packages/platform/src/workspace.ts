import { createHash } from "node:crypto";
import type { WorkspaceProgram, WorkspaceResult } from "@lumio/schema";

export function workspaceDigest(content: string) {
  return createHash("sha256").update(content).digest("hex");
}

// Use a fresh interpreter for every sample and invocation. No guest handle is
// ever evaluated, inspected as an object or passed to a host function.
export async function runWorkspaceScript(program: WorkspaceProgram): Promise<WorkspaceResult> {
  const digest = workspaceDigest(program.content);
  if (digest !== program.digest) return {ok:false, digest, error:"digest_mismatch"};
  try {
    const { newQuickJSWASMModuleFromVariant } = await import("quickjs-emscripten-core");
    const { default: variant } = await import("@jitl/quickjs-singlefile-cjs-release-sync");
    const wasm = await newQuickJSWASMModuleFromVariant(variant);
    using runtime = wasm.newRuntime();
    runtime.setMemoryLimit(4 * 1024 * 1024);
    runtime.setMaxStackSize(160 * 1024);
    const deadline = performance.now() + 80;
    runtime.setInterruptHandler(() => performance.now() >= deadline);
    using ctx = runtime.newContext();
    const source = `"use strict";JSON.stringify((function(input){\n${program.content}\n})(${JSON.stringify(program.input)}))`;
    const result = ctx.evalCode(source, "workspace.js", {type:"global"});
    if (result.error) {
      result.error.dispose();
      return {ok:false, digest, error:performance.now() >= deadline ? "limit" : "execution_failed"};
    }
    using value = result.value;
    if (ctx.typeof(value) !== "string") return {ok:false, digest, error:"invalid_result"};
    const json = ctx.getString(value);
    if (json.length > 8192) return {ok:false, digest, error:"limit"};
    JSON.parse(json);
    return {ok:true, digest, json};
  } catch {
    return {ok:false, digest, error:"execution_failed"};
  }
}
