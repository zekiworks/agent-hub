import type { FileRef } from "@agent-bus/protocol";
import { fileUrl, withCurrentKey } from "./api";
import { fileReplacesApp, PHONE } from "./dom";
import { errorText } from "./format";
import { h } from "./html";
import { setIcon } from "./icons";

/** What an opened page shows, as a picture to share or save beside its file (files.ts; Ümit #44944). */
export interface AsPicture {
  /** Drawn on the tap, as the page then looks. */
  draw: () => Promise<Blob>;
  /** Says that it could not be `done`. */
  failed: (done: "copied" | "shared" | "saved") => void;
}
/** A picture waiting for its second tap is drawn anew after this long: the page may show something else by then. */
const PICTURE_MS = 15_000;

/** A file on its way to the share sheet. */
interface Held {
  path: string;
  state: "loading" | "ready";
  /** Fetching, or the share sheet is open. */
  busy: boolean;
  file?: File;
}
/**
 * The one file fetched for Share in a message's file row, by its address without the key. Apart from the button: a redraw
 * of the message (somebody read it) replaces that one, and the file fetched for it was lost without a word (Ümit #46103).
 * It belongs to the file: every row that shows it, in two messages too, says how far it is and can share it. Another
 * file's Share takes its place, and the earlier one's late answer or failure is then dropped (as `allFiles` below).
 */
let rowHeld: Held | undefined;
/** How each row's Share button on the page draws itself. */
const rowDraws = new WeakMap<HTMLButtonElement, () => void>();

function drawRowShares(): void {
  for (const button of document.querySelectorAll<HTMLButtonElement>("button.file-send-btn")) rowDraws.get(button)?.();
}

/**
 * Share the file, never its private URL. Some phones require a second tap after the download finishes; the button says
 * so in words, in a row too: only its colour changed there, and nothing seemed to happen (Ümit #46103). On a linked
 * video's card (`card`; Ümit #37690) it says Share in words, and `fetchFile` gets the video through the Hub whole. With
 * `picture`, `file` is that picture's name and kind.
 */
export function shareFileButton(
  file: Pick<FileRef, "name" | "mimeType">,
  url: string,
  surface: "row" | "viewer" | "card",
  fetchFile?: () => Promise<Blob>,
  picture?: AsPicture
): HTMLButtonElement | undefined {
  const viewer = surface === "viewer";
  const canShare = () => typeof navigator.share === "function" && navigator.canShare?.({ files: [new File([], file.name, { type: file.mimeType })] });
  if ((surface !== "row" || !PHONE.matches) && !canShare()) return undefined;
  const button = h("button", viewer ? "msg-action-btn doc-tool" : surface === "card" ? "link-video-btn" : "file-send-btn");
  button.type = "button";
  const title = picture ? "Share what the page shows as a picture" : `Share ${file.name} with another app`;
  const path = url.split("?")[0]!;
  let own: Held | undefined;
  const current = () => (surface !== "row" ? own : rowHeld?.path === path ? rowHeld : undefined);
  const hold = (held: Held | undefined): void => {
    if (surface === "row") rowHeld = held;
    else own = held;
  };
  function draw(): void {
    const held = current();
    const state = held?.state ?? "idle";
    const idle = picture ? "Share as a picture" : surface === "card" ? "Share" : "Share to another app";
    const label = state === "loading" ? (picture ? "Drawing the picture…" : "Getting the file…") : state === "ready" ? "Ready — tap Share again" : idle;
    setIcon(button, picture ? "image" : "share", surface === "row" && state === "idle" ? undefined : label);
    button.title = state === "idle" ? title : label;
    button.setAttribute("aria-label", state === "idle" && !viewer ? title : label);
    button.classList.toggle("file-share-ready", state === "ready");
    button.disabled = held?.busy ?? false;
  }
  if (surface === "row") rowDraws.set(button, draw);
  const show = surface === "row" ? drawRowShares : draw;
  draw();
  button.addEventListener("click", async (event) => {
    // Keep the viewer's menu open for the second tap on iPhone.
    event.stopPropagation();
    const held = current() ?? { path, state: "loading", busy: false };
    if (held.busy) return;
    if (!held.file && !canShare()) {
      const download = h("a");
      download.href = url;
      download.download = file.name;
      if (!viewer) {
        download.target = "_blank";
        download.rel = "noopener";
      }
      download.click();
      return;
    }
    held.busy = true;
    hold(held);
    show();
    try {
      if (!held.file) {
        let blob: Blob;
        if (picture) blob = await picture.draw();
        else if (fetchFile) blob = await fetchFile();
        else {
          const res = await fetch(withCurrentKey(url));
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          blob = await res.blob();
        }
        // Another file's Share took its place meanwhile.
        if (current() !== held) return;
        held.file = new File([blob], file.name, { type: file.mimeType });
        if (!button.isConnected) {
          // Drawn again meanwhile: the button now in its place says Ready. An opened file's went with it.
          if (surface === "row") held.state = "ready";
          else hold(undefined);
          return;
        }
      }
      // The file alone: with a title as well, the iPhone's Copy puts the name on the clipboard as a second item, so a
      // paste gave two things (in Agent Hub's box only the name), and other apps got the file twice (Ümit #28637, #29419).
      await navigator.share({ files: [held.file] });
      if (current() === held) hold(undefined);
    } catch (error) {
      if (current() !== held) return;
      if (held.file && error instanceof DOMException && error.name === "NotAllowedError") {
        held.state = "ready";
        if (picture)
          setTimeout(() => {
            if (current() !== held) return;
            hold(undefined);
            show();
          }, PICTURE_MS);
        return;
      }
      hold(undefined);
      if (error instanceof DOMException && error.name === "AbortError") return;
      if (picture) picture.failed("shared");
      else alert(`Could not share ${file.name}: ${errorText(error)}`);
    } finally {
      held.busy = false;
      show();
    }
  });
  return button;
}

