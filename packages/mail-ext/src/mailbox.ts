// The mail bridge's mailbox and outgoing mail (Can #36529): what the bridge needs of them, and thin adapters to Gmail
// over IMAP (imapflow) and SMTP (nodemailer), both over TLS. The bridge's rules (bridge.ts) are tested against a fake
// of these interfaces; nothing here decides anything.
import { statSync, readFileSync } from "node:fs";
import { ImapFlow } from "imapflow";
import nodemailer from "nodemailer";

/** One mail as the mailbox has it. */
export interface RawMail {
  source: Buffer;
  /** Gmail's own id for the message (X-GM-MSGID), the same in every folder and session. */
  gmailId?: string;
}

/** The inbox, opened for one poll. */
export interface MailboxSession {
  /** INBOX's UIDVALIDITY: its UIDs mean the same mails only while this stays. */
  uidValidity: string;
  /** The UID the next mail will get. */
  uidNext: number;
  /** The UIDs of the inbox's mails from UID `from` on, oldest first. */
  uids(from: number): Promise<number[]>;
  /** Mail `uid`, undefined once it is gone. */
  fetch(uid: number): Promise<RawMail | undefined>;
  /** Marks mail `uid` read and labels it POSTED_LABEL: it is on the Hub. */
  markPosted(uid: number): Promise<void>;
  close(): Promise<void>;
}

export interface Mailbox {
  open(): Promise<MailboxSession>;
}

export interface OutgoingMail {
  /** One address, or several separated by commas. */
  to: string;
  subject: string;
  text: string;
  /** The HTML alternative of `text` (agents' mail, Can #36773); `attachments` with a `cid` show in it. */
  html?: string;
  attachments?: Array<{ filename: string; content: Buffer; contentType: string; cid?: string }>;
  /** The name shown with the bridge's address in From (agents' mail: "Hilde Agent Hub"). */
  fromName?: string;
  replyTo?: string;
  /** The mail's own Message-ID, made by the bridge so an answer to it is known (Can #36779). */
  messageId?: string;
  inReplyTo?: string;
  references?: string;
  headers: Record<string, string>;
}

/** The addresses (lowercased) the server took a mail for, and those it refused, of a mail it took for some. */
export interface SentTo {
  accepted: string[];
  rejected: string[];
}

/**
 * Sends a mail; throws when it was not sent to anyone. The error may carry the server's answer (`responseCode`: it said
 * no) and `handedOver`: whether the message had been handed over (DATA sent) when it failed. One with no answer of the
 * server's that was handed over, or that does not say, leaves it unknown whether it went (send.ts).
 */
export interface Mailer {
  send(mail: OutgoingMail): Promise<SentTo>;
}

/** The Gmail label of each mail the bridge put on the Hub (one label for all: one per message would bury the rest). */
export const POSTED_LABEL = "hub-posted";

/**
 * The password in `file` (Can #36529: never from the environment, never logged), refused when the file is readable or
 * writable by group or others: it opens the whole mailbox. Gmail shows app passwords in groups of four; the spaces are
 * not part of it.
 */
export function readPassword(file: string): string {
  const mode = statSync(file).mode & 0o777;
  if ((mode & 0o077) !== 0) {
    throw new Error(`${file} is open to group or others (mode ${mode.toString(8)}): run chmod 600 ${file}, then start again`);
  }
  const password = readFileSync(file, "utf8").replace(/\s+/g, "");
  if (!password) throw new Error(`${file} is empty`);
  return password;
}

/** Gmail's inbox of `user` over IMAP with TLS (imap.gmail.com:993). */
export function gmailMailbox(user: string, password: string): Mailbox {
  return {
    async open() {
      // logger: false: imapflow's own log would carry the session, the login included.
      const client = new ImapFlow({ host: "imap.gmail.com", port: 993, secure: true, auth: { user, pass: password }, logger: false });
      await client.connect();
      const lock = await client.getMailboxLock("INBOX");
      const inbox = client.mailbox;
      if (!inbox) throw new Error("INBOX did not open");
      return {
        uidValidity: String(inbox.uidValidity),
        uidNext: inbox.uidNext,
        // "from:*" also matches the newest mail when its UID is below `from`: filtered out.
        uids: async (from) => ((await client.search({ uid: `${from}:*` }, { uid: true })) || []).filter((uid) => uid >= from).sort((a, b) => a - b),
        async fetch(uid) {
          const mail = await client.fetchOne(String(uid), { source: true, emailId: true }, { uid: true });
          return mail && mail.source ? { source: mail.source, ...(mail.emailId ? { gmailId: mail.emailId } : {}) } : undefined;
        },
        async markPosted(uid) {
          await client.messageFlagsAdd(String(uid), ["\\Seen"], { uid: true });
          await client.messageFlagsAdd(String(uid), [POSTED_LABEL], { uid: true, useLabels: true });
        },
        async close() {
          lock.release();
          await client.logout();
        },
      };
    },
  };
}

/** An SMTP server to send through. */
export interface SmtpServer {
  host: string;
  port: number;
  /** TLS from the start (465); else plain, upgraded with STARTTLS unless `ignoreTLS`. */
  secure: boolean;
  auth?: { user: string; pass: string };
  ignoreTLS?: boolean;
}

/** Mail from `from` through `server`, one connection per mail. */
export function smtpMailer(server: SmtpServer, from: string): Mailer {
  const address = (a: string | { address: string }): string => (typeof a === "string" ? a : a.address).toLowerCase();
  return {
    async send(mail) {
      // Whether the message was handed over (Codex #36792): nodemailer reports a connection dropped while it waits for
      // the server's answer to the message as a connection error ("CONN"), like one before anything was sent. Its
      // transaction log names each command as it goes out; once DATA has, a dropped connection may have delivered it.
      let handedOver = false;
      const watch = (entry: { tnx?: string } | undefined, line: unknown) => {
        if (entry?.tnx === "client" && line === "DATA") handedOver = true;
      };
      const logger = { trace: watch, debug: watch, info: watch, warn: watch, error: watch, fatal: watch, level: () => {} };
      const transport = nodemailer.createTransport({ ...server, logger, transactionLog: true });
      try {
        const info = await transport.sendMail({
          from: mail.fromName ? { name: mail.fromName, address: from } : from,
          to: mail.to,
          subject: mail.subject,
          text: mail.text,
          headers: mail.headers,
          ...(mail.html ? { html: mail.html } : {}),
          ...(mail.attachments ? { attachments: mail.attachments } : {}),
          ...(mail.replyTo ? { replyTo: mail.replyTo } : {}),
          ...(mail.messageId ? { messageId: mail.messageId } : {}),
          ...(mail.inReplyTo ? { inReplyTo: mail.inReplyTo } : {}),
          ...(mail.references ? { references: mail.references } : {}),
        });
        return { accepted: info.accepted.map(address), rejected: info.rejected.map(address) };
      } catch (error) {
        throw Object.assign(error instanceof Error ? error : new Error(String(error)), { handedOver });
      } finally {
        transport.close();
      }
    },
  };
}

/** Mail from `user` through Gmail's SMTP with TLS (smtp.gmail.com:465), with the same password. */
export function gmailMailer(user: string, password: string): Mailer {
  return smtpMailer({ host: "smtp.gmail.com", port: 465, secure: true, auth: { user, pass: password } }, user);
}
