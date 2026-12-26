// ▶ next to ↩ Reply: the message read aloud by the bus's text-to-speech server (POST /api/speech: LFM3-Audio on
// bariton, good Turkish; phones' own voices often have none). ▶ plays, ⏸ pauses, ▶ again goes on. One at a time.
// It is read one sentence at a time, so the page can follow it as Hilde does: the sentence being read is highlighted
// exactly, and the word, estimated by its share of the sentence's audio, more strongly. The message is outlined; when
// it is off screen (scrolled away, another conversation open), a bar above the message box names it (⏸/▶, ■ stop, a
// link back to it). On screen, its own ⏸ is enough.
import { agentVoice, type AgentVoice, type Message } from "@agent-bus/protocol";
import { SESSION_KEY } from "./api";
import { showError } from "./composer";
import { dom } from "./dom";
import { errorText } from "./format";
import { hooks } from "./hooks";
import { h } from "./html";
import { setIcon } from "./icons";
import { quietBefore, quietWhilePlaying } from "./quiet";
import { state } from "./state";

/** ▶, ⏸, or "…" while the first sentence's audio is made; a name beside it (a phone's ⋯ row) stays. */
function face(button: HTMLElement, state: "play" | "pause" | "loading"): void {
  if (button.dataset.face === state) return;
  button.dataset.face = state;
  const label = button.querySelector(".msg-extra-label");
  if (state === "loading") button.textContent = "…";
  else setIcon(button, state);
  if (label) button.append(label);
}

/** A sentence of the message as shown: its place in the rendered text, and its audio once made. */
interface Sentence {
  start: number;
  end: number;
  text: string;
  audio?: Promise<string>;
}

/**
 * What is being read (or paused): a message (`seq`) or an opened file (Ümit #19494), by `key` ("m<seq>" or
 * "f<file id>"); `root` is where its text is shown (for the highlights), `label` names it in the bar.
 */
let current:
  | {
      key: string;
      seq?: number;
      label: string;
      /** An agent's message is read in its own voice (Ümit #42770). */
      voice: AgentVoice | undefined;
      root: () => HTMLElement | null;
      audio: HTMLAudioElement;
      sentences: Sentence[];
      index: number;
      loading: boolean;
    }
  | undefined;

/** The CSS Custom Highlight API (Chrome, Safari 17.2+, Firefox 140+); without it, only the bar and outline show. */
const HIGHLIGHTS = "highlights" in CSS ? CSS.highlights : undefined;
const canHighlight = typeof Highlight === "function" && HIGHLIGHTS !== undefined;

const bar = h("div", "speak-bar");
bar.setAttribute("role", "status");
bar.hidden = true;
dom.composer.prepend(bar);

function playing(): boolean {
  return !!current && !current.loading && !current.audio.paused;
}

/** Sentences of `text` with their offsets: up to . ! ? … or a line break, short ones joined to the next. */
/**
 * The sentences of `text` (offsets from `offset`): split at . ! ? … and line breaks; a piece under 25 characters joins
 * the next. Called per block (paragraph, list item, heading), so a sentence never runs from one block into the next:
 * a heading ending in ":" was read and highlighted together with the list item under it (Ümit, 15 Nov).
 */
function sentencesOf(text: string, offset = 0): Sentence[] {
  const out: Sentence[] = [];
  // A mark ends a sentence only before a space or the end: "v1.3", "Qwen3.5-4B" and "02:42" stay whole.
  const re = /(?:[^.!?…\n]|[.!?…](?![\s.!?…]|$))*(?:[.!?…]+|\n|$)/g;
  let pending: Sentence | undefined;
  for (const match of text.matchAll(re)) {
    const raw = match[0];
    if (raw === "") continue;
    const start = offset + (match.index ?? 0);
    const piece = { start, end: start + raw.length, text: raw };
    pending = pending ? { start: pending.start, end: piece.end, text: pending.text + raw } : piece;
    if (pending.text.trim().length >= 25) {
      if (pending.text.trim()) out.push(pending);
      pending = undefined;
    }
  }
  if (pending?.text.trim()) out.push(pending);
  return out;
}

/** The text of message `seq` as shown, or "" when it is not on screen. */
/** Blocks of rendered markdown (markdown.ts: paragraphs are div.md-p); a <br> inside one also breaks. */
const BLOCKS = "div.md-p, p, li, h1, h2, h3, h4, h5, h6, pre, blockquote, td, th";

/**
 * The sentences of a shown message, block by block. Offsets are into the element's textContent, which runs its blocks
 * together without a break ("Done and on the site:Small decision models…"), so blocks are found from its text nodes.
 */
