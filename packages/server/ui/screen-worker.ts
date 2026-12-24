// The pictures of a shared screen (cameras.ts), made off the page: there Chrome writes a JPEG only once the page is idle,
// up to a second late, and comparing two of them would hold up the call's sound. One worker for each sharing.
import { MAX_SCREEN_BYTES, SCREEN_QUALITY, SCREEN_SIDE } from "../src/call-video";

/** What the screen shows; `again`: a picture of it also if it is the last one. */
export interface ScreenView {
  view: ImageBitmap;
  again: boolean;
}

declare const self: { onmessage: (event: MessageEvent<ScreenView>) => void; postMessage(jpeg: Blob | "same" | "failed"): void };

let last: Uint32Array | undefined;
/** Smaller than SCREEN_SIDE, for a screen so full of detail that its picture would be too large. */
let scale = 1;

self.onmessage = async ({ data }) => {
  self.postMessage(await take(data).catch(() => "failed" as const));
  data.view.close();
};

async function take({ view, again }: ScreenView): Promise<Blob | "same"> {
  for (;;) {
    const by = Math.min(1, SCREEN_SIDE / Math.max(view.width, view.height)) * scale;
    const canvas = new OffscreenCanvas(Math.max(1, Math.round(view.width * by)), Math.max(1, Math.round(view.height * by)));
    const pen = canvas.getContext("2d", { willReadFrequently: true })!;
    pen.drawImage(view, 0, 0, canvas.width, canvas.height);
    const pixels = new Uint32Array(pen.getImageData(0, 0, canvas.width, canvas.height).data.buffer);
    if (!again && last?.length === pixels.length && pixels.every((p, i) => p === last![i])) return "same";
    const jpeg = await canvas.convertToBlob({ type: "image/jpeg", quality: SCREEN_QUALITY });
    if (jpeg.size <= MAX_SCREEN_BYTES) {
      last = pixels;
      // Less detail again: the next one may be larger.
      if (jpeg.size < MAX_SCREEN_BYTES / 3) scale = Math.min(1, scale / 0.8);
      return jpeg;
    }
    scale *= 0.8;
  }
}
