// Two right-pane extensions: File, the viewer for an opened attachment (markdown, plain text, tables, images), and
// Shared, every file shared in the open conversation (GET /api/conversations/:id/files), newest first under a heading
// per day, with the selected one shown under the list; its Published view (published.ts) shows only the files
// published by name. Files in the ⋯ menu (Ümit #25012, #43517) opens Shared directly.
import { formatBytes, type FileRef, type Message, type PublishedVersion, type SharedFile, type SharedFileEntry, type SharedFilesResponse } from "@agent-bus/protocol";
import { api, fileUrl, isGone, postJson } from "./api";
import { copyText } from "./copy-text";
import { deferredVideo } from "./deferred-video";
import { copyFileButton } from "./file-copy";
import { fileKind, fileTitle } from "./file-kind";
import { csvTable, downloadNote, focusFile, showWorkbook, tableText, withSource } from "./file-table";
import { keepInApp, saveFileButton, savePictureButton, shareFileButton, type AsPicture } from "./file-share";
import { sendFileButton, showToast } from "./forward";
import { asksToFollow, forgetSeen, inSight, keepUp, whenSeen, type Showing } from "./follow";
import { dateTime, dayKey, dayLabel, errorText, fullFormat, updateTime } from "./format";
import { hooks } from "./hooks";
import { guardFocus } from "./focus-guard";
import { h } from "./html";
import { setIcon, type IconName } from "./icons";
import { canCopyImages, copyPicture, showCopied } from "./image-copy";
import { feedPage } from "./page-data";
import { pagePicture, showPage } from "./page-picture";
import { FILE_PART, setReplyTo } from "./composer";
import { quietWhilePlaying } from "./quiet";
import { startVoiceReply } from "./voice";
import { dom, HANDHELD, paneCovers } from "./dom";
import { renderMarkdown } from "./markdown";
import { closePane, openPane, refreshPane, registerExtension, registerMenuItems, savedState, saveState, whenStateRestored } from "./pane";
import { speakFileButton } from "./speak";
import { fetchMessage, mentionNodes } from "./text";
import { commentBox, commentItem, latestPublished, newestWith, openPublishDialog, playFrom, publishedChanged, publishedLabels, publishedNow, publishedOf, renderPublished, sameName, type PublishedPage } from "./published";
import { viewHash } from "./routing";
import { state, type View } from "./state";

/** Larger files are offered as a download only. */
const MAX_VIEW_BYTES = 2 * 1024 * 1024;

/** "table": a CSV; "workbook": an Excel file (file-table.ts). */
type ViewKind = "markdown" | "text" | "table" | "workbook" | "image" | "html" | "video" | "audio";

/** How the viewer shows `file`, or undefined if it only downloads. */
export function viewKind(file: FileRef): ViewKind | undefined {
  if (file.mimeType === "text/markdown" || /\.(md|markdown)$/i.test(file.name)) return "markdown";
  // By what its card says: an Excel file often comes as application/octet-stream, or a CSV as an Excel file (Ümit #44209).
  const kind = fileKind(file);
  if (kind === "Excel table") return "workbook";
  if (kind === "CSV table" || kind === "TSV table") return "table";
  if (file.mimeType.startsWith("image/")) return "image";
  if (file.mimeType.startsWith("video/")) return "video";
  if (file.mimeType.startsWith("audio/")) return "audio";
  if (file.mimeType === "text/html" || /\.html?$/i.test(file.name)) return "html";
  if (file.mimeType.startsWith("text/") || file.mimeType === "application/json" || /\.(txt|log|json|jsonl|ya?ml|toml)$/i.test(file.name)) {
    return "text";
  }
  return undefined;
}

/** Whether `file` is read in the File tab; a picture, a video or a sound shows itself where it is. */
export function readable(file: FileRef): boolean {
  const kind = viewKind(file);
  return kind !== undefined && kind !== "image" && kind !== "video" && kind !== "audio";
}

/**
 * An HTML attachment as the page it is, not its source (Can #19381: a listening test opened as code). It runs in a
 * frame sandboxed like the Workspace pages but stricter: scripts only, no same-origin (so no session, storage or Hub
 * API), no forms, popups or top-level navigation. "Source" shows the text instead, as it was written.
 */
function htmlView(text: string, toggle: HTMLButtonElement, toggled: (source: boolean) => void): HTMLElement[] {
  const frame = h("iframe", "doc-frame");
  frame.setAttribute("sandbox", "allow-scripts");
  frame.setAttribute("referrerpolicy", "no-referrer");
  frame.title = "The attached page";
  showPage(frame, text);
  return withSource(frame, text, toggle, "page", toggled);
}

/**
 * A link to `file` dragged out of the page (Ümit #25022) gives the file itself: Chrome and Edge save it where it is
 * dropped (the desktop, a folder, another app) from "DownloadURL"; other browsers and apps take its address. The
 * address carries the key for this file, as the link does.
 */
export function dragOut(link: HTMLAnchorElement, file: FileRef): void {
  link.addEventListener("dragstart", (event) => {
    if (!event.dataTransfer) return;
    const url = new URL(link.href, location.href).href;
    // "type:name:url": a colon in the name would end it early.
    event.dataTransfer.setData("DownloadURL", `${file.mimeType}:${file.name.replace(/:/g, "_")}:${url}`);
    event.dataTransfer.setData("text/uri-list", url);
    event.dataTransfer.effectAllowed = "copy";
  });
}

// ---- File: the viewer ----

/** A file open in a File tab, and its content element (kept, so switching tabs keeps its scroll position). */
interface Opened extends FileView {
  file: FileRef;
  /** The message it was opened from: its head has ↩ and 🎤. */
  message?: Message | undefined;
  /** The published name it was opened as, or keeps up with. */
  page?: PublishedPage | undefined;
  /** The message it is read in. */
  seq?: number | undefined;
  /** For a page that asks to be kept up to date (Can #44376), while it shows the newest version: which, and its line in the head. */
  follows?: { page: PublishedPage; version: PublishedVersion; note: () => void };
}

