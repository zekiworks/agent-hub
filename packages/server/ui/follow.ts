// A published page that keeps itself up to date while it is open (Can #44376: "I really want this to be automated"): its
// new file loads behind the one being read and takes its place once it is there. The reader's place goes along if the
// page keeps one; the page and this window say to each other:
//   to the old page   {type: "agent-hub:save"}            answered within 300 ms, else it is replaced without
//   from the old page {type: "agent-hub:state", state}    any JSON, at most 64 KB
//   to the new page   {type: "agent-hub:restore", state}  once it has loaded
// The page is a stranger's: what it says is handed on to its next file, and used for nothing else.
import type { PublishedVersion } from "@agent-bus/protocol";
import type { FileView } from "./files";

/** How long the page may take to say where the reader is. */
const SAVE_MS = 300;
const MAX_STATE_BYTES = 64 * 1024;
/** How long the new page has to put the reader back, and to take the focus if it does, before it is seen. */
const RESTORE_MS = 100;
/** A file that has not come by then has not come. */
const FETCH_MS = 60_000;
/** A page still loading something by then is shown as far as it is. */
const LOAD_MS = 10_000;

const after = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

/** Whether page `text` asks for it: `<meta name="agent-hub-follow" content="latest">` in its head. Parsed, never run. */
export function asksToFollow(text: string): boolean {
  const { head } = new DOMParser().parseFromString(text, "text/html");
  return [...head.querySelectorAll("meta")].some((meta) => meta.name.toLowerCase() === "agent-hub-follow" && meta.content.trim().toLowerCase() === "latest");
}

/** Whether `element` can be seen now (or by scrolling), in a browser tab that is. */
export function inSight(element: HTMLElement): boolean {
  return !document.hidden && element.checkVisibility();
}

const watched = new Map<Element, () => void>();
const watcher = new IntersectionObserver((entries) => {
  for (const { isIntersecting, target } of entries) if (isIntersecting) watched.get(target)?.();
});
document.addEventListener("visibilitychange", () => {
  for (const [element, seen] of [...watched]) if (inSight(element as HTMLElement)) seen();
});

/** Calls `seen` now if `element` is in sight, and each time it comes into sight again. */
export function whenSeen(element: HTMLElement, seen: () => void): void {
  watched.set(element, seen);
  // Observed again, it reports afresh.
  watcher.unobserve(element);
  watcher.observe(element);
}

export function forgetSeen(element: HTMLElement): void {
  watched.delete(element);
  watcher.unobserve(element);
}

/** A place that shows a published file and changes to its newest one by itself: a File tab, a version in Published. */
export interface Showing<View extends FileView = FileView> {
  /** What it shows now. */
  element(): HTMLElement | undefined;
  /** What it is to show instead; undefined when that is the newest. */
  newer(): PublishedVersion | undefined;
  view(version: PublishedVersion): Promise<View>;
  /** `view` is in the old one's place now. */
  took(view: View, version: PublishedVersion): void;
  busy?: boolean;
}

/**
 * Brings `place` up to date, if it is in sight: one file at a time, so that of several published in quick succession the
 * last one stays. One that does not come leaves what is shown; it is asked for again at the next change.
 */
export async function keepUp<View extends FileView>(place: Showing<View>): Promise<void> {
  if (place.busy) return;
  place.busy = true;
  let failed: string | undefined;
  try {
    for (;;) {
      const old = place.element();
      const version = place.newer();
      if (!old || !version || version.file.id === failed || !inSight(old)) return;
      try {
        const view = await place.view(version);
        if (await swap(old, view, () => place.element() === old && inSight(old))) place.took(view, version);
        else failed = version.file.id;
      } catch {
        failed = version.file.id;
      }
    }
  } finally {
    place.busy = false;
  }
}

const frameOf = (view: HTMLElement): HTMLIFrameElement | null => view.querySelector<HTMLIFrameElement>("iframe.doc-frame");
/** What in a file's view can have the focus, in the same order in the old one and the new. */
const stopsOf = (view: HTMLElement): HTMLElement[] => [...view.querySelectorAll<HTMLElement>("a, button, .doc-body, iframe")];

/**
 * Keeps the focus where the reader has it while `frame` is behind: no browser stops a page from taking it, as it loads or
 * when it hears where the reader was, out of the message box being written in. `look` gives it back; `end` stops that.
 */
