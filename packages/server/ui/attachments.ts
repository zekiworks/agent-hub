// Attachments of a message: download links, image previews with a viewer, markdown and text files in the right pane.
import { formatBytes, type FileRef, type Message } from "@agent-bus/protocol";
import { fileUrl, withCurrentKey } from "./api";
import { FILE_PART, setReplyTo, type Answer } from "./composer";
import { deferredVideo } from "./deferred-video";
import { copyFile, copyFileButton } from "./file-copy";
import { fileKind, fileName, kindLabel } from "./file-kind";
import type { LinkedFile } from "./file-link";
import { dom, fileReplacesApp, HANDHELD, PHONE, STACKED } from "./dom";
import { keepInApp, saveFileButton, shareFileButton } from "./file-share";
import { h } from "./html";
import { dragOut, openFile, readable } from "./files";
import { sendFileButton, showToast } from "./forward";
import { setIcon, type IconName } from "./icons";
import { showCopied } from "./image-copy";
import { quietWhilePlaying } from "./quiet";
import { shownMessage } from "./text";
import { startVoiceReply } from "./voice";

// A file link takes the key as it is now when it is used (Codex #37194): one drawn hours ago may carry a key run out.
// Before the click, so a new tab, a download or "Copy link" from the menu gets it too.
for (const type of ["pointerdown", "keydown"] as const) {
  document.addEventListener(
    type,
    (event) => {
      const link = event.target instanceof Element ? event.target.closest<HTMLAnchorElement>('a[href*="k="]') : null;
      const href = link?.getAttribute("href");
      if (link && href?.startsWith("/api/")) link.setAttribute("href", withCurrentKey(href));
    },
    true
  );
}

/** A small icon button on a file's row. */
function fileButton(icon: IconName, title: string, label: string, act: () => void): HTMLButtonElement {
  const button = h("button", "file-send-btn");
  setIcon(button, icon);
  button.type = "button";
  button.title = title;
  button.setAttribute("aria-label", label);
  button.addEventListener("click", (event) => {
    event.stopPropagation();
    act();
  });
  return button;
}

/**
 * Each file of a message answered on its own (Ümit #20774, #20839: several scripts or videos in one message, each to be
 * reviewed apart): ↩ starts a typed reply, 🎤 a voice reply, each quoting only "📎 <its name>". With the Workspace
 * beside the conversation, ↩ also opens a readable file on the right, so it stays in view while the reply is written.
 * On a phone the pane would cover the message box; in a narrow window the Workspace opens under the conversation and
 * squeezed its messages out, leaving the message box right on top of the file's text (Ümit #27574). There ↩ only
 * starts the reply. With `answer` (a bug's page; Ümit #39533) both go into the box there, and nothing opens over it.
 */
function fileReplyButtons(file: FileRef, message: Message, opens: boolean, answer?: Answer): HTMLButtonElement[] {
  const part = `${FILE_PART}${file.name}`;
  return [
    fileButton("reply", `Reply to ${file.name} (your reply quotes only this file)`, `Reply to ${file.name}`, () => {
      if (answer) return answer(message, part);
      if (opens && !PHONE.matches && !STACKED.matches) openFile(file, message);
      setReplyTo(message, part);
    }),
    fileButton("mic", `Record a voice reply to ${file.name}`, `Record a voice reply to ${file.name}`, () =>
      answer ? answer(message, part, true) : startVoiceReply({ kind: "conversation", id: message.conversationId }, message, part)
    ),
  ];
}

/**
 * What a file's link shows (Ümit #44209): its kind in a word, its name, and an arrow when a press only downloads it. A
 * picture, a video or a recording that shows itself right there has no such label (styles.css): it would only add noise.
 * The link's name for a screen reader always says the kind.
 */
function nameFileLink(link: HTMLAnchorElement, file: FileRef, opens: boolean): void {
  link.setAttribute("aria-label", `${file.name}, ${fileKind(file)}`);
  link.append(kindLabel(file), fileName(file.name));
  if (opens) return;
  const arrow = h("span", "file-icon");
  setIcon(arrow, "download");
  link.append(arrow);
}