function sentencesOfShown(root: HTMLElement): Sentence[] {
  const blocks: Array<{ start: number; text: string; block: Element | null }> = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
  let offset = 0;
  let broken = false;
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node.nodeType === Node.ELEMENT_NODE) {
      if ((node as Element).tagName === "BR") broken = true;
      continue;
    }
    const text = node.textContent ?? "";
    const block = node.parentElement?.closest(BLOCKS) ?? null;
    const last = blocks.at(-1);
    if (last && last.block === block && !broken) last.text += text;
    else blocks.push({ start: offset, text, block });
    broken = false;
    offset += text.length;
  }
  return blocks.flatMap((b) => sentencesOf(b.text, b.start));
}

/**
 * Message `seq`'s text where it shows: in the room, or in a list or page over or beside it (a bug's page, Bookmarks;
 * Ümit #39533), which come after the room in the document.
 */
function shownText(seq: number): HTMLElement | null {
  const all = [...document.querySelectorAll<HTMLElement>(`.msg[data-seq="${seq}"] > .msg-text`)];
  return all.findLast(inView) ?? all[0] ?? null;
}

/** A DOM Range over characters [start, end) of `root`'s text. */
function rangeOf(root: HTMLElement, start: number, end: number): Range | undefined {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const range = document.createRange();
  let offset = 0;
  let started = false;
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const length = node.textContent?.length ?? 0;
    if (!started && start <= offset + length) {
      range.setStart(node, Math.max(0, start - offset));
      started = true;
    }
    if (started && end <= offset + length) {
      range.setEnd(node, Math.max(0, end - offset));
      return range;
    }
    offset += length;
  }
  return undefined;
}

/** Highlights the sentence being read and the word estimated from how far its audio has played. */
function highlight(): void {
  if (!canHighlight || !HIGHLIGHTS) return;
  HIGHLIGHTS.delete("speak-sentence");
  HIGHLIGHTS.delete("speak-word");
  if (!current || current.loading) return;
  const sentence = current.sentences[current.index];
  const root = current.root();
  if (!sentence || !root) return;
  const range = rangeOf(root, sentence.start, sentence.end);
  if (range) HIGHLIGHTS.set("speak-sentence", new Highlight(range));
  const { duration, currentTime } = current.audio;
  if (!duration || !Number.isFinite(duration)) return;
  // The word whose share of the sentence's letters matches the share of its audio played.
  const at = sentence.start + Math.floor((currentTime / duration) * (sentence.end - sentence.start));
  const words = [...sentence.text.matchAll(/\S+/g)].map((m) => ({ start: sentence.start + (m.index ?? 0), end: sentence.start + (m.index ?? 0) + m[0].length }));
  const word = words.find((w) => at < w.end) ?? words[words.length - 1];
  const wordRange = word ? rangeOf(root, word.start, word.end) : undefined;
  if (wordRange) HIGHLIGHTS.set("speak-word", new Highlight(wordRange));
}

/** The ▶ buttons, the outline on the message, the highlights and the bar, from `current`. */
function show(): void {
  for (const el of document.querySelectorAll(".msg-speaking")) el.classList.remove("msg-speaking");
  // Anywhere on the page: a notification's ▶ too (toast.ts; Ümit #12766), and an opened file's.
  for (const b of document.querySelectorAll<HTMLButtonElement>(".msg-speak-btn")) {
    const mine = current?.key === b.dataset.speakKey;
    face(b, mine ? (current?.loading ? "loading" : playing() ? "pause" : "play") : "play");
    const title = mine ? (playing() ? "Pause" : "Go on reading") : "Read it aloud";
    if (b.title !== title) b.title = title;
    if (mine) b.closest(".msg")?.classList.add("msg-speaking");
  }
  highlight();
  if (!current) {
    bar.hidden = true;
    bar.replaceChildren();
    return;
  }
  const toggle = h("button", "msg-action-btn");
  face(toggle, current.loading ? "loading" : playing() ? "pause" : "play");
  toggle.type = "button";
  toggle.title = playing() ? "Pause" : "Go on reading";
  toggle.addEventListener("click", () => void togglePause());
  const stop = h("button", "msg-action-btn", "■");
  stop.type = "button";
  stop.title = "Stop reading";
  stop.addEventListener("click", forget);
  const find = h("button", "link-btn", current.label);
  find.type = "button";
  const seq = current.seq;
  find.title = seq === undefined ? "What is being read" : "Show the message being read";
  if (seq !== undefined) find.addEventListener("click", () => void hooks.showMessage(seq));
  const where = current.sentences.length > 1 ? ` (${current.index + 1}/${current.sentences.length})` : "";
  bar.replaceChildren(
    h("span", "", current.loading ? "Preparing to read " : playing() ? "Reading " : "Paused: "),
    find,
    h("span", "", where),
    toggle,
    stop
  );
  bar.hidden = onScreen();
}

function inView(el: HTMLElement): boolean {
  if (el.offsetParent === null) return false;
  const r = el.getBoundingClientRect();
  return r.bottom > 0 && r.top < window.innerHeight && r.right > 0 && r.left < window.innerWidth;
}

