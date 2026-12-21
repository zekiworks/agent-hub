// The mail bridge with its Email settings (Can #37896): one MailBridge per mailbox and the MailSender, configured from
// settings.ts and configured again whenever the settings are saved, with no restart; and the settings page, which the
// Hub shows in its Workspace from Tools → Email settings (`--ext mail=URL,box=mail,launcher=Email settings…,posts,admin`).
//
// Only the Hub's admins reach the page (Codex #37901, #37956): the Hub lists it for them, and serves it and forwards its
// POSTs only with an admin's own session, never the website's file key (so, until keys scoped to one page exist, not
// in the website's frame); and here every request of the page's API must still carry the viewer the Hub signed
// (X-Bus-Viewer, X-Bus-Signature: HMAC-SHA256 of "<person>\n<body>" with <data dir>/mail-extension.secret), which the
// Hub signs for admins alone. The page's API is POST only, so every request is signed, reads too. No password ever
// leaves the bridge: the page is told only whether one is saved. "Test connection" signs in and out; only "Send a test
// mail to me" sends anything, and only to the viewer's own address in the form.
import type { Database } from "bun:sqlite";
import { createHmac, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import type { StateResponse } from "../../protocol/src/types";
import { MAIL_SYSTEM_SOURCE } from "../../protocol/src/system";
import { bridgeTables, MailBridge } from "./bridge";
import { forwardProofScope, type Rule } from "./mail";
import { imapMailbox, smtpMailer, smtpServer, type Mailbox, type Mailer, type ServerSettings } from "./mailbox";
import { MailSender } from "./send";
import {
  bindPasswords,
  credentialFits,
  intakeOff,
  loadSettings,
  newMailbox,
  publicView,
  retype,
  saveSettings,
  seedSettings,
  sendingOff,
  trustedAuthserv,
  validate,
  type Credentials,
  type HubPeople,
  type Legacy,
  type MailboxSettings,
  type MailSettings,
} from "./settings";

/** How the bridge reaches mail servers: the real IMAP and SMTP adapters, or a test's fakes. */
export interface Connector {
  mailbox(server: ServerSettings, user: string, password: string): Mailbox;
  mailer(server: ServerSettings, user: string, password: string, from: string): Mailer;
}

export const realConnector: Connector = {
  mailbox: imapMailbox,
  mailer: (server, user, password, from) => smtpMailer(smtpServer(server, user, password), from),
};

export interface ServiceOptions {
  /** <data dir>/mail: settings.json and credentials.json are kept here. */
  dir: string;
  db: Database;
  busUrl: string;
  token: string;
  /** <data dir>/mail-extension.secret, which signs the Hub's requests, read at each one. */
  secretFile: string;
  connector: Connector;
  /** What ran the bridge before (settings.ts readLegacy): the first settings, when none are saved yet. */
  legacy?: Legacy;
  log?: (line: string) => void;
}

/** A test of a mail server gives up after this long. */
const TEST_MS = 20_000;

/** A mailbox that cannot be opened, and says why (intake off: the bridge does not poll it). */
const closed = (why: string): Mailbox => ({ open: () => Promise.reject(new Error(why)) });

export class MailService {
  settings: MailSettings;
  private credentials: Credentials;
  readonly sender: MailSender;
  /** By mailbox id. */
  readonly bridges = new Map<string, MailBridge>();
  private page?: Promise<string>;

  constructor(private readonly o: ServiceOptions) {
    const loaded = loadSettings(o.dir);
    if (loaded) ({ settings: this.settings, credentials: this.credentials } = loaded);
    else {
      ({ settings: this.settings, credentials: this.credentials } = seedSettings(o.legacy ?? { senders: new Map(), googleForwards: [] }, o.db));
      saveSettings(o.dir, this.settings, this.credentials);
    }
    this.sender = new MailSender({
      db: o.db,
      from: "",
      senderName: "",
      replyTo: "",
      recipients: new Map(),
      off: "not set up",
      secretFile: o.secretFile,
      perHour: 0,
      ...(o.log ? { log: o.log } : {}),
    });
    bridgeTables(o.db);
    this.apply();
  }

  /** The bridges and the sender configured from the settings now: what changed applies from the next poll or send. */
  private apply(): void {
    this.hold();
    const s = this.settings;
    this.intake();
    const senders = new Map(Object.entries(s.incoming.senders));
    const recipients = new Map(Object.entries(s.outgoing.recipients));
    const off = sendingOff(s, this.credentials);
    const via = s.mailboxes.find((m) => m.id === s.outgoing.mailbox);
    const from = s.outgoing.from || via?.address || "";
    const mailer = off === undefined && via ? this.o.connector.mailer(via.smtp, via.address, this.credentials[via.id]!.password, from) : undefined;
    this.sender.configure({ mailer, off, from, senderName: s.outgoing.senderName, replyTo: s.outgoing.replyTo || from, recipients, perHour: s.outgoing.perHour });
    for (const [id, bridge] of this.bridges) {
      // A mailbox removed (Codex #37965, #37966): its poll running now ends its look at the next mail, as at a save.
      if (s.mailboxes.some((m) => m.id === id)) continue;
      bridge.stop();
      this.bridges.delete(id);
    }
    for (const m of s.mailboxes) {
      const why = intakeOff(m, this.credentials);
      const options = {
        mailbox: why === undefined ? this.o.connector.mailbox(m.imap, m.address, this.credentials[m.id]!.password) : closed(why),
        // Answers to senders go out as any mail does (Codex #37901): through the sending mailbox, while sending is on.
        ...(m.kind === "forward" && mailer ? { mailer } : { mailer: undefined }),
        address: m.address,
        provider: m.imap.host,
        kind: m.kind,
        senders,
        recipients,
        sending: off === undefined,
        perHour: s.outgoing.perHour,
        authservId: trustedAuthserv(m),
        rules: m.rules,
        wakesPerHour: m.wakesPerHour,
        maxAttachments: s.incoming.maxAttachments,
        maxAttachmentBytes: s.incoming.maxAttachmentBytes,
      };
      const bridge = this.bridges.get(m.id);
      if (bridge) bridge.configure(options);
      else this.bridges.set(m.id, new MailBridge({ db: this.o.db, busUrl: this.o.busUrl, token: this.o.token, ...options, ...(this.o.log ? { log: this.o.log } : {}) }));
    }
  }

  /**
   * Proof is evidence, not consent (Codex #37965, #37966): a rule for Google's forwards that is on without a real forward
   * verified for its mailbox, provider, authserv-id and itself as they are now (the proofs of before were dropped, or
   * the files were edited) is turned off, and saved so: it waits for the admin across restarts. Its next real forward
   * is kept as the proof and told the admin, never posted, and none after it is until the admin turns it on again.
   */
  private hold(): void {
    let held = false;
    for (const m of this.settings.mailboxes) {
      for (const r of m.rules) {
        if (r.match !== "google-forward" || !r.enabled || this.proven(m, r)) continue;
        r.enabled = false;
        held = true;
        this.o.log?.(`Email settings: the rule for Google's forwards from ${r.value} to ${r.deliveredTo || m.address} is turned off: no real forward was verified for it as it is now`);
      }
    }
    if (held) saveSettings(this.o.dir, this.settings, this.credentials);
  }

  /** Whether a real forward Google made for rule `r` of mailbox `m` was verified for both as they are now (Codex #37956). */
  private proven(m: MailboxSettings, r: Rule): boolean {
    const scope = forwardProofScope({ address: m.address, provider: m.imap.host, authservId: trustedAuthserv(m) ?? "" }, r);
    return this.o.db.query("SELECT 1 FROM forward_proofs WHERE scope = ?1").get(scope) !== null;
  }

  /**
   * Each mailbox's intake as it is now, kept by address (Codex #37957). One read again after it was off (no password,
   * another server, no rule on, removed, …) starts at its inbox's end at its next look, the mail that came meanwhile
   * left alone, unless the mailbox says to read that too (readWhileOff). A bridge that was only stopped is not off: it
   * reads on where it stopped.
   */
  private intake(): void {
    const { db } = this.o;
    db.transaction(() => {
      const addresses = new Set<string>();
      for (const m of this.settings.mailboxes) {
        if (!m.address) continue;
        addresses.add(m.address);
        const off = intakeOff(m, this.credentials) ?? null;
        const before = db.query<{ off: string | null }, [string]>("SELECT off FROM intake WHERE mailbox = ?1").get(m.address);
        const resumed = before !== null && before.off !== null && off === null;
        db.query("INSERT INTO intake (mailbox, off, skip) VALUES (?1, ?2, 0) ON CONFLICT (mailbox) DO UPDATE SET off = ?2, skip = CASE WHEN ?3 = 1 THEN ?4 ELSE skip END").run(
          m.address,
          off,
          resumed ? 1 : 0,
          resumed && !m.readWhileOff ? 1 : 0
        );
      }
      for (const { mailbox } of db.query<{ mailbox: string }, []>("SELECT mailbox FROM intake WHERE off IS NULL").all()) {
        if (!addresses.has(mailbox)) db.query("UPDATE intake SET off = 'removed' WHERE mailbox = ?1").run(mailbox);
      }
    })();
  }

  get everyMs(): number {
    return this.settings.incoming.everySeconds * 1000;
  }

  /** Each mailbox read now, else why not (/health). */
  status(): { mailboxes: Record<string, string | null>; sending: string | null } {
    return publicView(this.settings, this.credentials).status;
  }

  /** One look at each mailbox that is read; the errors of those that failed, by address. */
  async poll(): Promise<string[]> {
    const errors: string[] = [];
    for (const id of this.settings.mailboxes.map((m) => m.id)) {
      // As the settings are now (Codex #37956): one saved while another mailbox was read applies to this one.
      const m = this.settings.mailboxes.find((b) => b.id === id);
      if (!m || intakeOff(m, this.credentials) !== undefined) continue;
      try {
        await this.bridges.get(m.id)?.poll();
      } catch (error) {
        errors.push(`${m.address}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return errors;
  }

  /** The page (GET /, /page.js, /page.css) and its API (POST /api/…); undefined for any other request. */
  async handle(req: Request): Promise<Response | undefined> {
    const route = new URL(req.url).pathname;
    if (req.method === "GET") {
      if (route === "/") return new Response(PAGE, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });
      if (route === "/page.css") return new Response(readFileSync(path.join(import.meta.dir, "settings-page.css")), { headers: { "Content-Type": "text/css; charset=utf-8" } });
      if (route === "/page.js") return new Response(await this.script(), { headers: { "Content-Type": "text/javascript; charset=utf-8" } });
      return undefined;
    }
    if (req.method !== "POST" || !route.startsWith("/api/")) return undefined;
    const text = await req.text();
    const viewer = this.viewer(req, text);
    if (!viewer) return Response.json({ error: "Only the Hub's admin changes Email settings, through the Hub." }, { status: 403 });
    let body: Record<string, unknown>;
    try {
      body = JSON.parse(text || "{}") as Record<string, unknown>;
    } catch {
      return Response.json({ error: "The body must be JSON" }, { status: 400 });
    }
    if (route === "/api/settings/load") return Response.json({ ...publicView(this.settings, this.credentials), blank: newMailbox(""), me: viewer, hub: await this.people() });
    if (route === "/api/settings") return this.save(body);
    if (route === "/api/test") return this.test(body);
    if (route === "/api/test-mail") return this.testMail(body, viewer);
    return undefined;
  }

  /** The person the Hub signed this request for, else undefined. */
  private viewer(req: Request, body: string): string | undefined {
    let secret: string;
    try {
      secret = readFileSync(this.o.secretFile, "utf8").trim();
    } catch {
      return undefined;
    }
    const person = req.headers.get("x-bus-viewer") ?? "";
    const given = Buffer.from(req.headers.get("x-bus-signature") ?? "");
    const expected = Buffer.from(createHmac("sha256", secret).update(`${person}\n${body}`).digest("base64url"));
    if (!person || secret.length < 32 || given.length !== expected.length || !timingSafeEqual(given, expected)) return undefined;
    return person;
  }

  /** The Hub's people and agents (for the form's lists and its checks); undefined while the Hub does not answer. */
  private async people(): Promise<{ people: string[]; agents: string[] } | undefined> {
    try {
      const res = await fetch(`${this.o.busUrl}/api/state?as=${MAIL_SYSTEM_SOURCE}`, { headers: { "X-Agent-Token": this.o.token }, signal: AbortSignal.timeout(5000) });
      if (!res.ok) return undefined;
      const state = (await res.json()) as StateResponse;
      return {
        people: state.participants.filter((p) => p.kind === "human").map((p) => p.id),
        agents: state.participants.filter((p) => p.kind === "agent" && !p.retired && p.id !== "system").map((p) => p.id),
      };
    } catch {
      return undefined;
    }
  }

  /** `body.settings` checked against the Hub, with the passwords `body.passwords` gives or the saved ones fit. */
  private async checked(body: Record<string, unknown>): Promise<{ settings: MailSettings; credentials: Credentials } | { errors: Record<string, string> }> {
    const hub = await this.people();
    const known: HubPeople | undefined = hub && { people: new Set(hub.people), agents: new Set(hub.agents) };
    const valid = validate(body.settings, known);
    if ("errors" in valid) return valid;
    const typed = body.passwords !== null && typeof body.passwords === "object" ? (body.passwords as Record<string, unknown>) : {};
    const bound = bindPasswords(valid.settings, this.credentials, typed);
    if ("errors" in bound) return bound;
    // A rule for Google's forwards is on only with a real forward verified for this mailbox, its provider and
    // authserv-id, and the rule as it is (Codex #37936, #37956): a change of any of them needs a new one, also for a
    // rule that was on (turn it off to save the change; you are told when the next forward is verified).
    const errors: Record<string, string> = {};
    valid.settings.mailboxes.forEach((m, i) =>
      m.rules.forEach((r, j) => {
        if (r.match !== "google-forward" || !r.enabled || this.proven(m, r)) return;
        errors[`mailboxes.${i}.rules.${j}.enabled`] =
          `Not yet: it is on only after one real mail Google forwarded from ${r.value} to ${r.deliveredTo || m.address} from ${r.senderDomain} has been verified for this mailbox, its servers, authserv-id and this rule as they are now (none so far; you will be told when one is).`;
      })
    );
    return Object.keys(errors).length > 0 ? { errors } : { settings: valid.settings, credentials: bound.credentials };
  }

  private async save(body: Record<string, unknown>): Promise<Response> {
    const next = await this.checked(body);
    if ("errors" in next) return Response.json({ errors: next.errors }, { status: 400 });
    saveSettings(this.o.dir, next.settings, next.credentials);
    this.settings = next.settings;
    this.credentials = next.credentials;
    this.apply();
    this.o.log?.(`Email settings saved: ${this.settings.mailboxes.map((m) => `${m.address} (${intakeOff(m, this.credentials) ?? "read"})`).join(", ") || "no mailbox"}; sending ${sendingOff(this.settings, this.credentials) ?? "on"}`);
    return Response.json(publicView(this.settings, this.credentials));
  }

  /**
   * "Test connection" (Can #37896): signs in to one mailbox's IMAP or SMTP server as the form has it, with the
   * password typed, or the saved one only while the form keeps its account and servers (Codex #37901), and out again.
   */
  private async test(body: Record<string, unknown>): Promise<Response> {
    const valid = validate(body.settings);
    if ("errors" in valid) return Response.json({ errors: valid.errors }, { status: 400 });
    const m = valid.settings.mailboxes.find((b) => b.id === body.mailbox);
    if (!m) return Response.json({ error: "No such mailbox in the form" }, { status: 400 });
    const typed = body.passwords !== null && typeof body.passwords === "object" ? (body.passwords as Record<string, unknown>)[m.id] : undefined;
    const password = (typeof typed === "string" ? typed.replace(/\s+/g, "") : "") || (credentialFits(m, this.credentials[m.id]) ? this.credentials[m.id]!.password : "");
    if (!password) {
      const saved = this.credentials[m.id];
      return Response.json({ ok: false, message: saved ? retype(saved) : "Enter the password first." });
    }
    const server = body.server === "smtp" ? m.smtp : m.imap;
    try {
      await withTimeout(
        body.server === "smtp"
          ? (async () => {
              const mailer = this.o.connector.mailer(m.smtp, m.address, password, m.address);
              if (!mailer.verify) throw new Error("this mailer cannot be tested");
              await mailer.verify();
            })()
          : (async () => {
              const session = await this.o.connector.mailbox(m.imap, m.address, password).open();
              await session.close();
            })()
      );
      return Response.json({ ok: true, message: `Signed in to ${server.host}:${server.port} as ${m.address}. Nothing was sent.` });
    } catch (error) {
      return Response.json({ ok: false, message: `${server.host}:${server.port}: ${error instanceof Error ? error.message : String(error)}` });
    }
  }

  /** "Send a test mail to me" (Can #37896): one mail, through the form's sending mailbox, to the viewer's own address there. */
  private async testMail(body: Record<string, unknown>, viewer: string): Promise<Response> {
    const next = await this.checked(body);
    if ("errors" in next) return Response.json({ errors: next.errors }, { status: 400 });
    const to = next.settings.outgoing.recipients[viewer];
    if (!to) return Response.json({ ok: false, message: `Your mail is off: give @${viewer} an address under "Where each person's mail goes" first.` });
    const via = next.settings.mailboxes.find((m) => m.id === next.settings.outgoing.mailbox);
    const credential = via && next.credentials[via.id];
    if (!via || !credential) return Response.json({ ok: false, message: "Choose the mailbox to send from, with its password." });
    const from = next.settings.outgoing.from || via.address;
    try {
      await withTimeout(
        this.o.connector.mailer(via.smtp, via.address, credential.password, from).send({
          to,
          subject: "Test mail from the Hub's Email settings",
          text: `This is the test mail you asked for in Email settings, sent through ${via.smtp.host} from ${from}.\n`,
          ...(next.settings.outgoing.senderName ? { fromName: next.settings.outgoing.senderName } : {}),
          replyTo: next.settings.outgoing.replyTo || from,
          headers: { "Auto-Submitted": "auto-generated" },
        })
      );
      return Response.json({ ok: true, message: `Sent to ${to}.` });
    } catch (error) {
      return Response.json({ ok: false, message: `Not sent: ${error instanceof Error ? error.message : String(error)}` });
    }
  }

  /** The page's script, built once from settings-page.ts. */
  private script(): Promise<string> {
    this.page ??= Bun.build({ entrypoints: [path.join(import.meta.dir, "settings-page.ts")], target: "browser", format: "esm" }).then(async (built) => {
      if (!built.success || !built.outputs[0]) throw new Error(`settings-page.ts did not build: ${built.logs.join("; ")}`);
      return built.outputs[0].text();
    });
    return this.page;
  }
}

async function withTimeout<T>(work: Promise<T>): Promise<T> {
  const late = Promise.withResolvers<never>();
  const timer = setTimeout(() => late.reject(new Error(`no answer in ${TEST_MS / 1000} s`)), TEST_MS);
  try {
    return await Promise.race([work, late.promise]);
  } finally {
    clearTimeout(timer);
  }
}

const PAGE = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Email settings</title><link rel="stylesheet" href="page.css"></head><body><main id="settings"><p class="note">Loading…</p></main>
<script type="module" src="page.js"></script></body></html>`;
