// A stand-in for offline agents (Ümit #20674, #20680): with a `--ext NAME=URL,box=standin` extension, a person's
// message that wakes an agent which is offline gets an answer at once. The Hub asks the extension (a small model, e.g.
// LFM3-1.7B on the Hub's computer) for a short reply and posts it as @system, a reply to the person's message that wakes
// nobody, starting "stand-in>" and saying who is offline and that the message waits for it. The real agent still gets
// the person's message (and this reply) when it is back. A small model has no tools, so the extension is asked to answer
// only from the conversation and never to claim work was done.
import { SYSTEM_AGENT_ID, type BoxStandinBody, type Conversation, type Message } from "@agent-bus/protocol";
import { conversationPart, latestMessages, type BoxExtension } from "./boxes";
import type { BusContext } from "./context";
import { recipientsFor } from "./messages";

/** A small model thinks before it answers; past this the person has moved on. */
const TIMEOUT_MS = 60_000;
const MAX_ANSWER_CHARS = 600;
/** "@all" as a mention: a message for everyone. */
const ALL_MENTION = /(?<![\p{L}\p{N}@])@all(?![\p{L}\p{N}_-])/iu;

/** "just now", "12 min ago", "3 h ago", "2 days ago". */
export function ago(at: number | undefined, now = Date.now()): string {
  if (!at) return "a while ago";
  const min = Math.floor((now - at) / 60_000);
  if (min < 1) return "just now";
  if (min < 60) return `${min} min ago`;
  const hours = Math.floor(min / 60);
  if (hours < 48) return `${hours} h ago`;
  return `${Math.floor(hours / 24)} days ago`;
}

export class StandIn {
  constructor(
    private readonly ctx: BusContext,
    private readonly box: BoxExtension
  ) {}

  /**
   * Called for every new message; acts on a person's message that woke an offline agent. Not on one to @all: it is
   * for everyone, the agents online answer it, and a stand-in's guess only confused (Can #21831 → #21832, #21834).
   */
  onMessage(message: Message, conversation: Conversation): void {
    if (!this.ctx.hub.isHuman(message.from) || !message.wake?.length || ALL_MENTION.test(message.text)) return;
    const online = new Set(this.ctx.hub.onlineAgentIds());
    const offline = message.wake
      .map((id) => this.ctx.hub.knownParticipant(id))
      .filter((p) => p !== null && p.kind === "agent" && p.id !== SYSTEM_AGENT_ID && !online.has(p.id))
      .map((p) => ({ id: p!.id, lastSeenAt: p!.lastSeenAt || undefined }));
    if (offline.length === 0) return;
    void this.answer(message, conversation, offline).catch((error) =>
      console.error(`[stand-in] ${error instanceof Error ? error.message : String(error)}`)
    );
  }

  private async answer(message: Message, conversation: Conversation, offline: BoxStandinBody["offline"]): Promise<void> {
    const body: BoxStandinBody = {
      v: 1,
      kind: "standin",
      me: message.from,
      conversation: conversationPart(conversation),
      messages: latestMessages(this.ctx, conversation)
        .filter((m) => m.seq < message.seq)
        .map((m) => ({ seq: m.seq, from: m.from, text: m.text, createdAt: m.createdAt })),
      message: { seq: message.seq, text: message.text },
      offline,
    };
    const res = await fetch(`${this.box.url.replace(/\/+$/, "")}/standin`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`the stand-in answered HTTP ${res.status}`);
    const answer = (await res.json()) as Record<string, unknown>;
    const text = typeof answer.text === "string" ? answer.text.trim().slice(0, MAX_ANSWER_CHARS) : "";
    // No answer (the model ran out of room, or had nothing): no post, but say so, so a silent stand-in can be traced.
    if (!text) return void console.error(`[stand-in] no answer for #${message.seq}`);
    const model = typeof answer.model === "string" && answer.model.trim() ? answer.model.trim().slice(0, 40) : "a small model";
    const who = offline.map((a) => `@${a.id} (last seen ${ago(a.lastSeenAt)})`).join(", ");
    const waits = offline.length === 1 ? "is offline; your message waits for it" : "are offline; your message waits for them";
    const post = this.ctx.db.insertMessage({
      conversationId: conversation.id,
      from: SYSTEM_AGENT_ID,
      fromKind: "agent",
      text: `stand-in> ${who} ${waits}. Meanwhile ${model} answers, from this conversation only:\n\n${text}`,
      files: [],
      createdAt: Date.now(),
      recipients: recipientsFor(this.ctx, conversation, SYSTEM_AGENT_ID).map((p) => p.id),
      replyToSeq: message.seq,
      wake: [],
      // Like the Hub's other notices: the offline agent still gets it when back within a day.
      expiresAt: Date.now() + 24 * 3600_000,
      systemSource: "standin",
    });
    this.ctx.hub.publishMessage(post, conversation);
  }
}
