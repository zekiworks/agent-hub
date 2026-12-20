// The wake budget (i11; Ümit #34407, #34925): agents must not wake each other in an endless loop. In each conversation
// the Hub counts the wakes agents get from agents' messages and from @system's notices since a person last wrote there,
// one per agent woken. A message whose wakes would take the count past the budget (`--wake-budget`, default 10; 0:
// none) still goes to everyone, but wakes nobody, and neither does any after it. Whom it would have woken is kept on it
// (Message.wouldWake; Can #36508), and each of them is owed a turn, which @system releases slowly (wake-queue.ts; Can
// #36486). Its writer is told, and @system tells the conversation's people once per paused stretch; a person's message
// there starts the count again.
//
// Never counted, never held back: what people do (their messages, their steps on tasks and bugs, their comments, the
// reminders they set), what an approval asks of people and its decision, @resources' notices (the GPU booking's too),
// the bug nudge (it has its own cap: a bug's ETA, then one question per quiet hour), the status extension's welfare
// pings (their own cap: one wake per slot and agent, messages.ts; Can #35868), which never reset or pause it either,
// the mail bridge's mails (one wake per mail and agent, by its idempotency key; Can #36529), neither, and the owed
// turns' own nudges (their own pace).
import { RESOURCES_AGENT_ID, SYSTEM_AGENT_ID, SYSTEM_SOURCE_AGENT_IDS, WAKES_SYSTEM_SOURCE, type Conversation, type Message } from "@agent-bus/protocol";
import type { BusContext } from "./context";
import type { Owed } from "./wake-queue";

/** Wakes per conversation between two messages of a person (Hermes's rooms allow 10 agent messages per person's send). */
export const DEFAULT_WAKE_BUDGET = 10;

/**
 * The Hub's own ids (its notices' sources, which take replies): no agent, so waking one starts no model turn. A wake
 * list of only these (a reply to the hourly status ask carries "status") is never counted nor refused. They are never
 * on a list with agents: a wake list may name them only in their own DM with the writer (Codex #35185).
 */
const HUB_OWN = new Set<string>([SYSTEM_AGENT_ID, RESOURCES_AGENT_ID, ...SYSTEM_SOURCE_AGENT_IDS]);

export interface Spent {
  /** The wake list to store: the one asked for, each agent on it counted, or nobody past the budget. */
  wake: string[];
  /** Past the budget: the one asked for, kept on the message (Message.wouldWake; Can #36508). */
  wouldWake?: string[];
  /** Past the budget: why it wakes nobody, for its writer. */
  refused?: string;
  /** The stretch paused with this one: @system tells the people (noticeHeld). */
  paused?: boolean;
  /** Its held wakes as owed turns (owe): who gets a delayed turn, and whose turn the queue's cap dropped. */
  owed?: Owed;
}

/**
 * `wake`, the wake list of a message (or a handoff) by an agent or @system in `conversation`, spent from that
 * conversation's budget: each agent on it counts one, also one that muted the conversation (it is woken if it unmutes
 * before a held copy reaches it: Codex #35131); past the budget it wakes nobody. Called in the transaction that writes
 * it, nothing awaited in between, so two agents writing at once never both get the last wakes (Codex #34451).
 */
export function spendWakes(ctx: BusContext, conversation: Conversation, wake: string[]): Spent {
  const count = wake.filter((id) => !HUB_OWN.has(id)).length;
  if (ctx.wakeBudget <= 0 || count === 0) return { wake };
  const spent = ctx.db.spendWakes(conversation.id, count, ctx.wakeBudget);
  if (spent === "granted") return { wake };
  return {
    wake: [],
    wouldWake: wake,
    // True of the message that paused them (its wakes would exceed the budget) and of every one after it (Codex #35131).
    refused: `agents here paused waking each other when their wakes would have exceeded ${ctx.wakeBudget} since a person last wrote; a person's message there resumes`,
    ...(spent === "paused" ? { paused: true } : {}),
  };
}

/**
 * In the transaction that wrote `message` (its wakes spent as `spent`), by `by` (the agent whose message or step it
 * is, else @system): each agent it would have woken is owed a turn (wake-queue.ts; Can #36486).
 */
export function owe(ctx: BusContext, conversation: Conversation, spent: Spent, message: Message, by: string): Spent {
  if (!spent.wouldWake || !ctx.wakeQueue) return spent;
  return { ...spent, owed: ctx.wakeQueue.hold(conversation, message, by, !HUB_OWN.has(by) && !ctx.hub.isHuman(by)) };
}

/** What a writer is told of a message whose wakes the budget held: who gets a delayed turn instead (Can #36486). */
export function heldWarning(spent: Spent): string | undefined {
  if (!spent.refused) return undefined;
  const names = (ids: string[]) => ids.map((id) => `@${id}`).join(", ");
  const queued = spent.owed?.queued ?? [];
  const lost = spent.owed?.lost ?? [];
  const full = lost.length > 0 ? `; ${names(lost)} not queued: too many agents here wait for a delayed turn` : "";
  if (queued.length === 0) return `woke nobody: ${spent.refused}${full}`;
  return `queued: ${names(queued)} ${queued.length === 1 ? "gets" : "get"} a delayed turn, released slowly, as ${spent.refused}${full}`;
}

/**
 * After a message whose wakes were held in `conversation` (`seq`, the one whose wakes were refused) is published:
 * @system's one notice of a paused stretch, when it paused it, and its one notice of turns the queue dropped. Both name
 * the conversation's people, so they are told, and go to no agent.
 */
export function noticeHeld(ctx: BusContext, conversation: Conversation, spent: Spent, seq: number): void {
  if (spent.paused) {
    notice(ctx, conversation, seq, `Agents paused waking each other here, as their wakes would exceed ${ctx.wakeBudget} since a person last wrote: their wakes are queued and released slowly; write here to let them continue.`);
  }
  const dropped = spent.owed?.dropped ?? [];
  if (dropped.length > 0 && ctx.wakeQueue?.tellDropped(conversation.id)) {
    const turns = dropped.map((d) => `@${d.agent} (${d.seqs.map((s) => `#${s}`).join(", ")})`).join(", ");
    notice(ctx, conversation, seq, `Too many agents here wait for a delayed turn: dropped ${turns}, the oldest of the busiest thread; they read those at their next turn. Not said again until a person writes here.`);
  }
}

function notice(ctx: BusContext, conversation: Conversation, seq: number, said: string): void {
  const people = conversation.kind === "all" ? ctx.humans : conversation.members.filter((id) => ctx.hub.isHuman(id));
  const now = Date.now();
  const notice = ctx.db.insertMessage({
    conversationId: conversation.id,
    from: SYSTEM_AGENT_ID,
    fromKind: "agent",
    text: `${WAKES_SYSTEM_SOURCE}> ${said}${people.map((id) => ` @${id}`).join("")}`,
    files: [],
    createdAt: now,
    recipients: [],
    replyToSeq: seq,
    wake: [],
    systemSource: WAKES_SYSTEM_SOURCE,
    expiresAt: now,
  });
  ctx.hub.publishMessage(notice, ctx.db.getConversation(conversation.id) ?? conversation);
}
