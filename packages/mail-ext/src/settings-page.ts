// The Email settings page (Can #37896; service.ts), in the Hub's Workspace frame: the bridge's mailboxes, its mail out
// and its intake, with their dispatch rules. The frame is sandboxed without forms, so buttons do the work; every call
// is a POST the Hub signs as the viewer. A password field is only ever written: the page is told whether one is saved.
import type { MailboxSettings, MailSettings } from "./settings";
import type { Rule } from "./mail";

interface View {
  settings: MailSettings;
  passwords: Record<string, "none" | "saved" | "stale">;
  status: { mailboxes: Record<string, string | null>; sending: string | null };
  /** A new mailbox as the bridge starts one (its default servers), for "Add a mailbox". */
  blank?: MailboxSettings;
  me?: string;
  hub?: { people: string[]; agents: string[] };
}

const root = document.getElementById("settings")!;
let view: View;
let settings: MailSettings;
/** Passwords typed since the last save, by mailbox id; sent once, then forgotten. */
let typed: Record<string, string> = {};
let errors: Record<string, string> = {};

// Keep unsaved fields (including passwords) in this document as the Hub renews the short-lived page key.
// Only the Hub on this URL's origin can receive the port. Never send form data through it.
let base = new URL(".", location.href);
if (window.parent !== window) {
  const channel = new MessageChannel();
  channel.port1.onmessage = ({ data }) => {
    // Treat a key as one opaque path segment, independent of the Hub's signing format.
    if (typeof data === "string" && /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/.test(data)) base = new URL(`../${data}/`, base);
  };
  window.parent.postMessage({ type: "agent-bus:renew-page", path: location.pathname }, location.origin, [channel.port2]);
}

