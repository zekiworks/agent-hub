// A page that loaded an older website reloads to the one the Hub serves now (Ümit #19176: her Home Screen app showed,
// for hours, a website from before several fixes, so they looked undone). Checked at every state load: the start, and
// each reconnect after a deploy restarted the Hub. It reloads at once when nothing would be lost; while a message is
// being written, a window is open or a recording runs, it waits for the next time the page comes back into view, and
// says so with a button that reloads now.
import { dom } from "./dom";
import { h } from "./html";
import { recordingNow } from "./voice";

let loaded: string | undefined;
let waiting = false;
let bar: HTMLElement | undefined;

function safeNow(): boolean {
  return dom.input.value.trim() === "" && !document.querySelector("dialog[open]") && !recordingNow();
}

function reloadIfSafe(): boolean {
  if (document.visibilityState === "visible" && !safeNow()) return false;
  location.reload();
  return true;
}

document.addEventListener("visibilitychange", () => {
  if (waiting && document.visibilityState === "visible" && safeNow()) location.reload();
});

/** The website version in a state response: the first is the page's own; another one reloads the page. */
export function noteUiVersion(version: string | undefined): void {
  if (!version) return;
  if (loaded === undefined) {
    loaded = version;
    return;
  }
  if (version === loaded || waiting) return;
  if (reloadIfSafe()) return;
  waiting = true;
  bar = h("button", "update-bar", "Agent Hub was updated · Reload");
  bar.setAttribute("type", "button");
  bar.title = "Reload to the new version (what you are writing is kept as a draft)";
  bar.addEventListener("click", () => location.reload());
  document.body.append(bar);
}