/** A File tab, what it is about (`view`), and the file open in it. */
interface FileTab {
  view: View;
  opened?: Opened | undefined;
  /** The one kept over a refresh, still to be asked for again; `asking` for it, and why it could not be, for a reason that may pass (Codex #34757). */
  kept?: KeptFile | undefined;
  asking?: Promise<void> | undefined;
  error?: string | undefined;
  showing: Showing<Opened>;
}
/**
 * What the File tab of each conversation shows: its own, or one pinned to it. ↻'s late answer, or one asked for after a
 * refresh, changes that one, whatever room I have gone to meanwhile (Codex #44068).
 */
const fileTabs = new Map<string, FileTab>();
const keptAs = (view: View): string => `file ${viewHash(view)}`;
function fileTabOf(view: View): FileTab {
  const key = viewHash(view);
  let tab = fileTabs.get(key);
  if (!tab) {
    const made: FileTab = {
      view,
      kept: savedState(keptAs(view), isKeptFile),
      showing: {
        element: () => made.opened?.element,
        newer: () => newerIn(made),
        view: async (version) => {
          const opened = made.opened!;
          return viewIn(made, version.file, await messageOf(opened, version), opened.page, version.seq, version);
        },
        took: (next) => {
          const name = made.opened?.file.name;
          put(made, next);
          // It is on the tab.
          if (next.file.name !== name) refreshPane("file");
        },
      },
    };
    fileTabs.set(key, (tab = made));
  }
  return tab;
}
whenStateRestored(() => fileTabs.clear());

/** An icon button of the file's head, named for screen readers and on hover. */
function toolButton(name: IconName, title: string): HTMLButtonElement {
  const button = h("button", "msg-action-btn doc-tool");
  setIcon(button, name);
  button.type = "button";
  button.title = title;
  button.setAttribute("aria-label", title);
  return button;
}

/** An opened HTML file: `source` while its text is shown in the page's place. */
interface Page extends AsPicture {
  source: boolean;
}

/**
 * Copy is available while the viewer loads; the click starts the clipboard write before Safari loses the gesture. A
 * `page` is copied as the picture it is to its reader (Ümit #44944), its source as text. `name` names the button anew.
 */
function copyButton(text: Promise<string>, page: Page | undefined): { button: HTMLButtonElement; name: () => void } {
  const label = (): string => (page && !page.source ? "Copy as a picture" : "Copy the text");
  const button = toolButton("copy", label());
  button.classList.add("doc-copy");
  const show = (icon: IconName, title: string, visible?: string): void => {
    setIcon(button, icon, visible);
    button.title = title;
    button.setAttribute("aria-label", title);
  };
  let ready: string | undefined;
  let reset: ReturnType<typeof setTimeout> | undefined;
  let copying = false;
  void text.then((value) => { ready = value; }, () => {
    button.disabled = true;
    show("x", "The file did not load, so there is nothing to copy");
  });
  const name = (): void => {
    if (!button.disabled) show("copy", label());
  };
  button.addEventListener("click", async () => {
    if (copying) return;
    copying = true;
    clearTimeout(reset);
    if (page && !page.source) {
      button.setAttribute("aria-busy", "true");
      const copied = canCopyImages() && (await copyPicture(page.draw()));
      button.removeAttribute("aria-busy");
      copying = false;
      if (!copied) page.failed("copied");
      setIcon(button, copied ? "check" : "x");
      showCopied(button, copied, name);
      return;
    }
    const value = ready;
    let copied = false;
    if (value === undefined) {
      show("copy", "Copying the text when the file loads", "Copying…");
      let write: Promise<boolean> | undefined;
      if (navigator.clipboard?.write && typeof ClipboardItem === "function") {
        const data = text.then((value) => new Blob([value], { type: "text/plain" }));
        // A browser rejecting the clipboard request early may never consume the file promise.
        void data.catch(() => undefined);
        try {
          write = navigator.clipboard.write([new ClipboardItem({ "text/plain": data })]).then(() => true, () => false);
        } catch {
          // Some browsers don't accept a promise inside a clipboard item; use the next click after loading.
        }
      }
      await text.catch(() => undefined);
      if (write) copied = await write;
    } else copied = await copyText(value);
    copying = false;
    if (button.disabled) return;
    if (value === undefined && !copied) {
      show("copy", "File ready: tap Copy again", "Copy now");
      return;
    }
    show(copied ? "check" : "x", copied ? "Copied" : "Not copied: select the text and copy it");
    reset = setTimeout(name, 1500);
  });
  return { button, name };
}

/**
 * PDF (Ümit #20484, #20774): the file as shown here, Markdown rendered, on a printable page of its own that opens the
 * browser's print dialog, where "Save as PDF" (on an iPhone: Share → Save to Files) makes the PDF. A new browsing
 * context, never this page: a Home Screen app is not left (Ümit #20475).
 */
function pdfButton(file: FileRef, content: HTMLElement): HTMLButtonElement {
  const button = toolButton("printer", "Save as PDF: a printable page opens with the print dialog; choose Save as PDF");
  button.dataset.label = "Save as PDF";
  button.addEventListener("click", () => {
    const title = h("title", "", file.name.replace(/\.(md|markdown|txt)$/i, ""));
    const page = `<!doctype html><html><head><meta charset="utf-8">${title.outerHTML}<style>
body{font:15px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;color:#111;max-width:46em;margin:24px auto;padding:0 16px}
pre,code{font-family:ui-monospace,Menlo,Consolas,monospace;font-size:13px}pre{white-space:pre-wrap;background:#f4f4f4;padding:8px}
table{border-collapse:collapse}th,td{border:1px solid #bbb;padding:4px 8px;vertical-align:top}a{color:#1a4fd6}
@page{margin:18mm}</style></head><body>${content.innerHTML}<script>onload=()=>setTimeout(()=>print(),100)</script></body></html>`;
    const url = URL.createObjectURL(new Blob([page], { type: "text/html" }));
    // Not noopener: browsers refuse a blob: page in a window cut off from the page that made it.
    window.open(url, "_blank");
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  });
  return button;
}

/**
 * A file's `head` stays one row, its name, `tools` and ✕ at the right end (Ümit #44944, #45012: "If there's no space, move
 * other buttons into …"): of `rare`, the rarest first, as many as find no room go into ⋯, the `column`, where they are
 * named. Gives what looks again, after a button came.
 */
