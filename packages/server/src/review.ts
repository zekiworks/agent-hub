// Reviews (Can #20761, #20763): with a `--ext NAME=URL,box=review` extension, each room, project or group DM can have
// reviewers and decision models, set by its people in the room's settings ("Review"). The extension keeps them. For
// every new message there, the Hub asks the extension, which asks all the room's models at once whether the message
// needs a review (a design decision, an impactful claim, an impactful decision such as stopping work or switching
// model) and stores each model's decision. When at least one says it does, the Hub wakes the reviewers with an @system
// reply to the message, marked "review>". Off unless the Hub is started with such an extension.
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
import { conversationPart, type BoxExtension } from "./boxes";
import type { BusContext } from "./context";
import { HttpError, readJsonObject } from "./http";
import { recipientsFor } from "./messages";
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

  private url(path: string): string {
    return `${this.box.url.replace(/\/+$/, "")}${path}`;
  }

  async settings(conversationId: string): Promise<ReviewSettingsResponse> {
    const res = await fetch(this.url(`/settings?conversation=${encodeURIComponent(conversationId)}`), {
      signal: AbortSignal.timeout(SETTINGS_TIMEOUT_MS),
    }).catch((error: unknown) => {
      throw new HttpError(502, `The review extension is not answering: ${error instanceof Error ? error.message : String(error)}`);
    });
    if (!res.ok) throw new HttpError(502, `The review extension answered HTTP ${res.status}`);
    const answer = (await res.json()) as Partial<ReviewSettings> & { available?: ReviewModel[] };
    return { review: { reviewers: answer.reviewers ?? [], models: answer.models ?? [] }, available: answer.available ?? [] };
  }

  /** A call to the extension's GET or POST `path`, as for its settings. */
  private async call<T>(path: string, body?: unknown): Promise<T> {
    const res = await fetch(this.url(path), {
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
    const reviewers = list(body.reviewers, "reviewers").map((v) => v.replace(/^@/, "").toLowerCase());
    const outside = reviewers.filter((r) => r === SYSTEM_AGENT_ID || !conversation.members.includes(r));
    if (outside.length > 0) throw new HttpError(400, `Not a member here: ${outside.map((r) => `@${r}`).join(", ")}`);
    const models = list(body.models, "models");
    const bad = models.filter((m) => !MODEL_ADDRESS.test(m));
    if (bad.length > 0) throw new HttpError(400, `A decision model is host:port, e.g. 127.0.0.1:9962; not ${bad.join(", ")}`);
    const res = await fetch(this.url("/settings"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ conversationId: conversation.id, reviewers, models, by: writer.id }),
      signal: AbortSignal.timeout(SETTINGS_TIMEOUT_MS),
    }).catch((error: unknown) => {
      throw new HttpError(502, `The review extension is not answering: ${error instanceof Error ? error.message : String(error)}`);
    });
    if (!res.ok) throw new HttpError(502, `The review extension answered HTTP ${res.status}: ${await res.text()}`);
    return await this.settings(conversation.id);
  }

  /** Called for every new message; asks the extension and wakes the reviewers when a model says so. */
  onMessage(message: Message, conversation: Conversation): void {
    if (!reviewable(conversation) || message.from === SYSTEM_AGENT_ID || message.deletedAt || !message.text.trim()) return;
    void this.ask(message, conversation).catch((error: unknown) =>
      console.error(`[review] #${message.seq}: ${error instanceof Error ? error.message : String(error)}`)
    );
  }

  private async ask(message: Message, conversation: Conversation): Promise<void> {
    const body: BoxReviewBody = {
      v: 1,
      kind: "review",
      conversation: conversationPart(conversation),
      message: { seq: message.seq, from: message.from, text: message.text },
    };
    const res = await fetch(this.url("/review"), {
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
    const reviewers = (answer.reviewers ?? []).filter((id) => id !== message.from && id !== SYSTEM_AGENT_ID && now.members.includes(id));
    if (reviewers.length === 0) return;
    const people = reviewers.filter((id) => this.ctx.hub.isHuman(id));
    const agents = reviewers.filter((id) => !this.ctx.hub.isHuman(id));
    const said = typeof answer.text === "string" && answer.text.trim() ? answer.text.trim().slice(0, 600) : `#${message.seq} may need a review.`;
    const recipients = recipientsFor(this.ctx, now, SYSTEM_AGENT_ID).map((p) => p.id);
    // A reviewer the message itself woke has it already: no second turn for it (Ümit #36467: #36454 asked @codex for a
    // review and got a notice asking him again). Who it woke, not whom it names: a wake the budget held is not one. Who
    // it wakes now, after any handoff, and who handed it on, as each was woken by it before (Codex #36485). Whose held
    // wake of it is owed a delayed turn, or was given one while the models decided (Codex #36544): that turn covers it.
    // Whose held wake of it is covered by a turn it had since (its receipt seen, so the queue dropped it; Codex #36575):
    // only those it would have woken, not every member who has seen it.
    const seen = (current.wouldWake ?? []).filter((id) => current.receipts.some((r) => r.to === id && r.seenAt !== null));
    const awake = new Set([...(current.wake ?? []), ...this.ctx.db.handoffsOf(message.seq), ...(this.ctx.wakeQueue?.turnsFor(message.seq) ?? []), ...seen]);
    const toWake = recipients.filter((id) => agents.includes(id) && !awake.has(id));
    if (toWake.length === 0 && people.length === 0) return;
    // The reviewers' wakes come out of the conversation's wake budget, as any @system notice's (i11; wake-budget.ts);
    // none is exempt, or a reviewer's reply flagged in turn could go round past it (Codex #36473).
    const { notice, spent } = this.ctx.db.db.transaction(() => {
      const spent = spendWakes(this.ctx, now, toWake);
      const woken = spent.wake.filter((id) => toWake.includes(id));
      const held = toWake.filter((id) => !woken.includes(id));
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
      const notice = this.ctx.db.insertMessage({
        conversationId: now.id,
        from: SYSTEM_AGENT_ID,
        fromKind: "agent",
        text: `review> ${said}${ask}${people.length > 0 ? ` ${people.map((id) => `@${id}`).join(" ")}` : ""}`,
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
  }
}
