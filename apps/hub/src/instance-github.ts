import { createHash, randomBytes } from "node:crypto";
import { constants, existsSync, linkSync, openSync, closeSync, fstatSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { GitHubAppImport, InstanceGitHubCommand, InstanceGitHubView } from "@lumio/schema";
import { createGitHubProjectApp, setupError, type UserGrant } from "./github-project-app.ts";
import { text as msg } from "./messages.ts";
import { HubError } from "./errors.ts";
import type { Identity } from "./store.ts";

type Credentials = typeof GitHubAppImport._output;
type Status = InstanceGitHubView["status"];
type Fetch = Parameters<typeof createGitHubProjectApp>[1];
const nonce = () => randomBytes(32).toString("base64url");
const denied = () => new HubError("FORBIDDEN", { key: "server.request_not_authorized", args: [] });

/** The reference identifies one issuance of one human pairing. It grants no access on its own. */
export function pairingReference(identity: Identity, created: string) {
  return createHash("sha256").update(JSON.stringify([identity.actor.id, identity.label, created])).digest("hex").slice(0, 32);
}

class RegistrationMismatch extends Error {}

function privateRead(path: string) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > 24576 || stat.mode & 0o077 || stat.uid !== process.getuid?.()) throw setupError("unavailable");
    return JSON.parse(readFileSync(fd, "utf8"));
  } finally { closeSync(fd); }
}

function saveExclusive(path: string, data: unknown) {
  const tmp = path + "." + nonce();
  const fd = openSync(tmp, "wx", 0o600);
  try {
    writeFileSync(fd, JSON.stringify(data));
    linkSync(tmp, path);
  } finally { closeSync(fd); unlinkSync(tmp); }
}

export class InstanceGitHub {
  private flow?: { project: string; reference: string; owner: string; state: string; expires: number;
    organization?: boolean; imported?: { credentials: Credentials; verifier: string } };
  private status: Status = "unconfigured";
  private running = false;
  private unsaved?: { credentials: Credentials; owner: string };
  private expiry?: ReturnType<typeof setTimeout>;

  private waitForCallback(flow: NonNullable<InstanceGitHub["flow"]>) {
    clearTimeout(this.expiry);
    this.flow = flow;
    this.expiry = setTimeout(() => {
      if (this.flow === flow) { this.flow = undefined; this.status = "exchange-failed"; }
    }, 600_000);
    this.expiry.unref();
  }
  constructor(private readonly origin: string | undefined, private readonly file: string,
    private readonly configured: () => boolean, private readonly reference: (identity: Identity) => string | undefined,
    private readonly administrator: () => string | undefined, private readonly fetcher: Fetch = fetch, private readonly manages?: (identity: Identity) => boolean,
    private readonly adopt?: (user: {id:number;login:string}, grant: UserGrant, client: string) => void) {}

  access(identity: Identity) {
    if (identity.actor.role !== "human" || !this.origin?.startsWith("https://")) return {};
    const id = this.reference(identity);
    if (!id) return {};
    if (this.manages) return this.manages(identity) ? { instance_setup: true as const } : {};
    return id === this.administrator() ? { instance_setup: true as const } : { pairing_reference: id };
  }

  private check(identity: Identity, requestOrigin?: string | null) {
    if (!this.access(identity).instance_setup || requestOrigin !== undefined && requestOrigin !== this.origin) throw denied();
  }

  view(identity: Identity, now: Date) {
    this.check(identity);
    let status = this.status;
    if (this.configured()) status = "configured";
    else if (this.running) status = "busy";
    else if (this.unsaved || existsSync(this.file + ".pending")) status = "save-pending";
    else if (this.flow && this.flow.expires > now.valueOf()) status = "waiting";
    else if (this.flow) status = "exchange-failed";
    return InstanceGitHubView.parse({ status });
  }

  registrationPage(state: string | null, now: Date) {
    const flow = this.flow;
    if (!state || flow?.state !== state || flow.imported || flow.expires <= now.valueOf()) {
      return new Response(msg("delivery-setup.registration-expired"), { status: 410 });
    }
    // GitHub accepts manifests as HTML form posts. Limit that CSP exception to this single-purpose page.
    const target = flow.organization ? "https://github.com/organizations/" + flow.owner + "/settings/apps/new" : "https://github.com/settings/apps/new";
    const manifest = JSON.stringify({ url: this.origin, redirect_url: this.origin + "/", callback_urls: [this.origin + "/"],
      setup_url: this.origin + "/#settings/github", public: false, hook_attributes: { url: this.origin, active: false }, default_events: [],
      default_permissions: { contents: "write", pull_requests: "write" } }).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll('"', "&quot;");
    const scriptNonce = nonce();
    const button = msg("delivery-setup.registration-continue");
    return new Response(`<!doctype html><meta charset="utf-8"><title>GitHub App</title>
<form method="post" action="${target}?state=${state}"><input type="hidden" name="manifest" value="${manifest}"><button>${button}</button></form>
<script nonce="${scriptNonce}">document.forms[0].submit()</script>`, { headers: {
      "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer",
      "Content-Security-Policy": `default-src 'none'; form-action https://github.com; script-src 'nonce-${scriptNonce}'; frame-ancestors 'none'; base-uri 'none'`,
    } });
  }

