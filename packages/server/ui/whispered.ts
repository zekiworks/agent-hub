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

/** What was whispered into the message box, by the place whose draft it is in, until that is sent (Codex #44070). */
const drafts = new Map<string, string>();
export function whisperedIntoBox(place: string, words: string): void {
  drafts.set(place, `${drafts.get(place) ?? ""} ${words}`);
}
export const whisperSent = (place: string): boolean => drafts.delete(place);

const wordsOf = (text: string): string[] => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

/** Whether `text`, the draft of `place`, still has most of what was whispered into it: corrected, not written anew. */
export function hasWhisper(place: string, text: string): boolean {
  const said = wordsOf(drafts.get(place) ?? "");
  const there = new Set(wordsOf(text));
  return said.length > 0 && said.filter((word) => there.has(word)).length > said.length / 2;
}