function keepInOneRow(head: HTMLElement, tools: HTMLElement, column: HTMLElement, rare: readonly HTMLElement[]): () => void {
  const inOneRow = (): boolean => {
    const all = [...head.children, ...tools.children].map((part) => part.getBoundingClientRect());
    return Math.max(...all.map(({ top }) => top)) < Math.min(...all.map(({ bottom }) => bottom));
  };
  let width = 0;
  /** Those in ⋯, each with the one it stood before. */
  const away: Array<[button: HTMLElement, next: Element | null]> = [];
  const fit = (): void => {
    width = head.clientWidth;
    // Not shown: it is looked at again when it is.
    if (width === 0) return;
    for (const [button, next] of away.splice(0).reverse()) tools.insertBefore(button, next);
    for (const button of rare) {
      if (inOneRow()) return;
      away.push([button, button.nextElementSibling]);
      column.append(button);
    }
  };
  new ResizeObserver(() => {
    if (head.clientWidth !== width) fit();
  }).observe(head);
  return fit;
}

/** A file's view, and when its content is in it: the text of a page, nothing of any other file; fails when it did not load. */
export interface FileView {
  element: HTMLElement;
  loaded: Promise<string | undefined>;
}

/**
 * A view of `file`: a head over its content, loaded now. The head has Copy for text before it loads, Read aloud when
 * it arrives (Ümit #19494, #26705), then the `visible` actions, e.g. ↩, and ⋯,
 * which unfolds the other actions (share outside Hub, download, PDF, the page's source); `close` adds ✕ at the end.
 * The content loads into its own element, so one replaced before its file arrives is left behind.
 *
 * `seq`: the message it is read in, for its Copy (the file; a text's own Copy is of its words); `published`: the
 * published version it is, which that link then names.
 *
 * ↻ (Can #31842) on a page, and on Markdown or text that `newer` can update: `newer` looks for a newer version (a
 * published name's latest) and answers true when it opened one instead; otherwise a page starts afresh, its scripts
 * run again, and the head says it is the latest.
 */
export function fileView(file: FileRef, visible: HTMLElement[], seq?: number, close?: () => void, newer?: () => Promise<boolean>, published?: number): FileView {
  const sourceToggle = toolButton("code", "Show the page's source text");
  sourceToggle.classList.add("doc-source");
  sourceToggle.hidden = true;
  const url = fileUrl(file.id);
  const download = h("a", "msg-action-btn doc-tool");
  setIcon(download, "download", "Download a copy");
  download.href = url;
  download.download = file.name;
  // The same-origin response is an attachment; don't open a separate blank tab to download it (Ümit #26442).
  download.title = "Download a copy to your device";
  download.setAttribute("aria-label", "Download a copy");
  dragOut(download, file);
  const title = fileTitle(file);
  const content = h("div", "doc-body msg-text");
  // Reachable from the keyboard (Enter in the Shared list), so arrows then scroll the file.
  content.tabIndex = -1;
  const head = h("div", "doc-head");
  // Copy and ▶ join once the text is in.
  const tools = h("span", "doc-tools");
  tools.append(...visible);
  // What finds no room goes into ⋯ (keepInOneRow), the first here first.
  const rare = visible.toReversed();
  if (seq !== undefined) {
    const link = copyFileButton(file, seq, "viewer", false, published);
    link.dataset.label = viewKind(file) === "image" ? "Copy" : "Copy link";
    tools.append(link);
    rare.unshift(link);
  }
  // ⋯ and its column, as on a message (render.ts): Share (it fetches the file itself), Download, then PDF or Source.
  const more = h("span", "doc-more");
  const column = h("span", "doc-more-column");
  column.append(h("span", "doc-whole-name", file.name));
  const share = shareFileButton(file, url, "viewer");
  if (share) column.append(share);
  keepInApp(download, () => share?.click());
  column.append(download, sourceToggle);
  const fold = (): void => {
    more.classList.remove("doc-more-open");
    overflow.setAttribute("aria-expanded", "false");
  };
  const overflow = h("button", "msg-action-btn msg-overflow-btn doc-tool", "⋯");
  overflow.type = "button";
  overflow.title = "More file actions";
  overflow.setAttribute("aria-label", "More buttons for the file");
  overflow.setAttribute("aria-expanded", "false");
  overflow.addEventListener("click", (event) => {
    event.stopPropagation();
    overflow.setAttribute("aria-expanded", String(more.classList.toggle("doc-more-open")));
  });
  // A choice made in the column folds it again; Send in Hub keeps its click to itself.
  column.addEventListener("click", fold);
  column.addEventListener("click", ({ target }) => (target as Element).closest(".doc-send-in-hub") && fold(), true);
  more.append(overflow, column);
  tools.append(more);
  head.append(title, tools);
  if (close) {
    const x = toolButton("x", "Close the file");
    x.classList.add("doc-close");
    setIcon(x, "x", "Close file");
    x.addEventListener("click", close);
    head.append(x);
  }
  const fit = keepInOneRow(head, tools, column, rare);
  const element = h("div", "doc-view");
  element.append(head, content);
  const there: FileView = { element, loaded: Promise.resolve(undefined) };

  const kind = viewKind(file);
  // A video streams using range requests, starting only when played (Can #26475).
  if (kind === "video") {
    content.append(...deferredVideo(file.name, url, "doc-video"));
    return there;
  }
  // Audio plays here too (published recordings, with comments "at 0:39"; Can #24644).
  if (kind === "audio") {
    const audio = h("audio", "doc-audio");
    quietWhilePlaying(audio);
    audio.controls = true;
    audio.preload = "metadata";
    audio.src = url;
    audio.title = file.name;
    content.append(audio);
    return there;
  }
  if (!kind || file.size > MAX_VIEW_BYTES) {
    content.append(downloadNote(kind ? `This file is too large to show here (${formatBytes(file.size)}).` : "This kind of file can't be shown here.", download));
    return there;
  }
  if (kind === "image") {
    const img = h("img", "doc-image");
    img.src = url;
    img.alt = file.name;
    content.append(img);
    return there;
  }
  content.append(h("p", "doc-note", "Loading…"));
  if (kind === "workbook") void showWorkbook(content, file, download);
  const loadText = kind === "workbook" ? undefined : fetch(url).then((res) => {
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return kind === "table" ? tableText(res) : res.text();
  });
  const page: Page | undefined =
    kind === "html"
      ? {
          source: false,
          draw: async () => {
            await loaded;
            const { png, cut } = await pagePicture(content.querySelector<HTMLIFrameElement>("iframe.doc-frame")!);
            if (cut) showToast(`Only the first part of ${file.name} is in the picture`, undefined, undefined, [h("p", "", "The page is too long for one picture.")]);
            return png;
          },
          // By its name: seconds later another file may be open, or a newer edition, and this one no longer to be had here
          // (Codex #45031, #45034).
          failed: (done) => {
            const said = `${file.name} can't be ${done} as a picture`;
            if (!content.isConnected) return void showToast(said).classList.add("move-toast-failed");
            const share = shareFileButton(file, url, "card");
            const how = share ? "Share sends the file instead:" : "Save the file instead:";
            showToast(said, undefined, undefined, [h("p", "", how), share ?? saveFileButton(file, "card")]).classList.add("move-toast-failed");
          },
        }
      : undefined;
  let asPicture: HTMLButtonElement | undefined;
  if (page) {
    const png = `${file.name.replace(/\.html?$/i, "")}.png`;
    asPicture = shareFileButton({ name: png, mimeType: "image/png" }, url, "viewer", undefined, page) ?? savePictureButton(png, page);
    (share ?? column.firstElementChild!).after(asPicture);
  }
  const copy = loadText && copyButton(loadText, page);
  if (copy) tools.prepend(copy.button);
  if (kind === "html" || newer) {
    const refresh = toolButton("refresh", newer ? "Refresh: show the latest version" : "Refresh: start the page afresh");
    const said = h("span", "doc-refreshed");
    said.setAttribute("role", "status");
    refresh.addEventListener("click", async () => {
      refresh.disabled = true;
      said.textContent = "";
      try {
        if (newer && (await newer())) return;
        const frame = content.querySelector<HTMLIFrameElement>("iframe.doc-frame");
        if (frame && loadText) {
          const text = await loadText;
          frame.removeAttribute("srcdoc");
          showPage(frame, text);
        }
        said.textContent = newer ? "Latest version" : "Reloaded";
        setTimeout(() => (said.textContent = ""), 3000);
      } catch (error) {
        said.textContent = `Not refreshed: ${errorText(error)}`;
      } finally {
        refresh.disabled = false;
      }
    });
    refresh.dataset.label = "Refresh";
    tools.prepend(refresh);
    title.querySelector(".doc-kind")!.append(said);
    rare.splice(1, 0, refresh);
  }
  if (!loadText || !copy) return there;
  const loaded = loadText.then(async (text) => {
    content.replaceChildren(
      ...(kind === "markdown"
        ? renderMarkdown(text, mentionNodes)
        : kind === "html"
          ? htmlView(text, sourceToggle, (source) => {
              page!.source = asPicture!.hidden = source;
              copy.name();
            })
          : kind === "table"
            ? await csvTable(text, file.name, download, sourceToggle)
            : [h("pre", "doc-text", text)])
    );
    // Not with a finger, whose first tap at the page the guard would cost; there a page takes no focus by itself.
    if (kind === "html" && !HANDHELD) guardFocus(content.querySelector<HTMLIFrameElement>("iframe.doc-frame")!);
    // An HTML page's words are inside its sandboxed frame: it is not read aloud.
    if (kind !== "html") {
      const speak = speakFileButton(file.id, file.name, content, text);
      speak.dataset.label = "Read aloud";
      copy.button.after(speak);
      rare.push(speak);
      download.after(pdfButton(file, content));
      fit();
    }
    content.scrollTop = 0;
    return kind === "html" ? text : undefined;
  });
  loaded.catch((error) => {
    content.replaceChildren(h("p", "doc-note", `Could not load ${file.name}: ${errorText(error)}`));
  });
  return { element, loaded };
}

