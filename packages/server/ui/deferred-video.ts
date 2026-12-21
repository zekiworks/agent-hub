import { withCurrentKey } from "./api";
import { h } from "./html";
import { setIcon } from "./icons";

const notLoaded = new WeakMap<HTMLMediaElement, () => void>();

/** Open an idle video on Play or when a comment jumps to a time in it. Audio is already ready to use. */
export function openVideo(media: HTMLMediaElement): void {
  const open = notLoaded.get(media);
  if (!open) return;
  notLoaded.delete(media);
  open();
}

/**
 * No source or native controls on screen until the viewer chooses this video. Meanwhile ▷ shows a still of it once on
 * screen (Can #34459), else the ▷ alone.
 */
export function deferredVideo(name: string, url: string, playerClass: string): [HTMLButtonElement, HTMLVideoElement] {
  const play = h("button", "btn video-play");
  play.type = "button";
  // The ▷ alone, as on a player (Ümit #27763: the words "Play video" were not needed).
  setIcon(play, "play");
  play.title = "Play video";
  play.setAttribute("aria-label", `Play video: ${name}`);
  // The still is read through `still`: the Hub hands it the file a part at a time (Can #26475).
  videoStill(`${url}${url.includes("?") ? "&" : "?"}still`, play, (still) => {
    play.classList.add("video-play-still");
    play.prepend(stillImage(still, "video-still"));
  });
  const video = h("video", playerClass);
  video.hidden = true;
  video.controls = true;
  video.playsInline = true;
  video.title = name;
  notLoaded.set(video, () => {
    const focused = document.activeElement === play;
    play.remove();
    video.hidden = false;
    video.src = withCurrentKey(url);
    if (focused) video.focus({ preventScroll: true });
  });
  play.addEventListener("click", (event) => {
    event.stopPropagation();
    openVideo(video);
    void video.play().catch(() => undefined);
  });
  return [play, video];
}

// ---- Stills (Can #34459) ----
// Every video the website shows (a published file, an attachment, a linked video) gets a still taken from one of its
// frames, as players and chat apps show, instead of a bare ▷. No server work: the browser reads the video's head
// (`preload="metadata"`) in a muted player that is never shown, seeks into it (range requests, not the whole file),
// and draws the frame on a canvas. Frames that are blank (black, white, one colour, as many videos start) are passed
// over for a later one. A video the browser cannot read, or whose frames are all blank, keeps the ▷ alone.
// What that costs is bounded (Codex #34585): a few readers at once, each dropping its video as soon as it has its still;
// an attached or published video comes from the Hub at most 1 MiB a request (`?still`, files.ts; Can #26475: the player
// asks for the rest of the file each time, and from the Hub's disk it had up to all of it before its frame was drawn);
// a linked video comes through the Hub, at most 4 MiB a request (link-preview.ts), and only while the Hub keeps the
// link's preview: when it answers 404, the link is asked of it again once and the still tried again (Codex #34691).

/**
 * A still of a video: its picture and size. The picture is a data: URL, not a blob: URL (Codex #34585): no URL to revoke,
 * so dropping a still from the cache never blanks an element still showing it, and its memory goes with the last holder.
 */
export interface VideoStill {
  src: string;
  width: number;
  height: number;
}

/** Where a still is looked for, as parts of the video's length, until one is not blank. */
const TRIES = [0.1, 0.25, 0.5, 0.75];
/** Seconds tried in a video whose length is not known (a recording that never wrote it). */
const TRIES_UNKNOWN_LENGTH = [1, 3];
/** Videos read at once: each is a player with its own requests and decoder. */
const AT_ONCE = 2;
/** Widest still kept: the players are at most 480 px wide, so this stays sharp on a phone's dense screen too. */
const STILL_WIDTH = 640;
/** How long one step (the head, a seek) may take before the video keeps its ▷ alone. */
const STEP_MS = 15_000;
/** Below this spread of brightness (0–255) a frame is one colour: a blank, not a picture. */
const BLANK_SPREAD = 6;
/** Stills kept for videos drawn again (messages are drawn again often); the least recently shown go first. */
const KEPT = 100;
/** How long a video whose still could not be made keeps its ▷ alone before it is tried again: the failure may pass. */
const FAILED_MS = 60_000;
/** What makeStill gives for a video the browser could not read at all (its address failed), not one it found no still in. */
const UNREAD = "unread";

