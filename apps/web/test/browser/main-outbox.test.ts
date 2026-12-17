import { expect, test } from "bun:test";
import { MainInput, MainInputPage } from "@lumio/schema";
import { deliverInputs, pendingInputs, type DraftInput } from "../../src/client/main-outbox.ts";
import type { Client } from "../../src/client/api.ts";

const conversation = "conv_00000000000000000000000001";
const sent = "2026-12-17T12:30:00Z";
const signal = new AbortController().signal;
const draft = (i: number): DraftInput => ({
  request_id: "synthetic-input-" + i,
  sent,
  message: "Synthetic " + i,
  focus: {
    selected: [],
    scene: {
      desk: i % 2 ? "free" : "desk_00000000000000000000000002",
      revision: i,
      captured_at: sent,
      timezone: "UTC",
      displayed: [],
    },
  },
  files: i === 0 ? [new File(["sample"], "a.txt"), new File(["sample"], "b.txt")] : [],
});

test("offline burst and refresh preserve source order, even if acceptance and attachment replies are lost", async () => {
  const local = Array.from({ length: 20 }, (_, i) => draft(i));
  local[4]!.reply_to={request_id:local[1]!.request_id,role:"user"};
  local[4]!.route={kind:"research",job:"job_00000000000000000000000001"};
  const box = {
    list: async () => local.slice(),
    remove: async (id: string) => {
      local.splice(
        local.findIndex((x) => x.request_id === id),
        1,
      );
    },
  };
  const seen = new Map<string, MainInput>();
  const uploaded: number[] = [];
  let offline = true,
    loseReply = true;
  const client: Pick<Client, "mainInputs" | "submitMaterial"> = {
    async mainInputs(cmd) {
      if (cmd.action !== "accept") throw new Error();
      const { action, ...data } = cmd;
      const input = MainInput.parse(data);
      seen.set(input.request_id, input);
      if (offline) throw Error("lost");
      return MainInputPage.parse({
        items: [
          {
            request_id: cmd.request_id,
            seq: seen.size,
            accepted: sent,
            attachments: input.attachments,
            status: "waiting",
            uploaded: input.attachments ? uploaded : [],
          },
        ],
        more: false,
      });
    },
    async submitMaterial(file) {
      expect(seen.size).toBe(20);
  expect(seen.get("synthetic-input-4")?.route).toEqual({kind:"research",job:"job_00000000000000000000000001"});
      uploaded.push(file.index);
      if (loseReply) throw Error("lost");
      return { kind: "file", file: file.index, name: file.name, state: "stored" };
    },
  };
  const sync = () =>
    deliverInputs(
      client,
      box,
      conversation,
      signal,
      async () => {},
      async () => "c2FtcGxl",
    );
  await expect(sync()).rejects.toThrow("lost");
  expect(local.length).toBe(20);
  offline = false;
  await expect(sync()).rejects.toThrow("lost");
  expect(local.length).toBe(1);
  expect([...seen.values()].map((x) => x.focus?.scene?.revision)).toEqual(Array.from({ length: 20 }, (_, i) => i));
  loseReply = false;
  await sync();
  expect(local.length).toBe(0);
  expect(uploaded).toEqual([0, 1]);
  expect(seen.size).toBe(20);
});

test("recovery follows the pending cursor beyond the latest 40 messages", async () => {
  const rows = await pendingInputs(
    {
      async mainInputs(cmd) {
        if (cmd.action !== "list" || !cmd.pending || !cmd.text) throw Error();
        const seq = cmd.after ? 41 : 1;
        const { files, ...fields } = draft(seq);
        return MainInputPage.parse({
          items: [
            {
              seq,
              accepted: sent,
              request_id: fields.request_id,
              status: "waiting",
              attachments: 0,
              uploaded: [],
              input: { conversation, ...fields, attachments: 0 },
            },
          ],
          more: seq === 1,
        });
      },
    },
    conversation,
  );
  expect(rows.map((r) => r.seq)).toEqual([1, 41]);
});
