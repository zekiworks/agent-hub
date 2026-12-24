import type { Conversation, DeliveryWhere, ForwardedMessage, MisplacedMessage, ParticipantKind, PathThread, Quote, Receipt } from "./types";

/** `project` on ids: "@{@@compactor,logic,turkce}", the group DM of those ids under root project compactor. */
export type ParsedAddress =
  | { kind: "all" }
  | { kind: "ids"; ids: string[]; project?: string }
  | { kind: "project"; name: string; room?: true };

const SLUG = "[a-z0-9][a-z0-9_-]*";
/** One slug, or `base@qualifier` for an agent whose folder (or name) is already taken. Max 48 chars. */
const ID_RE = new RegExp(`^${SLUG}(?:@${SLUG})?$`);
const MAX_ID_CHARS = 48;

/**
 * Parses a write target: "@all", "@id", "@{id1, id2}" (the leading "@" and the ones inside braces are optional), or
 * "@@name" for project `name`. Inside braces one "@@name" may come too (Can, 14 Nov): "@{@@compactor,logic,turkce}" is
 * the group DM of those ids under project compactor. Ids and names are lowercased. Throws on anything else.
 */
export function parseAddress(input: string): ParsedAddress {
  if (input.trim().startsWith("@@")) return { kind: "project", name: projectName(input.trim().slice(2)) };
  // "#name": a room (Can, 15 Nov). A name of digits only is a message number, never a room; "#all" is @all.
  if (input.trim().toLowerCase() === "#all") return { kind: "all" };
  if (input.trim().startsWith("#")) return { kind: "project", name: roomName(input.trim().slice(1)), room: true };
  const raw = input.trim().replace(/^@/, "");
  if (raw.toLowerCase() === "all") return { kind: "all" };
  const inner = raw.startsWith("{") && raw.endsWith("}") ? raw.slice(1, -1) : raw;
  const parts = inner
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  const projects = parts.filter((s) => s.startsWith("@@")).map((s) => projectName(s.slice(2)));
  if (projects.length > 1) throw new Error(`One project per address, got "${input}"`);
  if (projects.length > 0 && raw === inner) throw new Error(`Write a project's group as @{@@project,id1,id2}, got "${input}"`);
  const ids = parts
    .filter((s) => !s.startsWith("@@"))
    .map((s) => s.replace(/^@/, "").toLowerCase());
  if (ids.length === 0) throw new Error(projects.length > 0 ? `Name the members too: @{@@${projects[0]},id1,id2}, got "${input}"` : `Empty address "${input}"`);
  for (const id of ids) {
    if (id === "all") throw new Error(`"@all" cannot be combined with other ids in "${input}"`);
    if (!ID_RE.test(id) || id.length > MAX_ID_CHARS) throw new Error(`Invalid id "${id}" in "${input}"`);
  }
  if (ids.length > 1 && raw === inner) {
    throw new Error(`Write several ids as @{id1,id2}, got "${input}"`);
  }
  return { kind: "ids", ids: Array.from(new Set(ids)), ...(projects[0] ? { project: projects[0] } : {}) };
}

/** A project name as given (lowercased): the agent id rules, a slug of at most 48 characters; throws otherwise. */
/** A room's name: a project name with at least one letter, so "#8351" stays a message reference. */
export function roomName(input: string): string {
  const name = projectName(input);
  if (!/[a-z]/.test(name)) throw new Error(`Invalid room name "${input}": it needs a letter ("#${name}" is a message number)`);
  if (name === "all") throw new Error('"#all" is everyone\'s room (@all); pick another name');
  return name;
}

/** How a project or room is addressed: "#name" for a room, "@@name" for a project. */
export function namedAddress(conversation: Pick<Conversation, "name" | "room">): string {
  return conversation.room ? `#${conversation.name}` : `@@${conversation.name}`;
}

/**
 * The address a natural name gets (#10623): "Model Research" → "model-research", "Yeni Model Ekleme Benche" →
 * "yeni-model-ekleme-benche", "Çağrı & Şükrü" → "cagri-sukru". Accents and Turkish letters fold to ASCII, anything
 * else becomes "-", at most MAX_ID_CHARS. Empty when nothing usable is left.
 */
