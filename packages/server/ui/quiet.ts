// While a call is on, what is said to the page or played by it for me alone is not for the call: its microphone is off
// meanwhile (calls.ts). A recording is (Ümit #43674), and so is a message read aloud or a voice message played, which the
// others would hear through my speaker (Ümit #43719). The call may be in another tab of this browser, so each such time
// holds a lock of its own that all tabs see (Codex #43786): it goes with the tab too, should that be closed or crash.

export type Quiet = "record" | "listen";

/** What goes on in the recorder or the speaker reaches the call's sound a moment longer. */
const OVER_MS = 400;
/** Longer than this a press on 🎤 is none, and a microphone being opened is given up on. */
const OPENING_MS = 10_000;
const LOCK = "agent-hub.quiet.";
/** By lock: the times of this page, and those of other tabs. */
const going = new Map<string, Quiet>();
let changed = (): void => undefined;
let tabs: BroadcastChannel | undefined;

/** `then` is called whenever `quietFor` may have changed. */
export function onQuiet(then: () => void): void {
  changed = then;
}

/** Why the call hears nothing now, if so. */
export const quietFor = (): Quiet | undefined => [...going.values()].at(-1);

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
  if (going.has(lock) || !lock.startsWith(LOCK)) return;
  going.set(lock, lock.startsWith(`${LOCK}record`) ? "record" : "listen");
  changed();
  void navigator.locks.request(lock, () => {
    going.delete(lock);
    changed();
  });
}
if (navigator.locks) {
  tabs = new BroadcastChannel("agent-hub.quiet");
  tabs.onmessage = (event: MessageEvent<string>) => elsewhere(event.data);
  void navigator.locks.query().then(({ held }) => held?.forEach(({ name }) => name && elsewhere(name)));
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

/** The call hears nothing while `audio` plays. */
export function quietWhilePlaying(audio: HTMLAudioElement): void {
  let over: (() => void) | undefined;
  audio.addEventListener("play", () => (over ??= quiet("listen")));
  for (const end of ["pause", "ended", "error", "emptied"]) {
    audio.addEventListener(end, () => {
      over?.();
      over = undefined;
    });
  }
}
