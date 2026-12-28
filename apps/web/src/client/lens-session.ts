import type { LensStatus } from "@lumio/schema";
import type { createClient } from "@lumio/api-client";
type Client = ReturnType<typeof createClient>;
export type Connection = { state?: LensStatus; code?: string; seq: number; close?: () => void };
export const connections = new WeakMap<Client, Connection>();

export function forgetLens(client: Client) {
  const link = connections.get(client);
  link?.close?.();
  if (link?.state) void client.lens({ action: "stop", session: link.state.session }).catch(() => {});
  connections.delete(client);
}