/**
 * One attachment of message `seq`; with `message`, its row also offers to send this file on its own (Ümit #20484), and
 * to answer it, by `answer` when given.
 */
export function renderFile(file: FileRef, seq: number, message?: Message, answer?: Answer): HTMLLIElement {
  const url = fileUrl(file.id);
  const li = h("li", "msg-file");
  li.dataset.file = file.id;
  // Voice messages (and other audio): a player, not a file to download.
  if (file.mimeType.startsWith("audio/")) {
    li.classList.add("msg-audio");
    const audio = h("audio");
    quietWhilePlaying(audio);
    audio.controls = true;
    audio.preload = "metadata";
    loadNearView(audio, url);
    audio.title = file.name;
    li.append(audio);
    // A voice message alone keeps only its player with Copy beside it (and ⋯ on a phone); recordings sent as files get
    // their row.
    const voiceMessage = message !== undefined && message.files.length === 1 && !message.text.trim();
    if (voiceMessage) li.classList.add("msg-voice");
    li.append(voiceMessage ? copyFileButton(file, seq, "row") : audioRow(file, url, seq));
    return li;
  }
  const row = h("span", "file-row");
  const link = h("a", "file-link");
  link.href = url;
  link.download = file.name;
  // On a computer the file only downloads: no tab, nor a window of a Mac's Dock app, opens for it.
  if (HANDHELD) link.target = "_blank";
  link.rel = "noopener";
  link.title = `${file.mimeType}\nsha256 ${file.sha256}`;
  // Markdown, plain text, tables and HTML pages open in the right pane's File tab (images have their own viewer below).
  const opens = readable(file);
  nameFileLink(link, file, opens);
  if (opens) {
    link.title = `Open ${file.name} on the right (Ctrl/⌘+click downloads)\nsha256 ${file.sha256}`;
    link.addEventListener("click", (event) => {
      if (event.ctrlKey || event.metaKey || event.shiftKey || event.button !== 0) return;
      event.preventDefault();
      openFile(file, message, undefined, seq);
    });
  }
  // Dragged out (Ümit #25022), the file itself goes to the desktop or another app; a drag that starts here is the
  // file's, never a move of its message (move.ts keeps presses on a message's files for themselves).
  dragOut(link, file);
  row.append(link, h("span", "file-size", formatBytes(file.size)));
  if (message) row.append(...fileReplyButtons(file, message, opens, answer), sendFileButton(file, message));
  const share = shareFileButton(file, url, "row");
  if (share) row.append(share);
  const copy = copyFileButton(file, seq, "row");
  row.append(copy);
  // Beside Copy, which only gives a link (Ümit #39400). A phone has Share, whose sheet saves it.
  if (file.mimeType.startsWith("video/") && !HANDHELD) row.append(saveFileButton(file, "row"));
  keepInApp(link, () => share?.click());
  // Only Play opens a player: browsers otherwise fetch metadata for many videos at once (Can #26454).
  if (file.mimeType.startsWith("video/")) {
    li.classList.add("msg-video");
    li.append(...deferredVideo(file.name, url, "msg-video-player"));
  }
  if (file.mimeType.startsWith("image/")) {
    li.classList.add("msg-image");
    const preview = h("button", "image-preview");
    preview.type = "button";
    preview.title = "Click to view full size";
    const img = h("img");
    img.src = url;
    img.alt = file.name;
    img.loading = "lazy";
    // Formats the browser cannot show (e.g. HEIC) stay a plain download.
    img.addEventListener("error", () => {
      preview.remove();
      copy.replaceWith(copyFileButton(file, seq, "row", true));
      li.classList.remove("msg-image");
    });
    preview.append(img);
    previewFiles.set(preview, { file, url, seq });
    // The viewer steps through this message's images (those still previewed: unrenderable ones are gone).
    preview.addEventListener("click", () => {
      const all = [...(preview.closest(".msg")?.querySelectorAll<HTMLElement>(".image-preview") ?? [preview])];
      openLightbox(all.flatMap((p) => previewFiles.get(p) ?? []), Math.max(0, all.indexOf(preview)), preview);
    });
    li.append(preview);
  }
  li.append(row);
  return li;
}