export function slugFromTitle(title: string): string {
  return title
    .replace(/[ıİ]/g, "i")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "-")
    .replace(/^[-_]+/, "")
    .slice(0, MAX_ID_CHARS)
    .replace(/[-_]+$/, "");
}

/** A project or room for agents' eyes: its address, and its title when it has one: '#model-research ("Model Research")'. */
export function titledLabel(conversation: Pick<Conversation, "kind" | "members" | "name" | "parentName" | "room" | "title">): string {
  const label = conversationLabel(conversation);
  return conversation.kind === "project" && conversation.title ? `${label} ("${conversation.title}")` : label;
}

export function projectName(input: string): string {
  const name = input.trim().toLowerCase();
  if (!new RegExp(`^${SLUG}$`).test(name) || name.length > MAX_ID_CHARS) {
    throw new Error(`Invalid project name "${input}": lowercase letters, digits, "-" and "_", at most ${MAX_ID_CHARS}`);
  }
  return name;
}

/** An @mention in message text: "@id", "@id@host" or "@{a,b}", after a start, space or opening bracket. */
const MENTION_RE = /(^|[\s({,])(@(?:\{[^}\n]*\}|[a-z0-9][a-z0-9_-]*(?:@[a-z0-9][a-z0-9_-]*)?))/gi;

/**
 * Ids @mentioned in `text`, lowercased, in order, once each; `@{a,b}` gives both. Not checked against the
 * participants (an email address or "@all" comes through as written).
 */
export function mentionedIds(text: string): string[] {
  const ids: string[] = [];
  for (const match of text.matchAll(MENTION_RE)) {
    for (const part of (match[2] ?? "").replace(/^@\{?|\}$/g, "").split(",")) {
      if (part.trim().startsWith("@@")) continue; // a project prefix, "@{@@compactor,a}", is nobody's mention
      const id = part.trim().replace(/^@/, "").toLowerCase();
      if (id && !ids.includes(id)) ids.push(id);
    }
  }
  return ids;
}

/** The text spans of @mentions in `text` (for highlighting): [start, end) of each "@…". */
export function mentionSpans(text: string): Array<{ start: number; end: number }> {
  const spans: Array<{ start: number; end: number }> = [];
  for (const match of text.matchAll(MENTION_RE)) {
    const start = (match.index ?? 0) + (match[1] ?? "").length;
    spans.push({ start, end: start + (match[2] ?? "").length });
  }
  return spans;
}

/** "@id" for one id, "@{a,b}" for several, "@all" for none. */
export function formatAddress(ids: readonly string[]): string {
  if (ids.length === 0) return "@all";
  return ids.length === 1 ? `@${ids[0]}` : `@{${ids.join(",")}}`;
}

/**
 * Address `recipientId` uses to reply into `conversation`: "@@name" for a project, else every other member (for a
 * group DM the server picks the group with exactly those members, the most recent if several).
 */
export function replyAddress(conversation: Conversation, recipientId: string): string {
  if (conversation.kind === "all") return "@all";
  if (conversation.kind === "project" && conversation.name) return namedAddress(conversation);
  return groupAddress(conversation, conversation.members.filter((id) => id !== recipientId));
}

/** How a conversation is named in delivery headers and tool results: "@all", "@@project", or its members. */
export function conversationLabel(conversation: Pick<Conversation, "kind" | "members" | "name" | "parentName" | "room">): string {
  if (conversation.kind === "all") return "@all";
  if (conversation.kind === "project" && conversation.name) return namedAddress(conversation);
  return groupAddress(conversation, conversation.members);
}

/**
 * The name people gave a project or room, as shown to people: a room's title wears "#" like every room ("#Adding new
 * models", not doubled when the title starts with one; Ümit #35340), a project's title as typed. Undefined when it has
 * no title (or is no project).
 */
export function titledName(conversation: Pick<Conversation, "kind" | "room" | "title">): string | undefined {
  const title = conversation.kind === "project" ? conversation.title?.trim() : undefined;
  if (!title) return undefined;
  return conversation.room && !title.startsWith("#") ? `#${title}` : title;
}

/** `ids` as an address, with the project prefix of a group under one: "@{@@compactor,a,b}"; else "@a" or "@{a,b}". */
function groupAddress(conversation: Pick<Conversation, "kind" | "parentName">, ids: readonly string[]): string {
  if (conversation.kind === "group" && conversation.parentName) return `@{@@${conversation.parentName},${ids.join(",")}}`;
  return formatAddress(ids);
}

/** `text` @mentions `id` (or names it inside `@{…}`). */
export function mentions(text: string, id: string): boolean {
  return mentionedIds(text).includes(id);
}

/**
 * Whether a message starts a turn for agent `recipientId` (false = quiet delivery, read at its next turn). Its wake
 * list decides. A message stored before wake lists: `@all` from an agent is quiet (agents' `all` setting, which could
 * make it wake, is retired: Codex #35131); in a group DM or project the recipient's notification setting there decides
 * (`mentions`: only when the text @mentions it); a DM always wakes.
 */
export function shouldWake(
  conversation: Pick<Conversation, "kind" | "notify">,
  message: { fromKind: ParticipantKind; text: string; wake?: readonly string[] },
  recipientId: string
): boolean {
  // A wake list decides (Can, 15 Nov); a member who muted the conversation is never woken.
  if (message.wake) return message.wake.includes(recipientId) && conversation.notify?.[recipientId] !== "none";
  if (conversation.kind === "all") return message.fromKind !== "agent";
  const level = conversation.notify?.[recipientId] ?? "all";
  return level === "all" || (level === "mentions" && mentions(message.text, recipientId));
}

/** Lowercase id slug: [a-z0-9_-], max 48 chars; "" when nothing usable remains. */
export function slugifyId(input: string): string {
  return input
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[-_]+|[-_]+$/g, "")
    .slice(0, 48);
}