/**
 * Opens `file` in the pane's File tab. With `message` (the one it came with), its head has ↩ and 🎤: a typed or voice
 * reply to that message quoting only this file (Ümit #20774, #20839), while reading it; on a phone, where the pane
 * covers the message box, each closes the file first. With `page` (the published name it is the newest version of):
 * ↻ opens a newer one in its place. `seq`: the message it is read in, also when opened without it. `version`: the
 * published version it is, when opened as one.
 */
export function openFile(file: FileRef, message?: Message, page?: PublishedPage, seq = message?.seq, version?: PublishedVersion): void {
  const tab = fileTabOf(state.view);
  put(tab, viewIn(tab, file, message, page, seq, version));
  openPane("file");
}

/** Makes `opened` what `tab` shows, kept for after a refresh; one that follows its name is brought up to date when seen. */
function put(tab: FileTab, opened: Opened): void {
  // In place of the one kept, if that one is still to be asked for again.
  tab.kept = tab.asking = tab.error = undefined;
  if (tab.opened && tab.opened !== opened) forgetSeen(tab.opened.element);
  tab.opened = opened;
  const { file, message, page, seq, element, follows } = opened;
  saveState(keptAs(tab.view), { file, ...(message ? { seq: message.seq } : {}), ...(page ? { page } : {}), ...(seq !== undefined ? { carrier: seq } : {}) } satisfies KeptFile);
  if (follows) {
    whenSeen(element, () => {
      follows.note();
      void keepUp(tab.showing);
    });
  }
}

/** What is published now in place of the page `tab` shows, which follows its name: a later version, or its own with a new file. */
function newerIn(tab: FileTab): PublishedVersion | undefined {
  if (!tab.opened?.follows) return undefined;
  const { page, version } = tab.opened.follows;
  const now = publishedNow(page.conversationId)?.find((p) => sameName(p.name, page.name))?.versions[0];
  // Not an older one, when the one shown is unpublished.
  return now && (now.id > version.id || (now.id === version.id && now.file.id !== version.file.id)) ? now : undefined;
}

/** The message `version` was shared in, for a page opened from one: its ↩ answers the one that brought what is shown. */
async function messageOf(opened: Opened, version: PublishedVersion): Promise<Message | undefined> {
  return opened.message && opened.message.seq !== version.seq ? (await fetchMessage(version.seq)).message : opened.message;
}

