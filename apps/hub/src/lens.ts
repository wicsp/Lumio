import { createHash, randomBytes } from "node:crypto";
import { LensCommand, LensFrame, LensReceive, LensStatus } from "@lumio/schema";
import { boundedText } from "./bounded-body.ts";
import { HubError } from "./errors.ts";
import type { HubStore, Identity } from "./store.ts";

const digest = (s: string) => createHash("sha256").update(s).digest("hex");
const secret = (bytes = 16) => randomBytes(bytes).toString("base64url");
const invalid = () => new HubError("INVALID", { key: "ai.invalid", args: [] });
const denied = () => new HubError("FORBIDDEN", { key: "server.request_not_authorized", args: [] });
const missing = () => new HubError("NOT_FOUND", { key: "server.endpoint_not_found", args: [] });
type Link = {
  timer?: ReturnType<typeof setTimeout>;
  session: string;
  invite?: string;
  receiver?: string;
  expires: number;
  seen: number;
  applied: number;
  seq: number;
  until: number;
  card: LensFrame["card"];
};
const blank = (rev: number): LensFrame["card"] => ({ type: "ui.unmount", id: "lumio", rev });
const reply = (data: unknown) => Response.json(data, { headers: { "Cache-Control": "no-store" } });
async function json(request: Request) {
  if (request.headers.get("content-type")?.split(";")[0] !== "application/json") throw invalid();
  try {
    return JSON.parse(await boundedText(request.body, 2048));
  } catch {
    throw invalid();
  }
}

/** Display capabilities are never Hub identities. Only a single current frame survives a missed poll. */
export class LensRelay {
  private links = new Map<string, Link>();
  constructor(
    private store: HubStore,
    private clock = () => new Date(),
  ) {}

  private drop(owner: string) {
    const link = this.links.get(owner);
    if (!link) return;
    clearTimeout(link.timer);
    link.card = blank(link.card.rev);
    link.receiver = undefined;
    link.until = 0;
    this.links.delete(owner);
  }

  private expire(owner: string, link: Link, now: number) {
    if (this.links.get(owner) !== link) return;
    if (link.expires <= now) this.drop(owner);
    else if (link.until && link.until <= now) {
      link.card = blank(link.card.rev);
      link.until = 0;
      link.seq++;
      this.schedule(owner, link);
    }
  }

  private schedule(owner: string, link: Link) {
    clearTimeout(link.timer);
    const delay = (link.until || link.expires) - this.clock().getTime();
    link.timer = setTimeout(
      () => {
        this.expire(owner, link, this.clock().getTime());
      },
      Math.max(1, delay),
    ).unref();
  }

  async control(request: Request, identity: Identity) {
    if (identity.actor.role !== "human") throw denied();
    const cmd = LensCommand.parse(await json(request));
    const owner = digest(request.headers.get("authorization")!.slice(7));
    const now = this.clock().getTime();
    let link = this.links.get(owner);
    if (link) this.expire(owner, link, now);
    let code: string | undefined;
    if (cmd.action === "invite") {
      this.drop(owner);
      code = secret();
      link = {
        session: secret(),
        invite: digest(code),
        expires: now + 120000,
        seen: 0,
        applied: 0,
        seq: 0,
        until: 0,
        card: blank(0),
      };
      this.links.set(owner, link);
      this.schedule(owner, link);
    } else {
      if (!link || !this.links.has(owner) || link.session !== cmd.session) throw missing();
      if (cmd.action === "stop") {
        this.drop(owner);
      } else if (cmd.action !== "status") {
        if (!link.receiver) throw denied();
        // Never let a delayed POST undo a newer clear or page.
        if (cmd.seq > link.seq) {
          link.seq = cmd.seq;
          if (cmd.action === "clear") {
            link.card = blank(link.card.rev);
            link.until = 0;
          } else {
            const { rows, number, total } = cmd.page;
            const keys = ["a", "b", "c", "d"] as const;
            link.card = {
              type: "ui.mount",
              id: "lumio",
              rev: cmd.seq,
              seq: 0,
              title: `L · ${number}/${total}`,
              actions: [],
              blocks: rows.map((_, i) => ({ kind: "text", bind: keys[i]!, label: "" })),
              data: Object.fromEntries(rows.map((row, i) => [keys[i], row])),
            };
            link.until = Math.min(now + 90000, link.expires);
          }
          this.schedule(owner, link);
        }
      }
    }
    return reply(
      LensStatus.parse({
        session: link.session,
        code,
        paired: !!link.receiver,
        online: !!link.receiver && now - link.seen < 6000,
        seq: link.seq,
        applied: link.applied,
        showing: !!link.until,
      }),
    );
  }

  async receive(request: Request) {
    const input = LensReceive.parse(await json(request));
    const claim = "code" in input;
    const key = digest(claim ? input.code : input.ticket);
    const now = this.clock().getTime();
    for (const [owner, link] of this.links) {
      if ((claim ? link.invite : link.receiver) !== key) continue;
      this.expire(owner, link, now);
      if (
        !this.links.has(owner) ||
        !this.store.db.query("SELECT 1 FROM tokens WHERE hash=? AND revoked IS NULL").get(owner)
      ) {
        this.drop(owner);
        throw denied();
      }
      let ticket: string | undefined;
      if (claim) {
        link.invite = undefined;
        ticket = secret(32);
        link.receiver = digest(ticket);
        link.expires = now + 1800000;
        this.schedule(owner, link);
      } else if (input.applied === link.seq) link.applied = input.applied;
      link.seen = now;
      return reply(
        LensFrame.parse({
          ticket,
          mark: link.session.slice(-6),
          seq: link.seq,
          remaining: Math.max(0, link.until - now),
          card: link.card,
        }),
      );
    }
    throw denied();
  }
}
