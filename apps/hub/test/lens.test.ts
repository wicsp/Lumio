import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LensCommand, LensFrame, LensStatus } from "@lumio/schema";
import { HubStore } from "../src/store.ts";
import { readConfig } from "../src/config.ts";
import { startHub } from "../src/server.ts";

test("one-use display, isolated identities, late commands, acknowledgement, expiry and revocation", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lumio-lens-"));
  const store = await HubStore.open(dir);
  const owner = store.createActor("lens-test", "human");
  const token = store.createToken("phone", owner.name);
  const other = store.createToken("tablet", owner.name);
  const agent = store.createToken("robot", store.createActor("robot", "agent").name);
  store.close();
  const logs: string[] = [];
  let now = Date.now();
  const hub = await startHub(
    { ...readConfig({ LUMIO_STATE_DIR: dir }), port: 0, hostname: "127.0.0.1" },
    { log: (line) => logs.push(line), now: () => new Date(now) },
  );
  const post = (path: string, body: unknown, bearer?: string) =>
    fetch(new URL("/v2/lens/" + path, hub.server.url), {
      method: "POST",
      body: JSON.stringify(body),
      headers: { "Content-Type": "application/json", ...(bearer && { Authorization: "Bearer " + bearer }) },
    });
  const sender = async (cmd: LensCommand) => LensStatus.parse(await (await post("control", cmd, token)).json());
  const read = async (data: unknown) => LensFrame.parse(await (await post("receive", data)).json());
  try {
    const invite = { action: "invite" } as const;
    expect((await post("control", invite)).status).toBe(401);
    expect((await post("control", invite, agent)).status).toBe(403);
    const old = await sender(invite);
    now += 120001;
    expect((await post("receive", { code: old.code })).status).toBe(403);
    const { session, code } = await sender(invite);
    const status = { action: "status", session } as const;
    expect((await post("control", status, other)).status).toBe(404);
    const page = { number: 1, total: 2, rows: ["合成示例首行", "第二行"] };
    const send = { action: "show", session, seq: 1, page } as const;
    expect((await post("control", send, token)).status).toBe(403);
    const first = await read({ code });
    expect(first.card.type).toBe("ui.unmount");
    expect(first.mark).toBe(session.slice(-6));
    expect((await post("receive", { code })).status).toBe(403);
    const ticket = first.ticket!;
    expect((await post("control", status, ticket)).status).toBe(401);
    expect((await post("receive", { ticket, applied: 0, action: "show" })).status).toBe(400);
    expect((await sender(send)).applied).toBe(0);
    const frame = await read({ ticket, applied: 0 });
    expect(frame.card).toMatchObject({ type: "ui.mount", rev: 1, data: { a: page.rows[0], b: page.rows[1] } });
    await read({ ticket, applied: 1 });
    expect((await sender(status)).applied).toBe(1);
    now += 7000;
    expect((await sender(status)).online).toBeFalse();
    await sender({ ...send, seq: 2, page: { ...page, rows: ["末页"], number: 2 } });
    expect((await read({ ticket, applied: 1 })).card).toMatchObject({ rev: 2, data: { a: "末页" } });
    expect((await sender(status)).online).toBeTrue();
    await sender({ action: "clear", session, seq: 3 });
    expect((await sender(send)).showing).toBeFalse();
    expect((await read({ ticket, applied: 2 })).card).toEqual({ id: "lumio", type: "ui.unmount", rev: 2 });
    await sender({ ...send, seq: 4 });
    now += 90001;
    expect((await read({ ticket, applied: 4 })).card.type).toBe("ui.unmount");
    await sender({ action: "stop", session });
    expect((await post("receive", { ticket, applied: 4 })).status).toBe(403);
    const expire = await read({ code: (await sender(invite)).code });
    now += 1800001;
    expect((await post("receive", { ticket: expire.ticket, applied: 0 })).status).toBe(403);
    const revoked = await read({ code: (await sender(invite)).code });
    hub.store.revokeToken("phone");
    expect((await post("receive", { ticket: revoked.ticket, applied: 0 })).status).toBe(403);
    for (const secret of [token, code!, ticket, page.rows[0]!]) expect(logs.join("")).not.toContain(secret);
  } finally {
    await hub.stop(0);
    await rm(dir, { recursive: true, force: true });
  }
});

test("card input rejects out-of-range numbers, unsafe text and unrecognised fields", () => {
  const sample = { action: "show", session: "x".repeat(22), seq: 1 };
  for (const rows of [[], [" "], ["abc\n"], ["\u202e"], ["x".repeat(23)], Array(5).fill("x")])
    expect(LensCommand.safeParse({ ...sample, page: { number: 1, total: 1, rows } }).success).toBeFalse();
  expect(LensCommand.safeParse({ ...sample, page: { number: 2, total: 1, rows: ["a"] } }).success).toBeFalse();
});