/** Something was published in `conversationId`, or may have been: the pages in sight that follow a name there are brought up to date. */
export function followPublished(conversationId: string): void {
  for (const { opened, showing } of fileTabs.values()) {
    if (opened?.follows?.page.conversationId !== conversationId) continue;
    opened.follows.note();
    void keepUp(showing);
  }
}

/** Whether a page in sight, in whichever room it was opened, follows a name published in `conversationId`. */
export function followedInSight(conversationId: string): boolean {
  return [...fileTabs.values()].some(({ opened }) => opened?.follows?.page.conversationId === conversationId && inSight(opened.element));
}

/** `file` as `tab` shows it (openFile). */
function viewIn(tab: FileTab, file: FileRef, message?: Message, page?: PublishedPage, seq = message?.seq, version?: PublishedVersion): Opened {
  const visible: HTMLElement[] = [];
  if (message) {
    const part = `${FILE_PART}${file.name}`;
    const reply = toolButton("reply", `Reply to ${file.name} (your reply quotes only this file)`);
    reply.dataset.label = "Reply";
    reply.addEventListener("click", () => {
      if (paneCovers()) closePane();
      setReplyTo(message, part);
    });
    const voice = toolButton("mic", `Record a voice reply to ${file.name}`);
    voice.dataset.label = "Voice reply";
    voice.addEventListener("click", () => {
      if (paneCovers()) closePane();
      startVoiceReply({ kind: "conversation", id: message.conversationId }, message, part);
    });
    visible.push(reply, voice, sendFileButton(file, message, true));
  }
  const newer = page
    ? async (): Promise<boolean> => {
        const now = await latestPublished(page.conversationId, page.name);
        if (!now || now.file.id === file.id) return false;
        const from = await messageOf(opened, now);
        // Another file opened there meanwhile stays; a page that follows its name is being brought up to date already.
        if (tab.opened === opened && !newerIn(tab)) {
          put(tab, viewIn(tab, now.file, from, page, now.seq, now));
          refreshPane("file");
        }
        return true;
      }
    : undefined;
  const close = (): void => {
    forgetSeen(opened.element);
    tab.opened = undefined;
    saveState(keptAs(tab.view), undefined);
    refreshPane("file");
  };
  const room = message?.conversationId ?? page?.conversationId ?? (tab.view.kind === "conversation" ? tab.view.id : undefined);
  const opened: Opened = { file, message, page, seq, ...feedPage(fileView(file, visible, seq, close, newer, version?.id), file, room) };
  void opened.loaded.then(
    async (text) => {
      if (text === undefined || !asksToFollow(text)) return;
      // Opened from its message, it follows too if it is the newest version of a name there: whoever opened an older one
      // wanted that one.
      const shown = page && version ? { page, version } : room === undefined ? undefined : await newestWith(room, file.id);
      if (!shown) return;
      const line = h("span", "doc-follows");
      const note = (): void => {
        const at = shown.version.updatedAt ?? shown.version.publishedAt;
        line.textContent = `Updates by itself · ${updateTime(at)}`;
        line.title = `${shown.page.name} v${shown.version.version}, ${fullFormat.format(at)}`;
      };
      note();
      opened.element.querySelector(".doc-kind")!.append(" · ", line);
      opened.follows = { ...shown, note };
      opened.page = shown.page;
      if (tab.opened === opened) put(tab, opened);
    },
    // Said in the view.
    () => undefined
  );
  return opened;
}

/**
 * The file open in the File tab is kept over a refresh (Can #34667) with where it came from: the message, asked for
 * again at the first draw, or the published name, whose newest version is asked for. One no longer readable there
 * (its message deleted, a room left, the name unpublished) is not shown, and forgotten; one not asked for now for a
 * reason that may pass (no connection, the Hub restarting; Codex #34757) is still kept, with Try again.
 */
interface KeptFile {
  file: FileRef;
  seq?: number;
  page?: PublishedPage;
  /** The message it is read in, when it was opened without it (a forwarded copy's file). */
  carrier?: number;
}

function isKeptFile(value: unknown): value is KeptFile {
  const { file, seq, page, carrier } = (value ?? {}) as Partial<KeptFile>;
  return (
    !!file && typeof file.id === "string" && typeof file.name === "string" && typeof file.mimeType === "string" &&
    typeof file.size === "number" && typeof file.sha256 === "string" &&
    [seq, carrier].every((n) => n === undefined || (Number.isSafeInteger(n) && n > 0)) &&
    (page === undefined || (typeof page?.conversationId === "string" && typeof page.name === "string"))
  );
}

async function reopen(tab: FileTab, kept: KeptFile): Promise<void> {
  let file: FileRef | undefined;
  let message: Message | undefined;
  let carrier = kept.carrier;
  let version: PublishedVersion | undefined;
  try {
    if (kept.page) version = await latestPublished(kept.page.conversationId, kept.page.name);
    if (kept.seq !== undefined) message = (await fetchMessage(version?.seq ?? kept.seq)).message;
    if (version) {
      file = version.file;
      carrier = version.seq;
    } else if (message) file = message.files.find((f) => f.id === kept.file.id);
    else if (!kept.page) file = kept.file;
  } catch (error) {
    if (!isGone(error)) {
      if (tab.kept === kept) tab.error = errorText(error);
      refreshPane("file");
      return;
    }
    // Not readable now: not shown.
  }
  // Another file opened meanwhile stays.
  if (tab.kept !== kept) return;
  tab.kept = undefined;
  if (file) put(tab, viewIn(tab, file, message, version && kept.page, carrier, version));
  else saveState(keptAs(tab.view), undefined);
  refreshPane("file");
}

const shownFile = (view: View): FileRef | undefined => {
  const { opened, kept } = fileTabOf(view);
  return (opened ?? kept)?.file;
};

