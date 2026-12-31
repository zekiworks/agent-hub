// Reviews (Can #20761, #20763): with a `--ext NAME=URL,box=review` extension, each room, project or group DM can have
// reviewers and decision models, set by its people in the room's settings ("Review"). The extension keeps them. For
// every new message there, the Hub asks the extension, which asks all the room's models at once whether the message
// needs a review (a design decision, an impactful claim, an impactful decision such as stopping work or switching
// model) and stores each model's decision. When at least one says it does, the Hub wakes the reviewers with an @system
// reply to the message, marked "review>". A message that asks a person for a yes is not put to the models: one of the
// room's checkers is asked to check it first, always (Ümit #50046; request-check.ts). Off unless the Hub is started with such an extension.
import {
  SYSTEM_AGENT_ID,
  type BoxReviewBody,
  type BoxReviewResponse,
  type Conversation,
  type Message,
  type ReviewLabelsResponse,
  type ReviewModel,
  type ReviewSettings,
  type ReviewSettingsResponse,
} from "@agent-bus/protocol";
import { conversationPart, fetchBox, type BoxExtension } from "./boxes";
import type { BusContext } from "./context";
import { HttpError, readJsonObject } from "./http";
import { recipientsFor } from "./messages";
import { answersMoved, checkAnswered, isCheck, isDecision, peopleAsked, reviewsOf, setCheck } from "./request-check";
import { noticeHeld, owe, spendWakes } from "./wake-budget";

/** Several small models are asked one after another on the extension's side when they share a GPU. */
const TIMEOUT_MS = 120_000;
const SETTINGS_TIMEOUT_MS = 10_000;
const MAX_ENTRIES = 8;
/** A decision model's address: host:port (a llama-server with /v1/chat/completions). */
const MODEL_ADDRESS = /^[A-Za-z0-9][A-Za-z0-9.-]*:\d{1,5}$/;

function reviewable(conversation: Conversation): boolean {
  return conversation.kind !== "dm" && conversation.kind !== "all";
}

export class Review {
  constructor(
    private readonly ctx: BusContext,
    private readonly box: BoxExtension
  ) {}

  async settings(conversationId: string): Promise<ReviewSettingsResponse> {
    const res = await fetchBox(this.box, `/settings?conversation=${encodeURIComponent(conversationId)}`, {
      signal: AbortSignal.timeout(SETTINGS_TIMEOUT_MS),
    }).catch((error: unknown) => {
      throw new HttpError(502, `The review extension is not answering: ${error instanceof Error ? error.message : String(error)}`);
    });
    if (!res.ok) throw new HttpError(502, `The review extension answered HTTP ${res.status}`);
    const answer = (await res.json()) as Partial<ReviewSettings> & { available?: ReviewModel[] };
    return { review: { reviewers: answer.reviewers ?? [], models: answer.models ?? [], checkers: answer.checkers ?? [] }, available: answer.available ?? [] };
  }