  private app(credentials: Credentials) {
    return createGitHubProjectApp({ ...credentials, privateKey: credentials.pem, callback: this.origin + "/" }, this.fetcher);
  }

  private async verify(credentials: Credentials, owner: string, now: Date) {
    const data = await this.app(credentials).registration(now) as { slug?: string; owner?: {login?: string};
      permissions?: Record<string, string>; client_id?: string; events?: unknown[]; public?: boolean };
    const perms = data?.permissions;
    if (data?.slug !== credentials.slug || data.owner?.login?.toLowerCase() !== owner.toLowerCase()
      || data.client_id !== undefined && data.client_id !== credentials.client || data.public === true
      || perms?.contents !== "write" || perms.pull_requests !== "write"
      || Object.entries(perms).some(([key, value]) => !["contents", "pull_requests"].includes(key) && !(key === "metadata" && value === "read"))
      || data.events?.length) throw new RegistrationMismatch();
  }

  private async publish(now: Date) {
    const pending = this.file + ".pending";
    if (!existsSync(pending) && this.unsaved) saveExclusive(pending, this.unsaved);
    const item = privateRead(pending);
    const credentials = GitHubAppImport.parse(item.credentials);
    try { await this.verify(credentials, item.owner, now); }
    catch (error) {
      if (error instanceof RegistrationMismatch) {
        unlinkSync(pending);
        this.unsaved = undefined;
        this.status = "verify-failed";
      }
      throw error;
    }
    if (!this.configured()) saveExclusive(this.file, credentials);
    if (!this.configured()) throw setupError("unavailable");
    unlinkSync(pending);
    this.unsaved = undefined;
  }

  async command(project: string, raw: unknown, identity: Identity, origin: string | null, now: Date) {
    this.check(identity, origin);
    const command = InstanceGitHubCommand.safeParse(raw);
    if (!command.success) throw new HubError("INVALID", { key: "project-operation.invalid", args: [] });
    if (this.running || this.configured()) throw setupError("changed");
    this.running = true;
    try {
      const input = command.data;
      if (input.action === "retry") {
        if (!this.unsaved && !existsSync(this.file + ".pending")) throw setupError("changed");
        await this.publish(now);
      } else {
        if (existsSync(this.file) || this.unsaved || existsSync(this.file + ".pending")) throw setupError("changed");
        const reference = this.reference(identity)!;
        if (input.action === "register" || input.action === "import") {
          const flow = { project, reference, owner: input.owner, state: nonce(), expires: now.valueOf() + 600_000 };
          this.flow = undefined;
          if (input.action === "register") {
            this.waitForCallback({ ...flow, organization: input.organization });
            return InstanceGitHubView.parse({ status: "waiting", registration_state: flow.state });
          }
          this.status = "verify-failed";
          await this.verify(input.credentials, input.owner, now);
          const verifier = nonce();
          const challenge = createHash("sha256").update(verifier).digest("base64url");
          this.waitForCallback({ ...flow, imported: { credentials: input.credentials, verifier } });
          return InstanceGitHubView.parse({ status: "waiting", authorize_url: this.app(input.credentials).authorizationUrl(flow.state, challenge) });
        }
        const flow = this.flow;
        if (!flow || flow.project !== project || flow.reference !== reference || flow.expires <= now.valueOf()
          || flow.state !== input.state) throw setupError("changed");
        this.flow = undefined;
        this.status = "exchange-failed";
        if (input.action === "cancel") { this.status = "unconfigured"; }
        else {
          let credentials: Credentials;
          let authorized: { user: {id:number;login:string}; grant: UserGrant } | undefined;
          if (flow.imported) {
            this.status = "verify-failed";
            credentials = flow.imported.credentials;
            const account = this.app(credentials).account;
            const grant = await account.exchange(input.code, flow.imported.verifier);
            if (this.adopt) authorized = { grant, user: await account.login(grant.access) };
          } else {
            const response = await this.fetcher("https://api.github.com/app-manifests/" + input.code + "/conversions", {
              method: "POST", redirect: "error", signal: AbortSignal.timeout(15000), headers: { Accept: "application/vnd.github+json" },
            });
            if (!response.ok) throw setupError("github");
            const registration = await response.json() as Record<string, unknown>;
            credentials = GitHubAppImport.parse({ slug: registration.slug, client: registration.client_id,
              secret: registration.client_secret, pem: registration.pem });
            const owner = registration.owner as { login?: string } | undefined;
            if (owner?.login?.toLowerCase() !== flow.owner.toLowerCase()) throw setupError("github");
          }
          this.unsaved = { credentials, owner: flow.owner };
          this.status = "save-pending";
          await this.publish(now);
          if (authorized) this.adopt?.(authorized.user, authorized.grant, credentials.client);
        }
      }
    } catch (error) {
      if (error instanceof HubError && error.params.key === "delivery-setup.changed") throw error;
      const key = this.status === "save-pending" ? "delivery-setup.app-save" : this.status === "verify-failed" ? "delivery-setup.app-verify"
        : this.status === "exchange-failed" ? "delivery-setup.app-exchange" : undefined;
      if (key) throw new HubError("CONFLICT", { key, args: [] });
      throw setupError("unavailable");
    } finally { this.running = false; }
    return this.view(identity, now);
  }
}
