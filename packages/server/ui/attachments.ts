// Attachments of a message: download links, image previews with a viewer, markdown and text files in the right pane.
import { formatBytes, type FileRef, type Message } from "@agent-bus/protocol";
import { fileUrl } from "./api";
import { FILE_PART, setReplyTo } from "./composer";
import { dom, PHONE } from "./dom";
import { h } from "./html";
import { dragOut, openFile, viewKind } from "./files";
import { errorText } from "./format";
import { sendFileButton } from "./forward";
import { setIcon, type IconName } from "./icons";
import { startVoiceReply } from "./voice";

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
 * reviewed apart): ↩ starts a typed reply, 🎤 a voice reply, each quoting only "📎 <its name>". On a computer ↩ also
 * opens a readable file on the right, so it stays in view while the reply is written; on a phone the pane would cover
 * the message box, so ↩ only starts the reply.
 */
function fileReplyButtons(file: FileRef, message: Message, readable: boolean): HTMLButtonElement[] {
  const part = `${FILE_PART}${file.name}`;
  return [
    fileButton("reply", `Reply to ${file.name} (your reply quotes only this file)`, `Reply to ${file.name}`, () => {
      if (readable && !PHONE.matches) openFile(file, message);
      setReplyTo(message, part);
    }),
    fileButton("mic", `Record a voice reply to ${file.name}`, `Record a voice reply to ${file.name}`, () =>
      startVoiceReply({ kind: "conversation", id: message.conversationId }, message, part)
    ),
  ];
}

/** Opens `url` as a download of `name` (never in place: a Home Screen app is not left; Ümit #20475). */
function download(url: string, name: string): void {
  const a = h("a");
  a.href = url;
  a.download = name;
  a.target = "_blank";
  a.rel = "noopener";
  a.click();
}

/**
 * Share… on a file's row (Ümit #25022): the phone's share sheet with the file itself (iOS: Save Video, AirDrop, another
 * app). The file is fetched on the first tap; when that took longer than the browser lets a tap open the sheet, the
 * button says so and the next tap shares at once. Where the browser cannot share such a file, it downloads it. Only
 * where there is a share sheet or a phone: a computer without one has the download link already.
 */
function shareFileButton(file: FileRef, url: string): HTMLButtonElement | undefined {
  if (typeof navigator.share !== "function" && !PHONE.matches) return undefined;
  let ready: File | undefined;
  const share = async (shared: File) => {
    try {
      await navigator.share({ files: [shared], title: file.name });
      ready = undefined;
      button.title = `Share ${file.name} with another app`;
    } catch (error) {
      // Closing the sheet is not an error; a tap that waited for the download may no longer open it: the next one does.
      if (error instanceof DOMException && error.name === "AbortError") return;
      if (error instanceof DOMException && error.name === "NotAllowedError") {
        button.title = `${file.name} is ready: tap Share again`;
        button.classList.add("file-share-ready");
        return;
      }
      alert(`Could not share ${file.name}: ${errorText(error)}`);
    }
  };
  const button = fileButton("share", `Share ${file.name} with another app`, `Share ${file.name}`, () => {
    const probe = new File([], file.name, { type: file.mimeType });
    if (typeof navigator.share !== "function" || !navigator.canShare?.({ files: [probe] })) return download(url, file.name);
    button.classList.remove("file-share-ready");
    if (ready) return void share(ready);
    button.disabled = true;
    void fetch(url)
      .then(async (res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        ready = new File([await res.blob()], file.name, { type: file.mimeType });
        await share(ready);
      })
      .catch((error: unknown) => alert(`Could not get ${file.name} to share it: ${errorText(error)}`))
      .finally(() => (button.disabled = false));
  });
  return button;
}