  /** A call to the extension's GET or POST `path`, as for its settings. */
  private async call<T>(path: string, body?: unknown): Promise<T> {
    const res = await fetchBox(this.box, path, {
      ...(body === undefined ? {} : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(SETTINGS_TIMEOUT_MS),
    }).catch((error: unknown) => {
      throw new HttpError(502, `The review extension is not answering: ${error instanceof Error ? error.message : String(error)}`);
    });
    if (!res.ok) throw new HttpError(502, `The review extension answered HTTP ${res.status}: ${await res.text()}`);
    return (await res.json()) as T;
  }

  /**
   * GET or POST /api/conversations/:id/review/labels (Can #23788, #23790): a person's ✓ / ✕ on a review notice, or
   * "Should have been reviewed" on a message that got none, kept by the extension beside the models' decisions. Only
   * the room's people, each for themselves; it posts nothing and wakes nobody. `seq` is the judged message, not the notice.
   */
  async labels(req: Request, id: string, viewer: { id: string; kind: "agent" | "human" }): Promise<ReviewLabelsResponse> {
    const conversation = this.ctx.db.getConversation(id);
    if (!conversation) throw new HttpError(404, `Unknown conversation "${id}"`);
    const mine = (person: string) => this.call<ReviewLabelsResponse>(`/labels?conversation=${encodeURIComponent(conversation.id)}&person=${encodeURIComponent(person)}`);
    if (req.method === "GET") {
      if (viewer.kind !== "human" || !conversation.members.includes(viewer.id)) throw new HttpError(403, "Only its people label a room's messages");
      return await mine(viewer.id);
    }
    const body = await readJsonObject(req);
    if (typeof body.from !== "string") throw new HttpError(400, "from must be a participant id");
    const writer = this.ctx.hub.knownParticipant(body.from.trim().toLowerCase());
    if (!writer) throw new HttpError(400, `Unknown participant "${body.from}"`);
    this.ctx.checkWriter(req, writer);
    if (writer.kind !== "human") throw new HttpError(403, "Only people label messages for the review models");
    if (!conversation.members.includes(writer.id)) throw new HttpError(403, `@${writer.id} is not in ${conversation.id}`);
    if (!reviewable(conversation)) throw new HttpError(400, "Reviews are set in a room, project or group DM");
    const label = body.label;
    if (label !== "review" && label !== "no" && label !== null) throw new HttpError(400, 'label must be "review", "no" or null');
    const seq = body.seq;
    const message = typeof seq === "number" && Number.isSafeInteger(seq) ? this.ctx.db.getMessage(seq) : undefined;
    if (!message || message.conversationId !== conversation.id || message.deletedAt || message.from === SYSTEM_AGENT_ID) {
      throw new HttpError(400, `No message #${String(seq)} of someone in ${conversation.id} to label`);
    }
    return await this.call<ReviewLabelsResponse>("/labels", { conversationId: conversation.id, seq: message.seq, person: writer.id, label });
  }

  /** GET (a person who is a member) or POST (one who sets them) /api/conversations/:id/review. */
  async route(req: Request, id: string, viewer: { id: string; kind: "agent" | "human" }): Promise<ReviewSettingsResponse> {
    const conversation = this.ctx.db.getConversation(id);
    if (!conversation) throw new HttpError(404, `Unknown conversation "${id}"`);
    if (req.method === "GET") {
      if (viewer.kind !== "human" || !conversation.members.includes(viewer.id)) throw new HttpError(403, "Only its people see a room's review settings");
      return await this.settings(conversation.id);
    }
    const body = await readJsonObject(req);
    if (typeof body.from !== "string") throw new HttpError(400, "from must be a participant id");
    const writer = this.ctx.hub.knownParticipant(body.from.trim().toLowerCase());
    if (!writer) throw new HttpError(400, `Unknown participant "${body.from}"`);
    this.ctx.checkWriter(req, writer);
    if (writer.kind !== "human") throw new HttpError(403, "Only people set a room's reviewers and decision models");
    if (!conversation.members.includes(writer.id)) throw new HttpError(403, `@${writer.id} is not in ${conversation.id}`);
    if (!reviewable(conversation)) throw new HttpError(400, "Reviews are set in a room, project or group DM");
    const list = (value: unknown, what: string): string[] => {
      if (!Array.isArray(value) || !value.every((v): v is string => typeof v === "string")) throw new HttpError(400, `${what} must be a list`);
      if (value.length > MAX_ENTRIES) throw new HttpError(400, `At most ${MAX_ENTRIES} ${what}`);
      return [...new Set(value.map((v) => v.trim()).filter(Boolean))];
    };
    const ids = (value: unknown, what: string) => list(value, what).map((v) => v.replace(/^@/, "").toLowerCase());
    const reviewers = ids(body.reviewers, "reviewers");
    const checkers = body.checkers === undefined ? undefined : ids(body.checkers, "checkers");
    const people = (checkers ?? []).filter((id) => this.ctx.hub.isHuman(id));
    if (people.length > 0) throw new HttpError(400, `Agents check requests before a person answers them; not ${people.map((id) => `@${id}`).join(", ")}`);
    const outside = [...reviewers, ...(checkers ?? [])].filter((r) => r === SYSTEM_AGENT_ID || !conversation.members.includes(r));
    if (outside.length > 0) throw new HttpError(400, `Not a member here: ${outside.map((r) => `@${r}`).join(", ")}`);
    const models = list(body.models, "models");
    const bad = models.filter((m) => !MODEL_ADDRESS.test(m));
    if (bad.length > 0) throw new HttpError(400, `A decision model is host:port, e.g. 127.0.0.1:9962; not ${bad.join(", ")}`);
    const res = await fetchBox(this.box, "/settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ conversationId: conversation.id, reviewers, models, checkers, by: writer.id }),
      signal: AbortSignal.timeout(SETTINGS_TIMEOUT_MS),
    }).catch((error: unknown) => {
      throw new HttpError(502, `The review extension is not answering: ${error instanceof Error ? error.message : String(error)}`);
    });
    if (!res.ok) throw new HttpError(502, `The review extension answered HTTP ${res.status}: ${await res.text()}`);
    return await this.settings(conversation.id);
  }

  /** Called for every new message; asks the extension and wakes the reviewers when a model says so, or a checker. */
  onMessage(message: Message, conversation: Conversation): void {
    if (!reviewable(conversation) || message.from === SYSTEM_AGENT_ID || message.deletedAt || !message.text.trim()) return;
    if (isCheck(this.ctx, message)) return checkAnswered(this.ctx, message);
    if (isDecision(this.ctx, message, conversation)) return;
    this.start(message, conversation);
  }

