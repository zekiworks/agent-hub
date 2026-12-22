// Whose messages alert a person (Can #38941, #38948): the one rule for the Hub's push (packages/server/src/push.ts), the
// page's own notifications (ui/loading.ts) and its banners (ui/toast.ts). Each of them says whether the message needs the
// person, as before; this adds what they chose for its sender. Unread counts and the Inbox do not ask it.
import { mentionedIds, mentions } from "./address";
import { REMIND_SYSTEM_SOURCE, SYSTEM_AGENT_ID, SYSTEM_SOURCE_AGENT_IDS } from "./system";
import { taskOf, type Conversation, type Message, type NotifyFrom, type SenderLevel } from "./types";

/** Every level, the quietest first. */
export const SENDER_LEVELS: readonly SenderLevel[] = ["quiet", "mentions", "for-me", "following"];

/** Who people see as the sender of `id`'s messages: the Hub's hidden sources are @system. */
export function shownSender(id: string): string {
  return (SYSTEM_SOURCE_AGENT_IDS as readonly string[]).includes(id) ? SYSTEM_AGENT_ID : id;
}

/** The level set for sender `id`; "for-me" unless one is. */
export function senderLevel(notifyFrom: NotifyFrom | undefined, id: string): SenderLevel {
  // Compared, not returned as found: an agent may be named "constructor".
  const level = notifyFrom?.[shownSender(id)];
  return SENDER_LEVELS.find((l) => l === level) ?? "for-me";
}

/** `message` is a task (an approval, a bug) for `person`, not yet done, rejected or withdrawn. */
export function awaitsTask(message: Message, person: string): boolean {
  return !!taskOf(message)?.assignees.some((a) => a.id === person && (a.state === "open" || a.state === "accepted"));
}

/**
 * The people `message` is for: those it names, answers, or gives a task or its bug's news; none in a DM, which says so
 * itself. For the line under it, where
 * "woke nobody" read as if a person asked something was not told (Ümit #38984). Never by what they chose to be alerted
 * of: that is theirs alone, and nobody can promise a notification arrived (Codex #38988).
 */
export function addressedPeople(message: Message, conversation: Pick<Conversation, "kind" | "members">, isHuman: (id: string) => boolean): string[] {
  if (conversation.kind === "dm") return [];
  const named = [...mentionedIds(message.text), ...(taskOf(message)?.assignees.map((a) => a.id) ?? []), ...(message.quote ? [message.quote.from] : []), ...(message.notifies ?? [])];
  return [...new Set(named)].filter((id) => id !== message.from && isHuman(id) && (conversation.kind === "all" || conversation.members.includes(id)));
}

/** `message` is an approval that waits for `person`'s ✓ or ✕. */
export function awaitsApproval(message: Message, person: string): boolean {
  return taskOf(message)?.type === "approval" && awaitsTask(message, person);
}

/**
 * `message` is a reminder gone off that `person` set: @system's reply to the message that asked for it, ending in
 * "(asked by @person, …)". Its other `remind>` answers there carry an annotation (the confirmation, the list) or do not
 * name the asker ("I could not tell when").
 */
function ownReminder(message: Message, person: string): boolean {
  return message.systemSource === REMIND_SYSTEM_SOURCE && !message.ext?.remind && message.quote?.from === person && mentions(message.text, person);
}

/**
 * Whether `message` in `conversation` alerts `person`, by the level they gave its sender (`notifyFrom`). `needs`: it is
 * for them (a DM, a mention, a reply to them, a task, …), as the caller decides. `follows`: it is in a thread they follow,
 * which only the Hub knows (Hub.followersOf, MessagesResponse.following).
 * "quiet": only an approval that waits for them and a reminder they set themselves. "mentions": also when its own text
 * (not what it quotes) @mentions them, or it is a task for them; a DM or a reply without their name does not.
 * "following": also what they follow, unless they turned the conversation down. The caller keeps to its "none".
 */
export function mayAlert(
  message: Message,
  conversation: Pick<Conversation, "notify">,
  person: string,
  notifyFrom: NotifyFrom | undefined,
  { needs, follows }: { needs: boolean; follows: boolean }
): boolean {
  const level = senderLevel(notifyFrom, message.from);
  if (level === "following" && follows && !conversation.notify?.[person]) return true;
  // Whatever the level, and whether or not the caller found that it needs them.
  if (awaitsApproval(message, person) || ownReminder(message, person)) return true;
  if (!needs || level === "for-me" || level === "following") return needs;
  return level === "mentions" && (mentions(message.text, person) || !!taskOf(message)?.assignees.some((a) => a.id === person));
}
