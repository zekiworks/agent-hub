// The link Copy on a file makes (Ümit #38444, #38480; file-copy.ts): no browser lets a page put a file on the clipboard,
// only a picture, so it is a link to the file's message that names the file (`<origin>/#/m/38418?file=f_…`). Pasted alone
// into a box that takes files, it attaches that file, already on the Hub; anywhere else it is a link that opens the
// file at its message (app.ts takeMessageLink).
import type { FileRef, Message } from "@agent-bus/protocol";
import { messageHash, onlyThisComputer, plainAddress } from "../message-link";
import { api, isGone } from "./api";
import { errorText } from "./format";

/**
 * The link to file `fileId` of message `seq`: never the file's own address, which carries a key. Copied at an address that
 * opens on this computer only (localhost), it names one of the Hub's others, if it has one: the link did not open
 * anywhere else (Ümit #44209).
 */
export function fileLink(seq: number, fileId: string): string {
  const elsewhere = onlyThisComputer(location.hostname) ? hubAddresses.find((address) => !onlyThisComputer(new URL(address).hostname)) : undefined;
  return (elsewhere ?? location.origin) + messageHash({ seq, fileId });
}

/**
 * The Hub's other addresses (GET /api/auth/state), the public ones first: a link copied at one of them pastes at another.
 */
let hubAddresses: readonly string[] = [];
export function setHubAddresses(addresses: readonly string[]): void {
  hubAddresses = addresses;
}

/** The message and file `text` names when it is a link fileLink made on this Hub (however an app wrote its marks), and nothing else. */
function parseFileLink(text: string): { seq: number; fileId: string } | undefined {
  const [, origin = "", seq, fileId = ""] = /^(https?:\/\/[^/?#\s]+)\/#\/m\/(\d{1,9})\?file=(f_\w+)$/.exec(plainAddress(text)) ?? [];
  return origin === location.origin || hubAddresses.includes(origin) ? { seq: Number(seq), fileId } : undefined;
}

/**
 * Takes over a paste into `box` that is a copied file's link alone: `attach` gets the file as the Hub has it, asked for
 * by its message, so its name, size and type never come from the clipboard and only who may read it gets it. The link
 * goes in as text at once and comes out when the file is known; when it is not available it stays, and `note` says so.
 * Anything done meanwhile keeps the link as plain text, without a word (Codex #38444): the box edited, sent, frozen,
 * closed or hidden, or its `place` (the room and thread it writes in) changed. Returns whether it took the paste.
 */
export function pasteFileLink(
  event: ClipboardEvent,
  box: HTMLTextAreaElement | HTMLInputElement,
  attach: (file: FileRef) => void,
  note: (text: string) => void,
  place: () => string = () => ""
): boolean {
  const data = event.clipboardData;
  const text = (data?.getData("text/plain") || data?.getData("text/uri-list") || "").trim();
  const link = parseFileLink(text);
  if (!link || box.readOnly) return false;
  event.preventDefault();
  const from = box.selectionStart ?? 0;
  insertText(box, text);
  // As it went in: a box with a length limit may have cut it.
  const to = box.selectionEnd ?? from;
  const [value, at] = [box.value, place()];
  const pending = new AbortController();
  const { signal } = pending;
  const cancel = (): void => pending.abort();
  box.addEventListener("input", cancel, { signal });
  box.form?.addEventListener("submit", cancel, { signal, capture: true });
  // Gone to another room or thread, also when back before the answer.
  window.addEventListener("hashchange", cancel, { signal });
  void (async () => {
    let file: FileRef | undefined;
    let why = "That file isn't available to you";
    try {
      const { message } = await api<{ message: Message }>(`/api/messages/${link.seq}`, { signal });
      file = [...message.files, ...(message.forwarded?.files ?? [])].find((f) => f.id === link.fileId);
    } catch (error) {
      if (!isGone(error)) why = `The file was not attached: ${errorText(error)}`;
    }
    // Changed without an event of its own: written by the page, or no longer on screen (its window closed).
    const left = signal.aborted || box.value !== value || place() !== at || box.readOnly || box.getClientRects().length === 0;
    cancel();
    if (left) return;
    if (!file) return note(why);
    removeText(box, from, to);
    attach(file);
  })();
  return true;
}

/** Takes `from`–`to` out of `box`; the cursor stays where it is in the rest, and the focus where it is on the page. */
function removeText(box: HTMLTextAreaElement | HTMLInputElement, from: number, to: number): void {
  if (from === to) return;
  if (document.activeElement !== box) {
    box.setRangeText("", from, to, "preserve");
    box.dispatchEvent(new Event("input", { bubbles: true }));
    return;
  }
  const moved = (at: number): number => (at <= from ? at : Math.max(from, at - (to - from)));
  const cursor = [moved(box.selectionStart ?? from), moved(box.selectionEnd ?? from)] as const;
  box.setSelectionRange(from, to);
  insertText(box, "");
  box.setSelectionRange(...cursor);
}

/**
 * Puts `text` in place of what is selected in `box`: by an editing command, so ⌘Z works; where that did nothing, or
 * another box has the focus (the command would write there), directly.
 */
export function insertText(box: HTMLTextAreaElement | HTMLInputElement, text: string): void {
  const { selectionStart: from, selectionEnd: to, value: before } = box;
  if (document.activeElement === box && document.execCommand(text ? "insertText" : "delete", false, text) && box.value !== before) return;
  box.setRangeText(text, from ?? 0, to ?? 0, "end");
  box.dispatchEvent(new Event("input", { bubbles: true }));
}
