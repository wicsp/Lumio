import { randomBytes, createHash } from "node:crypto";
import type { Database } from "bun:sqlite";
import type { Identity } from "./store.ts";
import { pairingReference } from "./instance-github.ts";
import { setupError } from "./github-project-app.ts";

const hash = (input: string) => createHash("sha256").update(input).digest("hex");

export class GitHubOwner {
  constructor(private db: Database, private legacy: () => string | undefined) {
    db.exec(`CREATE TABLE IF NOT EXISTS github_owner(singleton INTEGER PRIMARY KEY CHECK(singleton=1), actor TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS github_manager(reference TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS github_manager_invite(hash TEXT PRIMARY KEY, expires INTEGER NOT NULL);`);
  }
  actor() { return this.db.query<{ actor: string }, []>("SELECT actor FROM github_owner WHERE singleton=1").get()?.actor; }
  reference(who: Identity) {
    if (who.actor.role !== "human") return;
    const token = this.db.query<{created:string}, [string,string]>("SELECT created FROM tokens WHERE label=? AND actor_id=? AND revoked IS NULL").get(who.label,who.actor.id);
    if (token) return pairingReference(who,token.created);
  }
  /** Only local installation or an explicitly designated legacy pairing can establish the owner. */
  establish(who: Identity) {
    const ref = this.reference(who);
    if (!ref) throw setupError("changed");
    this.db.transaction(() => {
      this.db.query("INSERT OR IGNORE INTO github_owner VALUES(1,?)").run(who.actor.id);
      if (this.actor() !== who.actor.id) throw setupError("changed");
      this.db.query("INSERT OR IGNORE INTO github_manager VALUES(?)").run(ref);
    }).immediate();
  }
  manages(who: Identity) {
    const ref = this.reference(who);
    if (!ref) return false;
    if (!this.actor() && ref === this.legacy()) this.establish(who);
    return this.actor() === who.actor.id && !!this.db.query("SELECT 1 FROM github_manager WHERE reference=?").get(ref);
  }
  invite(who: Identity, now: Date) {
    if (!this.manages(who)) throw setupError("changed");
    const ticket = randomBytes(32).toString("base64url");
    this.db.exec("DELETE FROM github_manager_invite");
    this.db.query("INSERT INTO github_manager_invite VALUES(?,?)").run(hash(ticket),+now + 600000);
    return ticket;
  }
  join(who: Identity, ticket: string, now: Date) {
    this.db.transaction(() => {
      if (this.actor() !== who.actor.id || !this.db.query("DELETE FROM github_manager_invite WHERE hash=? AND expires>?").run(hash(ticket),+now).changes) throw setupError("changed");
      this.establish(who);
    }).immediate();
  }
}
