import { boot, receiverUrl } from "./receiver.mjs";
import assert from "node:assert/strict";
const flush = () => new Promise((resolve) => setImmediate(resolve));
const ticket = "T".repeat(43),
  mark = "foobar";
let frame = { mark, ticket, seq: 0, remaining: 0, card: { type: "ui.unmount", id: "lumio", rev: 0 } };
let calls = 0,
  offline = false,
  wait;
const h = await boot(async (url, options) => {
  assert.equal(url, receiverUrl);
  assert.equal(options.redirect, "error");
  assert.equal(options.credentials, "omit");
  calls++;
  if (calls > 1) assert.equal(JSON.parse(options.body).ticket, ticket);
  if (offline) throw Error("offline");
  if (wait) await wait;
  return Response.json(frame);
});
assert.equal(calls, 0);
h.pair("bad");
assert.equal(calls, 0);
h.pair("a".repeat(22));
await flush();
assert.equal(calls, 1);
const mount = {
  mark,
  seq: 1,
  remaining: 80000,
  card: {
    type: "ui.mount",
    id: "lumio",
    rev: 1,
    title: "L · 1/2",
    blocks: [{ kind: "text", bind: "a" }],
    data: { a: "第一行" },
  },
};
frame = mount;
h.tick();
await flush();
assert.equal(h.lens(), "L · 1/2第一行");
offline = true;
h.tick();
await flush();
assert.equal(h.lens(), "");
offline = false;
h.tick();
await flush();
assert.match(h.lens(), /第一行/);
h.hide();
assert.equal(h.lens(), "");
h.show();
h.tick();
await flush();
assert.match(h.lens(), /第一行/);
frame = { mark, seq: 2, remaining: 0, card: { type: "ui.unmount", id: "lumio", rev: 1 } };
h.tick();
await flush();
assert.equal(h.lens(), "");
frame = mount;
h.tick();
await flush();
assert.equal(h.lens(), "");
let release;
wait = new Promise((resolve) => {
  release = resolve;
});
frame = { ...mount, seq: 3, card: { ...mount.card, rev: 3 } };
h.tick();
h.stop();
release();
await flush();
assert.equal(h.lens(), "");
console.log("RPK OK · blank, pair, mount, offline, recover, hide, resume, unmount, stale, late after stop");