/** Where the browser cannot share files: saves the picture as `name`. */
export function savePictureButton(name: string, picture: AsPicture): HTMLButtonElement {
  const button = h("button", "msg-action-btn doc-tool");
  button.type = "button";
  setIcon(button, "image", "Save as a picture");
  button.title = "Save what the page shows as a picture";
  button.setAttribute("aria-label", "Save as a picture");
  button.addEventListener("click", async () => {
    button.disabled = true;
    try {
      const save = h("a");
      save.href = URL.createObjectURL(await picture.draw());
      save.download = name;
      save.click();
      setTimeout(() => URL.revokeObjectURL(save.href), 60_000);
    } catch {
      picture.failed("saved");
    } finally {
      button.disabled = false;
    }
  });
  return button;
}

/** Saves `file` to this computer: an icon in the file's row, or in words ("card"). */
export function saveFileButton(file: FileRef, surface: "row" | "card", what = "file"): HTMLAnchorElement {
  const save = h("a", surface === "card" ? "link-video-btn" : "file-send-btn");
  save.href = fileUrl(file.id);
  save.download = file.name;
  setIcon(save, "download", surface === "card" ? `Save the ${what}` : undefined);
  save.title = `Save ${file.name} to this computer`;
  save.setAttribute("aria-label", `Save ${file.name}`);
  return save;
}

/**
 * The one message whose files are fetched for "Share all files", kept apart from its button, which a redraw replaces.
 * Each fetch has its own: a later one (another message's, or this one's again) replaces it, and the earlier one's late
 * answer, share or failure then leaves the later one alone (Codex #37504).
 */
let allFiles: { seq: number; files?: File[] } | undefined;
/** How each Share all files button on the page draws itself, so the one drawn again in its place shows the fetch too. */
const shareAllDraws = new WeakMap<HTMLButtonElement, () => void>();

function drawShareAllOf(seq: number): void {
  for (const button of document.querySelectorAll<HTMLButtonElement>(`.msg-share-all-btn[data-seq="${seq}"]`)) shareAllDraws.get(button)?.();
}

/** Each file downloads, as one file's Share does where the browser cannot share (one by one, where it allows that). */
function downloadEach(files: FileRef[]): void {
  for (const file of files) {
    const download = h("a");
    download.href = fileUrl(file.id);
    download.download = file.name;
    download.target = "_blank";
    download.rel = "noopener";
    download.click();
  }
}

/**
 * In a message with two or more files, ⋯ → "Share all files (7)": every file in one share sheet (Ümit #37402: seven demo
 * films to send on to WhatsApp, Mail or X, one Share each). As one file's Share, the files are fetched on the first tap
 * and shared on it while the browser still allows; otherwise the button says Ready and the next tap shares. Where the
 * browser cannot share files (Chrome on Linux), or refuses these (Chrome: more than 10 files or 50 MB together), the
 * files download instead.
 */
