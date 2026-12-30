import { expect, test } from "bun:test";
import { startInstalled } from "./desktop.ts";

test("desktop installation retries a stale LaunchServices target only when no process appeared", async () => {
  let calls = 0;
  await startInstalled("fixture", () => calls === 2, () => {
    if (++calls === 1) throw new Error("open failed: -609");
    return "";
  }, async () => {});
  expect(calls).toBe(2);
  let live = false;
  calls = 0;
  await startInstalled("fixture", () => live, () => {
    calls++;
    throw new Error("open failed: -609");
  }, async () => { live = true; });
  expect(calls).toBe(1);
});

test("desktop installation refuses a dead app and propagates other failures", async () => {
  await expect(startInstalled("fixture", () => false, () => "", async () => {})).rejects.toThrow("did not stay running");
  await expect(startInstalled("fixture", () => false, () => { throw new Error("denied"); }, async () => {})).rejects.toThrow("denied");
});