/** Stills made, by video address, least recently shown first (null: none could be made, at `at`). */
const stills = new Map<string, { still: VideoStill | null; at: number }>();
/** Stills being made, with the elements waiting for each. */
const making = new Map<string, { near: Element[]; still: Promise<VideoStill | null> }>();
/** Elements waiting to come on screen, with what then starts. */
const waiting = new WeakMap<Element, Array<() => void>>();
let onScreen: IntersectionObserver | undefined;
let busy = 0;
const queued: Array<() => void> = [];

/**
 * Calls `show` with a still of the video at `url` (a same-origin address, so its pixels can be read), once `near` is
 * on screen: at once when one was made before, not when none could be made in the last FAILED_MS. `again`, for a video
 * that `url` serves only while the Hub knows of it: when `url` answers 404, makes it known again, and says whether it
 * is still a video to try once more.
 */
export function videoStill(url: string, near: Element, show: (still: VideoStill) => void, again?: () => Promise<boolean>): void {
  const kept = stills.get(url);
  if (kept && (kept.still || Date.now() - kept.at < FAILED_MS)) {
    // Shown again: the last to be dropped.
    stills.delete(url);
    stills.set(url, kept);
    if (kept.still) show(kept.still);
    return;
  }
  whenOnScreen(near, () => void stillOf(url, near, again).then((still) => still && show(still)));
}

/** Runs `start` once `el` comes on screen. */
export function whenOnScreen(el: Element, start: () => void): void {
  onScreen ??= new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      onScreen!.unobserve(entry.target);
      const starts = waiting.get(entry.target) ?? [];
      waiting.delete(entry.target);
      for (const go of starts) go();
    }
  });
  const starts = waiting.get(el);
  if (starts) starts.push(start);
  else waiting.set(el, [start]);
  onScreen.observe(el);
}

/** An <img> of `still`, sized before it loads so nothing around it moves. */
export function stillImage(still: VideoStill, className: string): HTMLImageElement {
  const img = h("img", className);
  img.src = still.src;
  img.width = still.width;
  img.height = still.height;
  img.alt = "";
  return img;
}

function stillOf(url: string, near: Element, again?: () => Promise<boolean>): Promise<VideoStill | null> {
  const pending = making.get(url);
  if (pending) {
    pending.near.push(near);
    return pending.still;
  }
  const job = { near: [near], still: Promise.resolve<VideoStill | null>(null) };
  job.still = inTurn(async () => {
    // Everything waiting for it was drawn over or taken off the page while it queued (Codex #34585): nothing read, and
    // nothing remembered, so the next one drawn tries.
    if (!job.near.some((el) => el.isConnected)) return undefined;
    const still = await makeStill(url).catch(() => null);
    if (still !== UNREAD) return still;
    // Not read at all: when because the Hub no longer relays it (404: its cache dropped the link, or it restarted), the
    // link is asked of it again, once, and the still tried again (Codex #34691).
    if (!again || !(await gone(url)) || !(await again())) return null;
    const retried = await makeStill(url).catch(() => null);
    return retried === UNREAD ? null : retried;
  }).then((still) => {
    making.delete(url);
    if (still === undefined) return null;
    stills.delete(url);
    stills.set(url, { still, at: Date.now() });
    if (stills.size > KEPT) stills.delete(stills.keys().next().value!);
    return still;
  });
  making.set(url, job);
  return job.still;
}