/** One attachment; with `message`, its row also offers to send this file on its own (Ümit #20484). */
export function renderFile(file: FileRef, message?: Message): HTMLLIElement {
  const url = fileUrl(file.id);
  const li = h("li", "msg-file");
  // Voice messages (and other audio): a player, not a file to download.
  if (file.mimeType.startsWith("audio/")) {
    li.classList.add("msg-audio");
    const audio = h("audio");
    audio.controls = true;
    audio.preload = "metadata";
    loadNearView(audio, url);
    audio.title = file.name;
    li.append(audio);
    return li;
  }
  const row = h("span", "file-row");
  const link = h("a", "file-link");
  link.href = url;
  link.download = file.name;
  // A new browsing context, never this page: on an iPhone Home Screen app a file opened in place replaces the app
  // with the system's file preview, which has no way back (Ümit #20475: a video left the app "frozen" until a reload).
  link.target = "_blank";
  link.rel = "noopener";
  link.title = `${file.mimeType}\nsha256 ${file.sha256}`;
  // Markdown, plain text and HTML pages open in the right pane's File tab (images have their own viewer below).
  const kind = viewKind(file);
  const readable = kind === "markdown" || kind === "text" || kind === "html";
  if (readable) {
    link.title = `Open ${file.name} on the right (Ctrl/⌘+click downloads)\nsha256 ${file.sha256}`;
    link.append(h("span", "file-icon", "📄"), h("span", "file-name", file.name));
    link.addEventListener("click", (event) => {
      if (event.ctrlKey || event.metaKey || event.shiftKey || event.button !== 0) return;
      event.preventDefault();
      openFile(file, message);
    });
  } else {
    link.append(h("span", "file-icon", "⬇"), h("span", "file-name", file.name));
  }
  // Dragged out (Ümit #25022), the file itself goes to the desktop or another app; a drag that starts here is the
  // file's, never a move of its message (move.ts keeps presses on a message's files for themselves).
  dragOut(link, file);
  row.append(link, h("span", "file-size", formatBytes(file.size)));
  if (message) row.append(...fileReplyButtons(file, message, readable), sendFileButton(file, message));
  const share = shareFileButton(file, url);
  if (share) row.append(share);
  // Only Play opens a player: browsers otherwise fetch metadata for many videos at once (Can #26454).
  if (file.mimeType.startsWith("video/")) {
    li.classList.add("msg-video");
    const play = h("button", "btn msg-video-play");
    play.type = "button";
    setIcon(play, "play", "Play video");
    play.setAttribute("aria-label", `Play video: ${file.name}`);
    play.addEventListener("click", (event) => {
      event.stopPropagation();
      const video = h("video", "msg-video-player");
      video.controls = true;
      video.playsInline = true;
      video.title = file.name;
      video.src = url;
      const focused = document.activeElement === play;
      play.replaceWith(video);
      if (focused) video.focus({ preventScroll: true });
      void video.play().catch(() => undefined);
    });
    li.append(play);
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
      li.classList.remove("msg-image");
    });
    preview.append(img);
    previewFiles.set(preview, { file, url });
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
      if (url) media.src = url;
    }
  },
  // The message list scrolls inside its own box, which clips: the margin only reaches beyond it with it as the root.
  { root: dom.messageScroll, rootMargin: "600px 0px" }
);

/** File behind each image preview, for the viewer. */
const previewFiles = new WeakMap<HTMLElement, { file: FileRef; url: string }>();

/** The images the viewer steps through (one message's, in attachment order), the one shown, and the preview it was
 * opened from: focus goes back there on close (codex-ui #10847; Safari does not focus a clicked button by itself). */
let lightboxImages: Array<{ file: FileRef; url: string }> = [];
let lightboxIndex = 0;
let lightboxOpener: HTMLElement | undefined;

function openLightbox(images: Array<{ file: FileRef; url: string }>, index: number, opener: HTMLElement): void {
  lightboxImages = images;
  lightboxOpener = opener;
  showLightboxImage(index);
  if (!dom.lightbox.open) dom.lightbox.showModal();
}

function showLightboxImage(index: number): void {
  const image = lightboxImages[index];
  if (!image) return;
  lightboxIndex = index;
  const { file, url } = image;
  const several = lightboxImages.length > 1;
  dom.lightboxImg.src = url;
  dom.lightboxImg.alt = file.name;
  const position = several ? `${index + 1} of ${lightboxImages.length} · ` : "";
  dom.lightboxName.textContent = `${position}${file.name} · ${formatBytes(file.size)}`;
  dom.lightboxDownload.href = url;
  dom.lightboxDownload.download = file.name;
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
