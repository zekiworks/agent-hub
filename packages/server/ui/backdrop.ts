// What stands behind me in a call (Ümit #42764): my room, my room blurred, or a wallpaper; chosen on my own picture and
// remembered in this browser. The others get only pictures it is in, and nothing of the room before it is there. The
// person is found on this device (backdrop-worker.ts); no picture leaves it for that.
import { PICTURE_MS, PICTURE_SIDE } from "../src/call-video";
import type { Dressed, DressJob } from "./backdrop-worker";
import type { Pixels } from "./dressing";
import { dom } from "./dom";
import { h } from "./html";
import { setIcon } from "./icons";
import { drawWallpaper } from "./wallpapers";

const KEY = "agent-bus.backdrop";
const CHOICES = [
  ["none", "None"],
  ["blur", "Blur my room"],
  ["vectors", "Vectors and matrices"],
  ["genes", "Gene sequencing"],
  ["sayings", "Wittgenstein, Nietzsche…"],
] as const;
type Backdrop = (typeof CHOICES)[number][0];

/** None could be put in: this page goes on without, the choice stays for the next one. */
let broken = false;

export function backdrop(): Backdrop {
  if (broken) return "none";
  const kept = localStorage.getItem(KEY);
  return CHOICES.find(([id]) => id === kept)?.[0] ?? "none";
}

/** My pictures with the backdrop in, made one after the other from what `view` shows. */
export interface Dressing {
  /** The last one, for the others; empty until `count` is above 0. */
  others: HTMLCanvasElement;
  count: number;
  /** Whom this page had shown when it was taken. */
  shown: number[];
  close(): void;
}

/** What I see of myself then, in `view`'s place. */
export const dressedView = h("canvas");
dressedView.hidden = true;
/** Said on it while only the backdrop is to be seen, which looked like a fault (Ümit #43000). */
export const nobodyNote = h("p", "call-nobody");
nobodyNote.setAttribute("role", "status");
nobodyNote.hidden = true;
/** So many pictures in a row with nobody: one alone may be a hand before the camera. */
const NOBODY_AFTER = 8;

let putUp = Math.floor(Math.random() * 6);

