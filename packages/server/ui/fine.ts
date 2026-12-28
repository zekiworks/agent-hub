import type { FineJob, FineSaid } from "./fine-worker";
import type { PersonFinder } from "./person";

/** Without an answer for so long none is coming. */
const LOST_MS = 1000;

/**
 * The finder of fine-worker.ts for upright pictures or wide ones, once it is `ready`. `gone`: there is none here, or none
 * any more; a picture it was asked for then fails.
 */
export function fineFinder(upright: boolean, ready: (finder: PersonFinder) => void, gone: () => void): { close(): void } {
  const worker = new Worker("/fine-worker.js", { type: "module" });
  let answer: { with(person: Float32Array): void; fail(why: Error): void } | undefined;
  const close = (): void => {
    // What it still had to say is not about the one in its place.
    worker.onerror = worker.onmessage = null;
    worker.terminate();
    answer?.fail(new Error("The finder is closed"));
  };
  const end = (): void => {
    close();
    gone();
  };
  worker.onerror = (event) => {
    // Expected on a computer without a graphics chip: no fault of the page.
    event.preventDefault();
    console.info(`Backgrounds go on with the plain cut-out: ${event.message}`);
    end();
  };
  worker.onmessage = ({ data: said }: MessageEvent<FineSaid>) => {
    if ("person" in said) return answer?.with(said.person);
    ready({
      ...said,
      fine: true,
      find: (rgb) =>
        new Promise((resolve, reject) => {
          const late = setTimeout(end, LOST_MS);
          const done = (): void => {
            clearTimeout(late);
            answer = undefined;
          };
          answer = { with: (person) => (done(), resolve(person)), fail: (why) => (done(), reject(why)) };
          worker.postMessage({ rgb: rgb as Float32Array<ArrayBuffer> } satisfies FineJob);
        }),
    });
  };
  worker.postMessage({ upright } satisfies FineJob);
  return { close };
}
