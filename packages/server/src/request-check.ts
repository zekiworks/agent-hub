// A request for a person's yes is checked by another agent first (Ümit #50046). The review extension says who may check
// in a room (review.ts asks it, and asks the agent); what came of it stands on the request itself, as its annotation
// `check`: "@codex is checking this request", then "Review approved by @codex". It is worked out anew from the replies
// whenever one comes, changes, moves or goes, and holds for the request's room and wording only (db.ts, toMessage). It is
// a review, never the person's approval (Codex #50048).
import { asksForYes, isCheckNotice, isPlainDecision, mentions, REQUEST_CHECK, requestCheck, SYSTEM_AGENT_ID, verdictOf, type Conversation, type Message, type RequestCheck, type RequestReview } from "@agent-bus/protocol";
import type { BusContext } from "./context";

/** The people of `conversation` whose yes agent message `message` asks for: a filed approval's, else by its words, as the website reads it. */
export function peopleAsked(ctx: BusContext, message: Message, conversation: Conversation): string[] {
  if (message.fromKind !== "agent" || message.from === SYSTEM_AGENT_ID || message.deletedAt || message.forwarded) return [];
  const people = conversation.members.filter((id) => ctx.hub.isHuman(id));
  if (message.task) return message.task.type === "approval" ? message.task.assignees.map((a) => a.id).filter((id) => people.includes(id)) : [];
  return people.filter((id) => (mentions(message.text, id) || message.quote?.from === id) && asksForYes(message.text, id));
}

/** The message `message` answers, or, answering the notice that asked for a check, the request that is about. */
function requestOf(ctx: BusContext, message: Message): Message | undefined {
  const quoted = message.quote ? ctx.db.getMessage(message.quote.seq) : null;
  const request = quoted?.from === SYSTEM_AGENT_ID && isCheckNotice(quoted.text) ? quoted.quote && ctx.db.getMessage(quoted.quote.seq) : quoted;
  return request ?? undefined;
}

/** `message` is a checker's answer to a request, as it reads now or as it read before: not checked in turn, whatever it says. */
export function isCheck(ctx: BusContext, message: Message): boolean {
  const request = requestOf(ctx, message);
  return !!request && request.from !== message.from && !!ctx.db.storedCheck(request.seq)?.checkers.includes(message.from);
}

/** `message` is a person's plain yes or no to a request of an agent: nothing a reviewer would add to (Codex #50090). */
export function isDecision(ctx: BusContext, message: Message, conversation: Conversation): boolean {
  if (message.fromKind !== "human" || !isPlainDecision(message.text)) return false;
  const request = requestOf(ctx, message);
  return !!request && (!!ctx.db.storedCheck(request.seq) || peopleAsked(ctx, request, conversation).length > 0);
}

/** Puts `check` on `request` for everyone who sees it. */
export function setCheck(ctx: BusContext, request: Message, check: RequestCheck): void {
  const latest = check.reviews[0];
  const state = latest?.verdict ?? (check.asked ? "asked" : "nobody");
  const label = latest ? (latest.verdict === "approved" ? `Review approved by @${latest.by}` : latest.verdict === "changes" ? `Changes needed, says @${latest.by}` : `Answered by @${latest.by}`) : check.asked ? `@${check.asked} is checking` : "Not reviewed";
  const annotation = { label, state, allowed: {}, data: check };
  if (Bun.deepEquals(request.ext?.[REQUEST_CHECK], annotation)) return;
  const changed = ctx.db.setExtension(request.seq, REQUEST_CHECK, annotation);
  const conversation = changed && ctx.db.getConversation(changed.conversationId);
  if (conversation) ctx.hub.messageChanged(changed, conversation);
}

/**
 * The checkers' answers to `request` as it reads now, in its room: one each, the latest with a verdict, else the latest.
 * Once it was edited only an answer to the notice of these words counts: whoever answers the request itself, or an
 * earlier notice, may have read the old ones (Codex #50088).
 */
export function reviewsOf(ctx: BusContext, request: Message, check: Pick<RequestCheck, "checkers" | "notice">): RequestReview[] {
  const answers = [...(request.editedAt ? [] : ctx.db.repliesTo(request.seq)), ...(check.notice ? ctx.db.repliesTo(check.notice) : [])]
    .filter((m) => m.from !== request.from && check.checkers.includes(m.from) && !m.deletedAt && m.conversationId === request.conversationId)
    .sort((a, b) => b.seq - a.seq);
  const said = new Map<string, RequestReview>();
  for (const m of answers) {
    const review: RequestReview = { by: m.from, seq: m.seq, ...verdictOf(m.text) };
    const later = said.get(m.from);
    if (!later || (later.verdict === "said" && review.verdict !== "said")) said.set(m.from, review);
  }
  return [...said.values()].sort((a, b) => b.seq - a.seq);
}

/** The answers to `request` came, changed, moved or went: it says what its checkers say now. */
function again(ctx: BusContext, request: Message | null | undefined): void {
  const check = request && requestCheck(request);
  if (check) setCheck(ctx, request, { ...check, reviews: reviewsOf(ctx, request, check) });
}

/** `message` came, changed or went: the request it answers follows. */
export function checkAnswered(ctx: BusContext, message: Message): void {
  again(ctx, requestOf(ctx, message));
}

/** Messages `seqs` moved to another conversation: a request left behind loses what was said of it by those that went. */
export function answersMoved(ctx: BusContext, seqs: readonly number[]): void {
  for (const seq of ctx.db.requestsCheckedBy(seqs)) again(ctx, ctx.db.getMessage(seq));
}
