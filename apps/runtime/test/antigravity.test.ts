import { expect, test } from "bun:test";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { AgentRun, AntigravityResult } from "@lumio/schema";
import usage from "../../../fixtures/ai-usage/antigravity.json";
import { ADAPTERS } from "../src/agents.ts";
import { CreditsPanel, parseAntigravityUsage, queryAntigravityQuota } from "../src/native/antigravity-quota.ts";

test("Antigravity uses explicit argv and never substitutes intermediate or invalid results", () => {
  const adapter = ADAPTERS.antigravity;
  const run = AgentRun.parse({ kind: "agent", engine: "antigravity", prompt: "/credits", model: "fixture" });
  expect(adapter.argv(run, { lastMessageFile: "", skillText: "fixture skill" })).toEqual([
    "--disable-slash-commands", "--sandbox", "--output-format", "stream-json", "--model", "fixture", "--print", "fixture skill\n\n/credits",
  ]);
  const success = JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "done", conversation_id: "../unsafe" } });
  const failed = JSON.stringify({ event: "result", result: { status: "ERROR", response: "not a report" } });
  expect(adapter.parse(success, undefined, run)).toEqual({ report: "done", sessionId: undefined });
  expect(adapter.parse(success + "\n" + failed, undefined, run).report).toBeUndefined();
  expect(adapter.parse('{"event":"init"}', undefined, run).report).toBeUndefined();
});

test("Antigravity quota probe strips raw account details, preserves counts and clears temporary data", async () => {
  const root = await mkdtemp(join(tmpdir(), "agy-fixture-"));
  try {
    const executable = join(root, "agy");
    await writeFile(executable, `#!${process.execPath}
const call = process.argv.slice(2).join(" ");
if (call === "--version") console.log("1.5.31");
else if (call === "login --status") console.log("Signed in as fixture@example.invalid");
else if (call === "usage --json") console.log(JSON.stringify(${JSON.stringify(usage)}));
else process.exit(4);`, { mode: 0o700 });
    const query = (expected?: string) => queryAntigravityQuota(root, { PATH: root, HOME: root }, new AbortController().signal, expected);
    const result = AntigravityResult.parse(await query());
    expect(result).toMatchObject({ status: "ready", windows: [
      { label: "Synthetic group", minutes: 300, used_percent: 75, resets_at: "2026-12-14T10:00:00Z" },
      { minutes: 10080, remaining_count: 0 },
    ] });
    expect(JSON.stringify(result)).not.toContain("fixture@example.invalid");
    expect(await query("b".repeat(64))).toEqual({ status: "failed", issue: "account_changed" });
    expect(await readdir(root)).toEqual(["agy"]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("Antigravity does not estimate unknown amounts or sign in through a query", () => {
  const output = JSON.stringify(usage);
  expect(parseAntigravityUsage(output)).toEqual({ status: "failed", issue: "account_unverified" });
  expect(parseAntigravityUsage(output, "a".repeat(64), "0")).toMatchObject({ status: "ready", credits_remaining: "0" });
  expect(parseAntigravityUsage(output.replace("0.25", "1.2"), "a".repeat(64)).status).toBe("failed");
  expect(parseAntigravityUsage("not json", "a".repeat(64)).status).toBe("failed");
  const panel = new CreditsPanel();
  const keys: string[] = [];
  const write = (text: string) => { keys.push(text); };
  const marker = "LumioAccount:" + "d".repeat(64);
  expect(panel.observe("Trust this workspace?\n" + marker + "\n>", write)).toEqual({});
  panel.observe("> ", write);
  expect(keys).toEqual([]);
  panel.observe(marker + "\n>", write);
  panel.observe("> /credits", write);
  expect(keys).toEqual(["/credits"]);
  panel.observe("/credits  View your AI credits", write);
  expect(keys).toEqual(["/credits", "\r"]);
  expect(panel.observe("AI Premium Credits\nActive balance: 0", write)?.credits).toBe("0");
});
