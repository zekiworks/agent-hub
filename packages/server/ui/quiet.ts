// While a call is on, what is said to the page or played by it for me alone is not for the call: its microphone is off
// meanwhile (calls.ts). A recording is (Ümit #43674), and so is a message read aloud or a voice message played, which the
// others would hear through my speaker (Ümit #43719).

export type Quiet = "record" | "listen";

/** What goes on in the recorder or the speaker reaches the call's sound a moment longer. */
const OVER_MS = 400;
const going: Quiet[] = [];
let changed = (): void => undefined;

/** `then` is called whenever `quietFor` may have changed. */
export function onQuiet(then: () => void): void {
  changed = then;
}

/** Why the call hears nothing now, if so. */
export const quietFor = (): Quiet | undefined => going.at(-1);

/** The call hears nothing until the answer is called. */
export function quiet(why: Quiet): () => void {
  going.push(why);
  changed();
  let over = false;
  return () => {
    if (over) return;
    over = true;
    setTimeout(() => {
      going.splice(going.lastIndexOf(why), 1);
      changed();
    }, OVER_MS);
  };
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
