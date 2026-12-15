import { expect, test } from "bun:test";
import { createClient } from "../src/index.ts";

test("only an advertising desk endpoint enables scene fields, including after a downgrade", async () => {
  let enabled = true;
  const client = createClient({ url: "http://localhost", fetch: (async () => Response.json({ revision: 1, desks: {} },
    { headers: enabled ? { "X-Lumio-Desk-Scene": "1", "X-Lumio-Topics":"1" } : {} })) as unknown as typeof fetch });
  expect(client.supportsDeskScene()).toBe(false);
  expect(client.supportsTopics()).toBe(false);
  await client.deskState();
  expect(client.supportsDeskScene()).toBe(true);
  expect(client.supportsTopics()).toBe(true);
  enabled = false;
  await client.deskState();
  expect(client.supportsDeskScene()).toBe(false);
  expect(client.supportsTopics()).toBe(false);
});
