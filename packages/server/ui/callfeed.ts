// The call whose sound this page carries, in the main pane like a video post (Can #41257): "Call in #room", with
// the cameras in a grid while one is on; under it a waveform of what is said, the last words written down, and the call's
// buttons. It stands over the messages of whatever is open there, for the whole call.
//
// A line with a grip under it shares the height between the call and the chat (Ümit #43605), in three sizes: "row", the
// chat fully open and the call one row of small pictures, name, time and buttons; "split", the line where it was left;
// "tall", the chat closed.
import { chatClosed, dom, followOn, overChat, PHONE, roomBehind } from "./dom";
import { dragLine } from "./grip";
import { h } from "./html";
import { icon, setIcon } from "./icons";
import { arrange } from "./picturegrid";

/** One bar of the waveform for this long. */
const BAR_MS = 60;
const BAR_PX = 4;

export interface FeedParts {
  /** The name of the call's room; without, a call between people. */
  room?: string;
  /** Opens the conversation the call belongs to, while another one is open (Ümit #43666). */
  open?: () => void;
  /** The call in words, and its time. */
  line: HTMLElement[];
  /** Everyone in it, by the number the Hub knows this coming in of theirs by, and the agents listening. */
  people: { entry: number; name: string; me?: true }[];
  agents: { name: string; doing: "listening" | "thinking" | "talking" }[];
  /** The cameras that are on. */
  pictures: HTMLElement;
  /** The last of what was said, where the call is written down. */
  words: HTMLElement | undefined;
  buttons: HTMLElement[];
  /** What everyone else says, as this page plays it, and what its own microphone hears. */
  heard: AnalyserNode | undefined;
  said: AnalyserNode | undefined;
  /** The conversation in the main pane is another one than the call's room: the feed is smaller there. */
  elsewhere: boolean;
}

const body = h("div", "call-feed-body");
const title = h("button", "call-feed-title");
title.type = "button";
title.addEventListener("click", () => open?.());
let open: (() => void) | undefined;
const line = h("div", "call-line");
const head = h("div", "call-feed-head");
head.append(title, line);
const player = h("div", "call-player");
/** Whoever has no camera on, and the agents: beside the pictures in the call's row, and along in another room. */
const faces = h("div", "call-faces");
const tiles = h("div", "call-tiles");
tiles.append(player, faces);
const wave = h("canvas", "call-wave");
const written = h("div", "call-written");
wave.setAttribute("aria-hidden", "true");
const buttons = h("div", "call-feed-buttons");
const fullButton = h("button", "call-control call-full");
fullButton.type = "button";
fullButton.addEventListener("click", () => setFull(!isFull()));

let pictures: HTMLElement | undefined;
const lay = (): void => {
  if (pictures && video) arrange(pictures);
};
// Its width, also in a window or beside a Workspace that changes, and the height the line gives it.
const room = new ResizeObserver(lay);
for (const el of [head, player]) room.observe(el);

/** The waveform, the newest bar last, each 0 to 1, and whether it was me. */
let bars: { loud: number; me: boolean }[] = [];
let heard: AnalyserNode | undefined;
let said: AnalyserNode | undefined;
let ticking: ReturnType<typeof setInterval> | undefined;

/** The feed as the call is now; without `parts` this page carries none. */
export function drawFeed(parts: FeedParts | undefined): void {
  const { callFeed: feed } = dom;
  feed.hidden = !parts;
  heard = parts?.heard;
  said = parts?.said;
  open = parts?.open;
  if (!parts) {
    setFull(false);
    clearInterval(ticking);
    ticking = undefined;
    bars = [];
    talking = [];
    feed.replaceChildren();
    video = false;
    fitCall();
    tellPlaced();
    return;
  }
  video = parts.pictures.childElementCount > 0;
  if (!video) setFull(false);
  where = parts.elsewhere ? "elsewhere" : "room";
  feed.classList.toggle("elsewhere", parts.elsewhere && !alongHere());
  title.replaceChildren(...(parts.room === undefined ? ["Call"] : [h("span", "call-feed-in", "Call in "), parts.room]));
  title.disabled = !open;
  if (open) title.setAttribute("aria-label", `Back to the call${parts.room === undefined ? "" : ` in ${parts.room}`}`);
  else title.removeAttribute("aria-label");
  line.replaceChildren(...parts.line);
  // Whole here, where the line has no room for all of it.
  head.title = [title, ...parts.line].map((part) => part.textContent).filter(Boolean).join(" · ");
  written.hidden = !parts.words;
  written.replaceChildren(...(parts.words ? [parts.words] : []));
  buttons.replaceChildren(...parts.buttons);
  player.hidden = !video;
  if (feed.childElementCount === 0) {
    pictures = parts.pictures;
    player.replaceChildren(pictures, fullButton);
    body.replaceChildren(head, tiles, wave, written, buttons);
    feed.replaceChildren(body);
  }
  drawFaces(parts);
  drawFullButton();
  fitCall();
  tellPlaced();
  ticking ??= setInterval(tick, BAR_MS);
}

