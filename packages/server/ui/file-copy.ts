// The copy button of every file (Ümit #38444, #38480) and of a linked video.
import type { FileRef } from "@agent-bus/protocol";
import { fileUrl } from "./api";
import { fileLink } from "./file-link";
import { showToast } from "./forward";
import { h } from "./html";
import { setIcon } from "./icons";
import { canCopyImages, copyImage, showCopied } from "./image-copy";
import { copyText } from "./render";

const LOOKS = { row: "file-send-btn", viewer: "msg-action-btn doc-tool", card: "link-video-btn" };
type Surface = keyof typeof LOOKS;

/**
 * A copy icon named `title`. `copy` copies, using `host` (copyText), and gives what to say of it ("": the ✓ is enough), or
 * undefined when nothing was copied.
 */
function copyingButton(title: string, surface: Surface, copy: (host: HTMLElement) => Promise<string | undefined>): HTMLButtonElement {
  const button = h("button", `${LOOKS[surface]} file-copy-btn`);
  button.type = "button";
  const idle = (): void => {
    setIcon(button, "copy");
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
    if (said) showToast(said, undefined, host);
  });
  return button;
}

/**
 * Copies `file` of message `seq`: a picture as itself (PNG; Ümit #33314), which pastes in every app, any other file as its
 * link. A picture the browser cannot put on the clipboard or draw (plain http, HEIC) goes as its link too: `asLink` when
 * that is known before. Gives what copyingButton says of it.
 */
export async function copyFile(file: FileRef, seq: number, host: HTMLElement, asLink = false): Promise<string | undefined> {
  if (!asLink && file.mimeType.startsWith("image/") && canCopyImages() && (await copyImage(fileUrl(file.id)))) return "";
  const copied = await copyText(fileLink(seq, file.id), host);
  return copied ? "Copied: paste it in a message" : undefined;
}

/** The copy button of a file of message `seq`: in the file's row, or among the opened file's tools ("viewer"). */
export function copyFileButton(file: FileRef, seq: number, surface: "row" | "viewer", asLink = false): HTMLButtonElement {
  return copyingButton(`Copy ${file.name}`, surface, (host) => copyFile(file, seq, host, asLink));
}

/** On a linked video's card: the video's own link, as it is no file of the Hub. */
export function copyVideoLinkButton(url: string): HTMLButtonElement {
  return copyingButton("Copy link", "card", async (host) => ((await copyText(url, host)) ? "Link copied" : undefined));
}
