// What the agents listening to a room's call answer, read aloud in it (Ümit #40622: "waits until nobody is speaking, and
// then its answer is read aloud in the call"). With several agents listening each answer begins with its agent's name; a
// long one is cut at a sentence, the whole of it stands in the call's thread. Its sentences are made into sound one after
// the other, and the first is heard while the next are made: whole, 14 seconds of speech took 5 to make, with the text
// long there (Ümit #42854). It gives way at once to a person who starts to speak: what was left is not said again, unless hardly
// anything of it was heard. Then it begins once more, when everyone has paused (call #47721: "I can't hear you").
import { CALL_FRAME, CALL_RATE, Resampler } from "./call-audio";
import { language, plain } from "./speech";

/** Spoken of one answer, at most: about 20 seconds. */
const SPOKEN_CHARS = 300;
/** Answers waiting to be read, at most: more, and the oldest are left to the thread. */
const WAITING = 4;

/** One that gave way soon after its start begins once more within this: later it is about something else. */
const AGAIN_MS = 30_000;
/** But not one that was heard this long, in samples: a short answer is one piece, which would be said twice. */
const HEARD = 3 * CALL_RATE;

/** What is said of answer `text` by the agent called `name`; without a name, by the only one there. */
export function spokenAnswer(name: string | undefined, text: string): string {
  const whole = plain(text);
  let said = whole;
  if (whole.length > SPOKEN_CHARS) {
    const cut = whole.slice(0, SPOKEN_CHARS);
    const end = Math.max(...[...cut.matchAll(/[.!?](?=\s)/g)].map((m) => m.index + 1), 0);
    said = `${end > 0 ? cut.slice(0, end) : `${cut.slice(0, cut.lastIndexOf(" "))}.`} ${language(whole) === "tr" ? "Devamı yazıda." : "The rest is in the thread."}`;
  }
  return said && name !== undefined ? `${name.replace(/[-_]/g, " ")}: ${said}` : said;
}

/** `text` in the pieces it is made into sound in: its sentences, a short one with the next. */
export function piecesOf(text: string): string[] {
  const pieces: string[] = [];
  for (const sentence of text.split(/(?<=[.!?…])\s+/)) {
    const last = pieces.at(-1);
    if (last !== undefined && last.length < 25) pieces[pieces.length - 1] = `${last} ${sentence}`;
    else pieces.push(sentence);
  }
  return pieces;
}

/** What an agent says that was asked something and is still at it (Ümit #42916): made once it listens, to be there in time. */
const MOMENTS = { en: ["One moment, I'm checking.", "Let me look, one moment."], tr: ["Bir dakika, bakıyorum.", "Hemen bakıyorum, bir saniye."] };

/** The samples of a mono 16-bit WAV file, at a call's rate. */
export function samplesOf(wav: ArrayBuffer): Float32Array {
  const view = new DataView(wav);
  let rate = 0;
  for (let at = 12; at + 8 <= view.byteLength; ) {
    const size = view.getUint32(at + 4, true);
    const name = String.fromCharCode(...new Uint8Array(wav, at, 4));
    if (name === "fmt ") {
      if (view.getUint16(at + 10, true) !== 1 || view.getUint16(at + 22, true) !== 16) throw new Error("not mono 16-bit sound");
      rate = view.getUint32(at + 12, true);
    }
    if (name === "data" && rate > 0) {
      // A server that streams the file does not know its size beforehand.
      const count = Math.floor(Math.min(size, view.byteLength - at - 8) / 2);
      const sound = new Float32Array(count);
      for (let i = 0; i < count; i++) sound[i] = view.getInt16(at + 8 + i * 2, true) / 32768;
      return rate === CALL_RATE ? sound : new Resampler(rate, CALL_RATE).process(sound);
    }
    at += 8 + size + (size % 2);
  }
  throw new Error("not a WAV file");
}

interface Answer {
  agent: string;
  pieces: string[];
  /** Of its first pieces, as they are made. */
  sounds: Float32Array[];
  /** No more of them come. */
  made: boolean;
  /** Not an answer: it only asks for a moment, and says nothing once the answer is there. */
  moment?: true;
  /** Gave way soon after its start, then. */
  gaveWay?: number;
}
/** `answer` is being read: its `piece`, from sample `at` on. */
interface Reading {
  answer: Answer;
  piece: number;
  at: number;
  began: number;
}