// ---- Who is in it ----

/** Who is talking, as the Hub said last (calls.ts). */
let talking: readonly number[] = [];

/** One picture for each person, their screen's, their camera's or a letter, and one for each agent, in the row's order. */
let everyone: HTMLElement[] = [];

/** `entries` are talking now: a green edge on their pictures, and said in words (Ümit #43672). */
export function drawTalking(entries: readonly number[]): void {
  talking = entries;
  for (const face of everyone) if (face.dataset.entry) markTalking(face, talking.includes(Number(face.dataset.entry)));
}

function markTalking(face: HTMLElement, on: boolean): void {
  face.classList.toggle("talking", on);
  face.title = `${face.dataset.name}${on ? ", talking" : ""}`;
  face.setAttribute("aria-label", face.title);
}

/** For someone without a picture: a letter where names have no room, else an icon over the name (styles.css). */
function drawn(name: string, className: string): HTMLElement {
  const face = h("span", `call-face ${className}`);
  const box = h("span", "call-face-box");
  if (className === "call-agent") box.append(icon("bot"));
  else box.append(icon("user"), h("b", "", [...name][0]?.toLocaleUpperCase()));
  face.append(box, h("span", "call-face-name", className === "call-me" ? "You" : name));
  face.setAttribute("role", "img");
  return face;
}

/** A shared screen first, then the others, those with a camera before those without, then I, then the agents. */
function drawFaces({ people, agents, pictures }: FeedParts): void {
  const shown = people.map(({ entry, name, me }) => {
    const picture = pictures.querySelector<HTMLElement>(`:scope > [data-entry="${entry}"]`);
    const face = picture ?? drawn(name, me ? "call-me" : "call-other");
    face.dataset.entry = String(entry);
    face.dataset.name = picture?.querySelector("figcaption")?.textContent ?? (me ? "You" : name);
    return { face, picture, rank: picture?.classList.contains("call-screen") ? 0 : me ? 3 : picture ? 1 : 2 };
  });
  const listeners = agents.map(({ name, doing }) => {
    const face = drawn(name, "call-agent");
    face.dataset.name = `${name}, ${doing === "listening" ? "an agent, listening" : `an agent, ${doing}`}`;
    markTalking(face, false);
    face.classList.toggle("talking", doing === "talking");
    return face;
  });
  // Whoever shows both has the camera in the corner of the screen, which stands for them.
  for (const corner of pictures.querySelectorAll<HTMLElement>(".call-corner")) {
    corner.dataset.name = corner.querySelector("figcaption")!.textContent!;
    markTalking(corner, false);
  }
  faces.replaceChildren(...shown.filter(({ picture }) => !picture).map(({ face }) => face), ...listeners, more);
  everyone = [...shown.sort((a, b) => a.rank - b.rank).map(({ face }) => face), ...listeners];
  drawTalking(talking);
  fitFaces();
}

/** "+3": those the row has no room for. */
const more = h("span", "call-more");
const FACE_PX = 44;
/** Kept for the name, the time and the buttons, on a narrow phone and in a wide pane. */
const REST_PX = 250;
const REST_SHARE = 0.45;
let width = 0;
new ResizeObserver(([entry]) => {
  if (!entry || entry.contentRect.width === 0) return;
  width = entry.contentRect.width;
  fitFaces();
}).observe(body);

function fitFaces(): void {
  const fit = Math.max(1, Math.floor((width - Math.max(REST_PX, width * REST_SHARE)) / FACE_PX));
  // "+1" would take nearly the room of the one it stands for.
  const room = fit === everyone.length - 1 ? everyone.length : fit;
  for (const [n, face] of everyone.entries()) {
    face.style.setProperty("--at", String(n));
    face.classList.toggle("left-out", n >= room);
  }
  const out = everyone.slice(room);
  more.hidden = out.length === 0;
  more.textContent = `+${out.length}`;
  more.title = out.map((face) => face.dataset.name).join("; ");
}