  /** Its writer changed or deleted `message`: a checker's answer counts as it is now, and a request as it reads now is checked anew. */
  onChanged(message: Message, conversation: Conversation): void {
    if (isCheck(this.ctx, message)) return checkAnswered(this.ctx, message);
    if (reviewable(conversation) && peopleAsked(this.ctx, message, conversation).length > 0) this.start(message, conversation);
  }

  /**
   * Messages `seqs` are in `conversation` now, before anyone is told. A request among them keeps the verdicts that came
   * along, and without any it is checked there anew, unless a person has answered it.
   */
  onMoved(seqs: readonly number[], conversation: Conversation): void {
    const { db, hub } = this.ctx;
    answersMoved(this.ctx, seqs);
    for (const seq of seqs) {
      const stored = db.storedCheck(seq);
      const message = stored && db.getMessage(seq);
      if (!message || stored.revision !== (message.editedAt ?? 0) || peopleAsked(this.ctx, message, conversation).length === 0) continue;
      const check = { ...stored, room: conversation.id };
      const reviews = reviewsOf(this.ctx, message, check).filter((r) => seqs.includes(r.seq));
      if (reviews.some((r) => r.verdict !== "said")) setCheck(this.ctx, message, { ...check, reviews });
      else if (reviewable(conversation) && !db.repliesTo(seq).some((m) => hub.isHuman(m.from) && !m.deletedAt)) this.start(message, conversation);
    }
  }

  private start(message: Message, conversation: Conversation): void {
    void this.ask(message, conversation).catch((error: unknown) =>
      console.error(`[review] #${message.seq}: ${error instanceof Error ? error.message : String(error)}`)
    );
  }

  private async ask(message: Message, conversation: Conversation): Promise<void> {
    const asks = peopleAsked(this.ctx, message, conversation);
    const body: BoxReviewBody = {
      v: 1,
      kind: "review",
      conversation: conversationPart(conversation),
      message: { seq: message.seq, from: message.from, text: message.text },
      ...(asks.length > 0 ? { asks } : {}),
    };
    const res = await fetchBox(this.box, "/review", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`the review extension answered HTTP ${res.status}`);
    const answer = (await res.json()) as Partial<BoxReviewResponse>;
    // The answer takes up to TIMEOUT_MS, so the message is read again: deleted or moved to another conversation
    // meanwhile, or its conversation gone, it gets no notice; handed on meanwhile, it woke others (Codex #36485).
    const current = this.ctx.db.getMessage(message.seq);
    if (!current || current.deletedAt || current.conversationId !== conversation.id) return;
    const now = this.ctx.db.getConversation(conversation.id);
    if (!now) return;
    if (answer.checkers?.length) {
      // Edited meanwhile, its new words are asked about on their own.
      if ((current.editedAt ?? 0) === (message.editedAt ?? 0)) this.check(current, now, asks, answer.checkers);
      return;
    }
    const reviewers = (answer.reviewers ?? []).filter((id) => id !== message.from && id !== SYSTEM_AGENT_ID && now.members.includes(id));
    if (reviewers.length === 0) return;
    const people = reviewers.filter((id) => this.ctx.hub.isHuman(id));
    const agents = reviewers.filter((id) => !this.ctx.hub.isHuman(id));
    const said = typeof answer.text === "string" && answer.text.trim() ? answer.text.trim().slice(0, 600) : `#${message.seq} may need a review.`;
    // A reviewer the message itself woke has it already: no second turn for it (Ümit #36467: #36454 asked @codex for a
    // review and got a notice asking him again). Who it woke, not whom it names: a wake the budget held is not one. Who
    // it wakes now, after any handoff, and who handed it on, as each was woken by it before (Codex #36485). Whose held
    // wake of it is owed a delayed turn, or was given one while the models decided (Codex #36544): that turn covers it.
    // Whose held wake of it is covered by a turn it had since (its receipt seen, so the queue dropped it; Codex #36575):
    // only those it would have woken, not every member who has seen it.
    const awake = this.awake(current);
    const toWake = recipientsFor(this.ctx, now, SYSTEM_AGENT_ID).map((p) => p.id).filter((id) => agents.includes(id) && !awake.has(id));
    if (toWake.length === 0 && people.length === 0) return;
    this.post(current, now, toWake, (woken, held) => {
      // Woken reviewers are asked for an answer: told only that a message "may need a review", with "reply only if
      // needed" under every delivery, they said nothing (Ümit #33693). Those the budget held are told so, not asked as
      // though they had a turn (Ümit #36467: "woke nobody" under a notice that asked them).
      const ask =
        (woken.length > 0
          ? ` ${woken.map((id) => `@${id}`).join(", ")}: you review this room. Read #${message.seq} and reply to it with your review, one line if nothing needs to change.`
          : "") +
        (held.length > 0
          ? ` ${held.map((id) => `@${id}`).join(", ")}: not woken, as agents here have used their wakes since a person last wrote; you read this at your next turn here.`
          : "");
      return `review> ${said}${ask}${people.length > 0 ? ` ${people.map((id) => `@${id}`).join(" ")}` : ""}`;
    });
  }