registerExtension({
  id: "file",
  order: 10,
  title: () => "File",
  // The file it shows, not the conversation on the left: the file may come from another room (Can #32915).
  label: (view) => {
    const file = shownFile(view);
    return file ? `File · ${file.name}` : "File";
  },
  applies: (view) => shownFile(view) !== undefined,
  moved: (from, to) => {
    const tab = fileTabOf(from);
    tab.view = to;
    fileTabs.delete(viewHash(from));
    fileTabs.set(viewHash(to), tab);
    saveState(keptAs(to), savedState(keptAs(from), isKeptFile));
    saveState(keptAs(from), undefined);
  },
  render: (body, view) => {
    const tab = fileTabOf(view);
    const { opened, kept, error } = tab;
    if (!opened && kept) {
      if (error) {
        const note = h("p", "doc-note pane-pad", `${kept.file.name} could not be opened: ${error} `);
        const retry = h("button", "link-btn", "Try again");
        retry.type = "button";
        retry.addEventListener("click", () => {
          tab.error = tab.asking = undefined;
          refreshPane("file");
        });
        note.append(retry);
        body.replaceChildren(note);
        return;
      }
      tab.asking ??= reopen(tab, kept);
      body.replaceChildren(h("p", "doc-note pane-pad", "Loading…"));
      return;
    }
    if (opened && opened.element.parentElement !== body) body.replaceChildren(opened.element);
  },
});

// A conversation's own pages (Can #31568): every published HTML, Markdown or text file and every table has an item of its
// own in the conversation's Workspace menu, under its published name, opening its latest version in the File tab. Adding
// a page is publishing a file there; publishing a new file under the same name updates it.
registerMenuItems((view) => {
  if (view.kind !== "conversation" || state.conversations.get(view.id)?.kind === "all") return [];
  const follows = fileTabOf(view).opened?.follows?.page;
  return (publishedOf(view.id) ?? []).flatMap(({ name, versions }) => {
    const latest = versions[0];
    if (!latest || !readable(latest.file)) return [];
    // A page that follows its name is that page, also while it is out of sight and not brought up to date yet.
    const shown = shownFile(view)?.id === latest.file.id || (follows?.conversationId === view.id && sameName(follows.name, name));
    return [
      {
        label: name,
        title: `${name}, version ${latest.version} (${latest.file.name})`,
        ...(shown ? { shownIn: "file" } : {}),
        choose: () => {
          // Its file may have been replaced since the menu was drawn.
          const now = publishedOf(view.id)?.find((p) => p.name === name)?.versions[0] ?? latest;
          openFile(now.file, undefined, { conversationId: view.id, name }, now.seq, now);
        },
      },
    ];
  });
});

// ---- Shared: the files of the open conversation ----

/**
 * Lists per conversation (no entry: not asked yet; neither files nor error: loading, as request `load`; `stale`: to be
 * fetched again, shown meanwhile, so a playing video goes on and a comment being written keeps its box).
 */
const lists = new Map<string, { load: number; files?: SharedFileEntry[]; error?: string; stale?: boolean }>();
let loads = 0;

/** A message with files, or a comment on one, arrived in `conversationId`: its list is fetched again when shown. */
export function sharedFilesChanged(conversationId: string): void {
  const entry = lists.get(conversationId);
  if (entry?.files) lists.set(conversationId, { ...entry, stale: true });
  else lists.delete(conversationId);
  refreshPane("shared");
}

/**
 * Messages of `conversationId` were loaded: if one shares a file newer than the list (it came in with the page's first
 * load, not over the live connection), the list is fetched again.
 */
export function sharedFilesLoaded(conversationId: string, messages: readonly Message[]): void {
  const files = lists.get(conversationId)?.files;
  if (!files) return;
  const newest = files[0]?.seq ?? 0;
  const shared = (m: Message) => m.files.some((f) => !(f.mimeType.startsWith("audio/") && f.name.startsWith("voice-")));
  if (messages.some((m) => m.seq > newest && shared(m))) sharedFilesChanged(conversationId);
}

async function load(conversationId: string): Promise<void> {
  const mine = ++loads;
  lists.set(conversationId, { load: mine, files: lists.get(conversationId)?.files });
  let result: { files?: SharedFileEntry[]; error?: string };
  try {
    result = { files: (await api<SharedFilesResponse>(`/api/conversations/${encodeURIComponent(conversationId)}/files`)).files };
  } catch (error) {
    result = { error: errorText(error) };
  }
  // A newer load (a file arrived meanwhile) wins, whichever answer comes back first.
  if (lists.get(conversationId)?.load !== mine) return;
  lists.set(conversationId, { load: mine, ...result });
  refreshPane("shared");
}

/**
 * The file selected in each conversation's Shared list (its id), and the preview last built (kept: no reload on
 * redraw): the file, its comments and a comment box (Ümit #25020), the box kept with what is being written.
 */
const chosen = new Map<string, string>();
let preview: { id: string; element: HTMLElement; comments: HTMLElement; media: HTMLMediaElement | null } | undefined;

/** A row of the list: the file's kind, name, who shared it and at what time (its day is the heading above), size, #n. */
function sharedRow(item: SharedFileEntry, conversationId: string, select: () => void): HTMLLIElement {
  const { file } = item;
  const li = h("li", "shared-file");
  li.setAttribute("role", "option");
  const type = h("span", "file-kind", fileKind(file));
  type.title = file.mimeType;
  const name = h("a", "shared-name", file.name);
  name.href = fileUrl(file.id);
  name.download = file.name;
  name.target = "_blank";
  name.rel = "noopener";
  name.tabIndex = -1;
  name.title = `Show ${file.name} below (Ctrl/⌘+click downloads)`;
  name.addEventListener("click", (event) => {
    if (event.ctrlKey || event.metaKey || event.shiftKey || event.button !== 0) return;
    event.preventDefault();
  });
  dragOut(name, file);
  const at = h("button", "link-btn shared-at", `#${item.seq}`);
  at.type = "button";
  at.tabIndex = -1;
  at.title = "Show the message that shared it";
  at.addEventListener("click", (event) => {
    event.stopPropagation();
    void hooks.showMessage(item.seq);
  });
  const publish = publishButton(item, conversationId);
  publish.tabIndex = -1;
  li.addEventListener("click", (event) => {
    if ((event.ctrlKey || event.metaKey || event.shiftKey) && (event.target as Element).closest("a")) return;
    select();
  });
  const time = h("time", "shared-time", dateTime(item.createdAt));
  time.dateTime = new Date(item.createdAt).toISOString();
  time.title = fullFormat.format(item.createdAt);
  const meta = h("span", "shared-meta");
  meta.append(`@${item.from} · `, time, ` · ${formatBytes(file.size)} · `);
  li.append(type, name, meta, at, publish);
  const n = item.comments.length;
  if (n > 0) li.append(h("span", "shared-comment-count", `${n} comment${n === 1 ? "" : "s"}`));
  // A published file says under which name and version (Can #24644).
  for (const label of publishedLabels(conversationId, file.id)) li.append(h("span", "shared-published", label));
  return li;
}

