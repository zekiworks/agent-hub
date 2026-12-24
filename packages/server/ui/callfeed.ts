// The call whose sound this page carries, in the main pane like a video post (Can #41257): "Video feed" with the
// cameras in a grid, or "Audio feed"; under it a waveform of what comes in, and the call's buttons. It stands over the
// messages of whatever is open there, for the whole call.
import { dom, PHONE, roomBehind } from "./dom";
import { h } from "./html";
import { setIcon } from "./icons";

/** One bar of the waveform for this long. */
const BAR_MS = 60;
const BAR_PX = 4;

export interface FeedParts {
  /** The call in words, and its time. */
  line: HTMLElement[];
  /** The cameras; without any it is an audio feed. */
  pictures: HTMLElement;
  buttons: HTMLElement[];
  /** What everyone else says, as this page plays it. */
  heard: AnalyserNode | undefined;
  /** The conversation in the main pane is another one than the call's room: the feed is smaller there. */
  elsewhere: boolean;
}

const title = h("strong", "call-feed-title");
const line = h("div", "call-line");
const head = h("div", "call-feed-head");
head.append(title, line);
const player = h("div", "call-player");
const wave = h("canvas", "call-wave");
wave.setAttribute("aria-hidden", "true");
const buttons = h("div", "call-feed-buttons");
const fullButton = h("button", "call-control call-full");
fullButton.type = "button";
fullButton.addEventListener("click", () => setFull(!isFull()));

/** The waveform, the newest bar last, each 0 to 1. */
let bars: number[] = [];
let heard: AnalyserNode | undefined;
let ticking: ReturnType<typeof setInterval> | undefined;

/** The feed as the call is now; without `parts` this page carries none. */
export function drawFeed(parts: FeedParts | undefined): void {
  const { callFeed: feed } = dom;
  feed.hidden = !parts;
  heard = parts?.heard;
  if (!parts) {
    setFull(false);
    clearInterval(ticking);
    ticking = undefined;
    bars = [];
    feed.replaceChildren();
    return;
  }
  const video = parts.pictures.childElementCount > 0;
  if (!video) setFull(false);
  feed.classList.toggle("elsewhere", parts.elsewhere);
  title.textContent = video ? "Video feed" : "Audio feed";
  line.replaceChildren(...parts.line);
  buttons.replaceChildren(...parts.buttons);
  player.hidden = !video;
  if (feed.childElementCount === 0) {
    player.replaceChildren(parts.pictures, fullButton);
    feed.replaceChildren(head, player, wave, buttons);
  }
  drawFullButton();
  ticking ??= setInterval(tick, BAR_MS);
}

/** Whether the feed is on the screen, not behind the list of conversations or an open Workspace of a phone. */
export function feedShown(): boolean {
  return dom.callFeed.getClientRects().length > 0 && !(PHONE.matches && (roomBehind() || !dom.pane.hidden));
}

// ---- Full screen ----

const isFull = (): boolean => dom.callFeed.classList.contains("full");

/** An iPhone gives only a video of its own the whole screen: there the feed fills the page. */
function setFull(on: boolean): void {
  if (on === isFull()) return;
  const { callFeed: feed } = dom;
  feed.classList.toggle("full", on);
  drawFullButton();
  const leave = (): void => {
    if (!isFull() && document.fullscreenElement === feed) void document.exitFullscreen().catch(() => undefined);
  };
  // Given only after a moment: by then the call may be over, or the button pressed again.
  if (on) void feed.requestFullscreen?.().then(leave, () => undefined);
  else leave();
}

function drawFullButton(): void {
  const on = isFull();
  setIcon(fullButton, on ? "minimize" : "maximize");
  fullButton.title = on ? "Leave full screen" : "Full screen";
  fullButton.setAttribute("aria-label", fullButton.title);
}

document.addEventListener("fullscreenchange", () => {
  if (document.fullscreenElement === dom.callFeed) return;
  dom.callFeed.classList.remove("full");
  drawFullButton();
});
document.addEventListener("keydown", (event) => {
  // Where the browser has the full screen, Esc is its own.
  if (event.key !== "Escape" || !isFull() || document.fullscreenElement) return;
  event.stopPropagation();
  event.preventDefault();
  setFull(false);
}, true);

// ---- The waveform ----

const samples = new Float32Array(2048);

function tick(): void {
  const width = wave.clientWidth;
  if (document.visibilityState !== "visible" || width === 0) return;
  let peak = 0;
  heard?.getFloatTimeDomainData(samples);
  if (heard) for (const v of samples) peak = Math.max(peak, Math.abs(v));
  const height = wave.clientHeight;
  // The root, so that quiet speech shows too.
  bars.push(Math.sqrt(Math.min(1, peak)));
  const room = Math.floor(width / BAR_PX);
  if (bars.length > room) bars = bars.slice(-room);
  const scale = devicePixelRatio;
  if (wave.width !== Math.round(width * scale) || wave.height !== Math.round(height * scale)) {
    wave.width = Math.round(width * scale);
    wave.height = Math.round(height * scale);
  }
  const pen = wave.getContext("2d")!;
  pen.setTransform(scale, 0, 0, scale, 0, 0);
  pen.clearRect(0, 0, width, height);
  pen.fillStyle = getComputedStyle(wave).color;
  // A quiet bar everywhere at first, so that it reads as a waveform before anyone speaks.
  for (let i = 0; i < room; i++) {
    const tall = Math.max(2, (bars[bars.length - room + i] ?? 0) * height);
    pen.fillRect(width - (room - i) * BAR_PX, (height - tall) / 2, BAR_PX - 2, tall);
  }
}