async function call<T>(route: string, body: unknown): Promise<T & { errors?: Record<string, string>; error?: string }> {
  const res = await fetch(new URL(route, base), { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  if (res.status === 401 || res.status === 403) throw new Error("Check your admin access and reopen Email settings in Agent Hub.");
  const answer = (await res.json().catch(() => ({ error: `HTTP ${res.status}` }))) as T & { errors?: Record<string, string>; error?: string };
  if (!res.ok && !answer.errors) throw new Error(answer.error ?? `HTTP ${res.status}`);
  return answer;
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, props: Partial<HTMLElementTagNameMap[K]> & { cls?: string } = {}, ...children: (Node | string)[]): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  const { cls, ...rest } = props;
  if (cls) node.className = cls;
  Object.assign(node, rest);
  node.append(...children);
  return node;
}

/** A labelled field bound to `field` (its path, where its error shows), calling `set` on each change. */
function field(label: string, path: string, input: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement, set: (value: string) => void, hint?: string): HTMLElement {
  input.dataset.field = path;
  input.addEventListener("input", () => set(input.value));
  input.addEventListener("change", () => set(input.value));
  const id = `f-${path.replace(/[^a-z0-9]+/gi, "-")}`;
  input.id = id;
  const wrap = el("div", { cls: "field" }, el("label", { htmlFor: id, textContent: label }), input);
  if (hint) wrap.append(el("p", { cls: "hint", textContent: hint }));
  if (errors[path]) wrap.append(el("p", { cls: "error", textContent: errors[path] }));
  return wrap;
}

const text = (value: string, extra: Partial<HTMLInputElement> = {}): HTMLInputElement => el("input", { type: "text", value, ...extra });
const number = (value: number | null, extra: Partial<HTMLInputElement> = {}): HTMLInputElement => el("input", { type: "number", value: value === null ? "" : String(value), ...extra });
function select(value: string, options: [string, string][]): HTMLSelectElement {
  const s = el("select");
  for (const [v, label] of options) s.append(el("option", { value: v, textContent: label, selected: v === value }));
  return s;
}
function check(label: string, path: string, on: boolean, set: (on: boolean) => void): HTMLElement {
  const box = el("input", { type: "checkbox", checked: on });
  box.dataset.field = path;
  box.addEventListener("change", () => set(box.checked));
  const wrap = el("div", { cls: "field check" }, el("label", {}, box, ` ${label}`));
  if (errors[path]) wrap.append(el("p", { cls: "error", textContent: errors[path] }));
  return wrap;
}
function button(label: string, onClick: () => void, cls = ""): HTMLButtonElement {
  const b = el("button", { type: "button", textContent: label, cls });
  b.addEventListener("click", onClick);
  return b;
}

const SECURITY: [string, string][] = [
  ["tls", "TLS"],
  ["starttls", "STARTTLS"],
];
const MATCHES: [Rule["match"], string][] = [
  ["all", "All mail"],
  ["sender", "Sender address is"],
  ["domain", "Sender domain is"],
  ["subject", "Subject contains"],
  ["subject-regex", "Subject matches (regular expression)"],
  ["google-forward", "Forwarded by Google from"],
];
const BULK: [Rule["bulk"], string][] = [
  ["quiet", "Bulk mail: deliver quietly"],
  ["drop", "Bulk mail: drop"],
  ["wake", "Bulk mail: wake as usual"],
];

function newId(): string {
  return crypto.randomUUID().replaceAll("-", "").slice(0, 12);
}

function mailboxCard(m: MailboxSettings, i: number): HTMLElement {
  const at = `mailboxes.${i}`;
  const status = view.status.mailboxes[m.id];
  const saved = view.passwords[m.id] ?? "none";
  const result = el("p", { cls: "result", role: "status" } as Partial<HTMLParagraphElement>);
  const test = async (server: "imap" | "smtp") => {
    result.textContent = `Testing ${server.toUpperCase()}…`;
    try {
      const answer = await call<{ ok?: boolean; message?: string }>("api/test", { settings, passwords: typed, mailbox: m.id, server });
      if (answer.errors) return show(answer.errors);
      result.textContent = answer.message ?? "";
      result.className = `result ${answer.ok ? "ok" : "bad"}`;
    } catch (error) {
      result.textContent = String(error);
    }
  };
  const password = el("input", { type: "password", autocomplete: "new-password", value: typed[m.id] ?? "", placeholder: saved === "saved" ? "Saved: leave empty to keep it" : "Not saved" });
  return el(
    "fieldset",
    { cls: "card" },
    el("legend", { textContent: m.address || "New mailbox" }),
    el("p", { cls: `status ${status ? "off" : "on"}`, textContent: status ? `Not read: ${status}` : "Read now" }),
    field("Kind", `${at}.kind`, select(m.kind, [["forward", "Forwarding: people forward mail with @agents on its first line"], ["public", "Public: anyone writes; rules pick the agent"]]), (v) => {
      m.kind = v === "public" ? "public" : "forward";
      render();
    }),
    field("Address", `${at}.address`, text(m.address, { placeholder: "hub@example.com", autocomplete: "off" }), (v) => (m.address = v)),
    field("Display name", `${at}.displayName`, text(m.displayName, { placeholder: "Team Hub" }), (v) => (m.displayName = v)),
    el(
      "div",
      { cls: "row" },
      field("IMAP host", `${at}.imap.host`, text(m.imap.host), (v) => (m.imap.host = v)),
      field("Port", `${at}.imap.port`, number(m.imap.port), (v) => (m.imap.port = Number(v))),
      field("Security", `${at}.imap.security`, select(m.imap.security, SECURITY), (v) => (m.imap.security = v === "starttls" ? "starttls" : "tls"))
    ),
    el(
      "div",
      { cls: "row" },
      field("SMTP host", `${at}.smtp.host`, text(m.smtp.host), (v) => (m.smtp.host = v)),
      field("Port", `${at}.smtp.port`, number(m.smtp.port), (v) => (m.smtp.port = Number(v))),
      field("Security", `${at}.smtp.security`, select(m.smtp.security, SECURITY), (v) => (m.smtp.security = v === "starttls" ? "starttls" : "tls"))
    ),
    field("Password", `${at}.password`, password, (v) => (typed[m.id] = v), "An app password for this address. Never shown again; changing the address or a server needs it typed again."),
    field(
      "Trusted authserv-id",
      `${at}.authservId`,
      text(m.authservId, { placeholder: "mx.google.com" }),
      (v) => (m.authservId = v),
      "The name your provider signs its Authentication-Results header with (Gmail: mx.google.com). The bridge believes a sender is who the mail says only on that verdict; anyone can write such a header into a mail, so only the provider's own, topmost one counts. A forwarding mailbox reads nothing until this is set, and Gmail's counts only while the mailbox is read at imap.gmail.com."
    ),
    field("Wakes an hour for mail from outside", `${at}.wakesPerHour`, number(m.wakesPerHour, { min: "0" }), (v) => (m.wakesPerHour = Number(v)), "Past this, mail from outside still arrives, quietly."),
    check("When read again after being off, also read the mail that arrived while off", `${at}.readWhileOff`, m.readWhileOff, (on) => (m.readWhileOff = on)),
    el("div", { cls: "buttons" }, button("Test IMAP connection", () => void test("imap")), button("Test SMTP connection", () => void test("smtp")), button("Remove mailbox", () => {
      settings.mailboxes.splice(i, 1);
      render();
    }, "quiet"))
    ,
    result
  );
}

function ruleRow(m: MailboxSettings, mi: number, r: Rule, j: number): HTMLElement {
  const at = `mailboxes.${mi}.rules.${j}`;
  const move = (by: number) => {
    const [rule] = m.rules.splice(j, 1);
    m.rules.splice(Math.max(0, Math.min(m.rules.length, j + by)), 0, rule!);
    render();
  };
  // A forwarding mailbox's rules, but for Google's forwards, see the allowed senders' mail only: said on the widest one,
  // which read as if it took a stranger's too (Can #38597).
  const matches = m.kind === "public" ? MATCHES.filter(([v]) => v !== "google-forward") : MATCHES.map(([v, label]): [Rule["match"], string] => [v, v === "all" ? "All mail from allowed senders" : label]);
  const agent = text(r.agent, { placeholder: "agent" });
  agent.setAttribute("list", "agents");
  return el(
    "div",
    { cls: "rule" },
    check("On", `${at}.enabled`, r.enabled, (on) => (r.enabled = on)),
    field("Match", `${at}.match`, select(r.match, matches), (v) => {
      r.match = v as Rule["match"];
      render();
    }),
    r.match === "all" ? el("span", { cls: "spacer" }) : field(r.match === "google-forward" ? "Forwarding address" : "Value", `${at}.value`, text(r.value), (v) => (r.value = v)),
    r.match === "google-forward"
      ? field("Sender domain (one per rule)", `${at}.senderDomain`, text(r.senderDomain, { placeholder: "github.com" }), (v) => (r.senderDomain = v))
      : el("span", { cls: "spacer" }),
    r.match === "google-forward"
      ? field("Trusted sealers", `${at}.sealers`, text(r.sealers.join(", "), { placeholder: "its domain, google.com" }), (v) => (r.sealers = v.split(/[\s,]+/).filter((s) => s !== "")))
      : el("span", { cls: "spacer" }),
    field("Delivered to", `${at}.deliveredTo`, text(r.deliveredTo, { placeholder: "any address of this mailbox" }), (v) => (r.deliveredTo = v)),
    field("→ @agent", `${at}.agent`, agent, (v) => (r.agent = v)),
    field("Wakes an hour", `${at}.wakesPerHour`, number(r.wakesPerHour, { min: "0", placeholder: "no cap" }), (v) => (r.wakesPerHour = v === "" ? null : Number(v))),
    field("Bulk", `${at}.bulk`, select(r.bulk, BULK), (v) => (r.bulk = v as Rule["bulk"])),
    el("div", { cls: "buttons" }, button("↑", () => move(-1)), button("↓", () => move(1)), button("Remove", () => {
      m.rules.splice(j, 1);
      render();
    }, "quiet"))
  );
}

function show(next: Record<string, string>): void {
  errors = next;
  render();
  const first = root.querySelector(".error");
  first?.scrollIntoView({ block: "center" });
}

function render(): void {
  const people = [...new Set([...(view.hub?.people ?? []), ...Object.keys(settings.outgoing.recipients)])].sort();
  const agents = el("datalist", { id: "agents" });
  for (const a of view.hub?.agents ?? []) agents.append(el("option", { value: a }));
  const mailboxes = el("section", {}, el("h2", { textContent: "Mailboxes" }), ...settings.mailboxes.map(mailboxCard), button("Add a mailbox", () => {
    settings.mailboxes.push({ ...structuredClone(view.blank!), id: newId() });
    render();
  }));
  const out = settings.outgoing;
  const recipients = el("div", { cls: "people" });
  for (const person of people) {
    recipients.append(field(`@${person}`, `outgoing.recipients.${person}`, text(out.recipients[person] ?? "", { placeholder: "off", autocomplete: "off" }), (v) => {
      if (v.trim()) out.recipients[person] = v;
      else delete out.recipients[person];
    }));
  }
  const mailResult = el("p", { cls: "result", role: "status" } as Partial<HTMLParagraphElement>);
  const outgoing = el(
    "section",
    {},
    el("h2", { textContent: "Outgoing" }),
    el("p", { cls: `status ${view.status.sending ? "off" : "on"}`, textContent: view.status.sending ? `Not sending: ${view.status.sending}` : "Sending" }),
    check("Send mail (agents' mail and answers to senders)", "outgoing.sending", out.sending, (on) => (out.sending = on)),
    field("Send from mailbox", "outgoing.mailbox", select(out.mailbox, [["", "None"], ...settings.mailboxes.map((m): [string, string] => [m.id, m.address || "New mailbox"])]), (v) => (out.mailbox = v)),
    field("From address", "outgoing.from", text(out.from, { placeholder: "the mailbox's address" }), (v) => (out.from = v)),
    field("Sender name", "outgoing.senderName", text(out.senderName, { placeholder: "Team Hub" }), (v) => (out.senderName = v), "Shown in From and signing each mail: “— Sent by @agent from …”."),
    field("Reply-to", "outgoing.replyTo", text(out.replyTo, { placeholder: "the from address" }), (v) => (out.replyTo = v)),
    field("Mails an hour, at most", "outgoing.perHour", number(out.perHour, { min: "0" }), (v) => (out.perHour = Number(v))),
    el("h3", { textContent: "Where each person's mail goes" }),
    el("p", { cls: "hint", textContent: "One address per person, or empty for none. Agents mail only these addresses, and answers go only there; an address someone sends from is not one their mail goes to." }),
    recipients,
    el("div", { cls: "buttons" }, button("Send a test mail to me", async () => {
      mailResult.textContent = "Sending…";
      try {
        const answer = await call<{ ok?: boolean; message?: string }>("api/test-mail", { settings, passwords: typed });
        if (answer.errors) return show(answer.errors);
        mailResult.textContent = answer.message ?? "";
        mailResult.className = `result ${answer.ok ? "ok" : "bad"}`;
      } catch (error) {
        mailResult.textContent = String(error);
      }
    })),
    mailResult
  );
  const inc = settings.incoming;
  const senders = el("textarea", { rows: 4, value: Object.entries(inc.senders).map(([a, p]) => `${a} ${p}`).join("\n"), placeholder: "can@example.com can" });
  const incoming = el(
    "section",
    {},
    el("h2", { textContent: "Incoming" }),
    field("Allowed senders (address and Hub person, one a line)", "incoming.senders", senders, (v) => {
      inc.senders = Object.fromEntries(v.split("\n").map((line) => line.trim().split(/\s+/)).filter((p) => p[0]).map((p) => [p[0]!, p[1] ?? ""]));
    }, "Who may write to a forwarding mailbox: mail from anyone else is noted and left alone, never answered."),
    el(
      "div",
      { cls: "row" },
      field("Attachments, at most", "incoming.maxAttachments", number(inc.maxAttachments, { min: "0" }), (v) => (inc.maxAttachments = Number(v))),
      field("MB in all, at most", "incoming.maxAttachmentBytes", number(Math.round((inc.maxAttachmentBytes / 1048576) * 10) / 10, { min: "0", step: "0.1" }), (v) => (inc.maxAttachmentBytes = Math.round(Number(v) * 1048576))),
      field("Check every (seconds)", "incoming.everySeconds", number(inc.everySeconds, { min: "10" }), (v) => (inc.everySeconds = Number(v)))
    ),
    ...settings.mailboxes.map((m, mi) =>
      el(
        "div",
        { cls: "rules" },
        el("h3", { textContent: `Rules for ${m.address || "the new mailbox"}` }),
        el("p", {
          cls: "hint",
          textContent:
            m.kind === "public"
              ? "The first rule that is on and matches routes the mail to its agent, in @system's DM with it, marked external. Only that agent receives it. Everyone on the Hub can read it, and so can agents acting for a person or allowed to read all conversations. Nothing is answered, and @names in it route nothing."
              : "For mail from the allowed senders whose first line names no agent, the first matching rule names one. Mail from anyone else reaches an agent only through “Forwarded by Google from”: mail Google itself forwarded from that address (checked by its seals), into @system's DM with the rule's agent, marked external. Only that agent receives it. Everyone on the Hub can read it, and so can agents acting for a person or allowed to read all conversations. Leave such a rule off until @system tells the Hub's first admin that one forward was verified, then switch it on and save.",
        }),
        ...m.rules.map((r, j) => ruleRow(m, mi, r, j)),
        button("Add rule", () => {
          m.rules.push({ id: newId(), match: "all", value: "", senderDomain: "", sealers: [], deliveredTo: "", agent: "", enabled: true, wakesPerHour: null, bulk: "quiet" });
          render();
        })
      )
    )
  );
  const saveResult = el("p", { cls: "result", role: "status" } as Partial<HTMLParagraphElement>);
  const save = button("Save", async () => {
    saveResult.textContent = "Saving…";
    try {
      const answer = await call<View>("api/settings", { settings, passwords: typed });
      if (answer.errors) {
        saveResult.textContent = "Not saved: see the fields marked below.";
        return show(answer.errors);
      }
      typed = {};
      errors = {};
      view = { ...view, ...answer };
      settings = structuredClone(answer.settings);
      render();
      root.querySelector(".bar .result")!.textContent = "Saved, and in use.";
    } catch (error) {
      saveResult.textContent = `Not saved: ${error}`;
    }
  }, "primary");
  root.replaceChildren(
    el("h1", { textContent: "Email settings" }),
    agents,
    mailboxes,
    outgoing,
    incoming,
    el("div", { cls: "bar" }, save, saveResult)
  );
  // Errors of fields not drawn (a mailbox removed meanwhile, a whole list), at the top.
  const lost = Object.entries(errors).filter(([path]) => !root.querySelector(`[data-field="${CSS.escape(path)}"]`));
  if (lost.length > 0) root.querySelector("h1")!.after(el("ul", { cls: "error" }, ...lost.map(([path, why]) => el("li", { textContent: `${path}: ${why}` }))));
}

async function load(): Promise<void> {
  try {
    view = await call<View>("api/settings/load", {});
    settings = structuredClone(view.settings);
    render();
  } catch (error) {
    root.replaceChildren(el("p", { cls: "error", textContent: `Email settings did not load: ${error instanceof Error ? error.message : String(error)}` }));
  }
}

void load();