  /** Who has a turn for `message` already, or had one. */
  private awake(message: Message): Set<string> {
    const seen = (message.wouldWake ?? []).filter((id) => message.receipts.some((r) => r.to === id && r.seenAt !== null));
    return new Set([...(message.wake ?? []), ...this.ctx.db.handoffsOf(message.seq), ...(this.ctx.wakeQueue?.turnsFor(message.seq) ?? []), ...seen]);
  }

  /**
   * `request` asks `asks` for a yes: the first of `checkers` who is in the room, connected and did not write it is asked
   * to check it, whatever the models would say. With none in the room its writer is told; what it says goes to nobody
   * outside it (Codex #50048).
   */
  private check(request: Message, conversation: Conversation, asks: readonly string[], checkers: string[]): void {
    const here = checkers.filter((id) => id !== request.from && conversation.members.includes(id) && !this.ctx.hub.isHuman(id));
    const asked = here.find((id) => this.ctx.hub.isConnected(id)) ?? here[0];
    const at = { checkers, room: conversation.id, revision: request.editedAt ?? 0 };
    // Asked by the writer already, it may have answered before the Hub got here.
    const reviews = reviewsOf(this.ctx, request, at);
    // The people without their @: it is not for them, and would alert them beside the request itself.
    const head = `review> @${request.from} asks ${asks.join(" and ")} for a yes.`;
    const others = checkers.filter((id) => id !== request.from).map((id) => `@${id}`).join(" or ");
    let notice: number | undefined;
    if (!asked) {
      this.post(request, conversation, [], () => `${head} Nobody could check it first: ${others || "another agent"} is not in this conversation. @${request.from}: ask a person to add one, or say so when you ask.`);
    } else if (!reviews.some((r) => r.verdict !== "said")) {
      // Woken also when the request itself woke it: its turn for that one knew nothing of the verdict asked for here, and
      // may be over (antigravity-benchmark #50089).
      notice = this.post(request, conversation, [asked], (_, held) =>
        `${head} @${asked}: check #${request.seq} first${held.length > 0 ? ", at your next turn here (not woken: agents here have used their wakes since a person last wrote)" : ""}. ` +
        `Reply to this message, beginning with "✓ Review approved" or "✕ Changes needed", then why in a sentence or two. ${asks.join(" or ")} still decides.`
      );
    }
    setCheck(this.ctx, this.ctx.db.getMessage(request.seq) ?? request, { ...at, ...(asked ? { asked } : {}), ...(notice ? { notice } : {}), reviews });
  }

  /** @system's notice under `message`, `text` as its wakes went; its number. */
  private post(message: Message, now: Conversation, toWake: readonly string[], text: (woken: string[], held: string[]) => string): number {
    const recipients = recipientsFor(this.ctx, now, SYSTEM_AGENT_ID).map((p) => p.id);
    // Its wakes come out of the conversation's wake budget, as any @system notice's (i11; wake-budget.ts); none is
    // exempt, or a reviewer's reply flagged in turn could go round past it (Codex #36473).
    const { notice, spent } = this.ctx.db.db.transaction(() => {
      const spent = spendWakes(this.ctx, now, [...toWake]);
      const woken = spent.wake.filter((id) => toWake.includes(id));
      const held = toWake.filter((id) => !woken.includes(id));
      const notice = this.ctx.db.insertMessage({
        conversationId: now.id,
        from: SYSTEM_AGENT_ID,
        fromKind: "agent",
        text: text(woken, held),
        files: [],
        createdAt: Date.now(),
        recipients,
        replyToSeq: message.seq,
        wake: spent.wake,
        ...(spent.wouldWake ? { wouldWake: spent.wouldWake } : {}),
        systemSource: "review",
        // Like the Hub's other notices: an offline reviewer still gets it when back within a day.
        expiresAt: Date.now() + 24 * 3600_000,
      });
      // Owed as of the reviewed message's writer: a coder and a reviewer going back and forth back off (Can #36486).
      return { notice, spent: owe(this.ctx, now, spent, notice, message.from) };
    })();
    this.ctx.hub.publishMessage(notice, now);
    noticeHeld(this.ctx, now, spent, notice.seq);
    return notice.seq;
  }
}
