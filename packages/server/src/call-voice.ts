// What the agents listening to a room's call answer, read aloud in it (Ümit #40622: "waits until nobody is speaking, and
// then its answer is read aloud in the call"). One voice for all agents, so each answer begins with its agent's name;
// a long one is cut at a sentence, the whole of it stands in the call's thread. It gives way at once to a person who
// starts to speak: what was left of that answer is not said again.
import { CALL_FRAME, CALL_RATE, Resampler } from "./call-audio";
import { language, plain } from "./speech";

/** Spoken of one answer, at most: about 20 seconds. */
const SPOKEN_CHARS = 300;
/** Answers waiting to be read, at most: more, and the oldest are left to the thread. */
const WAITING = 4;

/** What is said of answer `text` by the agent called `name`. */
export function spokenAnswer(name: string, text: string): string {
  const whole = plain(text);
  let said = whole;
  if (whole.length > SPOKEN_CHARS) {
    const cut = whole.slice(0, SPOKEN_CHARS);
    const end = Math.max(...[...cut.matchAll(/[.!?](?=\s)/g)].map((m) => m.index + 1), 0);
    said = `${end > 0 ? cut.slice(0, end) : `${cut.slice(0, cut.lastIndexOf(" "))}.`} ${language(whole) === "tr" ? "Devamı yazıda." : "The rest is in the thread."}`;
  }
  return said && `${name.replace(/[-_]/g, " ")}: ${said}`;
}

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
  text: string;
  sound?: Float32Array;
}

export class CallVoice {
  private readonly waiting: Answer[] = [];
  private current: (Answer & { sound: Float32Array; at: number; began: number }) | undefined;
  /** What was read lately: the words of each answer that were really played, and when, to know its echo by. */
  private said: Played[] = [];
  private stopped = false;

  /** `speak`: a text as WAV, in the agent's voice. `changed`: another agent's answer is being read, or none. */
  constructor(
    private readonly speak: (text: string, agent: string) => Promise<ArrayBuffer>,
    private readonly changed: () => void
  ) {}

  get speaking(): string | undefined {
    return this.current?.agent;
  }

  /** `agent`, called `name`, answered `text`: read once it is sound and its turn. */
  answer(agent: string, name: string, text: string): void {
    const spoken = spokenAnswer(name, text);
    if (!spoken || this.stopped) return;
    const answer: Answer = { agent, text: spoken };
    this.waiting.push(answer);
    if (this.waiting.length > WAITING) this.waiting.shift();
    this.speak(spoken, agent).then(
      (wav) => (answer.sound = samplesOf(wav)),
      (error: unknown) => {
        console.error(`[call] reading aloud: ${error instanceof Error ? error.message : String(error)}`);
        this.drop(answer);
      }
    ).catch((error: unknown) => {
      console.error(`[call] reading aloud: ${error instanceof Error ? error.message : String(error)}`);
      this.drop(answer);
    });
  }

  /** The next frame of what is read, into `out`; false when there is none. `quiet`: nobody is speaking, so one may begin. */
  read(out: Float32Array, quiet: boolean): boolean {
    if (!this.current) {
      const next = this.waiting[0];
      if (!quiet || !next?.sound) return false;
      this.waiting.shift();
      this.current = { ...next, sound: next.sound, at: 0, began: Date.now() };
      this.changed();
    }
    const { sound, at } = this.current;
    const piece = sound.subarray(at, at + CALL_FRAME);
    out.fill(0);
    out.set(piece);
    this.current.at += CALL_FRAME;
    if (this.current.at >= sound.length) this.end();
    return true;
  }

  /** A person has started to speak. */
  giveWay(): void {
    if (this.current) this.end();
  }

  /** `agents` still listen; the others' answers are not read any more. */
  keep(agents: readonly string[]): void {
    for (const answer of [...this.waiting]) if (!agents.includes(answer.agent)) this.drop(answer);
    if (this.current && !agents.includes(this.current.agent)) this.end();
  }

  /**
   * The agent whose answer `words`, heard from a person's microphone from `began` to `ended`, may be the echo of, come
   * back through a loudspeaker: three words or more that stand there as one unbroken phrase, in what was played of one
   * answer around then. A word more, one left out or another number is a person's own (Codex #40804, #40854).
   */
  echoOf(words: string, began: number, ended: number): string | undefined {
    const heard = wordsOf(words);
    if (heard.length < 3) return undefined;
    const now = this.current ? [playedOf(this.current)] : [];
    return [...this.said, ...now].find(({ played, from, until }) => {
      if (began > until + ECHO_MS || ended < from) return false;
      return played.some((_, at) => heard.every((word, i) => played[at + i] === word));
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
  from: number;
  until: number;
}
/** Sound comes back this long after it was sent, at most: on its way there and back, and in both buffers. */
const ECHO_MS = 1000;

/** The words of `answer` played so far, as its sound is through. */
function playedOf(answer: { agent: string; text: string; sound: Float32Array; at: number; began: number }): Played {
  const words = wordsOf(answer.text);
  return { agent: answer.agent, played: words.slice(0, Math.ceil((words.length * answer.at) / answer.sound.length)), from: answer.began, until: Date.now() };
}

const wordsOf = (text: string): string[] => text.toLocaleLowerCase("tr").match(/[\p{L}\p{N}]+/gu) ?? [];