/** "Publish…": names the file in the conversation's Published view (published.ts). */
function publishButton(item: SharedFile, conversationId: string): HTMLButtonElement {
  const publish = h("button", "link-btn shared-publish", "Publish…");
  publish.type = "button";
  publish.title = `Publish ${item.file.name} under a name (a published name gets it as its next version)`;
  publish.addEventListener("click", (event) => {
    event.stopPropagation();
    openPublishDialog(item, conversationId, () => {
      keep(views, conversationId, "published");
      refreshPane("shared");
    });
  });
  return publish;
}

/** Which view of the Shared pane each conversation shows: all its files, or only the published ones (Can #24644). */
const views = new Map<string, "all" | "published">();
/**
 * One place for every kind of file (Ümit #25325, Codex's naming #25344): the pane is called Files, and All files can
 * be narrowed to one kind; the demo videos are under Videos. "Other" shows only when some file is none of the four.
 */
export type Kind = "all" | "video" | "image" | "markdown" | "pdf" | "other";
export const KINDS: Array<[Kind, string]> = [["all", "All"], ["video", "Videos"], ["image", "Images"], ["markdown", "Markdown"], ["pdf", "PDFs"], ["other", "Other"]];
const kinds = new Map<string, Kind>();
function kindOf(file: FileRef): Exclude<Kind, "all"> {
  if (file.mimeType === "application/pdf" || /\.pdf$/i.test(file.name)) return "pdf";
  const view = viewKind(file);
  return view === "video" || view === "image" || view === "markdown" ? view : "other";
}

/**
 * Each conversation's view, kind and chosen file are kept over a refresh (Can #34667), for the last KEPT_SHARED
 * conversations where one changed; a chosen file no longer listed gives the first one, as before.
 */
const KEPT_SHARED = 10;
type KeptShared = { views: Array<[string, "all" | "published"]>; kinds: Array<[string, Kind]>; chosen: Array<[string, string]> };

function keep<T>(map: Map<string, T>, conversationId: string, value: T): void {
  // The latest last, so the ones left out are the oldest.
  map.delete(conversationId);
  map.set(conversationId, value);
  saveState("shared", { views: [...views].slice(-KEPT_SHARED), kinds: [...kinds].slice(-KEPT_SHARED), chosen: [...chosen].slice(-KEPT_SHARED) } satisfies KeptShared);
}

const pairsOf = (list: unknown, valid: (value: unknown) => boolean): boolean =>
  Array.isArray(list) && list.every((pair) => Array.isArray(pair) && pair.length === 2 && typeof pair[0] === "string" && valid(pair[1]));
whenStateRestored(() => {
  const keptShared = savedState("shared", (value): value is KeptShared => {
    const { views: v, kinds: k, chosen: c } = (value ?? {}) as Partial<KeptShared>;
    return pairsOf(v, (x) => x === "all" || x === "published") && pairsOf(k, (x) => KINDS.some(([kind]) => kind === x)) && pairsOf(c, (x) => typeof x === "string");
  });
  for (const [id, view] of keptShared?.views ?? []) views.set(id, view);
  for (const [id, kind] of keptShared?.kinds ?? []) kinds.set(id, kind);
  for (const [id, file] of keptShared?.chosen ?? []) chosen.set(id, file);
});

/** Each conversation's pane: the two view buttons over the view shown, kept (a playing video goes on when redrawn). */
const shells = new Map<string, { root: HTMLElement; all: HTMLButtonElement; published: HTMLButtonElement; kinds: HTMLElement; allHost: HTMLElement; publishedHost: HTMLElement }>();

function shellOf(conversationId: string) {
  let shell = shells.get(conversationId);
  if (shell) return shell;
  const bar = h("div", "shared-views");
  bar.setAttribute("role", "group");
  bar.setAttribute("aria-label", "Show");
  const button = (label: string, view: "all" | "published") => {
    const b = h("button", "shared-view-btn", label);
    b.type = "button";
    b.addEventListener("click", () => {
      keep(views, conversationId, view);
      refreshPane("shared");
      // What others published since (a publish posts no notice) comes in now; what is shown stays meanwhile.
      if (view === "published") publishedChanged(conversationId);
    });
    return b;
  };
  const root = h("div", "shared-shell");
  const kindBar = h("div", "shared-kinds");
  kindBar.setAttribute("role", "group");
  kindBar.setAttribute("aria-label", "Kind of file");
  shell = { root, all: button("All files", "all"), published: button("Published", "published"), kinds: kindBar, allHost: h("div", "shared-host"), publishedHost: h("div", "shared-host published-host") };
  bar.append(shell.all, shell.published);
  root.append(bar, kindBar, shell.allHost, shell.publishedHost);
  shells.set(conversationId, shell);
  return shell;
}

