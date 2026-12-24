// Reading for agents (no turns for anyone): GET /api/inbox, /api/history and /api/search. Their results go into a
// model's context, hence the small default page.
import { ALL_CONVERSATION_ID, type Conversation, type Message, type ReadResponse } from "@agent-bus/protocol";
import type { BusContext } from "./context";
import { mayRead, type Reader } from "./conversations";
import { HttpError } from "./http";

const DEFAULT_READ = 20;
const MAX_READ = 100;

function intParam(url: URL, key: string, min: number): number | null {
  const raw = url.searchParams.get(key);
  if (raw === null || raw === "") return null;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min) throw new HttpError(400, `${key} must be an integer ≥ ${min}`);
  return value;
}

function readLimit(url: URL): number {
  return Math.min(intParam(url, "limit", 1) ?? DEFAULT_READ, MAX_READ);
}

type ReaderScope = Reader & { all: boolean };

/**
 * The reader (`param`, a known participant) and whether it reads everything it may (`scope=all`) or its own. It must
 * be the caller (checkWriter: a person signed in as themselves, an agent with its own token): naming someone else in
 * `param` read their conversations (found 17 Nov, while building search).
 */
function reader(ctx: BusContext, req: Request, url: URL, param: string): ReaderScope {
  const id = (url.searchParams.get(param) ?? "").trim().toLowerCase();
  const participant = ctx.hub.knownParticipant(id);
  if (!participant) {
    throw new HttpError(400, `Unknown participant "${id}" in ${param}. Known ids: ${ctx.hub.knownIds().join(", ")}`);
  }
  ctx.checkWriter(req, participant);
  const scope = url.searchParams.get("scope") ?? "mine";
  if (scope !== "mine" && scope !== "all") throw new HttpError(400, 'scope must be "mine" or "all"');
  const all = scope === "all";
  return { id: participant.id, kind: participant.kind, all, ...(all && participant.kind === "agent" ? ctx.reachOf(req, participant.id) : {}) };
}

function withConversations(ctx: BusContext, messages: Message[]): ReadResponse {
  const ids = [...new Set(messages.map((m) => m.conversationId))];
  return { messages, conversations: ids.map((id) => ctx.db.getConversation(id)).filter((c): c is Conversation => c !== null) };
}

/**
 * GET /api/sent?from=ME[&limit=20] (Can #34322): ME's own newest messages, wherever ME wrote them, newest first: the
 * Workspace's History. One in a conversation ME may no longer read (left a private room) is left out.
 */
export function getSent(ctx: BusContext, req: Request, url: URL): ReadResponse {
  const me = reader(ctx, req, url, "from");
  const limit = readLimit(url);
  // At least 50 a page, so a small limit past many unreadable messages takes few queries.
  const batch = Math.max(limit, 50);
  const readable = new Map<string, boolean>();
  const messages: Message[] = [];
  // Page by `limit` past messages ME may no longer read, so many in a room ME left don't hide older ones.
  for (let before = Number.MAX_SAFE_INTEGER; messages.length < limit; ) {
    const page = ctx.db.sentBy(me.id, batch, before);
    for (const m of page) {
      let ok = readable.get(m.conversationId);
      if (ok === undefined) {
        const conversation = ctx.db.getConversation(m.conversationId);
        ok = !!conversation && mayRead(ctx, conversation, me);
        readable.set(m.conversationId, ok);
      }
      if (ok && messages.length < limit) messages.push(m);
    }
    if (page.length < batch) break;
    before = page[page.length - 1]!.seq;
  }
  return withConversations(ctx, messages);
}

/** Messages sent to `for`; newest normally, or the oldest unseen page for a turn-boundary prompt hook. */
export function getInbox(ctx: BusContext, req: Request, url: URL): ReadResponse {
  const { id } = reader(ctx, req, url, "for");
  const unseenOnly = url.searchParams.get("unseen") === "1";
  return withConversations(ctx, ctx.db.inboxFor(id, intParam(url, "sinceSeq", 0) ?? 0, readLimit(url), unseenOnly));
}

/**
 * The newest `limit` messages (before `beforeSeq`) of the conversation `to` names for `from` ("@x" its DM with x,
 * "@{a,b}" its group DM with them, "@@name" a project, "@all"), or of `conversationId`.
 */
export function getHistory(ctx: BusContext, req: Request, url: URL): ReadResponse {
  const { db } = ctx;
  const me = reader(ctx, req, url, "from");
  const to = url.searchParams.get("to");
  const conversationId = url.searchParams.get("conversationId");
  let conversation: Conversation | null;
  if (conversationId) {
    conversation = db.getConversation(conversationId);
    if (!conversation) throw new HttpError(404, `Unknown conversation "${conversationId}"`);
  } else if (to) {
    const parsed = ctx.knownAddress(to);
    if (parsed.kind === "all") {
      conversation = db.getConversation(ALL_CONVERSATION_ID);
    } else if (parsed.kind === "project") {
      conversation = db.projectByName(parsed.name);
      if (!conversation) throw new HttpError(404, `No project "${parsed.name}"`);
    } else {
      const ids = Array.from(new Set([me.id, ...parsed.ids]));
      const parent = parsed.project ? db.projectByName(parsed.project) : undefined;
      if (parsed.project && !parent) throw new HttpError(404, `No project "@@${parsed.project}"`);
      conversation = parent ? db.findByMembers("group", ids, parent.id) : db.findByMembers(ids.length === 2 ? "dm" : "group", ids);
      if (!conversation) throw new HttpError(404, `No conversation of @${me.id} with ${to} yet`);
    }
  } else {
    throw new HttpError(400, "Give to (an address) or conversationId");
  }
  if (!conversation) throw new Error("The all conversation is missing");
  if (!mayRead(ctx, conversation, me)) {
    throw new HttpError(403, `@${me.id} is not in conversation ${conversation.id}${me.all ? "" : "; read it with scope=all"}`);
  }
  return withConversations(ctx, db.listMessages(conversation.id, intParam(url, "beforeSeq", 1), readLimit(url)));
}

/**
 * Messages that match `q` (and are from `sender`), the best `limit` (protocol's search.ts: words with typos forgiven,
 * or `match=words` for whole words only; Can #20088, #20094), in the reader's conversations or all it may read; with
 * `conversationId`, in that one only (the website's "This conversation", Can #11398).
 */
export function getSearch(ctx: BusContext, req: Request, url: URL): ReadResponse {
  const me = reader(ctx, req, url, "from");
  const sender = url.searchParams.get("sender")?.trim().replace(/^@/, "").toLowerCase() || null;
  const q = url.searchParams.get("q") ?? "";
  if (!q.trim() && !sender) throw new HttpError(400, "Give q (text to find) and/or sender");
  const match = url.searchParams.get("match") ?? "fuzzy";
  if (match !== "fuzzy" && match !== "words") throw new HttpError(400, 'match is "fuzzy" or "words"');
  const only = url.searchParams.get("conversationId");
  let ids: string[];
  if (only) {
    const conversation = ctx.db.getConversation(only);
    if (!conversation || !mayRead(ctx, conversation, me)) throw new HttpError(404, `Unknown conversation "${only}"`);
    ids = [conversation.id];
  } else {
    ids = me.all
      ? ctx.db
          .listConversations()
          .filter((c) => mayRead(ctx, c, me))
          .map((c) => c.id)
      : ctx.db.conversationIdsOf(me.id);
  }
  const { messages, total } = ctx.db.searchMessages(q.trim(), sender, ids, readLimit(url), match);
  return { ...withConversations(ctx, messages), total };
}