// ---- Its share of the height ----

/**
 * How the call looks in another room than its own is still open (#43609, #43672, #43717). Off: as in its own, but smaller.
 * On: it starts as its row, which there is its name and time beside the buttons, and under them everyone in it as small
 * pictures with their names; the line pulled down makes it the same large view as in its own room.
 */
const ALONG_IN_OTHER_ROOMS: boolean = false;
const alongHere = (): boolean => ALONG_IN_OTHER_ROOMS && where === "elsewhere";

type Size = "row" | "split" | "tall";
type Where = "room" | "elsewhere";
/** `share`: the line's last place between the two ends, of the pane's height; undefined until it is dragged. */
interface Place {
  size: Size;
  share: number | undefined;
}

/**
 * Where the call is drawn, in its own room and while another conversation is open: the one place that decides it. Should
 * nothing of it stand over another room's messages (Can #43609), `elsewhere` names another box here; and without a `line`
 * the call is its row there.
 */
const PLACES: Record<Where, { box: HTMLElement; line: boolean }> = {
  room: { box: dom.callPlace, line: true },
  elsewhere: { box: dom.callPlace, line: true },
};

/** As it is until someone moves the line: as high as the call needs (styles.css). */
const usual = (at: Where): Place => ({ size: ALONG_IN_OTHER_ROOMS && at === "elsewhere" ? "row" : "split", share: undefined });
/** Each has its own, so that being in another room never moves the line in the call's room (Codex #43636). */
const keyOf = (at: Where): string => `agent-bus.callHeight.${at}`;
const read = (at: Where): Place => ({ ...usual(at), ...(JSON.parse(localStorage.getItem(keyOf(at)) ?? "{}") as Partial<Place>) });
const kept: Record<Where, Place> = { room: read("room"), elsewhere: read("elsewhere") };
let where: Where = "room";
/** A camera or screen is on. Without, there is little to size: between the two ends the call is as high as it needs. */
let video = false;

/** Lower than this the pictures are too small to make out, or there is no room for the waveform: the row. */
const LEAST_PX = { video: 200, sound: 120, along: 150 };
/** With a camera on, this much shows the pictures well over the buttons: for it the messages give way (mostOfCall). */
const GOOD_PX = 240;
const STEP_PX = 24;

/** The size drawn: a call in between has none where there is no room for both (mostOfCall). */
let sizeNow: Size = "split";

/** Draws the call as it is kept, or for a frame of a drag at `dragged`: then it only writes. */
export function fitCall(dragged?: Place): void {
  const { callFeed: feed, callStrip: strip, callGrip: grip, chat } = dom;
  const { box, line: withLine } = PLACES[where];
  if (feed.parentElement !== box) box.append(feed, strip);
  // While one writes on a phone, the keyboard and the chat have the height, and in a low window the Workspace; after it all
  // is as it was.
  const low = squeezed || document.documentElement.classList.contains("keyboard-up");
  strip.hidden = feed.hidden || low || !withLine;
  const place = dragged ?? kept[where];
  let size = low || !withLine ? "row" : place.size;
  let { share } = place;
  if (!dragged && size === "split" && !feed.hidden && !isFull()) {
    const most = mostOfCall();
    // Not laid out (a phone's list of conversations is in front): fitted once it is.
    if (chat.clientHeight === 0) share = undefined;
    else if (most <= 0) size = "row";
    else share = shareFor(most);
  }
  const sized = size === "tall" || (size === "split" && share !== undefined);
  sizeNow = size;
  const along = size === "row" && alongHere() && withLine && !low;
  feed.classList.toggle("as-row", size === "row" && !along && !isFull());
  feed.classList.toggle("along", along && !isFull());
  feed.classList.toggle("sized", sized && !isFull());
  // By the reader's hand, not only because the messages keep their third.
  feed.classList.toggle("asked", sized && (size === "tall" || place.share !== undefined));
  feed.style.setProperty("--share", String(size === "tall" ? 1 : share));
  chat.classList.toggle("chat-closed", size === "tall" && !feed.hidden);
  if (!dragged) lay();
  if (strip.hidden) return;
  dom.callUp.disabled = size === "row";
  dom.callDown.disabled = size === "tall";
  const at = Math.round(100 * (size === "row" ? 0 : size === "tall" ? 1 : (share ?? feed.offsetHeight / (chat.clientHeight || 1))));
  grip.setAttribute("aria-valuenow", String(at));
  grip.setAttribute("aria-valuetext", size === "row" ? "The chat is fully open" : size === "tall" ? "The chat is closed" : `${at}% for the call`);
}

