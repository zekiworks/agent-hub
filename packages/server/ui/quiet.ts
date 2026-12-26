// While a call is on, what is said to the page or played by it for me alone is not for the call: its microphone is off
// meanwhile (calls.ts). A recording is (Ümit #43674), and so is a message read aloud or a voice message played, which the
// others would hear through my speaker (Ümit #43719). The call may be in another tab of this browser, so each such time
// holds a lock of its own that all tabs see (Codex #43786): it goes with the tab too, should that be closed or crash. Here
// nothing sounds or records before the call's tab has answered that it is off (Codex #43843).

export type Quiet = "record" | "listen";

/** What goes on in the recorder or the speaker reaches the call's sound a moment longer. */
const OVER_MS = 400;
/** Longer than this a press on 🎤 is none, and a microphone being opened is given up on. */
const OPENING_MS = 10_000;
const LOCK = "agent-hub.quiet.";
/** Held by a tab that carries a call. */
const CALL = "agent-hub.call";
const OFF = "off:";
/** By lock: the times of this page, and those of other tabs. */
const going = new Map<string, Quiet>();
let changed = (): void => undefined;
let tabs: BroadcastChannel | undefined;
/** By lock: the calls that other tabs of this browser carry. */
const calls = new Set<string>();
/** This page's locks that the call's tab has not answered yet. */
const asked = new Map<string, () => void>();
/** What would sound here, silent until the call's tab is off; from where it is to begin then. */
const held = new WeakMap<HTMLAudioElement, number>();

/** `then` is called whenever `quietFor` may have changed. */
export function onQuiet(then: () => void): void {
  changed = then;
}

/** Why the call hears nothing now, if so. */
export const quietFor = (): Quiet | undefined => [...going.values()].at(-1);

let known = Promise.resolve();
/** The call's tab is off for what this page has begun (quiet), or there is none. */
export const quietKnown = (): Promise<void> => known;

/** The call hears nothing until the answer is called, or `most` ms at the longest. */
export function quiet(why: Quiet, most?: number): () => void {
  const lock = `${LOCK}${why}.${Math.random()}`;
  going.set(lock, why);
  changed();
  let ended = (): void => undefined;
  const end = new Promise<void>((resolve) => (ended = resolve));
  // Only an https page has locks, and only such a page has a call.
  void navigator.locks?.request(lock, () => {
    tabs?.postMessage(lock);
    return end;
  });
  if (calls.size > 0) known = new Promise((resolve) => asked.set(lock, resolve));
  let over = false;
  const stop = (): void => {
    if (over) return;
    over = true;
    setTimeout(() => {
      going.delete(lock);
      ended();
      changed();
    }, OVER_MS);
  };
  if (most !== undefined) setTimeout(stop, most);
  return stop;
}

/** Another tab holds `lock`: quiet here too until it lets go. */
function elsewhere(lock: string): void {
  if (!lock.startsWith(LOCK)) return;
  if (!going.has(lock)) {
    going.set(lock, lock.startsWith(`${LOCK}record`) ? "record" : "listen");
    changed();
    void navigator.locks.request(lock, () => {
      going.delete(lock);
      changed();
    });
  }
  // Only the call's own tab can say that it is off.
  if (endCall) tabs?.postMessage(OFF + lock);
}

/** Another tab holds `lock` for its call; one moved between tabs has two for a moment. */
function calledElsewhere(lock: string): void {
  if (calls.has(lock)) return;
  calls.add(lock);
  for (const audio of document.querySelectorAll("audio")) hold(audio);
  void navigator.locks.request(lock, () => {
    calls.delete(lock);
    if (calls.size > 0) return;
    for (const answer of asked.values()) answer();
    asked.clear();
    for (const audio of document.querySelectorAll("audio")) release(audio);
  });
}

let endCall: (() => void) | undefined;
/** This page carries a call from now on, or no more. */
export function callHere(on: boolean): void {
  endCall?.();
  endCall = undefined;
  if (!on || !navigator.locks) return;
  const end = new Promise<void>((resolve) => (endCall = resolve));
  const name = `${CALL}.${Math.random()}`;
  void navigator.locks.request(name, () => {
    tabs?.postMessage(name);
    return end;
  });
}

if (navigator.locks) {
  tabs = new BroadcastChannel("agent-hub.quiet");
  tabs.onmessage = ({ data }: MessageEvent<string>) => {
    if (data.startsWith(CALL)) return calledElsewhere(data);
    if (!data.startsWith(OFF)) return elsewhere(data);
    asked.get(data.slice(OFF.length))?.();
    asked.delete(data.slice(OFF.length));
  };
  void navigator.locks.query().then(({ held }) => held?.forEach(({ name }) => name?.startsWith(CALL) ? calledElsewhere(name) : name && elsewhere(name)));
}

/** While a microphone is being opened for a recording. */
export const quietOpening = (): (() => void) => quiet("record", OPENING_MS);

/** From the press on a 🎤 until it is let go: the recording it begins is quiet by itself then. */
export function quietPress(): void {
  const over = quietOpening();
  const press = new AbortController();
  const ended = (event: Event): void => {
    // A box that loses the focus to the button is no end of it; the window that does is.
    if (event.type === "blur" && event.target !== window) return;
    press.abort();
    over();
  };
  for (const end of ["pointerup", "pointercancel", "touchend", "touchcancel", "blur"]) addEventListener(end, ended, { capture: true, signal: press.signal });
}

/** `audio` makes no sound while a call is on in another tab, until that is off for it. */
function hold(audio: HTMLAudioElement): void {
  if (calls.size === 0 || !audio.paused || (audio.muted && !held.has(audio))) return;
  held.set(audio, audio.ended ? 0 : audio.currentTime);
  audio.muted = true;
}

function release(audio: HTMLAudioElement): void {
  if (held.delete(audio)) audio.muted = false;
}

/** `audio` may sound from its next play on: a call in another tab is off by then, and what is played stays quiet itself. */
export async function quietBefore(audio: HTMLAudioElement): Promise<void> {
  const over = quiet("listen");
  await quietKnown();
  release(audio);
  over();
}

/** The call hears nothing while `audio` plays; one in another tab is off before its first sound. */
export function quietWhilePlaying(audio: HTMLAudioElement): void {
  let over: (() => void) | undefined;
  /** It was pressed, and waits for the call's tab. */
  let waiting = false;
  hold(audio);
  audio.addEventListener("play", async () => {
    over ??= quiet("listen");
    if (waiting) return audio.pause();
    if (!held.has(audio)) return;
    // Not silently on, nor to its end: a short answer was over before the other tab had answered (Codex #43861).
    waiting = true;
    audio.pause();
    await quietKnown();
    audio.currentTime = held.get(audio) ?? audio.currentTime;
    release(audio);
    waiting = false;
    await audio.play().catch(ended);
  });
  // Its own speaker button would let it sound before the call's tab is off.
  audio.addEventListener("volumechange", () => {
    if (!held.has(audio)) return;
    if (calls.size > 0) audio.muted = true;
    else held.delete(audio);
  });
  // Sought to and played at once, as "at 0:39" does, or sought while it waits: from there (Codex #43890).
  audio.addEventListener("seeking", () => held.has(audio) && held.set(audio, audio.currentTime));
  const ended = (): void => {
    if (waiting) return;
    // Paused by the wait, whose event comes once it plays again.
    if (!audio.paused) return;
    over?.();
    over = undefined;
    hold(audio);
  };
  for (const end of ["pause", "ended", "error", "emptied"]) audio.addEventListener(end, ended);
}