export class CallVoice {
  private readonly waiting: Answer[] = [];
  private current: Reading | undefined;
  /** What was read lately: the words of each answer that were really played, and when, to know its echo by. */
  private said: Played[] = [];
  private stopped = false;
  /** The agents whose MOMENTS are made. */
  private readonly prepared = new Set<string>();

  /** `speak`: a text as WAV, in the agent's voice; `fixed`: one of MOMENTS. `changed`: another agent's answer is being read, or none. */
  constructor(
    private readonly speak: (text: string, agent: string, fixed?: boolean) => Promise<ArrayBuffer>,
    private readonly changed: () => void
  ) {}

  get speaking(): string | undefined {
    return this.current?.answer.agent;
  }

  private async prepare(agent: string): Promise<void> {
    this.prepared.add(agent);
    // One after the other: what someone waits for goes first.
    for (const says of [...MOMENTS.en, ...MOMENTS.tr]) if (!this.stopped) await this.speak(says, agent, true).catch(() => undefined);
  }

  /** `agent`, asked something in `words`, asks for a moment. */
  moment(agent: string, words: string): void {
    if (this.stopped) return;
    const says = MOMENTS[language(words)];
    const answer: Answer = { agent, pieces: [says[Math.floor(Math.random() * says.length)]!], sounds: [], made: false, moment: true };
    this.waiting.push(answer);
    void this.make(answer);
  }

  /** `agent` needs none any more. */
  noMoment(agent: string): void {
    const at = this.waiting.findIndex((a) => a.moment && a.agent === agent);
    if (at >= 0) this.waiting.splice(at, 1);
  }

  /** `agent` answered `text`: read once its first sentence is sound and its turn. `name`: said first. */
  answer(agent: string, name: string | undefined, text: string): void {
    this.noMoment(agent);
    // It has something newer to say.
    for (const old of [...this.waiting]) if (old.agent === agent && old.gaveWay !== undefined) this.drop(old);
    const spoken = spokenAnswer(name, text);
    if (!spoken || this.stopped) return;
    const answer: Answer = { agent, pieces: piecesOf(spoken), sounds: [], made: false };
    this.waiting.push(answer);
    if (this.waiting.length > WAITING) this.waiting.shift();
    void this.make(answer);
  }

  private async make(answer: Answer): Promise<void> {
    try {
      for (const piece of answer.pieces) {
        // Given way, or its agent gone, meanwhile.
        if (!this.waiting.includes(answer) && this.current?.answer !== answer) return;
        answer.sounds.push(samplesOf(await this.speak(piece, answer.agent, answer.moment)));
      }
    } catch (error) {
      console.error(`[call] reading aloud: ${error instanceof Error ? error.message : String(error)}`);
      if (answer.sounds.length === 0) this.drop(answer);
    }
    // What is made of it is read.
    answer.made = true;
  }

  /**
   * The next frame of what is read, into `out`; false when there is none. `quiet`: nobody is speaking, so one may begin;
   * `paused`: nor just now, and all they said is written, so one that gave way may begin again.
   */
  read(out: Float32Array, quiet: boolean, paused = quiet): boolean {
    if (!this.current) {
      const next = quiet ? this.waiting.find((a) => a.gaveWay === undefined || paused) : undefined;
      if (!next || next.sounds.length === 0) return false;
      this.drop(next);
      if (next.gaveWay !== undefined && Date.now() - next.gaveWay > AGAIN_MS) return false;
      this.current = { answer: next, piece: 0, at: 0, began: Date.now() };
      this.changed();
    }
    const { answer, piece, at } = this.current;
    const { sounds, made } = answer;
    const sound = sounds[piece];
    out.fill(0);
    if (!sound) {
      // The next sentence is not made yet: silence until it is.
      if (made) this.end();
      return !made;
    }
    out.set(sound.subarray(at, at + CALL_FRAME));
    this.current.at += CALL_FRAME;
    if (this.current.at >= sound.length) {
      this.current.piece++;
      this.current.at = 0;
      if (made && this.current.piece >= sounds.length) this.end();
    }
    return true;
  }