/** `made`: another one is there. `failed`: there will be none, nor a Dressing if that is so from the start. */
export function dress(view: HTMLVideoElement, shownPeople: () => number[], made: () => void, failed: () => void): Dressing | undefined {
  const choice = backdrop();
  const fail = (): void => {
    broken = true;
    failed();
  };
  let worker: Worker;
  try {
    worker = new Worker("/backdrop-worker.js", { type: "module" });
  } catch {
    fail();
    return undefined;
  }
  const taking = h("canvas");
  const others = h("canvas");
  const turn = putUp++;
  let next: ReturnType<typeof setTimeout> | undefined;
  let startedAt = 0;
  let size = "";
  let takenOf = -1;
  let shown: number[] = [];
  let nobody = 0;
  nobodyNote.hidden = true;

  const take = (): void => {
    try {
      capture();
    } catch (error) {
      console.error(error);
      fail();
    }
  };
  const capture = (): void => {
    const again = view.readyState < HTMLMediaElement.HAVE_CURRENT_DATA || view.videoWidth === 0 || view.currentTime === takenOf;
    if (again) return void (next = setTimeout(take, PICTURE_MS / 4));
    startedAt = performance.now();
    takenOf = view.currentTime;
    shown = shownPeople();
    const scale = Math.min(1, PICTURE_SIDE / Math.max(view.videoWidth, view.videoHeight));
    const [width, height] = [Math.round(view.videoWidth * scale), Math.round(view.videoHeight * scale)];
    if (taking.width !== width) taking.width = width;
    if (taking.height !== height) taking.height = height;
    const pen = taking.getContext("2d", { willReadFrequently: true })!;
    const pixels = (): Pixels => {
      const { data } = pen.getImageData(0, 0, width, height);
      return { width, height, data };
    };
    let wallpaper: Pixels | null | undefined;
    if (size !== `${width} ${height}`) {
      size = `${width} ${height}`;
      wallpaper = null;
      if (choice !== "none" && choice !== "blur") {
        drawWallpaper(pen, choice, width, height, turn);
        wallpaper = pixels();
      }
    }
    pen.drawImage(view, 0, 0, width, height);
    const picture = pixels();
    worker.postMessage({ picture, mirrored: view.classList.contains("mirrored"), ...(wallpaper === undefined ? {} : { wallpaper }) } satisfies DressJob, [picture.data.buffer]);
  };
  const put = (canvas: HTMLCanvasElement, { width, height, data }: Pixels): void => {
    canvas.width = width;
    canvas.height = height;
    canvas.getContext("2d")!.putImageData(new ImageData(data, width, height), 0, 0);
  };
  worker.onmessage = ({ data: dressed }: MessageEvent<Dressed>) => {
    if (dressed === "failed") return fail();
    try {
      put(others, dressed.others);
      put(dressedView, dressed.mine ?? dressed.others);
    } catch {
      return fail();
    }
    dressedView.classList.toggle("mirrored", view.classList.contains("mirrored"));
    nobody = dressed.nobody ? nobody + 1 : 0;
    nobodyNote.hidden = nobody < NOBODY_AFTER;
    const words = dressed.nobody === "dark" ? "It's too dark to see you" : "You are not in the picture";
    if (!nobodyNote.hidden && nobodyNote.textContent !== words) nobodyNote.textContent = words;
    dressing.count++;
    dressing.shown = shown;
    made();
    next = setTimeout(take, Math.max(0, startedAt + PICTURE_MS - performance.now()));
  };
  worker.onerror = fail;
  const dressing: Dressing = {
    others,
    count: 0,
    shown,
    close() {
      clearTimeout(next);
      worker.terminate();
      nobodyNote.hidden = true;
    },
  };
  next = setTimeout(take);
  return dressing;
}

/** On my own picture: opens the choice; `changed` once another one is made. */
export function backdropButton(changed: () => void): HTMLButtonElement {
  const button = h("button", "call-control call-backdrop");
  button.type = "button";
  setIcon(button, "wallpaper");
  button.title = "Background";
  button.setAttribute("aria-label", button.title);
  button.setAttribute("aria-haspopup", "menu");
  button.addEventListener("click", (event) => {
    event.stopPropagation();
    if (menu) return closeMenu();
    menu = h("div", "entry-menu backdrop-menu");
    menu.setAttribute("role", "menu");
    menu.setAttribute("aria-label", "Background");
    for (const [id, label] of CHOICES) {
      const item = h("button", "entry-menu-item", label);
      item.type = "button";
      item.setAttribute("role", "menuitemradio");
      item.setAttribute("aria-checked", String(id === backdrop()));
      item.addEventListener("click", () => {
        if (id === backdrop()) return;
        broken = false;
        localStorage.setItem(KEY, id);
        changed();
      });
      menu.append(item);
    }
    // In the feed, which hides everything else while it fills the screen.
    dom.callFeed.append(menu);
    const at = button.getBoundingClientRect();
    menu.style.left = `${Math.max(8, Math.min(at.left, innerWidth - menu.offsetWidth - 8))}px`;
    menu.style.top = `${Math.max(8, Math.min(at.bottom + 4, innerHeight - menu.offsetHeight - 8))}px`;
    menu.querySelector<HTMLElement>('[aria-checked="true"]')?.focus();
  });
  return button;
}

let menu: HTMLElement | undefined;
export function closeMenu(): void {
  menu?.remove();
  menu = undefined;
}
document.addEventListener("click", closeMenu);
document.addEventListener("keydown", (event) => {
  if (!menu || event.key !== "Escape") return;
  event.preventDefault();
  closeMenu();
});
