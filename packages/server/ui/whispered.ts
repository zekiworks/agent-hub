// Which of my messages I said during a call into another room, so that only that room heard them (her drawing, Ümit
// #43688). It is about me and my call, so it is kept in this browser and nobody else is told.

const KEY = "agent-hub.whispered";
/** So many of the last ones. */
const KEPT = 300;
const seqs = new Set<number>(JSON.parse(localStorage.getItem(KEY) ?? "[]") as number[]);

export function markWhispered(seq: number): void {
  seqs.add(seq);
  localStorage.setItem(KEY, JSON.stringify([...seqs].slice(-KEPT)));
}

export const wasWhispered = (seq: number): boolean => seqs.has(seq);

/** The place whose message box has words that were whispered into it, until they are sent or cleared. */
let box: string | undefined;
export function whisperedIntoBox(place: string | undefined): void {
  box = place;
}
export const boxWhispered = (place: string): boolean => box === place;
