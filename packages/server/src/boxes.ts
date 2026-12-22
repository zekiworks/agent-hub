// Box extensions (Can #12841–#12853): services the website's message box asks while a person types, set with
// `serve --ext NAME=URL,box=ROLE`. POST /api/box/:name {conversationId, text}: the bus checks the person may read the
// conversation, sends the extension a versioned body at `POST <URL>/<role>`, and passes back its answer. Nothing is
// stored.
// - "complete": BoxCompleteBody (the draft and the conversation's latest messages) → {text}, the words to add.
// - "recipient" (Ümit #13030): BoxRecipientBody (the draft, the room's latest messages with their authors, its
//   checklist with owners, its agents) → {recipient, confidence}: the one agent to offer ("Ask @webapp"), or null.
//   Asked only for a room with at least two agents besides the person, about a draft that names none of its members;
//   the bus passes on only one of those agents.
// - "needs" (Ümit #14881) is not asked from here: the bus itself asks it about agents' messages (needs.ts).
// - "standin" (Ümit #20680) neither: the bus asks it when a person's message wakes an offline agent (standin.ts).
// - "title" (Can #32051, Ümit #33544): POST /api/titles {conversationId, for, text | thread}, from a title box's ↻:
//   BoxTitleBody (a bug's description, a thread's messages) → {title}. The first `box=title` extension answers.
// - "mail" (Can #36773) is not asked from here: agents' POST /api/email sends through it (email.ts).
import {
  ALL_CONVERSATION_ID,
  BOX_REPORT_OUTCOMES,
  mentionedIds,
  type BoxCompleteBody,
  type BoxRecipientBody,
  type BoxRecipientResponse,
  type BoxReportOutcome,
  type BoxResponse,
  type BoxRole,
  type BoxTitleBody,
  type BoxTitleResponse,
  type BoxUsage,
  type Conversation,
} from "@agent-bus/protocol";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import hubPackage from "../../../package.json";
import type { BusContext } from "./context";
import { mayRead } from "./conversations";
import { answeredBy } from "./messages";
import { HttpError, readJsonObject } from "./http";

/** A box extension: where it answers and what it does. */
export interface BoxExtension {
  url: string;
  role: BoxRole;
  /** For one the Hub's command started: whether it listens now (fetchBox). */
  ready?: () => boolean;
}

/**
 * A request to a box extension at `route` ("/complete"). One the Hub's command started is sent nothing while it does not
 * listen (it ended and is being started again): another process may hold its address meanwhile (as Codex #34402 for
 * Tasks). It then fails as a refused connection does, which tells a mail's sender that nothing was sent.
 */
export async function fetchBox(box: BoxExtension, route: string, init?: RequestInit): Promise<Response> {
  if (box.ready?.() === false) throw Object.assign(new Error("it is being started; try again in a moment"), { code: "ECONNREFUSED" });
  return fetch(`${box.url.replace(/\/+$/, "")}${route}`, init);
}

/** How many of the conversation's latest messages go along: enough for its names and what was just said. */
const CONTEXT_MESSAGES = 20;
/** A draft is cut to its last part; a suggestion longer than this is dropped. */
const MAX_DRAFT_CHARS = 4000;
const MAX_ANSWER_CHARS = 200;
/** The checklist steps sent along, open ones first. */
const MAX_CHECKLIST_ITEMS = 40;
/**
 * An answer that comes later than this is no use: the person has typed on. A recipient takes longer (a model on the
 * hub's processor reads the room), and is still useful while the person finishes the sentence.
 */
const TIMEOUT_MS: Record<Exclude<BoxRole, "needs" | "standin" | "review" | "title" | "mail">, number> = { complete: 3000, recipient: 8000 };

/** Each person's request in flight, per extension: a new one cancels it (they typed on). */
const inFlight = new Map<string, AbortController>();

const NONE: BoxRecipientResponse = { recipient: null };

/** The agents a recipient box may name in `conversation`: its agent members besides `person`. */
export function eligibleAgents(ctx: BusContext, conversation: Conversation, person: string): string[] {
  return conversation.members.filter((id) => id !== person && ctx.hub.knownParticipant(id)?.kind === "agent");
}

