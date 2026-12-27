// Whether a message just drawn is on screen for this page's person (Codex #33381, #33383): the page is in front, no
// window covers the conversation nor a call has its place (on a phone, neither the Workspace nor the list of conversations does), and the
// message is in the list shown and within its view. Only the page knows: another room, another thread or sub-thread,
// a chain still in the room. The Hub holds a push back for one the page says it showed; the page's own notification
// asks the same.
import { chatClosed, dom, overChat, PHONE } from "./dom";
import { shownMessage } from "./text";

export function onScreen(seq: number): boolean {
  if (document.visibilityState !== "visible" || !document.hasFocus()) return false;
  if (document.querySelector("dialog[open]") !== null || chatClosed() || overChat()) return false;
  if (PHONE.matches && (!dom.pane.hidden || dom.app.classList.contains("phone-list"))) return false;
  const shown = shownMessage(seq);
  if (!shown) return false;
  const r = shown.getBoundingClientRect();
  const view = dom.messageScroll.getBoundingClientRect();
  return r.bottom > view.top && r.top < view.bottom;
}
