// What is said in a room's voice call, written into the room (Can #40096, experimental): each person's microphone comes to
// the Hub on a channel of its own (calls.ts), so who speaks is known, not guessed. Cut where they pause, turned into words
// by the speech-to-text service, and posted by @system in one thread of the room, naming the speaker: marked as written
// by a machine, not as something they typed (Codex #40102). The sound itself is not kept.
//
// A line wakes nobody, unless an agent of the room was named in it ("mention codex …"): ten minutes of talk would
// otherwise start dozens of turns. The room's agents read the lines at their next turn.
import { CALL_SYSTEM_SOURCE, SYSTEM_AGENT_ID, conversationLabel, spokenLine, titledName, type Conversation } from "@agent-bus/protocol";
import { CALL_FRAME, CALL_RATE } from "./call-audio";
import type { BusContext } from "./context";
import { speechToText } from "./files";
import { NOTICE_HOLD_MS, recipientsFor } from "./messages";
import { spokenMentions } from "./spoken";
import { noticeHeld, owe, spendWakes } from "./wake-budget";

const FRAME_MS = (CALL_FRAME / CALL_RATE) * 1000;
const frames = (ms: number): number => Math.round(ms / FRAME_MS);
/** Kept from before a voice is noticed, so its first sound is not cut off. */
const BEFORE = frames(300);
/** Quiet this long ends what was said. */
const PAUSE = frames(800);
/** Less voice than this is a click or a cough. */
const SHORTEST = frames(240);
/** Someone who does not pause is written down in pieces: at a breath from the first length on, at the second anyway. */
const LONG = frames(18_000);
const LONGEST = frames(28_000);
const BREATH = frames(200);
/** Never taken for voice below this (of 1), however quiet the room. */
const FAINTEST = 0.008;

/** Cuts one person's sound where they pause. */
export class Utterances {
  private kept: Int16Array[] = [];
  private voiced = 0;
  private quiet = 0;
  private recent: boolean[] = [];
  private talking = false;
  /** How loud the room is without a voice: falls fast, rises slowly. */
  private floor = 0.004;

  constructor(private readonly done: (sound: Int16Array) => void) {}

  hear(frame: Int16Array): void {
    let sum = 0;
    for (const v of frame) sum += (v / 32768) ** 2;
    const level = Math.sqrt(sum / Math.max(1, frame.length));
    const voice = level > Math.max(FAINTEST, this.floor * 3);
    if (!voice) this.floor += (level - this.floor) * (level < this.floor ? 0.2 : 0.01);
    this.kept.push(frame);
    this.recent.push(voice);
    if (this.recent.length > 6) this.recent.shift();
    if (!this.talking) {
      if (this.kept.length > BEFORE) this.kept.shift();
      if (this.recent.filter(Boolean).length < 4) return;
      this.talking = true;
      this.voiced = 0;
      this.quiet = 0;
    }
    if (voice) {
      this.voiced++;
      this.quiet = 0;
    } else this.quiet++;
    if (this.quiet >= PAUSE || (this.kept.length >= LONG && this.quiet >= BREATH) || this.kept.length >= LONGEST) this.end();
  }

  /** What was said so far ends here: muted, or gone. */
  end(): void {
    const { kept, voiced, talking } = this;
    this.kept = [];
    this.recent = [];
    this.talking = false;
    if (!talking || voiced < SHORTEST) return;
    const sound = new Int16Array(kept.reduce((n, f) => n + f.length, 0));
    let at = 0;
    for (const frame of kept) {
      sound.set(frame, at);
      at += frame.length;
    }
    this.done(sound);
  }
}

