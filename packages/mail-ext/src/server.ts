// The mail bridge (Can #36529): mail a person forwards to the Hub's Gmail address, with @agents on its first line,
// reaches those agents in the person's DMs with them, from @system (bridge.ts says how and when).
//
//   MAIL_PORT=7837 BUS_URL=http://127.0.0.1:7800 bun run packages/mail-ext/src/server.ts
//
// It reads the mailbox every MAIL_EVERY_MS (default a minute) over IMAP with TLS as MAIL_USER (default
// hildeagenthub@gmail.com), with the app password in MAIL_PASSWORD_FILE (default <data dir>/mail/gmail-app-password,
// mode 600, else it does not start); who may send is in MAIL_SENDERS_FILE (default <data dir>/mail/senders.txt). A
// mail whose first line names no agent goes to MAIL_DEFAULT_AGENT when set (Can #36737), else its sender is told why
// not. On the bus it is the hidden socket @mail, with this machine's agent token; its messages show as @system's
// `mail> …`. What it did is in <data dir>/mail/mail.sqlite. GET /health on 127.0.0.1 only.
//
// It also sends the mail agents write to the Hub's people (Can #36773; send.ts): the Hub's `POST /send` and `/notes`,
// signed with the secret in MAIL_HUB_SECRET_FILE (default <data dir>/mail-extension.secret, which the Hub makes for
// `--ext mail=http://127.0.0.1:7837,box=mail`), from "MAIL_HUB_NAME <MAIL_USER>" (default Hilde Agent Hub), at most
// MAIL_SEND_PER_HOUR (default 30) mails an hour from the whole Hub.
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import path from "node:path";
import type { Message } from "../../protocol/src/types";
import { hubEnv, hubHome } from "../../protocol/src/home";
import { MAIL_SYSTEM_SOURCE } from "../../protocol/src/system";
import { MailBridge } from "./bridge";
import { gmailMailbox, gmailMailer, readPassword } from "./mailbox";
import { MailSender } from "./send";

const DATA = hubEnv("DATA_DIR") ?? hubHome();
const DIR = path.join(DATA, "mail");
const USER = process.env.MAIL_USER ?? "hildeagenthub@gmail.com";
// First, before anything is opened: a password others can read is refused, with exit status 78 (EX_CONFIG), which the
// systemd unit does not restart on (RestartPreventExitStatus=78, docs/operations.md): starting again cannot help.
let password: string;
try {
  password = readPassword(process.env.MAIL_PASSWORD_FILE ?? path.join(DIR, "gmail-app-password"));
} catch (error) {
  console.error(`mail-ext not started: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(78);
}
const PORT = Number(process.env.MAIL_PORT ?? 7837);
const BUS = (process.env.BUS_URL ?? "http://127.0.0.1:7800").replace(/\/+$/, "");
const TOKEN = readFileSync(hubEnv("TOKEN_FILE") ?? path.join(DATA, "agent-token"), "utf8").trim();
const EVERY_MS = Number(process.env.MAIL_EVERY_MS ?? 60_000);

mkdirSync(DIR, { recursive: true, mode: 0o700 });
if (!existsSync(path.join(DIR, "METADATA"))) {
  const note = `message-bus (mail bridge, packages/mail-ext), ${new Date().toISOString().slice(0, 10)}: the mails it looked at and what it posted (Can #36529). Delete with the bridge.\n`;
  writeFileSync(path.join(DIR, "METADATA"), note, { mode: 0o600 });
}
const db = new Database(path.join(DIR, "mail.sqlite"), { create: true, strict: true });
const mailer = gmailMailer(USER, password);
const sendersFile = process.env.MAIL_SENDERS_FILE ?? path.join(DIR, "senders.txt");
const bridge = new MailBridge({
  db,
  mailbox: gmailMailbox(USER, password),
  mailer,
  busUrl: BUS,
  token: TOKEN,
  address: USER,
  sendersFile,
  ...(process.env.MAIL_DEFAULT_AGENT ? { defaultAgent: process.env.MAIL_DEFAULT_AGENT.replace(/^@/, "").toLowerCase() } : {}),
  maxAttachments: Number(process.env.MAIL_MAX_ATTACHMENTS ?? 5),
  maxAttachmentBytes: Number(process.env.MAIL_MAX_ATTACHMENT_BYTES ?? 25 * 1024 * 1024),
});
const sender = new MailSender({
  db,
  mailer,
  address: USER,
  hubName: process.env.MAIL_HUB_NAME ?? "Hilde Agent Hub",
  sendersFile,
  secretFile: process.env.MAIL_HUB_SECRET_FILE ?? path.join(DATA, "mail-extension.secret"),
  perHour: Number(process.env.MAIL_SEND_PER_HOUR ?? 30),
});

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

/** One poll at a time, then the next one EVERY_MS later. */
async function tick(): Promise<void> {
  if (joined) {
    try {
      await bridge.poll();
      lastPoll = Date.now();
      lastError = null;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
      console.error(`${new Date().toISOString()} poll: ${lastError}`);
    }
  }
  setTimeout(() => void tick(), EVERY_MS);
}

Bun.serve({
  hostname: "127.0.0.1",
  port: PORT,
  async fetch(req) {
    if (new URL(req.url).pathname === "/health") {
      return Response.json({ ok: joined && lastError === null, joined, mailbox: USER, every: EVERY_MS, lastPoll, lastError });
    }
    return (await sender.handle(req)) ?? new Response("Not found", { status: 404 });
  },
});

connect();
void tick();
console.log(`mail-ext on http://127.0.0.1:${PORT}, reading ${USER} every ${EVERY_MS / 1000} s`);