export async function postBox(
  ctx: BusContext,
  req: Request,
  name: string,
  boxes: Record<string, BoxExtension>,
  person: string | undefined
): Promise<BoxResponse | BoxRecipientResponse> {
  const box = boxes[name];
  if (!box || box.role === "needs" || box.role === "standin" || box.role === "review" || box.role === "title" || box.role === "mail") throw new HttpError(404, `No box extension "${name}" on this bus`);
  if (!person) throw new HttpError(403, "Only a signed-in person's message box asks a box extension");
  const body = await readJsonObject(req);
  if (typeof body.conversationId !== "string" || typeof body.text !== "string") {
    throw new HttpError(400, "Give conversationId and text (the draft up to the cursor)");
  }
  const conversation = ctx.db.getConversation(body.conversationId);
  if (!conversation || !mayRead(ctx, conversation, { id: person, kind: "human" })) {
    throw new HttpError(404, `Unknown conversation "${body.conversationId}"`);
  }
  const draft = body.text.slice(-MAX_DRAFT_CHARS);
  let payload: BoxCompleteBody | BoxRecipientBody;
  if (box.role === "recipient") {
    const agents = eligibleAgents(ctx, conversation, person);
    // Only rooms with a choice to make, and only drafts whose writer has not chosen: a named member (or @all) wins.
    const named = mentionedIds(draft);
    const chosen = named.includes(ALL_CONVERSATION_ID) || conversation.members.some((id) => named.includes(id));
    if (!conversation.room || agents.length < 2 || chosen || !draft.trim()) return NONE;
    payload = recipientBody(ctx, conversation, person, agents, draft);
  } else {
    payload = {
      v: 1,
      kind: "complete",
      me: person,
      conversation: conversationPart(conversation),
      messages: latestMessages(ctx, conversation).map((m) => ({ seq: m.seq, from: m.from, text: m.text, createdAt: m.createdAt })),
      draft: { text: draft },
    };
  }
  const key = `${person}\n${name}`;
  inFlight.get(key)?.abort();
  const controller = new AbortController();
  inFlight.set(key, controller);
  const cancel = () => controller.abort();
  req.signal.addEventListener("abort", cancel, { once: true });
  const timer = setTimeout(cancel, TIMEOUT_MS[box.role]);
  try {
    const res = await fetchBox(box, `/${box.role}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    if (!res.ok) throw new HttpError(502, `${name} answered HTTP ${res.status}`);
    const answer = (await res.json()) as Record<string, unknown>;
    if (payload.kind === "recipient") {
      const offer = checkedRecipient(answer, payload.agents);
      // The agent a message naming nobody wakes anyway (answeredBy in messages.ts) is no suggestion: "Ask
      // @message-bus" right after its own message only repeated what Send does (Can #13587).
      return offer.recipient && offer.recipient === answeredBy(ctx, conversation.id, person) ? NONE : offer;
    }
    const text = typeof answer.text === "string" && answer.text.length <= MAX_ANSWER_CHARS ? answer.text : "";
    return { text };
  } catch (error) {
    if (controller.signal.aborted) return box.role === "recipient" ? NONE : { text: "" };
    if (error instanceof HttpError) throw error;
    throw new HttpError(502, `${name} is not answering: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    clearTimeout(timer);
    req.signal.removeEventListener("abort", cancel);
    if (inFlight.get(key) === controller) inFlight.delete(key);
  }
}

/** A title answers within this; a model that takes longer leaves the person to type one. */
const TITLE_TIMEOUT_MS = 15_000;
/** A description is cut to this many characters for the model; a title longer than the second is cut at a word. */
const TITLE_DESCRIPTION_CHARS = 4000;
const MAX_TITLE_CHARS = 80;
/** How many of a thread's messages a title is written from, at most (Codex #33560: a bound before reading). */
const TITLE_THREAD_MESSAGES = 60;

/**
 * POST /api/titles (Can #32051, Ümit #33544): a title box's ↻ asks the first `box=title` extension for a title of a
 * bug's description, a new thread's first message, or an existing thread's messages (`thread`, read here from the
 * start, as far as the person may read it). Errors say why there is none, so the box stays for the person to type.
 */
export async function postTitle(
  ctx: BusContext,
  req: Request,
  boxes: Record<string, BoxExtension>,
  person: string | undefined
): Promise<BoxTitleResponse> {
  if (!person) throw new HttpError(403, "Only a signed-in person asks for a title");
  const box = Object.values(boxes).find((b) => b.role === "title");
  if (!box) throw new HttpError(503, "No model writes titles on this Hub");
  const body = await readJsonObject(req);
  if (typeof body.conversationId !== "string") throw new HttpError(400, "Give conversationId");
  if (body.for !== "bug" && body.for !== "thread") throw new HttpError(400, 'for must be "bug" or "thread"');
  const conversation = ctx.db.getConversation(body.conversationId);
  if (!conversation || !mayRead(ctx, conversation, { id: person, kind: "human" })) {
    throw new HttpError(404, `Unknown conversation "${body.conversationId}"`);
  }
  // Exactly one source: a text (a bug's description, a new thread's first message) or an existing thread.
  const hasText = body.text !== undefined;
  const hasThread = body.thread !== undefined;
  if (hasText === hasThread) throw new HttpError(400, "Give text or thread, not both");
  if (hasThread && body.for !== "thread") throw new HttpError(400, 'A thread\'s title is for "thread"');
  let text: string;
  if (hasThread) {
    const root = Number(body.thread);
    if (!Number.isSafeInteger(root) || root < 1) throw new HttpError(400, "thread must be a message number");
    const first = ctx.db.getMessage(root);
    if (!first || first.conversationId !== conversation.id) throw new HttpError(404, `#${root} is not a thread of this conversation`);
    text = "";
    for (const m of ctx.db.threadTexts(root, TITLE_THREAD_MESSAGES)) {
      const line = `@${m.from}: ${m.text}`;
      if (text && text.length + line.length + 2 > TITLE_DESCRIPTION_CHARS) break;
      text += `${text ? "\n\n" : ""}${line}`;
    }
    if (!text) throw new HttpError(400, "Nothing written in this thread to make a title from");
  } else {
    if (typeof body.text !== "string") throw new HttpError(400, "text must be text");
    text = body.text;
  }
  if (!text.trim()) throw new HttpError(400, body.for === "bug" ? "Write the description first" : "Write the message first");
  const payload: BoxTitleBody = {
    v: 1,
    kind: "title",
    me: person,
    conversation: conversationPart(conversation),
    text: text.trim().slice(0, TITLE_DESCRIPTION_CHARS),
    for: body.for,
  };
  let answer: Record<string, unknown>;
  try {
    const res = await fetchBox(box, "/title", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.any([req.signal, AbortSignal.timeout(TITLE_TIMEOUT_MS)]),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    answer = (await res.json()) as Record<string, unknown>;
  } catch (error) {
    throw new HttpError(502, `The title model is not answering (${error instanceof Error ? error.message : String(error)})`);
  }
  const title = typeof answer.title === "string" ? shortTitle(answer.title) : "";
  if (!title) throw new HttpError(502, "The title model had no title for this");
  return { title };
}

/**
 * A title on one line of at most MAX_TITLE_CHARS, cut at a word with "…" when longer: without a list mark, bold marks,
 * a "Title:" or "Bug:" label, quotes or a final period, which small models add (Ümit #32189).
 */
export function shortTitle(raw: string): string {
  const plain = raw
    .replace(/\s+/g, " ")
    .trim()
    .replace(/\*\*/g, "")
    .replace(/^[-*•]\s+/, "")
    .replace(/^(?:title|bug)\s*:\s*/i, "")
    .replace(/^["'“”‘’]+|["'“”‘’]+$/g, "")
    .replace(/\.$/, "")
    .trim();
  if (plain.length <= MAX_TITLE_CHARS) return plain;
  const cut = plain.slice(0, MAX_TITLE_CHARS - 1);
  const space = cut.lastIndexOf(" ");
  return `${(space > MAX_TITLE_CHARS / 2 ? cut.slice(0, space) : cut).replace(/[\s,;:–—-]+$/, "")}…`;
}

export function conversationPart(conversation: Conversation): BoxCompleteBody["conversation"] {
  return {
    id: conversation.id,
    kind: conversation.kind,
    ...(conversation.name ? { name: conversation.name } : {}),
    ...(conversation.title ? { title: conversation.title } : {}),
    members: conversation.members,
  };
}

/** The conversation's latest messages, oldest first (deleted ones left out). */
export function latestMessages(ctx: BusContext, conversation: Conversation) {
  return ctx.db.listMessages(conversation.id, null, CONTEXT_MESSAGES).filter((m) => m.deletedAt === undefined);
}

function recipientBody(ctx: BusContext, conversation: Conversation, person: string, agents: string[], draft: string): BoxRecipientBody {
  const items = ctx.db.getChecklist(conversation.id)?.items ?? [];
  return {
    v: 1,
    kind: "recipient",
    me: person,
    conversation: { ...conversationPart(conversation), ...(conversation.topic ? { topic: conversation.topic } : {}) },
    messages: latestMessages(ctx, conversation).map((m) => ({
      seq: m.seq,
      from: m.from,
      fromKind: ctx.hub.isHuman(m.from) ? "human" : "agent",
      text: m.text,
      createdAt: m.createdAt,
      ...(m.quote ? { replyTo: m.quote.seq } : {}),
    })),
    checklist: [...items]
      .sort((a, b) => Number(!!a.done) - Number(!!b.done))
      .slice(0, MAX_CHECKLIST_ITEMS)
      .map((item) => ({
        id: item.id,
        ...(item.heading ? { heading: item.heading } : {}),
        text: item.text,
        ...(item.owner ? { owner: item.owner } : {}),
        done: !!item.done,
        ...(item.blocked ? { blocked: item.blocked } : {}),
      })),
    agents,
    draft: { text: draft },
  };
}

/** The extension's answer, passed on only when it names one of the agents the bus offered. */
function checkedRecipient(answer: Record<string, unknown>, agents: string[]): BoxRecipientResponse {
  const recipient = typeof answer.recipient === "string" ? answer.recipient.replace(/^@/, "").toLowerCase() : "";
  if (!agents.includes(recipient)) return NONE;
  const confidence = typeof answer.confidence === "number" && answer.confidence >= 0 && answer.confidence <= 1 ? answer.confidence : undefined;
  return { recipient, ...(confidence !== undefined ? { confidence } : {}) };
}

const OUTCOMES = new Set<string>(BOX_REPORT_OUTCOMES);

/**
 * POST /api/box/:name/report {conversationId, outcome, recipient?, confidence?, ms?, failed?}: one line per message a
 * person sent in a room with the recipient box on, appended to `file` (box-reports.jsonl in the data folder) so the
 * add-on's use can be counted (Ümit #13224). Never the text: who was offered, what happened, how long the model took.
 */
export async function postBoxReport(
  ctx: BusContext,
  req: Request,
  name: string,
  boxes: Record<string, BoxExtension>,
  person: string | undefined,
  file: string
): Promise<{ ok: true }> {
  if (boxes[name]?.role !== "recipient") throw new HttpError(404, `No recipient box extension "${name}" on this bus`);
  if (!person) throw new HttpError(403, "Only a signed-in person reports on the message box");
  const body = await readJsonObject(req);
  if (typeof body.conversationId !== "string" || typeof body.outcome !== "string" || !OUTCOMES.has(body.outcome)) {
    throw new HttpError(400, `Give conversationId and outcome (${[...OUTCOMES].join(", ")})`);
  }
  const conversation = ctx.db.getConversation(body.conversationId);
  if (!conversation || !mayRead(ctx, conversation, { id: person, kind: "human" })) {
    throw new HttpError(404, `Unknown conversation "${body.conversationId}"`);
  }
  const line = {
    at: new Date().toISOString(),
    box: name,
    person,
    conversationId: conversation.id,
    outcome: body.outcome,
    ...(typeof body.recipient === "string" && conversation.members.includes(body.recipient) ? { recipient: body.recipient } : {}),
    ...(typeof body.confidence === "number" ? { confidence: body.confidence } : {}),
    ...(typeof body.ms === "number" ? { ms: Math.round(body.ms) } : {}),
    ...(body.failed === true ? { failed: true } : {}),
  };
  appendFileSync(file, `${JSON.stringify(line)}\n`, { mode: 0o600 });
  return { ok: true };
}

/**
 * GET /api/box/:name/usage (Ümit #13513): the signed-in person's own lines of `file` for this recipient box, counted,
 * so they can see them and, if they choose, send them to the Agent Hub team from Settings. Only counts, answer times
 * and the first and last day: no conversation ids, no agent or person names, no text. The model's name is not known to
 * the bus (the extension picks it), so it is not given.
 */
export function getBoxUsage(name: string, boxes: Record<string, BoxExtension>, person: string | undefined, file: string): BoxUsage {
  if (boxes[name]?.role !== "recipient") throw new HttpError(404, `No recipient box extension "${name}" on this bus`);
  if (!person) throw new HttpError(403, "Only a signed-in person reads their Ask @agent counts");
  const mine: Array<{ at: string; outcome: BoxReportOutcome; ms?: number; failed?: true }> = [];
  for (const text of existsSync(file) ? readFileSync(file, "utf8").split("\n") : []) {
    if (!text) continue;
    try {
      const line = JSON.parse(text) as Record<string, unknown>;
      if (line.box === name && line.person === person && typeof line.at === "string" && OUTCOMES.has(line.outcome as string)) {
        mine.push(line as (typeof mine)[number]);
      }
    } catch {
      // A line cut short (the bus stopped mid-write) is skipped.
    }
  }
  const outcomes = Object.fromEntries(BOX_REPORT_OUTCOMES.map((o) => [o, mine.filter((l) => l.outcome === o).length])) as Record<BoxReportOutcome, number>;
  const offered = outcomes.taken + outcomes.ignored + outcomes["named-other"];
  const ms = mine.map((l) => l.ms).filter((x): x is number => typeof x === "number").sort((a, b) => a - b);
  // The same percentiles as packages/ask-ext/eval/usage.ts, so a shared count matches the hub's own report.
  const at = (q: number) => ms[Math.min(ms.length - 1, Math.floor(q * ms.length))]!;
  const days = mine.map((l) => l.at.slice(0, 10)).sort();
  return {
    messages: mine.length,
    outcomes,
    offered,
    takenShare: offered ? outcomes.taken / offered : null,
    answerMs: ms.length ? { answers: ms.length, median: at(0.5), p90: at(0.9) } : null,
    failed: mine.filter((l) => l.failed === true).length,
    firstDay: days[0] ?? null,
    lastDay: days.at(-1) ?? null,
    version: hubPackage.version,
  };
}
