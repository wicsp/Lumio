import { expect, test } from "bun:test";
import { deliveryCallback } from "../src/client/delivery-callback.ts";

test("GitHub callbacks are matched to the pending tab and project, including cancel", () => {
  const state = "a".repeat(43);
  const project = "prj_01M6GN6T6V6GQQM3E0240RYJK7";
  const pending = state + "/" + project;
  const callback = new URL("https://example.invalid/?state=" + state + "&code=test-code");
  expect(deliveryCallback(callback, pending)).toEqual({ project, command: { action: "finish", state, code: "test-code" } });
  expect(deliveryCallback(new URL(callback.href + "&state=" + state), pending)).toBeUndefined();
  expect(deliveryCallback(new URL(callback.href + "&error=access_denied"), pending)).toEqual({ project, command: undefined });
  expect(deliveryCallback(callback, null)).toBeUndefined();
  expect(deliveryCallback(callback, "b".repeat(43) + "/" + project)).toBeUndefined();
  expect(deliveryCallback(callback, state + "/../../wrong")).toBeUndefined();
  expect(deliveryCallback(new URL("https://example.invalid/?error=access_denied&state=" + state), pending))
    .toEqual({ project, command: undefined });
});
