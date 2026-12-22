// One click copies a picture, as a long press and Copy does on an iPhone (Ümit #33314): beside each picture in a
// message, and in the viewer. The picture goes on the clipboard as PNG, the one image type every browser writes; a
// JPEG, WebP or GIF is redrawn as PNG first. Where that cannot be, its link is copied instead (file-copy.ts).
import { withCurrentKey } from "./api";

/** Whether this browser can put a picture on the clipboard. */
export function canCopyImages(): boolean {
  return typeof ClipboardItem === "function" && typeof navigator.clipboard?.write === "function";
}

async function asPng(blob: Blob): Promise<Blob> {
  if (blob.type === "image/png") return blob;
  const bitmap = await createImageBitmap(blob);
  const canvas = document.createElement("canvas");
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  canvas.getContext("2d")?.drawImage(bitmap, 0, 0);
  bitmap.close();
  return new Promise((resolve, reject) => canvas.toBlob((png) => (png ? resolve(png) : reject(new Error("not drawn"))), "image/png"));
}

/**
 * Puts the picture at `url` on the clipboard. The clipboard item is made at once with the picture still to come, so
 * Safari keeps the click's permission while the picture loads.
 */
export async function copyImage(url: string): Promise<boolean> {
  try {
    const png = fetch(withCurrentKey(url), { credentials: "same-origin" })
      .then((res) => (res.ok ? res.blob() : Promise.reject(new Error(`HTTP ${res.status}`))))
      .then(asPng);
    await navigator.clipboard.write([new ClipboardItem({ "image/png": png })]);
    return true;
  } catch {
    return false;
  }
}

/** Shows how a copy went on `button` for a moment: ✓ Copied, or ✕ Not copied. */
export function showCopied(button: HTMLButtonElement, copied: boolean, idle: () => void): void {
  button.classList.toggle("copy-confirmed", copied);
  button.classList.toggle("copy-failed", !copied);
  button.title = copied ? "Copied" : "Not copied";
  button.setAttribute("aria-label", button.title);
  setTimeout(() => {
    button.classList.remove("copy-confirmed", "copy-failed");
    idle();
  }, 1500);
}
