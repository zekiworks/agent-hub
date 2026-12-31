// What is said in a room's voice call, written into the room (Can #40096, experimental): each person's microphone comes to
// the Hub on a channel of its own (calls.ts), so who speaks is known, not guessed. Cut where they pause, turned into words
// by the speech-to-text service, and posted by @system in one thread of the room, naming the speaker: marked as written
// by a machine, not as something they typed (Codex #40102). The sound itself is not kept.
//
// While one person goes on, what they say joins their line (Can #46628: a line per pause, each with its name, filled the
// page). The page shows it grow; the agents get it once, whole: when someone else speaks, something is written in the
// thread, it is an agent's turn, or they have been quiet for a while. A listening agent gets what was said with its turn.
//
// A line wakes nobody, unless an agent of the room was named in it ("mention codex …"): ten minutes of talk would
// otherwise start dozens of turns. The room's agents read the lines at their next turn.
//
// An agent ticked to listen (Ümit #40622) gets a turn whenever everyone has paused, with all that was said since its
// last one: the newest line reaches it again, waking it, as the earlier ones came quietly. A turn per sentence would
// have it answer half a thought. It answers in the thread or, mostly, not at all. These turns do not count toward the
// room's wake budget (people started them, and what an agent writes starts none): their own cap is one per agent every
// `turnMs`, for MAX_CALL_AGENTS agents.
import { CALL_SYSTEM_SOURCE, SYSTEM_AGENT_ID, callTitle, conversationLabel, spokenLine, titledName, type Conversation, type Message, type Participant } from "@agent-bus/protocol";
import { CALL_FRAME, CALL_RATE } from "./call-audio";
import type { BusContext } from "./context";
import { speechToText } from "./files";
import { NOTICE_HOLD_MS, recipientsFor } from "./messages";
import { soundsLike, spokenMentions } from "./spoken";
import { noticeHeld, owe, spendWakes } from "./wake-budget";

const FRAME_MS = (CALL_FRAME / CALL_RATE) * 1000;
const frames = (ms: number): number => Math.round(ms / FRAME_MS);
/** Kept from before a voice is noticed, so its first sound is not cut off. */
const BEFORE = frames(300);
/** Quiet this long ends what was said. */
const PAUSE = frames(800);
/** What is quieter goes to speech-to-text at about this loudness (of 1), as the quieter voice messages have it. */
const QUIET = 0.1;
/** Less voice than this is a click or a cough. */
const SHORTEST = frames(240);
/** Voice this long is someone starting to speak, to which an answer being read gives way. */
const SPEAKS = frames(400);
/** Someone who does not pause is written down in pieces: at a breath from the first length on, at the second anyway. */
const LONG = frames(18_000);
const LONGEST = frames(28_000);
const BREATH = frames(200);
/** Never taken for voice below this (of 1), however quiet the room. */
const FAINTEST = 0.0015;
/** A voice is this much louder than the room without one: its quietest moment of so long. */
const LOUDER = 3;
const ROOM = frames(4000);
/** Nobody speaks longer without a breath: what goes on is the room, now louder. */
const BREATHLESS = frames(10_000);

/** Everyone quiet this long, and all of it written: a listening agent's turn; for one agent, not sooner than this after its last. */
const TURN_PAUSE_MS = 1500;
const TURN_MS = 10_000;
/**
 * Asked by name it gets its turn this long after, as soon as the one who asked has stopped, though others talk on and
 * their words are not all written: in a lively call nobody was ever quiet, and "Codex" never answered (Ümit #43497).
 */
const ASKED_MS = 2000;
/** Whoever asks and talks on without a pause is not waited for longer. */
const ASKED_LONGEST_MS = 8000;
/** Not sooner than this after its last turn, asked by name. */
const ASKED_TURN_MS = 3000;
/** Someone's words join their last line within this long after them, and while it is not longer than this. */
const JOIN_MS = 30_000;
const JOIN_LENGTH = 1200;
/** A name said alone is the beginning of what its speaker says within this long. */
const PRELUDE_MS = 15_000;
/** An agent that was asked something and has not answered after this long says so (Ümit #42916): heard a second later. */
const MOMENT_MS = 2200;
/** It is no longer thought to be thinking: never seen at work since its turn, or at work on something longer. */
const NOT_AT_IT_MS = 10_000;
const THINKS_MS = 90_000;