/** What is being read is on screen (a message in view; a file open in the Workspace). */
function onScreen(): boolean {
  const el = current?.root();
  return !!el && inView(el);
}

// Scrolling the message away, in the room or the Workspace, shows the bar; scrolling back hides it.
document.addEventListener("scroll", () => {
  if (current) bar.hidden = onScreen();
}, { passive: true, capture: true });

function forget(): void {
  if (current) {
    current.audio.pause();
    for (const s of current.sentences) void s.audio?.then((url) => URL.revokeObjectURL(url)).catch(() => undefined);
  }
  current = undefined;
  show();
}

async function togglePause(): Promise<void> {
  if (!current || current.loading) return;
  if (current.audio.paused) {
    const mine = current;
    await quietBefore(mine.audio);
    if (current === mine) await mine.audio.play();
  } else current.audio.pause();
  show();
}

export async function speech(text: string, voice?: AgentVoice): Promise<string> {
  const session = localStorage.getItem(SESSION_KEY);
  const res = await fetch("/api/speech", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(session ? { Authorization: `Bearer ${session}` } : {}) },
    body: JSON.stringify({ text, voice }),
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: string } | null;
    throw new Error(body?.error ?? `HTTP ${res.status}`);
  }
  return URL.createObjectURL(await res.blob());
}

/** Sentence `index`'s audio, asked for once (the next one is fetched while this one plays). */
function audioOf(sentence: Sentence, voice: AgentVoice | undefined): Promise<string> {
  sentence.audio ??= speech(sentence.text, voice);
  return sentence.audio;
}

/** Plays sentence `index` of the current message, then the next, until the last. */
async function playFrom(mine: NonNullable<typeof current>, index: number): Promise<void> {
  const sentence = mine.sentences[index];
  if (!sentence) {
    if (current === mine) forget();
    return;
  }
  mine.loading = true;
  mine.index = index;
  show();
  const url = await audioOf(sentence, mine.voice);
  if (current !== mine) return; // stopped, or another ▶ pressed meanwhile
  const next = mine.sentences[index + 1];
  if (next) void audioOf(next, mine.voice).catch(() => undefined);
  await quietBefore(mine.audio);
  if (current !== mine) return;
  mine.loading = false;
  mine.audio.src = url;
  await mine.audio.play();
  show();
}

/** After the message list is redrawn: the playing message keeps its outline, ⏸ and highlights. */
export function renderSpeaking(): void {
  show();
}

/**
 * A ▶ that reads `root()`'s text aloud (or `fallback` when it is not on screen), one reading at a time across the page;
 * pressed again it pauses and goes on.
 */
function speaker(key: string, label: string, root: () => HTMLElement | null, fallback: string, seq?: number, from?: string): HTMLButtonElement {
  const button = h("button", "msg-action-btn msg-speak-btn");
  face(button, current?.key === key && playing() ? "pause" : "play");
  button.setAttribute("aria-label", "Read it aloud");
  button.type = "button";
  button.dataset.speakKey = key;
  button.title = "Read it aloud";
  button.addEventListener("click", async () => {
    if (current?.key === key) return togglePause();
    forget();
    // The text as shown (without markdown signs), so what is highlighted is what is heard.
    const shown = root();
    const sentences = shown ? sentencesOfShown(shown) : sentencesOf(fallback);
    if (sentences.length === 0) return;
    // An Audio made inside the click may play after the await (Safari allows sound only from a user's gesture).
    const audio = new Audio();
    quietWhilePlaying(audio);
    const agent = state.participants.find((p) => p.id === from && p.kind === "agent");
    const mine = { key, ...(seq !== undefined ? { seq } : {}), label, voice: agent && agentVoice(agent.id, agent.settings.voice), root, audio, sentences, index: 0, loading: true };
    current = mine;
    audio.addEventListener("ended", () => current === mine && void playFrom(mine, mine.index + 1).catch(fail));
    audio.addEventListener("pause", show);
    audio.addEventListener("play", show);
    audio.addEventListener("timeupdate", highlight);
    const fail = (err: unknown) => {
      if (current === mine) forget();
      showError(`Could not read it aloud: ${errorText(err)}`);
    };
    await playFrom(mine, 0).catch(fail);
  });
  return button;
}

export function speakButton(message: Message): HTMLButtonElement {
  return speaker(`m${message.seq}`, `#${message.seq} @${message.from}`, () => shownText(message.seq), message.text, message.seq, message.from);
}

/** ▶ for an opened file (Ümit #19494): reads `root`, the file as shown, highlighting there like a message. */
export function speakFileButton(fileId: string, name: string, root: HTMLElement, text: string): HTMLButtonElement {
  return speaker(`f${fileId}`, name, () => (root.isConnected ? root : null), text);
}