/**
 * Under a player, the recording as a file (Ümit #33543): its name to download it (or drag it out), its size, on a phone
 * Share, whose sheet saves or sends it, and Copy.
 */
function audioRow(file: FileRef, url: string, seq: number): HTMLElement {
  const row = h("span", "file-row audio-row");
  const link = h("a", "file-link");
  link.href = url;
  link.download = file.name;
  // On a computer the file only downloads: no tab, nor a window of a Mac's Dock app, opens for it.
  if (HANDHELD) link.target = "_blank";
  link.rel = "noopener";
  link.title = `Download ${file.name}\nsha256 ${file.sha256}`;
  nameFileLink(link, file, false);
  dragOut(link, file);
  row.append(link, h("span", "file-size", formatBytes(file.size)));
  const share = shareFileButton(file, url, "row");
  if (share) row.append(share);
  row.append(copyFileButton(file, seq, "row"));
  return row;
}

/**
 * Gives an audio player its file once it comes near the screen. Safari keeps media players with sources in memory,
 * and a long thread with dozens of them can end the page (Ümit #22924, #22925). Chat video opens only on Play.
 */
function loadNearView(media: HTMLMediaElement, url: string): void {
  mediaUrls.set(media, url);
  nearView.observe(media);
}

const mediaUrls = new WeakMap<HTMLMediaElement, string>();
const nearView = new IntersectionObserver(
  (entries) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      const media = entry.target as HTMLMediaElement;
      nearView.unobserve(media);
      const url = mediaUrls.get(media);
      if (url) media.src = withCurrentKey(url);
    }
  },
  // The message list scrolls inside its own box, which clips: the margin only reaches beyond it with it as the root.
  { root: dom.messageScroll, rootMargin: "600px 0px" }
);

/**
 * Opens `file` of `message`, which the page shows, as its link asks (app.ts, showLinked; Ümit #44209): a picture, a video
 * or a sound as a press on it does; any other, or one not listed under the message (/inline, or put in place of a
 * `published` version's; Can #44376), in the File tab.
 */
export function openLinkedFile(file: FileRef, message: Message, published?: LinkedFile["published"]): void {
  const card = shownMessage(message.seq)?.querySelector(`.msg-file[data-file="${CSS.escape(file.id)}"]`);
  const press = card?.querySelector<HTMLButtonElement>(".image-preview, .video-play");
  if (press) return press.click();
  const audio = card?.querySelector("audio");
  if (!audio) {
    const page = published?.newest ? { conversationId: message.conversationId, name: published.name } : undefined;
    return openFile(file, message.files.some((f) => f.id === file.id) ? message : undefined, page, message.seq, published?.version);
  }
  audio.src ||= withCurrentKey(fileUrl(file.id));
  // A browser that lets no page make a sound before it was touched leaves the player ready to press.
  void audio.play().catch(() => undefined);
}

/** A picture the viewer shows, of message `seq`. */
type Picture = { file: FileRef; url: string; seq: number };

/** File behind each image preview, for the viewer. */
const previewFiles = new WeakMap<HTMLElement, Picture>();

/** The images the viewer steps through (one message's, in attachment order), the one shown, and the preview it was
 * opened from: focus goes back there on close (codex-ui #10847; Safari does not focus a clicked button by itself). */
let lightboxImages: Picture[] = [];
let lightboxIndex = 0;
let lightboxOpener: HTMLElement | undefined;

function openLightbox(images: Picture[], index: number, opener: HTMLElement): void {
  lightboxImages = images;
  lightboxOpener = opener;
  showLightboxImage(index);
  if (!dom.lightbox.open) dom.lightbox.showModal();
}