/** Cuts one person's sound where they pause. */
export class Utterances {
  private kept: Int16Array[] = [];
  private voiced = 0;
  private quiet = 0;
  private recent: boolean[] = [];
  private talking = false;
  /**
   * How loud each moment of the last ROOM was. An average over what was not taken for voice rose with quiet speech, and
   * took still louder speech for the room: hardly a word came through from a phone held away (Ümit #42207). A room not
   * heard yet counts as quiet, for whoever speaks at once.
   */
  private levels: number[] = Array<number>(ROOM).fill(FAINTEST);
  private floor = FAINTEST;
  /** Frames of voice on end, without a quiet one: until BREATHLESS the room is not taken to be louder (Codex #42305). */
  private unbroken = 0;

  constructor(private readonly done: (sound: Int16Array) => void) {}

  get speaking(): boolean {
    return this.talking;
  }

  /** Past a click or a cough: they mean to say something. */
  get speaks(): boolean {
    return this.talking && this.voiced >= SPEAKS;
  }

  hear(frame: Int16Array): void {
    let sum = 0;
    for (const v of frame) sum += (v / 32768) ** 2;
    const level = Math.sqrt(sum / Math.max(1, frame.length));
    this.levels.push(level);
    this.levels.shift();
    const quietest = Math.min(...this.levels);
    if (quietest < this.floor || this.unbroken === 0 || this.unbroken > BREATHLESS) this.floor = quietest;
    const voice = level > Math.max(FAINTEST, this.floor * LOUDER);
    this.unbroken = voice ? this.unbroken + 1 : 0;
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

/** `sound` as a WAV file, which the speech-to-text service reads; quiet speech louder, which it otherwise takes for silence. */
function wav(sound: Int16Array): ArrayBuffer {
  const peak = sound.reduce((most, v) => Math.max(most, Math.abs(v)), 1) / 32768;
  const louder = Math.min(20, Math.max(1, QUIET / peak));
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
  new Int16Array(out, 44).set(louder === 1 ? sound : sound.map((v) => v * louder));
  return out;
}

/** Someone who sent an echo stops no answer for so long. Not for the whole call: it may have been their own words (Codex #47840). */
const ECHOES_MS = 60_000;

/** Pieces waiting for their words, at most: more, and the service is not keeping up. */
const WAITING = 12;
const WORDS_MS = 60_000;
/** For a short piece less: one of 3 seconds once took a minute, and all said after it waited (Ümit #43497). */
const WORDS_LEAST_MS = 12_000;

/** Writes one call into its room. */
export class CallText {
  private readonly said = new Map<string, Utterances>();
  /** Whose microphone sent an agent's answer back, from a loudspeaker, and when last. */
  private readonly echoed = new Map<string, number>();
  private queue: Promise<void> = Promise.resolve();
  private waiting = 0;
  /** The thread's first message. */
  root: number | undefined;
  private failing = false;
  /** The Hub is stopping: its database closes, and words still on their way are lost with the call. */
  private stopped = false;
  private readonly began = Date.now();
  /** The agents listening: the newest line each had a turn for, and since when it hears (connected; undefined while not). */
  private readonly listening = new Map<string, { line: number; since: number | undefined; /** Finished lines it gets with its next turn. */ owed: number[] }>();
  /** Each agent's last turn, kept when it is unticked: ticked again it waits as long (Codex #40771). */
  private readonly turnAt = new Map<string, number>();
  private turns: ReturnType<typeof setInterval> | undefined;
  /** The newest line of what was said, when its first word was, and when someone was last heard speaking. */
  private newest = { seq: 0, began: 0, words: "" };
  private spokenAt = 0;
  /** The last line, while its speaker's next words may join it and the agents do not have it yet. */
  private open: { seq: number; person: string; text: string; ends: ReturnType<typeof setTimeout> } | undefined;
  /** Who was asked something and has not answered: since when, whether seen at work since, and whether it asked for a moment. */
  private readonly asked = new Map<string, { since: number; busy: boolean; moment: boolean; words: string }>();
  /**
   * What each agent was asked since its last turn: by whom, and the line it is woken for, which others' words after it do
   * not replace (Codex #43683). Without a line only its name was said, and the question is still to come.
   */
  private readonly named = new Map<string, { person: string; first: number; at: number; byName: boolean; line?: { seq: number; began: number; words: string } }>();
  /** Whom each person spoke to last by name: their next words go on with that, not with what they asked others before. */
  private readonly spokeTo = new Map<string, string[]>();
  /** The language each person last spoke: a short piece alone is often taken for another one. */
  private readonly spoke = new Map<string, string>();
  /** Nobody else is in the call: agents only listen. */
  private alone = false;

  constructor(
    private readonly ctx: BusContext,
    private readonly room: string,
    by: string,
    private readonly sttUrl: string,
    /** The person still belongs in the room; asked again once their words are there. */
    private readonly inRoom: (person: string) => boolean,
    private readonly waits: { pauseMs?: number; turnMs?: number; momentMs?: number; askedMs?: number; joinMs?: number } = {},
    /** The agent whose answer, read aloud, these words may be the echo of, heard through someone's microphone then. */
    private readonly echoOf: (words: string, began: number, ended: number) => string | undefined = () => undefined,
    /** Who thinks changed; `moment`: that agent asks for one, in the language of what it was asked (`words`). */
    private readonly thinks: (moment?: { agent: string; words: string }) => void = () => undefined
  ) {
    this.root = this.say(
      `📞 ${by} started a call in this room. What is said is written down here by speech-to-text, so words can be wrong.`
    );
    const conversation = this.ctx.db.getConversation(room);
    if (this.root !== undefined && conversation) {
      this.ctx.db.setThreadTitle(room, this.root, callTitle(new Date()), SYSTEM_AGENT_ID);
      this.ctx.hub.conversationsChanged();
      // Pages open in the room had it before it was titled, and would list every line of the call there (Can #46813).
      const titled = this.ctx.db.getMessage(this.root);
      if (titled) this.ctx.hub.messageChanged(titled, conversation);
    }
  }

  hear(person: string, frame: Int16Array, alone: boolean): void {
    this.alone = alone;
    let said = this.said.get(person);
    if (!said) this.said.set(person, (said = new Utterances((sound) => this.write(person, sound))));
    said.hear(frame);
    if (said.speaking) this.spokenAt = Date.now();
  }

  /** The agents that were asked something and are at it. */
  get thinking(): string[] {
    return [...this.asked.keys()];
  }

  /** `agent` wrote in the call's thread. */
  answered(agent: string): void {
    if (this.asked.delete(agent)) this.thinks();
  }

  /** `agents` listen from now on, chosen by `by`; what was said before is not theirs to answer. */
  listen(agents: readonly string[], by?: string): void {
    const came = agents.filter((id) => !this.listening.has(id));
    const went = [...this.listening.keys()].filter((id) => !agents.includes(id));
    if (went.length > 0) this.finish();
    for (const id of went) {
      this.pay(id);
      this.listening.delete(id);
      this.named.delete(id);
      this.answered(id);
    }
    for (const id of came) this.listening.set(id, { line: this.newest.seq, since: Date.now(), owed: [] });
    const names = (ids: readonly string[]): string => ids.map((id) => `@${id}`).join(" and ");
    // How to answer, each turn's delivery says to the agent itself (client tool.ts, replyFooter).
    if (came.length > 0) this.say(`👂 ${names(came)} ${came.length === 1 ? "is" : "are"} listening${by ? `, asked by ${by}` : ""}.`);
    if (went.length > 0) this.say(`${names(went)} no longer ${went.length === 1 ? "listens" : "listen"}.`);
    clearInterval(this.turns);
    this.turns = this.listening.size > 0 ? setInterval(() => this.giveTurns(), 200) : undefined;
  }

  /** Whether someone is speaking, and whether past a click or a cough. */
  get speaking(): boolean {
    return [...this.said.values()].some((s) => s.speaking);
  }
  /** Someone means to say something; not one whose microphone sent an agent's answer back lately, who would stop each of them. */
  get speaks(): boolean {
    return [...this.said].some(([person, s]) => s.speaks && Date.now() - (this.echoed.get(person) ?? 0) > ECHOES_MS);
  }
  /** Everyone has paused, and what they said is written. */
  get paused(): boolean {
    return this.waiting === 0 && !this.speaking && Date.now() - this.spokenAt >= (this.waits.pauseMs ?? TURN_PAUSE_MS);
  }

  /** Everyone has paused and what they said is written: the listening agents' turn, for the newest line. */
  private giveTurns(): void {
    const now = Date.now();
    const { db, hub } = this.ctx;
    for (const [agent, at] of this.asked) {
      const [busy, ms] = [hub.isBusy(agent), now - at.since];
      // Done without a word, or not at this any more.
      if ((at.busy && !busy) || ms > (at.busy ? THINKS_MS : NOT_AT_IT_MS)) this.answered(agent);
      else if (!at.moment && !this.speaking && ms >= (this.waits.momentMs ?? MOMENT_MS)) {
        at.moment = true;
        this.thinks({ agent, words: at.words });
      }
      at.busy ||= busy;
    }
    const conversation = db.getConversation(this.room);
    if (!conversation) return;
    // Looked at each time: what is said while an agent is away, muted or out of the room is not for it to answer, though
    // it reads it later as the room's other agents do (Codex #40771).
    for (const [agent, had] of this.listening) {
      const hears = conversation.members.includes(agent) && conversation.notify?.[agent] !== "none" && hub.deliveryTargets(agent).length > 0;
      if (hears && had.since === undefined) {
        // What was said while it was away stays a line of its own.
        this.finish();
        had.since = now;
      } else if (!hears) {
        had.since = undefined;
        this.named.delete(agent);
      }
    }
    const { paused } = this;
    if (!paused && this.named.size === 0) return;
    for (const [agent, had] of this.listening) {
      const asked = this.named.get(agent);
      const due = asked?.line && asked.byName && (now - asked.first >= ASKED_LONGEST_MS || (now - asked.at >= (this.waits.askedMs ?? ASKED_MS) && !this.said.get(asked.person)?.speaking));
      if (!paused && !due) continue;
      const { seq, began, words } = asked?.line ?? this.newest;
      const apart = asked?.line && asked.byName ? Math.min(ASKED_TURN_MS, this.waits.turnMs ?? TURN_MS) : (this.waits.turnMs ?? TURN_MS);
      if (seq <= had.line || had.since === undefined || began < had.since || now - (this.turnAt.get(agent) ?? 0) < apart) continue;
      this.finish();
      this.pay(agent, seq);
      const message = db.getMessage(seq);
      if (!message || message.deletedAt || message.conversationId !== this.room) continue;
      // The lines after its question it has too: they came quietly.
      had.line = this.newest.seq;
      this.turnAt.set(agent, now);
      db.setMessageWake(message.seq, [...(message.wake ?? []), agent]);
      hub.handedOver(db.getMessage(message.seq) ?? message, conversation, [agent]);
      if (!asked?.line) continue;
      this.named.delete(agent);
      // One asked again while it is at it does not ask for another moment.
      if (!this.asked.has(agent)) {
        this.asked.set(agent, { since: now, busy: false, moment: false, words });
        this.thinks();
      }
    }
  }

  /** `person` is muted or gone: what they said so far is written. */
  pause(person: string): void {
    this.said.get(person)?.end();
    this.said.delete(person);
  }

  /** The call is over; resolves once all of it is written. */
  end(): Promise<void> {
    clearInterval(this.turns);
    for (const said of this.said.values()) said.end();
    const minutes = Math.max(1, Math.round((Date.now() - this.began) / 60_000));
    return (this.queue = this.queue.then(() => {
      // The Hub has stopped meanwhile, and its database is closed.
      if (this.stopped) return;
      this.finish();
      for (const agent of this.listening.keys()) this.pay(agent);
      this.say(`The call ended after ${minutes} minute${minutes === 1 ? "" : "s"}.`);
    }));
  }

  stop(): void {
    clearInterval(this.turns);
    clearTimeout(this.open?.ends);
    this.stopped = true;
  }

  /** One piece at a time, in the order they ended, so an answer never stands before its question. */
  private write(person: string, sound: Int16Array): void {
    if (this.waiting >= WAITING) return this.fail("Speech-to-text is not keeping up: some of what is said is missing here.");
    this.waiting++;
    const { alone } = this;
    const ended = Date.now();
    const began = ended - (sound.length / CALL_RATE) * 1000;
    this.queue = this.queue
      .then(async () => {
        const { text, language } = await Promise.race([
          speechToText(this.ctx, wav(sound), this.sttUrl, person, undefined, alone ? undefined : { before: this.spoke.get(person) }),
          Bun.sleep(Math.min(WORDS_MS, WORDS_LEAST_MS + 3 * (ended - began))).then(() => {
            throw new Error("no answer in time");
          }),
        ]);
        this.failing = false;
        if (this.stopped) return;
        const words = text.replace(/\s+/g, " ").trim();
        if (words && language) this.spoke.set(person, language);
        // Taken out of the room meanwhile: nothing of theirs goes into it any more.
        if (words && this.inRoom(person)) this.line(person, words, began, this.echoOf(words, began, ended));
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

  /** `echo`: perhaps not `person`'s words but that agent's answer from their loudspeaker: written all the same, said so, and waking nobody. */
  private line(person: string, words: string, began: number, echo: string | undefined): void {
    const conversation = this.ctx.db.getConversation(this.room);
    if (!conversation) return;
    if (echo !== undefined) this.echoed.set(person, Date.now());
    if (echo !== undefined) return void this.say(`${spokenLine(person)}${words} (may be the echo of ${echo}'s answer)`);
    const agents = recipientsFor(this.ctx, conversation, SYSTEM_AGENT_ID);
    // Only the room's own agents: a person in the call hears their name.
    const text = spokenMentions(words, agents.map((a) => ({ id: a.id, displayName: a.settings.displayName })), true);
    // One that listens gets its turn at the pause, named or not.
    const named = agents.map((a) => a.id).filter((id) => !this.listening.has(id) && new RegExp(`(^|[^\\w@])@${id.replace(/[.]/g, "\\.")}(?![\\w-])`, "i").test(text));
    const now = Date.now();
    const asked = agents.flatMap((agent) => {
      const how = this.listening.has(agent.id) ? this.asks(words, agent) : undefined;
      return how ? [{ id: agent.id, byName: how === "by name" }] : [];
    });
    // An agent still to have its turn for the open line answers that one, not what another is asked after it.
    const others = asked.length > 0 && [...this.named].some(([id, { line }]) => line !== undefined && line.seq === this.open?.seq && !asked.some((a) => a.id === id));
    const seq = named.length > 0 || others ? this.post(`${spokenLine(person)}${text}`, named, person) : (this.goOn(person, text) ?? this.post(`${spokenLine(person)}${text}`, [], person));
    if (seq === undefined) return;
    // Only a name, and then a pause: there is nothing to answer yet, and the turn comes with what is said next (Ümit #42912).
    const line = onlyName(words, agents) ? undefined : { seq, began, words };
    if (line) this.newest = line;
    if (asked.length > 0) this.spokeTo.set(person, asked.map(({ id }) => id));
    for (const [id, before] of this.named) {
      if (!before.line && (asked.length > 0 || now - before.first > PRELUDE_MS)) {
        // "Codex." and then "Zeki, …": it is Zeki who is asked.
        this.named.delete(id);
      } else if (line && asked.length === 0 && before.person === person && this.spokeTo.get(person)?.includes(id)) {
        // The question goes on after the name.
        before.line = line;
        before.at = now;
      }
    }
    for (const { id, byName } of asked) {
      // Asked again before its turn it has waited since the first time; its name alone takes no question away.
      const before = this.named.get(id);
      const of = line ?? before?.line;
      this.named.set(id, { person, first: before?.first ?? now, at: now, byName: byName || before?.byName === true, ...(of ? { line: of } : {}) });
    }
  }

  /** Something was asked of `agent`: by its name, or as the only one there with one person, a question or a sentence. */
  private asks(words: string, agent: { id: string; settings: Participant["settings"] }): "by name" | "alone" | undefined {
    const said = words.split(/\s+/);
    const names = [agent.id, agent.settings.displayName ?? ""];
    // Two words together only for a name as long as two: "code is" is not codex (Codex #43685).
    const named = said.some((word, i) => names.some((name) => soundsLike(word, name) || (name.length >= 8 && soundsLike(said.slice(i, i + 2).join(""), name))));
    if (named) return "by name";
    return this.alone && this.listening.size === 1 && (words.includes("?") || said.length >= 4) ? "alone" : undefined;
  }

  private say(text: string): number | undefined {
    return this.post(text.startsWith(`${CALL_SYSTEM_SOURCE}> `) ? text : `${CALL_SYSTEM_SOURCE}> ${text}`);
  }

  /** `text` joins the open line when `person` said that too and nothing was written in the thread since; its number then. */
  private goOn(person: string, text: string): number | undefined {
    const { open } = this;
    if (!open || open.person !== person || open.text.length + text.length > JOIN_LENGTH || this.stopped) return undefined;
    const { db, hub } = this.ctx;
    const [line, conversation] = [db.getMessage(open.seq), db.getConversation(this.room)];
    // Deleted meanwhile, or moved.
    if (!line || !conversation || line.text !== open.text || line.conversationId !== this.room || this.root === undefined || db.threadSize(this.root).lastSeq !== open.seq) return undefined;
    open.text = `${open.text} ${text}`;
    db.setSpoken(open.seq, open.text);
    open.ends.refresh();
    hub.messageChanged(db.getMessage(open.seq) ?? line, conversation);
    return open.seq;
  }

  /** Nothing joins the open line any more: the agents get it, whole. */
  private finish(): void {
    const { open } = this;
    if (!open) return;
    this.open = undefined;
    clearTimeout(open.ends);
    const { db, hub } = this.ctx;
    const [line, conversation] = [db.getMessage(open.seq), db.getConversation(this.room)];
    if (line && !line.deletedAt && conversation && line.conversationId === this.room) this.hand(line, conversation);
    else hub.unfinished.delete(open.seq);
  }

  /** Line `message` to the room's agents; those listening get it with their turn, not once before and once with it. */
  private hand(message: Message, conversation: Conversation): void {
    for (const had of this.listening.values()) had.owed.push(message.seq);
    this.ctx.hub.handToAgents(message, conversation, (id) => !this.listening.has(id));
  }

  /** Listening `agent` gets the lines it has not had, but `turn`, for which it is woken now. */
  private pay(agent: string, turn?: number): void {
    const had = this.listening.get(agent);
    if (!had) return;
    const { db, hub } = this.ctx;
    for (const seq of had.owed.splice(0)) {
      const [message, conversation] = [db.getMessage(seq), db.getConversation(this.room)];
      // Away meanwhile, it had them on coming back.
      if (seq === turn || !message || message.deletedAt || !conversation || message.conversationId !== this.room || message.receipts.find((r) => r.to === agent)?.deliveredAt !== null) continue;
      hub.handToAgents(message, conversation, (id) => id === agent);
    }
  }

  /** `speaker`: a line of theirs that wakes nobody, which their next words may join. */
  private post(text: string, wake: string[] = [], speaker?: string): number | undefined {
    if (this.stopped) return undefined;
    this.finish();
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
    const place = db.getConversation(conversation.id) ?? conversation;
    if (speaker === undefined) hub.publishMessage(message, place);
    else {
      hub.publishUnfinished(message, place);
      if (wake.length > 0) this.hand(message, place);
      else this.open = { seq: message.seq, person: speaker, text, ends: setTimeout(() => this.finish(), this.waits.joinMs ?? JOIN_MS) };
    }
    noticeHeld(this.ctx, conversation, spent, message.seq);
    return message.seq;
  }
}

/** A room as its people name it: "#agent hub", else its address. */
export function roomName(conversation: Conversation): string {
  return titledName(conversation) ?? conversationLabel(conversation);
}

const GREETING = /^(?:hey|hi|hello|merhaba|selam)\s+/i;

/** Whether `words` are nothing but the name of one of `agents`, also as misheard ("Podex."), perhaps greeted or said twice. */
export function onlyName(words: string, agents: readonly { id: string; settings: Participant["settings"] }[]): boolean {
  const said = words.replace(/[^\p{L}\p{N}\s'-]/gu, " ").trim().replace(GREETING, "").split(/\s+/).filter(Boolean);
  const isName = (word: string): boolean => agents.some((a) => soundsLike(word, a.id) || soundsLike(word, a.settings.displayName ?? ""));
  return said.length > 0 && (isName(said.join("")) || said.every(isName));
}