/** What the call wants while its line was never moved, in px. */
let wanted = 0;
/**
 * The call's share of the chat between the two ends, at most `most` px: where the line was left; never moved, or without a
 * camera, none, as the call is as high as it needs, unless that is more.
 */
function shareFor(most: number): number | undefined {
  const { callFeed: feed, chat, messageScroll: scroll } = dom;
  const { share } = kept[where];
  // Left in a higher window, say a phone since turned, it still shows the pictures (Codex #44493).
  if (video && share !== undefined) return Math.min(Math.max(share, leastPx() / chat.clientHeight), most / chat.clientHeight);
  const at = scroll.scrollTop;
  feed.classList.remove("as-row", "along", "sized");
  lay();
  wanted = feed.offsetHeight;
  // The messages were higher for a moment, which moves those near their end.
  if (scroll.scrollTop !== at) requestAnimationFrame(followOn);
  // Smaller in another room than in its own.
  const limit = where === "elsewhere" ? Math.max(Math.min(most, leastPx()), most * 0.8) : most;
  return wanted > limit ? limit / chat.clientHeight : undefined;
}

const leastPx = (): number => LEAST_PX[video ? "video" : alongHere() ? "along" : "sound"];

/**
 * The highest the call may be with the chat open: the messages keep a third of it (Ümit #44248), but in a low window or on
 * a phone they give way for what the pictures need, down to a few lines. 0 where that is too little for the call: it is
 * its row.
 */
function mostOfCall(): number {
  const { chat, callStrip: strip } = dom;
  const room = chat.clientHeight - besides() - strip.offsetHeight;
  const most = Math.max(room - Math.ceil(chat.clientHeight / 3), Math.min(video ? GOOD_PX : leastPx(), room - MESSAGES_PX));
  return most < leastPx() ? 0 : most;
}
/** What stands in the chat besides the call and the messages. */
export const besides = (): number => dom.composer.offsetHeight + dom.threadCrumb.offsetHeight + dom.workingLine.offsetHeight;

function keep(place: Place): void {
  kept[where] = place;
  localStorage.setItem(keyOf(where), JSON.stringify(place));
  fitCall();
  for (const listener of placed) listener(true);
}

// ---- With the Workspace under the conversation (pane.ts; Ümit #43760) ----

/** What always stays of the messages, about three lines. */
export const MESSAGES_PX = 90;
/** The call is its row, whatever its place, for there is no height for more. */
let squeezed = false;
export function squeezeCall(on: boolean): void {
  squeezed = on;
  fitCall();
}

/** How high the chat must be for the call as it is now, the message box and a few messages. */
export function chatNeeds(): number {
  const { callFeed: feed, callStrip: strip } = dom;
  if (feed.hidden || isFull()) return besides() + MESSAGES_PX;
  const beside = strip.offsetHeight + besides();
  const { share } = kept[where];
  if (!feed.classList.contains("sized")) return feed.offsetHeight + beside + MESSAGES_PX;
  if (sizeNow === "tall") return LEAST_PX.video + beside;
  if (!video || share === undefined) return wanted + beside + MESSAGES_PX;
  return Math.max((beside + MESSAGES_PX) / (1 - share), LEAST_PX.video / share);
}

/** The least the call takes in the chat: the message box grows no further into it. */
export function leastCall(): number {
  const { callFeed: feed, callStrip: strip } = dom;
  if (feed.hidden || isFull()) return 0;
  return (feed.classList.contains("sized") ? leastPx() : feed.offsetHeight) + strip.offsetHeight;
}

const placed: ((moved: boolean) => void)[] = [];
/** The call has another place now: `moved`, its line was; else it began, ended, or a first camera came or the last went. */
export function onCallPlaced(listener: (moved: boolean) => void): void {
  placed.push(listener);
}
let drawnForm = "";
function tellPlaced(): void {
  const form = `${dom.callFeed.hidden} ${video} ${where}`;
  if (form === drawnForm) return;
  drawnForm = form;
  for (const listener of placed) listener(false);
}

