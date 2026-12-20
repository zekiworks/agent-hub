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
  to: string;
  subject: string;
  text: string;
  inReplyTo?: string;
  references?: string;
  headers: Record<string, string>;
}

export interface Mailer {
  send(mail: OutgoingMail): Promise<void>;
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

/** Mail from `user` through Gmail's SMTP with TLS (smtp.gmail.com:465), with the same password. */
export function gmailMailer(user: string, password: string): Mailer {
  const transport = nodemailer.createTransport({ host: "smtp.gmail.com", port: 465, secure: true, auth: { user, pass: password }, logger: false });
  return {
    async send(mail) {
      await transport.sendMail({
        from: user,
        to: mail.to,
        subject: mail.subject,
        text: mail.text,
        headers: mail.headers,
        ...(mail.inReplyTo ? { inReplyTo: mail.inReplyTo } : {}),
        ...(mail.references ? { references: mail.references } : {}),
      });
    },
  };
}