export function shareAllFilesButton(seq: number, files: FileRef[]): HTMLButtonElement | undefined {
  if (files.length < 2) return undefined;
  // Safari and Chrome look at neither the files' contents nor their kind here; those are checked when shared.
  const shareable = typeof navigator.share === "function" && !!navigator.canShare?.({ files: files.map((f) => new File([], f.name, { type: f.mimeType })) });
  const button = h("button", "msg-action-btn msg-share-all-btn");
  button.type = "button";
  button.dataset.seq = String(seq);
  const draw = () => {
    const mine = allFiles?.seq === seq ? allFiles : undefined;
    const state = !mine ? "idle" : mine.files ? "ready" : "loading";
    const label = state === "loading" ? "Getting the files…" : state === "ready" ? "Ready — tap Share again" : `Share all files (${files.length})`;
    // In words beside the icon: a phone has no hover to show the count or "tap Share again" (Codex #37504).
    setIcon(button, "share", label);
    button.title = state !== "idle" ? label : shareable ? `${label} with another app` : `${label}: this browser cannot share files, so they download one by one where it allows`;
    button.setAttribute("aria-label", label);
    button.classList.toggle("file-share-ready", state === "ready");
    button.disabled = state === "loading";
    // Its ⋯ stays open through the tap that only fetches, for the tap that shares (render.ts folds it on any other).
    if (shareable && state !== "ready") button.dataset.keepMenu = "";
    else delete button.dataset.keepMenu;
  };
  shareAllDraws.set(button, draw);
  draw();
  button.addEventListener("click", async (event) => {
    // Its icon is drawn again at once: the message took the tap for one on its text and closed its buttons.
    event.stopPropagation();
    let mine = allFiles?.seq === seq ? allFiles : undefined;
    const ready = mine?.files;
    if (!ready && !shareable) return downloadEach(files);
    try {
      let shared = ready;
      if (!shared) {
        const before = allFiles?.seq;
        mine = allFiles = { seq };
        // Another message's files waiting for their tap are let go: its button offers Share all files again.
        if (before !== undefined && before !== seq) drawShareAllOf(before);
        drawShareAllOf(seq);
        const fetched = await Promise.all(
          files.map(async (file) => {
            const res = await fetch(withCurrentKey(fileUrl(file.id)));
            if (!res.ok) throw new Error(`${file.name}: HTTP ${res.status}`);
            return new File([await res.blob()], file.name, { type: file.mimeType });
          })
        );
        // Another fetch took its place meanwhile.
        if (allFiles !== mine) return;
        mine.files = shared = fetched;
        // Drawn again meanwhile (a message arrived): the button now in its place says Ready.
        if (!button.isConnected) return;
      }
      button.disabled = true;
      // The files alone, as one file's Share: with a title the iPhone's Copy adds it as an item of its own.
      await navigator.share({ files: shared });
      if (allFiles === mine) allFiles = undefined;
    } catch (error) {
      const refused = error instanceof DOMException && error.name === "NotAllowedError";
      if (refused && ready) {
        // Shared right on its tap, so not refused for want of one: the browser does not take these files (Chrome:
        // more than 10, or 50 MB together).
        if (allFiles === mine) allFiles = undefined;
        downloadEach(files);
      } else if (allFiles === mine && !(refused && mine?.files)) {
        // A refusal right after the fetch only wants the next tap; anything else starts over. A fetch already replaced
        // by another says nothing.
        allFiles = undefined;
        if (!(error instanceof DOMException && error.name === "AbortError")) alert(`Could not share the files: ${errorText(error)}`);
      }
    } finally {
      drawShareAllOf(seq);
    }
  });
  return button;
}

/**
 * In a phone's Home Screen app a link to a file must never open: the file replaces the app with the system's file screen, which
 * has no Close or Back (Ümit #20475, #28898; a new tab does not help, the app keeps its own address in place). There a
 * tap hands the file to `share` instead, the share sheet with Save to Files, Save Video and the other apps. Elsewhere,
 * and for a link whose own click handler already acts (a readable file opening on the right), nothing changes. A Mac's
 * Dock app downloads, like Safari (Ümit #39400: a share sheet instead left her without the file).
 */
export function keepInApp(link: HTMLAnchorElement, share: () => void): void {
  link.addEventListener("click", (event) => {
    if (event.defaultPrevented || !fileReplacesApp()) return;
    event.preventDefault();
    share();
  });
}
