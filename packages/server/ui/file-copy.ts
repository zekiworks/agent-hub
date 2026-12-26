// The copy button of every file (Ümit #38444, #38480) and of a linked video.
import type { FileRef } from "@agent-bus/protocol";
import { fileUrl } from "./api";
import { copyText } from "./copy-text";
import { APPLE_TOUCH, HANDHELD } from "./dom";
import { fileLink } from "./file-link";
import { saveFileButton, shareFileButton } from "./file-share";
import { showToast } from "./forward";
import { h } from "./html";
import { setIcon } from "./icons";
import { canCopyImages, copyImage, showCopied } from "./image-copy";

const LOOKS = { row: "file-send-btn", viewer: "msg-action-btn doc-tool", card: "link-video-btn" };
type Surface = keyof typeof LOOKS;

/** What to say of a copy ("": the ✓ is enough), and what more to offer. */
interface Said {
  text: string;
  more?: Node[];
}

/** A copy icon (or `icon`) named `title`. `copy` copies, using `host` (copyText); undefined when nothing was copied. */
function copyingButton(title: string, surface: Surface, copy: (host: HTMLElement) => Promise<Said | undefined>, icon: "copy" | "link" = "copy"): HTMLButtonElement {
  const button = h("button", `${LOOKS[surface]} file-copy-btn`);
  button.type = "button";
  const idle = (): void => {
    setIcon(button, icon);
    button.title = title;
    button.setAttribute("aria-label", title);
  };
  idle();
  button.addEventListener("click", async (event) => {
    event.stopPropagation();
    // A bug's page opens in a window over the page: outside it nothing can be selected or seen.
    const host = button.closest("dialog") ?? document.body;
    const said = await copy(host);
    const copied = said !== undefined;
    setIcon(button, copied ? "check" : "x");
    showCopied(button, copied, idle);
    if (said?.text) showToast(said.text, undefined, host, said.more);
  });
  return button;
}

/**
 * What to say once the link of a file that is no picture is copied (Ümit #39400: "only copies a link not the video"): what
 * it is good for, and the way to have the file itself: saved on a computer, shared on a phone.
 */
function linkCopied(file: FileRef): Said {
  const kind = file.mimeType.startsWith("video/") ? "video" : file.mimeType.startsWith("audio/") ? "recording" : "file";
  const share = HANDHELD ? shareFileButton(file, fileUrl(file.id), "card") : undefined;
  const how = !share ? "save it" : APPLE_TOUCH && kind === "video" ? "tap Share, then Save Video" : "share it";
  return {
    text: "Link copied",
    more: [h("p", "", `Paste it in Agent Hub to attach the ${kind}. For any other app, ${how}:`), share ?? saveFileButton(file, "card", kind)],
  };
}

/**
 * Copies `file` of message `seq`: a picture as itself (PNG; Ümit #33314), which pastes in every app, any other file as its
 * link. A picture the browser cannot put on the clipboard or draw (plain http, HEIC) goes as its link too: `asLink` when
 * that is known before. `published`: the published version it is copied from. Gives what copyingButton says of it.
 */
export async function copyFile(file: FileRef, seq: number, host: HTMLElement, asLink = false, published?: number): Promise<Said | undefined> {
  if (!asLink && file.mimeType.startsWith("image/") && canCopyImages() && (await copyImage(fileUrl(file.id)))) return { text: "" };
  const copied = await copyText(fileLink(seq, file.id, published), host);
  return copied ? linkCopied(file) : undefined;
}

/** The copy button of a file of message `seq`: in the file's row, or among the opened file's tools ("viewer"). */
export function copyFileButton(file: FileRef, seq: number, surface: "row" | "viewer", asLink = false, published?: number): HTMLButtonElement {
  // Before the tap too: only a picture is copied as itself.
  const picture = !asLink && file.mimeType.startsWith("image/") && canCopyImages();
  // Beside the opened file's "Copy the text", which has the copy icon (Ümit #42913).
  const icon = surface === "viewer" && !picture ? "link" : "copy";
  return copyingButton(picture ? `Copy ${file.name}` : `Copy link to ${file.name}`, surface, (host) => copyFile(file, seq, host, asLink, published), icon);
}

/** On a linked video's card: the video's own link, as it is no file of the Hub. */
export function copyVideoLinkButton(url: string): HTMLButtonElement {
  return copyingButton("Copy link", "card", async (host) => ((await copyText(url, host)) ? { text: "Link copied" } : undefined));
}