/** Whether `url` answers 404 (asked for one byte, so nothing more is read when it does not). */
async function gone(url: string): Promise<boolean> {
  const res = await fetch(withCurrentKey(url), { headers: { Range: "bytes=0-0" } }).catch(() => undefined);
  await res?.body?.cancel().catch(() => undefined);
  return res?.status === 404;
}

/** Runs `work` when fewer than AT_ONCE others run. */
async function inTurn<T>(work: () => Promise<T>): Promise<T> {
  if (busy < AT_ONCE) busy++;
  else await new Promise<void>((go) => queued.push(go));
  try {
    return await work();
  } finally {
    // The place goes straight to the next in line, so no newcomer slips in between.
    const next = queued.shift();
    if (next) next();
    else busy--;
  }
}

/** Whether `event` came on `media` within STEP_MS (false on an error: a format the browser cannot play). */
function until(media: HTMLMediaElement, event: string): Promise<boolean> {
  return new Promise((done) => {
    const end = (ok: boolean) => {
      clearTimeout(timer);
      media.removeEventListener(event, yes);
      media.removeEventListener("error", no);
      done(ok);
    };
    const yes = () => end(true);
    const no = () => end(false);
    const timer = setTimeout(no, STEP_MS);
    media.addEventListener(event, yes);
    media.addEventListener("error", no);
  });
}

async function makeStill(url: string): Promise<VideoStill | null | typeof UNREAD> {
  // In the page but unseen: Safari (WebKit) draws no frame of a player outside the page, only a transparent box.
  const video = h("video", "video-still-reader");
  video.setAttribute("aria-hidden", "true");
  // Muted and inline: nothing is heard, and an iPhone does not take it full screen.
  video.muted = true;
  video.playsInline = true;
  video.preload = "metadata";
  video.src = withCurrentKey(url);
  document.body.append(video);
  try {
    if (!(await until(video, "loadedmetadata"))) return video.error ? UNREAD : null;
    if (!video.videoWidth || !video.videoHeight) return null;
    const length = video.duration;
    const times = Number.isFinite(length) && length > 0 ? TRIES.map((part) => part * length) : TRIES_UNKNOWN_LENGTH;
    const sample = h("canvas");
    sample.width = sample.height = 16;
    const pen = sample.getContext("2d", { willReadFrequently: true });
    if (!pen) return null;
    for (const at of times) {
      video.currentTime = at;
      if (!(await until(video, "seeked"))) return null;
      pen.drawImage(video, 0, 0, sample.width, sample.height);
      if (!blank(pen.getImageData(0, 0, sample.width, sample.height).data)) return drawStill(video);
    }
    return null;
  } finally {
    // No more requests, and the decoder is let go (Safari keeps players with a source in memory: Ümit #22924).
    video.removeAttribute("src");
    video.load();
    video.remove();
  }
}

/** Whether the frame's pixels (RGBA) are all about one brightness. */
function blank(pixels: Uint8ClampedArray): boolean {
  let sum = 0;
  let squares = 0;
  const n = pixels.length / 4;
  for (let i = 0; i < pixels.length; i += 4) {
    const light = 0.299 * pixels[i]! + 0.587 * pixels[i + 1]! + 0.114 * pixels[i + 2]!;
    sum += light;
    squares += light * light;
  }
  const mean = sum / n;
  return Math.sqrt(Math.max(0, squares / n - mean * mean)) < BLANK_SPREAD;
}

function drawStill(video: HTMLVideoElement): VideoStill {
  const canvas = h("canvas");
  canvas.width = Math.min(STILL_WIDTH, video.videoWidth);
  canvas.height = Math.round((canvas.width * video.videoHeight) / video.videoWidth);
  canvas.getContext("2d")?.drawImage(video, 0, 0, canvas.width, canvas.height);
  return { src: canvas.toDataURL("image/jpeg", 0.85), width: canvas.width, height: canvas.height };
}