/** Someone goes to a message: the chat is there again. */
export function openChat(): void {
  if (chatClosed()) keep({ ...kept[where], size: "split" });
}

/** What the line can do now, read once: from the call's height to its place, at the ends one of the two other sizes. */
function measure(): { height: number; least: number; most: number; placeAt(height: number): Place } {
  const total = dom.chat.clientHeight;
  const most = mostOfCall();
  const least = Math.min(leastPx(), most || Infinity);
  const { share } = kept[where];
  const start = dom.callFeed.offsetHeight;
  // Closed, the chat opens once the line is nearer to the furthest a drag goes than to where it was. No drag closes it.
  const closed = sizeNow === "tall" ? (most + start) / 2 : Infinity;
  return {
    height: start,
    least,
    most,
    placeAt(height) {
      const size = height > closed ? "tall" : height < least || most === 0 ? "row" : "split";
      // Its last place stays for the way back from the ends, and for when a camera is on.
      return { size, share: size === "split" && video ? Math.min(height, most) / total : share };
    },
  };
}

{
  const { callGrip: grip, callUp: up, callDown: down } = dom;
  dragLine(grip, () => {
    const { height, placeAt } = measure();
    return { to: (by) => fitCall(placeAt(height + by)), end: (by) => keep(placeAt(height + by)) };
  });
  grip.addEventListener("dblclick", () => keep(usual(where)));
  grip.addEventListener("keydown", (event) => {
    const { height, least, most, placeAt } = measure();
    let next: Place;
    if (event.key === "ArrowUp") next = placeAt(sizeNow === "tall" ? most : height - STEP_PX);
    else if (event.key === "ArrowDown") next = placeAt(sizeNow === "row" ? least : height + STEP_PX);
    else if (event.key === "Home") next = { ...kept[where], size: "row" };
    else if (event.key === "End") next = { ...kept[where], size: "tall" };
    else return;
    event.preventDefault();
    keep(next);
  });
  // From one end first back to the line's last place, where there is room for one.
  up.addEventListener("click", () => keep({ ...kept[where], size: sizeNow === "tall" ? "split" : "row" }));
  down.addEventListener("click", () => keep({ ...kept[where], size: sizeNow === "row" && mostOfCall() > 0 ? "split" : "tall" }));
}

/** Whether the feed is on the screen, not behind the list of conversations or an open Workspace of a phone. */
export function feedShown(): boolean {
  return dom.callFeed.getClientRects().length > 0 && !overChat() && !(PHONE.matches && (roomBehind() || !dom.pane.hidden));
}

/** Whether the last words written show in it: not in its row, nor where the height is short. */
export function wordsShown(): boolean {
  return feedShown() && written.getClientRects().length > 0;
}

// ---- Full screen ----

const isFull = (): boolean => dom.callFeed.classList.contains("full");

/** An iPhone gives only a video of its own the whole screen: there the feed fills the page. */
function setFull(on: boolean): void {
  if (on === isFull()) return;
  const { callFeed: feed } = dom;
  feed.classList.toggle("full", on);
  drawFullButton();
  fitCall();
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
  fitCall();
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
function loudest(sound: AnalyserNode | undefined): number {
  let peak = 0;
  sound?.getFloatTimeDomainData(samples);
  if (sound) for (const v of samples) peak = Math.max(peak, Math.abs(v));
  return peak;
}

function tick(): void {
  const width = wave.clientWidth;
  if (document.visibilityState !== "visible" || width === 0) return;
  const theirs = loudest(heard);
  const mine = loudest(said);
  const height = wave.clientHeight;
  // The root, so that quiet speech shows too.
  bars.push({ loud: Math.sqrt(Math.min(1, Math.max(theirs, mine))), me: mine > theirs });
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
  const style = getComputedStyle(wave);
  // A quiet bar everywhere at first, so that it reads as a waveform before anyone speaks.
  for (let i = 0; i < room; i++) {
    const bar = bars[bars.length - room + i];
    const tall = Math.max(2, (bar?.loud ?? 0) * height);
    pen.fillStyle = bar?.me ? style.borderTopColor : style.color;
    pen.fillRect(width - (room - i) * BAR_PX, (height - tall) / 2, BAR_PX - 2, tall);
  }
}
