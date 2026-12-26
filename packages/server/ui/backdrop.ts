// What stands behind me in a call (Ümit #42764): my room, my room blurred, or a wallpaper; chosen among the call's buttons
// or in Settings (Ümit #43624), one choice, remembered in this browser. The others get only pictures it is in, and nothing
// of the room before it is there. The person is found on this device (backdrop-worker.ts); no picture leaves it for that.
import { PICTURE_MS, PICTURE_SIDE } from "../src/call-video";
import type { Dressed, DressJob } from "./backdrop-worker";
import type { Pixels } from "./dressing";
import { h } from "./html";
import { setIcon } from "./icons";
import { Pace } from "./pace";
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

/** My camera takes another choice at once. */
let changed = (): void => undefined;
export function whenBackdropChanges(act: () => void): void {
  changed = act;
}

function choose(id: Backdrop): void {
  if (id === backdrop()) return;
  localStorage.setItem(KEY, id);
  tellChoice();
}

function tellChoice(): void {
  broken = false;
  changed();
  drawSetting();
}
// Chosen on another page of this browser, which may be the one with Settings open.
window.addEventListener("storage", (event) => event.key === KEY && tellChoice());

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
  let closed = false;
  const fail = (): void => {
    // Another backdrop, or none, is in its place already: that one is not to be taken for broken, which would show my room.
    if (closed) return;
    broken = true;
    failed();
    drawSetting();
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
  const pace = new Pace(take);
  const capture = (): void => {
    const again = view.readyState < HTMLMediaElement.HAVE_CURRENT_DATA || view.videoWidth === 0 || view.currentTime === takenOf;
    if (again) return pace.in(PICTURE_MS / 4);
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
    if (closed) return;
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
    pace.in(Math.max(0, startedAt + PICTURE_MS - performance.now()));
  };
  worker.onerror = fail;
  const dressing: Dressing = {
    others,
    count: 0,
    shown,
    close() {
      closed = true;
      pace.stop();
      worker.terminate();
      nobodyNote.hidden = true;
    },
  };
  pace.in(0);
  return dressing;
}

/** Among the call's buttons (calls.ts): opens the choice. */
export function backdropButton(): HTMLButtonElement {
  const button = h("button", "call-control");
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
      item.addEventListener("click", () => choose(id));
      menu.append(item);
    }
    // Where its button is: the feed hides everything else while it fills the screen, and so does an open window.
    (button.closest("dialog, #call-feed") ?? document.body).append(menu);
    const at = button.getBoundingClientRect();
    menu.style.left = `${Math.max(8, Math.min(at.left, innerWidth - menu.offsetWidth - 8))}px`;
    const below = at.bottom + 4;
    menu.style.top = `${below + menu.offsetHeight + 8 <= innerHeight ? below : Math.max(8, at.top - 4 - menu.offsetHeight)}px`;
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

// ---- In Settings ----

/** The same choice in Settings, before and after a call too; nothing where a browser gives no camera. */
export function backdropSetting(): HTMLElement | string {
  if (typeof navigator.mediaDevices?.getUserMedia !== "function") return "";
  const group = h("div", "backdrop-choices");
  group.setAttribute("role", "radiogroup");
  group.setAttribute("aria-label", "Behind you in calls");
  for (const [id, label] of CHOICES) {
    const radio = h("input");
    radio.type = "radio";
    radio.name = "backdrop";
    radio.value = id;
    radio.checked = id === backdrop();
    radio.addEventListener("change", () => choose(id));
    const row = h("label", "settings-check");
    row.append(radio, preview(id), label);
    group.append(row);
  }
  const section = h("div");
  section.append(
    h("h3", "", "Behind you in calls"),
    group,
    h("p", "dialog-hint", "What the others see behind you while your camera is on. During a call the Background button beside the camera button changes it too. You are found in the picture on this device. Only this browser.")
  );
  return section;
}

/** A wallpaper small, as it is; my room is nothing to show here. */
function preview(id: Backdrop): HTMLCanvasElement {
  const canvas = h("canvas", `backdrop-preview${id === "blur" ? " blurred" : ""}`);
  canvas.setAttribute("aria-hidden", "true");
  [canvas.width, canvas.height] = [PICTURE_SIDE, (PICTURE_SIDE * 3) / 4];
  if (id !== "none" && id !== "blur") drawWallpaper(canvas.getContext("2d")!, id, canvas.width, canvas.height, 0);
  return canvas;
}

/** Settings may be open: over the call, or on another page. */
function drawSetting(): void {
  for (const radio of document.querySelectorAll<HTMLInputElement>('.backdrop-choices input')) radio.checked = radio.value === backdrop();
}