let lightboxShare: HTMLButtonElement | undefined;
keepInApp(dom.lightboxDownload, () => lightboxShare?.click());

function showLightboxImage(index: number): void {
  const image = lightboxImages[index];
  if (!image) return;
  lightboxIndex = index;
  const { file } = image;
  const url = withCurrentKey(image.url);
  const several = lightboxImages.length > 1;
  dom.lightboxImg.src = url;
  dom.lightboxImg.alt = file.name;
  const position = several ? `${index + 1} of ${lightboxImages.length} · ` : "";
  dom.lightboxName.textContent = `${position}${file.name} · ${formatBytes(file.size)}`;
  dom.lightboxDownload.href = url;
  dom.lightboxDownload.download = file.name;
  // In a phone's Home Screen app Download hands the picture to the share sheet (keepInApp): a hidden Share button holds it.
  lightboxShare?.remove();
  lightboxShare = fileReplacesApp() ? shareFileButton(file, url, "viewer") : undefined;
  if (lightboxShare) {
    lightboxShare.hidden = true;
    dom.lightboxDownload.before(lightboxShare);
  }
  // Previous / Next for this message's images (Can #10845): disabled at the ends, never on to another message.
  dom.lightboxPrev.hidden = dom.lightboxNext.hidden = !several;
  // A focused button that turns off drops the focus out of the viewer (at once, as it is disabled): the other one takes it.
  const focused = document.activeElement;
  dom.lightboxPrev.disabled = index === 0;
  dom.lightboxNext.disabled = index === lightboxImages.length - 1;
  if (focused === dom.lightboxPrev && dom.lightboxPrev.disabled) dom.lightboxNext.focus();
  if (focused === dom.lightboxNext && dom.lightboxNext.disabled) dom.lightboxPrev.focus();
  dom.lightboxHint.textContent = several ? "← → for the others · click or Esc to close" : "click or Esc to close";
}

// While the viewer is open the arrows are its own (it is modal: no text field can have the focus then); listened for
// on the document, as the focus may have left the dialog's buttons.
document.addEventListener("keydown", (event) => {
  if (!dom.lightbox.open || (event.key !== "ArrowRight" && event.key !== "ArrowLeft")) return;
  event.preventDefault();
  showLightboxImage(lightboxIndex + (event.key === "ArrowRight" ? 1 : -1));
});

for (const [button, step] of [
  [dom.lightboxPrev, -1],
  [dom.lightboxNext, 1],
] as const) {
  button.addEventListener("click", (event) => {
    event.stopPropagation();
    showLightboxImage(lightboxIndex + step);
  });
}

// Copy puts the picture shown on the clipboard (Ümit #33314), or its link where the browser takes no pictures.
dom.lightboxCopy.addEventListener("click", async (event) => {
  event.stopPropagation();
  const image = lightboxImages[lightboxIndex];
  if (!image) return;
  const said = await copyFile(image.file, image.seq, dom.lightbox);
  const copied = said !== undefined;
  if (said?.text) showToast(said.text, undefined, dom.lightbox, said.more);
  dom.lightboxCopy.textContent = copied ? "Copied" : "Not copied";
  showCopied(dom.lightboxCopy, copied, () => {
    dom.lightboxCopy.textContent = "Copy";
    dom.lightboxCopy.title = "Copy the picture";
    dom.lightboxCopy.setAttribute("aria-label", "Copy the picture");
  });
});

// Any other click closes it, except on the download link.
dom.lightbox.addEventListener("click", (event) => {
  if (event.target !== dom.lightboxDownload) dom.lightbox.close();
});
dom.lightbox.addEventListener("close", () => {
  dom.lightboxImg.removeAttribute("src");
  lightboxImages = [];
  if (lightboxOpener?.isConnected) lightboxOpener.focus();
  lightboxOpener = undefined;
});