function guardFocus(frame: HTMLIFrameElement): { look: () => void; end: () => void } {
  let held = document.activeElement;
  const look = (): void => {
    if (document.activeElement !== frame) held = document.activeElement;
    else if (held instanceof HTMLElement && held !== document.body) held.focus({ preventScroll: true });
    else frame.blur();
  };
  // A moment later: given back while the browser is still moving it, the box looked focused and the keys went on into the
  // page (Chrome).
  const taken = (): void => void setTimeout(look);
  const end = (): void => {
    document.removeEventListener("focusin", look);
    window.removeEventListener("blur", taken);
  };
  document.addEventListener("focusin", look);
  window.addEventListener("blur", taken);
  return { look, end };
}

/** Loads `next` behind `old` and puts it in its place; false, with nothing changed, when it is no longer `wanted`. */
async function swap(old: HTMLElement, { element: next, loaded }: FileView, wanted: () => boolean): Promise<boolean> {
  next.classList.add("doc-behind");
  // Its buttons are not to be reached with Tab yet.
  next.inert = true;
  // Where it stays: a frame that is moved loads again.
  old.after(next);
  let taken = false;
  let guard: ReturnType<typeof guardFocus> | undefined;
  try {
    await Promise.race([loaded, after(FETCH_MS).then(() => Promise.reject(new Error("The file did not come")))]);
    const [from, to] = [frameOf(old), frameOf(next)];
    if (to) {
      guard = guardFocus(to);
      await Promise.race([new Promise((done) => to.addEventListener("load", done, { once: true })), after(LOAD_MS)]);
      // It gets its size as it is drawn: before that it has nowhere to scroll to.
      await Promise.race([new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))), after(SAVE_MS)]);
      guard.look();
    }
    if (!wanted()) return false;
    const state = from && to ? await askState(from) : undefined;
    if (!wanted()) return false;
    if (from && to && document.activeElement === from) {
      // The reader is in the page, perhaps writing in its filter: the new one has the focus first, to give it there.
      guard?.end();
      guard = undefined;
      next.inert = false;
      to.focus({ preventScroll: true });
    }
    if (state !== undefined) to?.contentWindow?.postMessage({ type: "agent-hub:restore", state: JSON.parse(state) }, "*");
    if (to) await after(RESTORE_MS);
    if (!wanted()) return false;
    guard?.look();
    taken = true;
    const focused = stopsOf(old).indexOf(document.activeElement as HTMLElement);
    const scrolled = old.querySelector(".doc-body")?.scrollTop ?? 0;
    // As the reader had the old one: its source, and its ⋯ unfolded.
    if (from?.hidden) next.querySelector<HTMLElement>(".doc-source")?.click();
    if (old.querySelector(".doc-more-open")) next.querySelector<HTMLElement>(".doc-more > button")?.click();
    old.remove();
    next.classList.remove("doc-behind");
    next.inert = false;
    next.querySelector(".doc-body")!.scrollTop = scrolled;
    if (focused >= 0) stopsOf(next)[focused]?.focus({ preventScroll: true });
    return true;
  } finally {
    if (!taken) next.remove();
    guard?.end();
  }
}

/** Where the reader is, as the page in `frame` says it (JSON text); undefined when it says nothing in time, or too much. */
function askState(frame: HTMLIFrameElement): Promise<string | undefined> {
  const page = frame.contentWindow;
  return new Promise((resolve) => {
    const done = (state?: string): void => {
      clearTimeout(late);
      window.removeEventListener("message", hear);
      resolve(state);
    };
    const hear = (event: MessageEvent<{ type?: unknown; state?: unknown } | null>): void => {
      // Any page may post to this window: only this very one is heard.
      if (event.source !== page || event.data?.type !== "agent-hub:state") return;
      const state = jsonOf(event.data.state);
      if (state !== undefined) done(state);
    };
    const late = setTimeout(done, SAVE_MS);
    window.addEventListener("message", hear);
    page?.postMessage({ type: "agent-hub:save" }, "*");
  });
}

/** `state` as JSON; undefined when it is none, or more than MAX_STATE_BYTES. */
function jsonOf(state: unknown): string | undefined {
  try {
    const text = JSON.stringify(state) as string | undefined;
    return text !== undefined && new Blob([text]).size <= MAX_STATE_BYTES ? text : undefined;
  } catch {
    return undefined;
  }
}