/** `sound` as a WAV file, which the speech-to-text service reads. */
function wav(sound: Int16Array): ArrayBuffer {
  const out = new ArrayBuffer(44 + sound.length * 2);
  const view = new DataView(out);
  const word = (at: number, text: string): void => [...text].forEach((c, i) => view.setUint8(at + i, c.charCodeAt(0)));
  word(0, "RIFF");
  view.setUint32(4, 36 + sound.length * 2, true);
  word(8, "WAVEfmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, CALL_RATE, true);
  view.setUint32(28, CALL_RATE * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  word(36, "data");
  view.setUint32(40, sound.length * 2, true);
  new Int16Array(out, 44).set(sound);
  return out;
}

/** Pieces waiting for their words, at most: more, and the service is not keeping up. */
const WAITING = 12;
const WORDS_MS = 60_000;

/** Writes one call into its room. */
export class CallText {
  private readonly said = new Map<string, Utterances>();
  private queue: Promise<void> = Promise.resolve();
  private waiting = 0;
  /** The thread's first message. */
  root: number | undefined;
  private failing = false;
  private readonly began = Date.now();

  constructor(
    private readonly ctx: BusContext,
    private readonly room: string,
    by: string,
    private readonly sttUrl: string,
    /** The person still belongs in the room; asked again once their words are there. */
    private readonly inRoom: (person: string) => boolean
  ) {
    this.root = this.say(
      `📞 ${by} started a call in this room. What is said is written down here by speech-to-text, so words can be wrong, and nobody typed them. Agents: answer what is asked of you by name; the rest is for reading.`
    );
    const conversation = this.ctx.db.getConversation(room);
    if (this.root !== undefined && conversation) {
      const when = new Date().toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
      this.ctx.db.setThreadTitle(room, this.root, `Call, ${when}`, SYSTEM_AGENT_ID);
      this.ctx.hub.conversationsChanged();
    }
  }

  hear(person: string, frame: Int16Array): void {
    let said = this.said.get(person);
    if (!said) this.said.set(person, (said = new Utterances((sound) => this.write(person, sound))));
    said.hear(frame);
  }

  /** `person` is muted or gone: what they said so far is written. */
  pause(person: string): void {
    this.said.get(person)?.end();
  }

  end(): void {
    for (const said of this.said.values()) said.end();
    const minutes = Math.max(1, Math.round((Date.now() - this.began) / 60_000));
    this.queue = this.queue.then(() => void this.say(`The call ended after ${minutes} minute${minutes === 1 ? "" : "s"}.`));
  }

  /** One piece at a time, in the order they ended, so an answer never stands before its question. */
  private write(person: string, sound: Int16Array): void {
    if (this.waiting >= WAITING) return this.fail("Speech-to-text is not keeping up: some of what is said is missing here.");
    this.waiting++;
    this.queue = this.queue
      .then(async () => {
        const { text } = await Promise.race([
          speechToText(this.ctx, wav(sound), this.sttUrl, person, undefined, true),
          Bun.sleep(WORDS_MS).then(() => {
            throw new Error("no answer in time");
          }),
        ]);
        this.failing = false;
        const words = text.replace(/\s+/g, " ").trim();
        // Taken out of the room meanwhile: nothing of theirs goes into it any more.
        if (words && this.inRoom(person)) this.line(person, words);
      })
      .catch((error: unknown) => {
        console.error(`[call] speech to text: ${error instanceof Error ? error.message : String(error)}`);
        this.fail("Speech-to-text does not answer: what is said now is missing here. The call goes on.");
      })
      .finally(() => this.waiting--);
  }

  /** Said once until words come again. */
  private fail(why: string): void {
    if (this.failing) return;
    this.failing = true;
    this.say(why);
  }

  private line(person: string, words: string): void {
    const conversation = this.ctx.db.getConversation(this.room);
    if (!conversation) return;
    const agents = recipientsFor(this.ctx, conversation, SYSTEM_AGENT_ID);
    // Only the room's own agents: a person in the call hears their name.
    const text = spokenMentions(words, agents.map((a) => ({ id: a.id, displayName: a.settings.displayName })), true);
    const named = agents.map((a) => a.id).filter((id) => new RegExp(`(^|[^\\w@])@${id.replace(/[.]/g, "\\.")}(?![\\w-])`, "i").test(text));
    this.post(`${spokenLine(person)}${text}`, named);
  }

  private say(text: string): number | undefined {
    return this.post(`${CALL_SYSTEM_SOURCE}> ${text}`);
  }

  private post(text: string, wake: string[] = []): number | undefined {
    const { db, hub } = this.ctx;
    const conversation = db.getConversation(this.room);
    if (!conversation) return undefined;
    const now = Date.now();
    // Words said to agents come out of the room's wake budget, as any @system notice's: they may be misheard.
    const { message, spent } = db.db.transaction(() => {
      const spent = spendWakes(this.ctx, conversation, wake);
      const message = db.insertMessage({
        conversationId: conversation.id,
        from: SYSTEM_AGENT_ID,
        fromKind: "agent",
        text,
        files: [],
        createdAt: now,
        recipients: recipientsFor(this.ctx, conversation, SYSTEM_AGENT_ID).map((p) => p.id),
        ...(this.root === undefined ? {} : { replyToSeq: this.root }),
        wake: spent.wake,
        ...(spent.wouldWake ? { wouldWake: spent.wouldWake } : {}),
        expiresAt: now + NOTICE_HOLD_MS,
        systemSource: CALL_SYSTEM_SOURCE,
      });
      return { message, spent: owe(this.ctx, conversation, spent, message, SYSTEM_AGENT_ID) };
    })();
    hub.publishMessage(message, db.getConversation(conversation.id) ?? conversation);
    noticeHeld(this.ctx, conversation, spent, message.seq);
    return message.seq;
  }
}

/** A room as its people name it: "#agent hub", else its address. */
export function roomName(conversation: Conversation): string {
  return titledName(conversation) ?? conversationLabel(conversation);
}