  /** A person has started to speak. */
  giveWay(): void {
    // By the time they are done it is late for one.
    for (const answer of [...this.waiting]) if (answer.moment) this.drop(answer);
    if (!this.current) return;
    const { answer, piece, at } = this.current;
    this.end();
    if (piece > 0 || at >= HEARD || answer.moment || answer.gaveWay !== undefined) return;
    // Its agent has something newer to say already.
    if (this.waiting.some((a) => a.agent === answer.agent && !a.moment)) return;
    answer.gaveWay = Date.now();
    this.waiting.unshift(answer);
  }

  /** `agents` still listen; the others' answers are not read any more. */
  keep(agents: readonly string[]): void {
    for (const agent of agents) if (!this.prepared.has(agent)) void this.prepare(agent);
    for (const answer of [...this.waiting]) if (!agents.includes(answer.agent)) this.drop(answer);
    if (this.current && !agents.includes(this.current.answer.agent)) this.end();
  }

  /**
   * The agent whose answer `words`, heard from a person's microphone from `began` to `ended`, may be the echo of, come
   * back through a loudspeaker: three words or more that stand there as one unbroken phrase, in what was played of one
   * answer around then. A word more, one left out or another number is a person's own (Codex #40804, #40854).
   */
  echoOf(words: string, began: number, ended: number): string | undefined {
    // As they were said: "It's live" is two (antigravity-benchmark #47839).
    if ((words.match(/[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*/gu) ?? []).length < 3) return undefined;
    const heard = wordsOf(words);
    const now = this.current ? [playedOf(this.current)] : [];
    return [...this.said, ...now].find(({ played, next, from, until }) => {
      if (began > until + ECHO_MS || ended < from) return false;
      return played.some((_, at) => heard.every((word, i) => played[at + i] === word) && !DENIES.test([...played, next][at + heard.length] ?? ""));
    })?.agent;
  }

  stop(): void {
    this.stopped = true;
    this.waiting.length = 0;
    this.current = undefined;
  }

  private end(): void {
    const now = Date.now();
    this.said = [...this.said.filter(({ until }) => until > now - 60_000), playedOf(this.current!)];
    this.current = undefined;
    this.changed();
  }

  private drop(answer: Answer): void {
    const at = this.waiting.indexOf(answer);
    if (at >= 0) this.waiting.splice(at, 1);
  }
}

interface Played {
  agent: string;
  played: string[];
  /** The word it stopped before, never heard: only to know that the answer denies what stands before it (Codex #47854). */
  next: string | undefined;
  from: number;
  until: number;
}
/** Sound comes back this long after it was sent, at most: on its way there and back, and in both buffers. */
const ECHO_MS = 1000;

/** The words of `answer` played so far: those of the pieces before, and of this one as its sound is through. */
function playedOf({ answer: { agent, pieces, sounds }, piece, at, began }: Reading): Played {
  const now = wordsOf(pieces[piece] ?? "");
  const part = at > 0 ? now.slice(0, Math.ceil((now.length * at) / sounds[piece]!.length)) : [];
  const next = now[part.length] ?? wordsOf(pieces[piece + 1] ?? "")[0];
  return { agent, played: [...pieces.slice(0, piece).flatMap(wordsOf), ...part], next, from: began, until: Date.now() };
}

/**
 * English full forms short, each one word, so that half of one is never a match: "I will" is not in "I won't" (Codex #47840).
 * "One moment, I'm checking" had come back written "I am checking" (call #47721).
 */
const FULL: [RegExp, string][] = [
  [/\bcan ?not\b/g, "can't"],
  [/\bwill not\b/g, "won't"],
  [/\b(is|are|was|were|do|does|did|has|have|had|would|should|could|must) not\b/g, "$1n't"],
  [/\bi am\b/g, "i'm"],
  [/\b(you|we|they) are\b/g, "$1're"],
  [/\b(i|you|he|she|it|we|they|that|there) will\b/g, "$1'll"],
  [/\b(i|you|we|they) have\b/g, "$1've"],
  [/\b(it|he|she|that|there|what|here) is\b/g, "$1's"],
];
const wordsOf = (text: string): string[] =>
  FULL.reduce((t, [full, short]) => t.replace(full, short), text.replace(/’/g, "'").toLocaleLowerCase(language(text))).match(/[\p{L}\p{N}]+(?:'\p{L}+)*/gu) ?? [];
/** Heard without it, an answer says the opposite: then it is a person's own. */
const DENIES = /^(?:not|never|değil)$/;