/** How an agent identifies itself on join: by project folder or by name, always with its host. */
export type AgentIdentity = { host: string; path: string } | { host: string; name: string };

/**
 * An agent's full address, most general part first: host (first DNS label), then the project path from
 * the root, or the name for agents that join by name.
 */
export function canonicalAddress(identity: AgentIdentity): string[] {
  const host = identity.host.split(".")[0] || identity.host;
  const rest = "path" in identity ? identity.path.split(/[\\/]+/).filter(Boolean) : [identity.name];
  return [host, ...rest];
}

/** Preferred id: the folder name (or the name). "" when it has no usable characters. */
export function baseAgentId(identity: AgentIdentity): string {
  return slugifyId(canonicalAddress(identity).at(-1) ?? "");
}

/**
 * Id for an agent whose base id is already held: `base@<first part of its canonical address that differs
 * from the holder's>`, e.g. `gpudash@macbook-pro-2` (other host) or `gpudash@t7` (same host, other tree).
 * `holder` undefined (the base id belongs to a human or is reserved): qualified by host.
 */
export function qualifiedAgentId(base: string, mine: readonly string[], holder: readonly string[] | undefined): string | undefined {
  const index = holder === undefined ? 0 : mine.findIndex((part, i) => part !== holder[i]);
  const qualifier = slugifyId(mine[index] ?? "").slice(0, 24).replace(/[-_]+$/, "");
  if (!qualifier) return undefined;
  return `${base.slice(0, MAX_ID_CHARS - qualifier.length - 1).replace(/[-_]+$/, "")}@${qualifier}`;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

/** A moment in a video or audio file, from its start: "0:39", "12:05", "1:02:05". */
export function formatClock(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const ss = String(s % 60).padStart(2, "0");
  const m = Math.floor((s % 3600) / 60);
  return s >= 3600 ? `${Math.floor(s / 3600)}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
}

/**
 * One-line delivery status for tool results, e.g. "seen by @a; delivered to @b (not seen yet); held for @c until it
 * is back (offline or reconnecting); expired for @d (stayed offline)".
 */
export function describeReceipts(receipts: readonly Receipt[]): string {
  if (receipts.length === 0) return "no agent recipients (humans read it on the website)";
  const ids = (pred: (r: Receipt) => boolean) => receipts.filter(pred).map((r) => `@${r.to}`).join(", ");
  const seen = ids((r) => r.seenAt !== null);
  const delivered = ids((r) => r.seenAt === null && r.deliveredAt !== null);
  const held = ids((r) => r.deliveredAt === null && !r.expired);
  const expired = ids((r) => r.deliveredAt === null && r.expired === true);
  return [
    seen && `seen by ${seen}`,
    delivered && `delivered to ${delivered} (not seen yet)`,
    held && `held for ${held} until it is back (offline or reconnecting)`,
    expired && `expired for ${expired} (stayed offline)`,
  ]
    .filter(Boolean)
    .join("; ");
}

/**
 * `2026-11-03 18:59`: minute precision, in the local time of the machine that formats it (each harness for what its
 * agent reads, the bus's host for its own notices). No zone is written: the team's machines share one.
 */
export function formatTime(ts: number): string {
  const d = new Date(ts);
  const two = (n: number): string => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`;
}

/**
 * " (verified)" / " (NOT verified)" after a human sender when the bus checks who humans are (message.verified);
 * nothing when it does not.
 */
export function provenanceMark(verified: boolean | undefined): string {
  return verified === undefined ? "" : verified ? " (verified)" : " (NOT verified: anyone on the LAN could have written this)";
}

/**
 * Who wrote `message`, as an address: `@id`, or `@id-n` when the agent had several live sessions and session n wrote
 * it (writing to that address reaches the same session).
 */
export function senderLabel(message: { from: string; fromSession?: number }): string {
  return message.fromSession === undefined ? message.from : `${message.from}-${message.fromSession}`;
}

/**
 * First line of the text a harness injects for delivery `seq`, with the local time it was written. Harnesses
 * find it again in what goes to the model to report the message as seen (by "#<seq> @", which the mark follows).
 */
export function deliveryHeader(seq: number, from: string, where: string, createdAt: number, verified?: boolean): string {
  return `[message-bus] #${seq} @${from}${provenanceMark(verified)} → ${where} · ${formatTime(createdAt)}`;
}

/**
 * The line under a delivery's header that says where the message is (Ümit #31966): project › room › thread › sub-thread,
 * with their titles; undefined when the message is in no project and no thread (the header names the conversation).
 * Titles are people's and agents' text, so they are defanged like a message's.
 */
export function whereLine(conversation: Pick<Conversation, "kind" | "members" | "name" | "parentName" | "room" | "title">, where?: DeliveryWhere): string | undefined {
  if (!where) return undefined;
  const place = [
    ...(where.project ? [`@@${where.project.name}${where.project.title ? ` ("${defangHeaders(where.project.title)}")` : ""}`] : []),
    titledLabel(conversation),
  ];
  return `(In ${destinationPath(place, whereThreads(where), "agent")}.)`;
}

/** The thread and sub-thread of `where`, first to last. */
export function whereThreads(where: DeliveryWhere | undefined): PathThread[] {
  return [where?.thread, where?.subThread].filter((t): t is PathThread => t !== undefined);
}

/** At most this many characters of a title on a person's path (destinationPath "short"); a phone shows a line of it. */
const PATH_TITLE_CHARS = 24;

/**
 * Where a message is, or goes when sent (Ümit #35065: she answered in the wrong room and thread; Codex #35066: one path
 * for the sender's box and the recipients' notifications): `place` (its project and conversation, as the reader names
 * them) › its thread › each sub-thread down to its own (`threads`, first to last). For agents ("agent"): `thread #N
 * "title"`, `sub-thread #N …`, "(untitled)", titles defanged as a message's text. For people ("short": notifications,
 * banners, the website's message boxes): the names alone, each cut to PATH_TITLE_CHARS, an untitled thread `thread #N`.
 */
export function destinationPath(place: readonly string[], threads: readonly PathThread[], style: "agent" | "short"): string {
  const cut = (name: string) => (name.length > PATH_TITLE_CHARS ? `${name.slice(0, PATH_TITLE_CHARS - 1)}…` : name);
  const thread =
    style === "agent"
      ? (t: PathThread, i: number) => `${i === 0 ? "thread" : "sub-thread"} #${t.root} ${t.title ? `"${defangHeaders(t.title)}"` : "(untitled)"}`
      : (t: PathThread) => (t.title ? cut(t.title) : `thread #${t.root}`);
  return [...(style === "agent" ? place : place.map(cut)), ...threads.map(thread)].join(" › ");
}

/**
 * The threads down to `start` (a thread's or sub-thread's first message), first to last: up each sub-thread's parent
 * thread (thread_titles.parent_root; Ümit #35065). `step` gives a thread's title and parent as far as the caller knows
 * them. Empty without `start`. Each thread once, should stored titles ever loop (as db.chainSeqs; #34734).
 */
export function threadPath(start: number | undefined, step: (root: number) => { title?: string; parent?: number } | undefined): PathThread[] {
  const path: PathThread[] = [];
  for (let root = start; root !== undefined && !path.some((t) => t.root === root); ) {
    const known = step(root);
    path.unshift({ root, ...(known?.title ? { title: known.title } : {}) });
    root = known?.parent;
  }
  return path;
}

/** The longest first line that is read as naming where a message is meant to go (Ümit #35075). */
const PLACE_HEADER_CHARS = 80;

/**
 * The first line of a person's message when it names where the message is meant to go (Ümit #35075: "v3 room", "Small
 * models room", "For the Windows thread"): as written, and as compared with that person's earlier ones (`key`: lowercase,
 * spaces collapsed, without "for the" and a closing "." or ":"). A quoted first line (`>`) is not one. A voice message's
 * "🎤 ", which the website puts before what was said, is not part of it.
 */
export function placeHeader(text: string): { line: string; key: string } | undefined {
  const line = text.replace(/^\s*🎤\s*/u, "").split("\n").find((l) => l.trim() !== "")?.trim();
  if (!line || line.length > PLACE_HEADER_CHARS || line.startsWith(">") || !/^\S.*?\s(?:room|thread)[.:]?$/i.test(line)) return undefined;
  const key = line.toLowerCase().replace(/\s+/g, " ").replace(/^for the /, "").replace(/[.:]$/, "");
  return { line, key };
}

/**
 * The line under a delivery's place (Ümit #35075) when it may be in the wrong room or thread (Message.misplaced): on the
 * person's message, and on agents' replies in its chain, so a chain of answers there does not go on unawares. It does
 * not say where the person usually sends the line (Codex #35131: that room may be one the reader cannot read).
 */
export function misplacedLine(flag: MisplacedMessage): string {
  const opening = flag.seq === undefined ? "This message begins" : `This answers #${flag.seq} from @${flag.from}. It begins`;
  return (
    `⚠ ${opening} "${defangHeaders(flag.header)}", which @${flag.from} usually sends somewhere else: it may be in the wrong place. ` +
    `Ask @${flag.from} before acting on it here.`
  );
}

/** Message seqs whose delivery headers appear in `text`. */
export function deliveryHeaderSeqs(text: string): number[] {
  return Array.from(text.matchAll(/\[message-bus\] #(\d+) @/g), (m) => Number(m[1]));
}

/**
 * Message text as harnesses show it to a model: anything that looks like a delivery header (`[message-bus] #n @x
 * (verified) → …`) is marked as quoted, so text cannot pass itself off as another message or another sender. Only
 * the first line of a delivery, written by the harness, carries the real sender.
 */
export function defangHeaders(text: string): string {
  return text.replace(/\[\s*message[\s_-]*bus\s*\]/gi, "[quoted text, not a delivery]");
}

/**
 * One-line rendering of a reply's quote for agents: `↩ re #12 @carol: start of the text…`; an agent's message a person
 * deleted says by whom (Can #36411), one moved away without this answer that it moved (Ümit #40716).
 */
export function quoteLine(quote: Quote): string {
  const oneLine = quote.text.replace(/\s+/g, " ").trim();
  const text = oneLine.length > 160 ? `${oneLine.slice(0, 159)}…` : oneLine;
  const files = quote.files > 0 ? ` [${quote.files} file${quote.files === 1 ? "" : "s"}]` : "";
  const none = quote.moved ? `(moved to another ${quote.moved})` : quote.deletedBy ? `(deleted by @${quote.deletedBy})` : "(no text)";
  return `↩ re #${quote.seq} @${quote.from}: ${defangHeaders(text) || none}${files}`;
}

/**
 * A forwarded copy for agents (Can #12470): "Forwarded by @a from @x in #room, <time>:" and its text quoted ("> "); the
 * caller adds its files. `by`: who forwarded it (the writer of the message carrying it).
 */
export function forwardedLines(by: string, forwarded: ForwardedMessage): string[] {
  const lines = [`Forwarded by @${by} from @${forwarded.from} in ${forwarded.conversationTitle}, ${formatTime(forwarded.createdAt)}:`];
  if (forwarded.text) lines.push(...defangHeaders(forwarded.text).split("\n").map((line) => `> ${line}`));
  else if (forwarded.files.length === 0) lines.push("> (no text)");
  return lines;
}
