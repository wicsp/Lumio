import { execFileSync } from "node:child_process";
import { runInNewContext } from "node:vm";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";

const file = fileURLToPath(new URL("../build/LumioLens.rpk", import.meta.url));
const read = (name) => execFileSync("/usr/bin/unzip", ["-p", file, name], { encoding: "utf8" });
const manifest = JSON.parse(read("manifest.json"));
assert.equal(manifest.package, "com.wicsp.lumiolens");
assert.deepEqual(manifest.permissions, []);
assert.equal(manifest.networkHosts.length, 1);
assert.match(manifest.networkHosts[0], /^[a-zA-Z0-9.-]+$/);
export const receiverUrl = "https://" + manifest.networkHosts[0] + "/v2/lens/receive";
const script = read("main.js");
assert.doesNotMatch(script, /lumio_[A-Za-z0-9_-]{43}|LUMIO_TOKEN|Bearer |assistant\/chat|storage\.set/);

export async function boot(fetch) {
  const timers = new Map(),
    buttons = [],
    text = [];
  let input, visible, current;
  const element = (type) => (props, build) => {
    build?.();
    if (type === "TextField") input = props.bind;
    if (type === "Text" && current === "glasses") text.push(props.str);
    return {
      style() {
        return this;
      },
      design() {
        return this;
      },
      onClick(fn) {
        buttons.push(fn);
        return this;
      },
      onDispose() {
        return this;
      },
    };
  };
  const rapp = {
    ...Object.fromEntries(
      ["Text", "TextField", "Scroll", "Column", "Stack", "Space", "Button"].map((k) => [k, element(k)]),
    ),
    UIScene: class {},
    Dimension: { percent: (n) => n },
    withUIConfigure(fn, args, setup) {
      const node = fn(...args);
      setup(node);
      return node;
    },
    state: (v) => ({
      get: () => v,
      set: (x) => {
        v = x;
      },
    }),
    appContext: {
      async runScene(Scene, { on }) {
        current = on;
        new Scene().buildContent();
      },
      onSceneVisibilityChanged(fn) {
        visible = fn;
        return () => {};
      },
    },
    phoneShell: { setPage: async () => {} },
    timers: {
      setTimeout(fn, ms) {
        timers.set(fn, ms);
        return fn;
      },
      clearTimeout(fn) {
        timers.delete(fn);
      },
    },
    AbortController,
    fetch,
  };
  runInNewContext(script, { rapp, __appRuntimeMeta: { argv: [] }, AbortController });
  await new Promise((resolve) => setImmediate(resolve));
  return {
    pair(code) {
      input.set(code);
      buttons[0]();
    },
    stop() {
      buttons[1]();
    },
    lens() {
      return text.map((s) => s.get()).join("");
    },
    hide() {
      visible({ target: "glasses", visible: false });
    },
    show() {
      visible({ target: "glasses", visible: true });
    },
    tick() {
      const [fn] = [...timers].sort((a, b) => a[1] - b[1])[0] ?? [];
      assert.ok(fn, "expected next poll");
      timers.delete(fn);
      fn();
    },
  };
}
