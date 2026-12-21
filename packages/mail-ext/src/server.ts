// The mail bridge (Can #36529): mail a person forwards to the Hub's mailbox, with @agents on its first line, reaches
// those agents in the person's DMs with them, from @system (bridge.ts says how and when); mail to a public mailbox, or
// that Google forwarded from an address a rule names, reaches the rule's agent in the room of that address, the
// address of the mailbox it was delivered to and that rule (Can #37909; Codex #37965, #37966, #37972).
//
//   MAIL_PORT=7837 BUS_URL=http://127.0.0.1:7800 bun run packages/mail-ext/src/server.ts
//
// Everything else is in Email settings (Can #37896; settings.ts, service.ts): the mailboxes, their servers and
// passwords, the mail out and the intake, kept in <data dir>/mail/settings.json and credentials.json (mode 600), read
// at start, and set by the Hub's admin in Tools → Email settings once that page opens in the website (Codex #37956:
// until keys scoped to one page exist, it does not; the files are edited instead). Until they are set it reads and
// sends nothing. On its first start with no settings, it takes them from what ran it before: MAIL_USER (else the
// address its own records in mail.sqlite carry), the password file (MAIL_PASSWORD_FILE, else <data dir>/mail/gmail-app-password;
// one others can read stops it, with exit status 78), MAIL_SENDERS_FILE (else <data dir>/mail/senders.txt),
// MAIL_DEFAULT_AGENT, MAIL_HUB_NAME, MAIL_SEND_PER_HOUR, MAIL_MAX_ATTACHMENTS(_BYTES), MAIL_EVERY_MS, and
// MAIL_GOOGLE_FORWARDS ("address=agent,…", rules for Google's forwards, off until turned on).
//
// On the bus it is the hidden socket @mail, with this machine's agent token; its messages show as @system's
// `mail> …`. What it did is in <data dir>/mail/mail.sqlite. GET /health on 127.0.0.1 only. It sends the mail agents
// write to the Hub's people (Can #36773; send.ts): the Hub's `POST /send` and `/notes`, signed with the secret in
// MAIL_HUB_SECRET_FILE (default <data dir>/mail-extension.secret, which the Hub makes for
// `--ext mail=http://127.0.0.1:7837,box=mail`), and serves the Email settings page (with
// `launcher=Email settings…,posts,admin` on that --ext).
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import path from "node:path";
import type { Message } from "../../protocol/src/types";
import { hubEnv, hubHome } from "../../protocol/src/home";
import { MAIL_SYSTEM_SOURCE } from "../../protocol/src/system";
import { MailService, realConnector } from "./service";
import { readLegacy, type Legacy } from "./settings";

const DATA = hubEnv("DATA_DIR") ?? hubHome();
const DIR = path.join(DATA, "mail");
// First, before anything is opened: with no settings yet, a password file others can read is refused, with exit status
// 78 (EX_CONFIG), which the systemd unit does not restart on (RestartPreventExitStatus=78, docs/operations.md):
// starting again cannot help.
let legacy: Legacy | undefined;
try {
  if (!existsSync(path.join(DIR, "settings.json"))) legacy = readLegacy(DIR, process.env);
} catch (error) {
  console.error(`mail-ext not started: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(78);
}
const PORT = Number(process.env.MAIL_PORT ?? 7837);
const BUS = (process.env.BUS_URL ?? "http://127.0.0.1:7800").replace(/\/+$/, "");
const TOKEN = readFileSync(hubEnv("TOKEN_FILE") ?? path.join(DATA, "agent-token"), "utf8").trim();

mkdirSync(DIR, { recursive: true, mode: 0o700 });
if (!existsSync(path.join(DIR, "METADATA"))) {
  const note = `message-bus (mail bridge, packages/mail-ext), ${new Date().toISOString().slice(0, 10)}: the mails it looked at and what it posted (Can #36529), its Email settings and passwords (Can #37896). Delete with the bridge.\n`;
  writeFileSync(path.join(DIR, "METADATA"), note, { mode: 0o600 });
}
const db = new Database(path.join(DIR, "mail.sqlite"), { create: true, strict: true });
let service: MailService;
try {
  service = new MailService({
    dir: DIR,
    db,
    busUrl: BUS,
    token: TOKEN,
    secretFile: process.env.MAIL_HUB_SECRET_FILE ?? path.join(DATA, "mail-extension.secret"),
    connector: realConnector,
    ...(legacy ? { legacy } : {}),
  });
} catch (error) {
  console.error(`mail-ext not started: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(78);
}

/** Whether @mail has joined the bus once: that binds the id to this token, and the Hub takes its posts from then on. */
let joined = false;
let lastPoll: number | null = null;
let lastError: string | null = null;

/**
 * The hidden socket @mail: nobody writes to it (its messages are in people's DMs with agents, which it is not in);
 * anything delivered all the same (an @all) is acknowledged.
 */
function connect(): void {
  const ws = new WebSocket(`${BUS.replace(/^http/, "ws")}/ws/agent?${new URLSearchParams({ token: TOKEN, host: hostname(), name: MAIL_SYSTEM_SOURCE })}`);
  ws.addEventListener("message", (event) => {
    const frame = JSON.parse(String(event.data)) as { type: string; id?: string; message?: Message };
    // Another participant holds "mail" (an agent of a folder of that name, say): the Hub takes no mail from this one.
    if (frame.type === "joined" && frame.id !== MAIL_SYSTEM_SOURCE) console.error(`joined the bus as @${frame.id}, not @${MAIL_SYSTEM_SOURCE}: no mail is posted`);
    if (frame.type === "joined") joined = frame.id === MAIL_SYSTEM_SOURCE;
    if (frame.type === "deliver" && frame.message) ws.send(JSON.stringify({ type: "ack", seq: frame.message.seq }));
  });
  ws.addEventListener("close", () => setTimeout(connect, 5000));
  ws.addEventListener("error", () => ws.close());
}

/** One poll at a time, then the next one as often as Email settings say now. */
async function tick(): Promise<void> {
  if (joined) {
    const errors = await service.poll();
    lastPoll = Date.now();
    lastError = errors.length > 0 ? errors.join("; ") : null;
    if (lastError) console.error(`${new Date().toISOString()} poll: ${lastError}`);
  }
  setTimeout(() => void tick(), service.everyMs);
}

Bun.serve({
  hostname: "127.0.0.1",
  port: PORT,
  async fetch(req) {
    if (new URL(req.url).pathname === "/health") {
      return Response.json({ ok: joined && lastError === null, joined, ...service.status(), every: service.everyMs, lastPoll, lastError });
    }
    return (await service.sender.handle(req)) ?? (await service.handle(req)) ?? new Response("Not found", { status: 404 });
  },
});

connect();
void tick();
console.log(`mail-ext on http://127.0.0.1:${PORT}, ${service.settings.mailboxes.length} mailboxes, every ${service.everyMs / 1000} s`);
