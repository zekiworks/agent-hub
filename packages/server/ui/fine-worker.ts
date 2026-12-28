// Finds the person in a camera's picture with their hair, on the graphics chip (Can #46849): Longpipe's network for video
// calls (MIT; person-fine-LICENSE.txt). A worker of its own (fine.ts): it takes a while to get ready, and pictures go on.
import { loadWeightsFromBinary, TIER_CONFIG, TierModel, WebGLBackend } from "longpipe/model";

/** First whether the pictures are upright; then pictures, `width` × `height` pixels of three values from 0 to 1. */
export type FineJob = { upright: boolean } | { rgb: Float32Array<ArrayBuffer> };
/** What it takes, once ready; then how much of each pixel is the person, 0 to 1. */
export type FineSaid = { width: number; height: number } | { person: Float32Array<ArrayBuffer> };

declare const self: { onmessage: (event: MessageEvent<FineJob>) => void; postMessage(said: FineSaid, moved?: ArrayBuffer[]): void };

/**
 * A graphics chip that the processor imitates, by its name: every browser without one has such a one, and says it is as good
 * (failIfMajorPerformanceCaveat). Trying it alone took the pictures of a slow computer's camera seconds.
 */
const IMITATED = /SwiftShader|llvmpipe|softpipe|Basic Render/i;
/** Longer for a picture, and the plain network (person.ts) is the better one here. */
const MOST_MS = 40;
const TRIES = 5;

let find: ((rgb: Float32Array) => Promise<Float32Array<ArrayBuffer>>) | undefined;

self.onmessage = async ({ data: job }) => {
  // What goes wrong here ends it: fine.ts hears of an error only when it is thrown outside a promise.
  try {
    if ("upright" in job) await start(job.upright);
    else {
      const person = await find!(job.rgb);
      self.postMessage({ person }, [person.buffer]);
    }
  } catch (error) {
    setTimeout(() => {
      throw error;
    });
  }
};

async function start(upright: boolean): Promise<void> {
  const kind = TIER_CONFIG.medium!;
  const [width, height] = upright ? [kind.canvasRes.h, kind.canvasRes.w] : [kind.canvasRes.w, kind.canvasRes.h];
  // Before the 7 MB are loaded: without one they are for nothing.
  const chip = WebGLBackend.create({ canvas: new OffscreenCanvas(width, height), dtype: "f16" });
  const { gl } = chip;
  const name = String(gl.getParameter(gl.getExtension("WEBGL_debug_renderer_info")?.UNMASKED_RENDERER_WEBGL ?? gl.RENDERER));
  if (IMITATED.test(name)) throw new Error(`No graphics chip: ${name}`);
  const res = await fetch("/person-fine.bin");
  if (!res.ok) throw new Error(`person-fine.bin: HTTP ${res.status}`);
  const { base, wrapper } = loadWeightsFromBinary(await res.arrayBuffer()) as unknown as { base: never; wrapper: never };
  const input = chip.ops.Input(height, width);
  const network = new TierModel(chip, input.output, base, wrapper, kind.wrapper, kind.base);
  const bytes = new ImageData(width, height);
  bytes.data.fill(255);
  find = async (rgb) => {
    for (let i = 0, p = 0; i < rgb.length; i += 3, p += 4) for (let c = 0; c < 3; c++) bytes.data[p + c] = rgb[i + c]! * 255;
    const picture = await createImageBitmap(bytes);
    input.setSource(picture);
    input.run();
    network.run();
    const out = await chip.readback(network.output as never);
    picture.close();
    // It would read nothing but zeros from then on.
    if (chip.gl.isContextLost()) throw new Error("The graphics chip was taken away");
    const person = new Float32Array(width * height);
    for (let i = 0; i < person.length; i++) {
      const much = out[i * 4]!;
      if (!Number.isFinite(much)) throw new Error("The graphics chip gives no numbers");
      person[i] = Math.min(1, Math.max(0, much));
    }
    return person;
  };
  const times: number[] = [];
  for (let i = 0; i <= TRIES; i++) {
    const from = performance.now();
    await find(new Float32Array(width * height * 3));
    times.push(performance.now() - from);
    // The first makes everything ready. So slow already, the others need not be waited for.
    if (i === 1 && times[1]! > MOST_MS * 3) break;
  }
  const usual = times.slice(1).sort((a, b) => a - b)[Math.floor((times.length - 1) / 2)]!;
  if (usual > MOST_MS) throw new Error(`${Math.round(usual)} ms for a picture are too many`);
  self.postMessage({ width, height });
}
