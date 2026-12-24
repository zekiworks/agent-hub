// A page that loaded an older website reloads to the one the Hub serves now (Ümit #19176: her Home Screen app showed,
// for hours, a website from before several fixes, so they looked undone). Checked at every state load: the start, and
// each reconnect after a deploy restarted the Hub. It reloads at once when nothing would be lost; while a message is
// being written, a window is open or a recording runs, it waits for the next time the page comes back into view, and
// says so with a button that reloads now.
import { inCallHere } from "./calls";
import { markPageClosed } from "./crashlog";
import { dom } from "./dom";
import { h } from "./html";
import { recordingNow } from "./voice";

let loaded: string | undefined;
let waiting = false;
let bar: HTMLElement | undefined;

/** Set just before a reload to a new website, so the reloaded page says it was updated (Ümit #19657: nothing at the top said so). */
const UPDATED_KEY = "agent-bus.justUpdated";
/**
 * The website version this browser last ran. An iPhone throws a Home Screen app's page away while it sits in the
 * background and starts it afresh on return, so the page never saw an older version to reload from and said nothing
 * (Ümit #20489); comparing with the version stored here still tells it was updated.
 */
const VERSION_KEY = "agent-bus.uiVersion";
const UPDATED_NOTE_MS = 6000;
let noted = false;

function reloadToNew(): void {
  sessionStorage.setItem(UPDATED_KEY, "1");
  markPageClosed();
  location.reload();
}

/** "Agent Hub updated itself…" for a few seconds, counted from when the page is in view (a page reloaded in the
 * background would otherwise show it to no one). */
function showUpdated(): void {
  if (noted) return;
  noted = true;
  const note = h("div", "update-bar update-done", "Agent Hub updated itself to the newest version");
  note.setAttribute("role", "status");
  document.body.append(note);
  const start = (): void => void setTimeout(() => note.remove(), UPDATED_NOTE_MS);
  if (document.visibilityState === "visible") return start();
  const onVisible = (): void => {
    if (document.visibilityState !== "visible") return;
    document.removeEventListener("visibilitychange", onVisible);
    start();
  };
  document.addEventListener("visibilitychange", onVisible);
}

if (sessionStorage.getItem(UPDATED_KEY) === "1") {
  sessionStorage.removeItem(UPDATED_KEY);
  showUpdated();
}

/**
 * Nothing would be lost: no window open, no recording, nothing playing, no one typing, no text in another box. Text in the message box is saved as a draft
 * on every key, so a page left in the background reloads with it (Ümit #19652: her desktop app, open but not in use,
 * never took the new website); only the page someone is typing in waits.
 */
function safeNow(): boolean {
  const typing = dom.input.value.trim() !== "" && document.hasFocus();
  // Other boxes (a bug's comment or form, a reply in the Workspace) keep no draft: their text would be lost (Ümit #32446).
  const unsaved = [...document.querySelectorAll("textarea")].some((box) => box !== dom.input && box.value.trim() !== "");
  const playing = [...document.querySelectorAll<HTMLMediaElement>("video, audio")].some((m) => !m.paused);
  return !typing && !unsaved && !playing && !document.querySelector("dialog[open]") && !recordingNow() && !inCallHere();
}

function reloadIfSafe(): boolean {
  // A voice call goes on while its page is in the background.
  if (inCallHere()) return false;
  if (document.visibilityState === "visible" && !safeNow()) return false;
  reloadToNew();
  return true;
}

document.addEventListener("visibilitychange", () => {
  if (waiting && document.visibilityState === "visible" && safeNow()) reloadToNew();
});

/** The website version in a state response: the first is the page's own; another one reloads the page. */
export function noteUiVersion(version: string | undefined): void {
  if (!version) return;
  if (loaded === undefined) {
    loaded = version;
    const before = localStorage.getItem(VERSION_KEY);
    localStorage.setItem(VERSION_KEY, version);
    if (before && before !== version) showUpdated();
    return;
  }
  if (version === loaded || waiting) return;
  if (reloadIfSafe()) return;
  waiting = true;
  bar = h("button", "update-bar", "Agent Hub was updated · Reload");
  bar.setAttribute("type", "button");
  bar.title = "Reload to the new version (what you are writing is kept as a draft)";
  bar.addEventListener("click", reloadToNew);
  document.body.append(bar);
}