registerExtension({
  id: "shared",
  order: 20,
  title: () => "Files",
  applies: (view) => view.kind === "conversation",
  rail: { icon: "paperclip", phoneOnly: true, label: () => "Files", title: () => "This conversation's files" },
  render: (body, view) => {
    if (view.kind !== "conversation") return;
    const conversationId = view.id;
    const shell = shellOf(conversationId);
    if (body.firstElementChild !== shell.root || body.children.length !== 1) body.replaceChildren(shell.root);
    const which = views.get(conversationId) ?? "all";
    shell.all.setAttribute("aria-pressed", String(which === "all"));
    shell.published.setAttribute("aria-pressed", String(which === "published"));
    shell.allHost.hidden = which !== "all";
    shell.kinds.hidden = which !== "all";
    shell.publishedHost.hidden = which !== "published";
    if (which === "published") {
      renderPublished(shell.publishedHost, conversationId);
      return;
    }
    const host = shell.allHost;
    // Asked now, so the rows can say which files are published.
    publishedOf(conversationId);
    const entry = lists.get(conversationId);
    if (!entry || entry.stale) void load(conversationId);
    if (!entry || (!entry.files && !entry.error)) {
      host.replaceChildren(h("p", "doc-note pane-pad", "Loading…"));
      return;
    }
    if (entry.error) {
      host.replaceChildren(h("p", "doc-note pane-pad", `Could not load the files: ${entry.error}`));
      return;
    }
    const everything = entry.files ?? [];
    if (everything.length === 0) {
      shell.kinds.hidden = true;
      host.replaceChildren(h("p", "doc-note pane-pad", "No files shared here yet."));
      return;
    }
    // The kinds present, each with its count; the chosen one narrows the list (back to All if none of it is left).
    const counts = new Map<Kind, number>([["all", everything.length]]);
    for (const f of everything) counts.set(kindOf(f.file), (counts.get(kindOf(f.file)) ?? 0) + 1);
    let kind = kinds.get(conversationId) ?? "all";
    if (!counts.get(kind)) kind = "all";
    shell.kinds.replaceChildren(
      ...KINDS.filter(([k]) => k !== "other" || counts.get("other")).map(([k, label]) => {
        const b = h("button", "shared-kind-btn", `${label} ${counts.get(k) ?? 0}`);
        b.type = "button";
        b.disabled = !counts.get(k);
        b.setAttribute("aria-pressed", String(k === kind));
        b.addEventListener("click", () => {
          keep(kinds, conversationId, k);
          refreshPane("shared");
        });
        return b;
      })
    );
    const files = kind === "all" ? everything : everything.filter((f) => kindOf(f.file) === kind);
    // A list with one selected file, shown below it, under a heading per day ("Today", "Yesterday", "Thu 3 Dec"; Ümit
    // #25012); the list holds the keyboard: ↑ ↓ move, Home End go to the first and last, Enter goes into the file (Can
    // #13619, codex-ui #13620). Other keys and the file's own scrolling are untouched.
    const list = h("ul", "shared-list");
    list.tabIndex = 0;
    list.setAttribute("role", "listbox");
    list.setAttribute("aria-label", "Files by day: ↑ ↓ to move, Enter to read the file");
    const shown = h("div", "shared-preview");
    const rows = files.map((item, i) =>
      sharedRow(item, conversationId, () => {
        select(i);
        // A click on a row's empty part gives the list the keyboard too (not every browser does that by itself).
        list.focus({ preventScroll: true });
      })
    );
    const select = (i: number) => {
      const item = files[i];
      if (!item) return;
      if (chosen.get(conversationId) !== item.file.id) keep(chosen, conversationId, item.file.id);
      rows.forEach((row, j) => {
        row.classList.toggle("selected", j === i);
        row.setAttribute("aria-selected", String(j === i));
      });
      list.setAttribute("aria-activedescendant", (rows[i]!.id = `shared-${item.file.id}`));
      const key = `${conversationId}/${item.file.id}`;
      if (preview?.id !== key) {
        // The message that shared it, reachable from the keyboard here (the rows' #n are not: the list holds the arrows;
        // codex-ui #13626), and Publish… for the same reason.
        const source = h("button", "link-btn doc-download", `#${item.seq}`);
        source.type = "button";
        source.title = "Show the message that shared it";
        source.addEventListener("click", () => void hooks.showMessage(item.seq));
        const visible = [source, publishButton(item, conversationId)];
        if (state.me) visible.splice(1, 0, sendFileButton(item.file, { seq: item.seq, conversationId }, true));
        const view = feedPage(fileView(item.file, visible, item.seq), item.file, conversationId).element;
        const media = view.querySelector<HTMLMediaElement>("video, audio");
        // Its comments and a box for one (Ümit #25020), under the file; "at 0:03" plays the file shown above from there.
        const comments = h("ol", "pub-comments");
        const section = h("section", "shared-comments");
        section.setAttribute("aria-label", `Comments on ${item.file.name}`);
        section.append(
          comments,
          commentBox(`file-${item.file.id}`, media, async (comment) => {
            await postJson(`/api/conversations/${encodeURIComponent(conversationId)}/files/${encodeURIComponent(item.file.id)}/comments`, { from: state.me, ...comment });
            sharedFilesChanged(conversationId);
          })
        );
        const element = h("div", "shared-shown");
        element.append(view, section);
        preview = { id: key, element, comments, media };
      }
      const { media } = preview;
      const commentsPath = `/api/conversations/${encodeURIComponent(conversationId)}/files/${encodeURIComponent(item.file.id)}/comments`;
      preview.comments.replaceChildren(
        ...item.comments.map((c) =>
          commentItem(c, media ? (ms) => playFrom(media, ms) : undefined, undefined, {
            conversationId,
            path: `${commentsPath}/${c.id}`,
            changed: () => sharedFilesChanged(conversationId),
          })
        )
      );
      preview.comments.hidden = item.comments.length === 0;
      shown.replaceChildren(preview.element);
      rows[i]!.scrollIntoView({ block: "nearest" });
    };
    list.addEventListener("keydown", (event) => {
      const at = Math.max(0, files.findIndex((f) => f.file.id === chosen.get(conversationId)));
      const to = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: files.length - 1 }[event.key];
      if (to !== undefined) {
        event.preventDefault();
        select(Math.min(files.length - 1, Math.max(0, to)));
      } else if (event.key === "Enter") {
        event.preventDefault();
        focusFile(shown);
      }
    });
    let day = "";
    rows.forEach((row, i) => {
      const at = files[i]!.createdAt;
      if (dayKey(at) !== day) {
        day = dayKey(at);
        const heading = h("li", "shared-day", dayLabel(at));
        heading.setAttribute("role", "presentation");
        list.append(heading);
      }
      list.append(row);
    });
    const root = h("div", "shared-pane");
    root.append(list, shown);
    host.replaceChildren(root);
    const at = files.findIndex((f) => f.file.id === chosen.get(conversationId));
    select(at >= 0 ? at : 0);
  },
});

/** Files for the open conversation in the Workspace, all its files (not Published), narrowed to `kind` if given. */
export function openFiles(kind: Kind): void {
  if (state.view.kind === "conversation") {
    keep(views, state.view.id, "all");
    keep(kinds, state.view.id, kind);
  }
  openPane("shared");
  refreshPane("shared");
}
