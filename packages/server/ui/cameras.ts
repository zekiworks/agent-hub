// Cameras in a voice call (calls.ts): everyone comes in with theirs off, and the camera button turns mine on for the
// others. The pictures stand in the call's window, each with its person's name, mine too.
//
// Beside my camera, on or off, I can share my screen, a window or a tab (Ümit #41583, #43556): the browser asks which. The
// others see it large, my camera small in its corner (Ümit #43626), and the others' cameras in a row under it. Browsers of
// phones do not offer it; there one can look on. The two have nothing to do with each other, but that a camera that is on
// stays on in a page behind while the screen is shared.
//
// They go through the Hub on a channel of their own (WS /ws/call-video), which this page has only while it carries the
// call's sound, is in front, and a camera or screen is on; or while it shares mine, which is mostly from behind. The Hub
// asks for each picture of mine, naming which of the two, once someone can take it, and sends more of the others' as I have
// drawn the last: a slow connection has fewer pictures, never a line of them in front of the sound. A picture says whom
// this page had shown when it was taken (`shown`, as for my voice), and the Hub gives it to nobody else.
//
// My camera's pictures are of the size (STEPS) the Hub names, on a computer sometimes of two sizes side by side, for people
// who need different ones. For that the page says how large it draws each of the others' ("wants"), how large it can make
// its own ("gives"), and when pictures were sent and came, by which the Hub sees what the line carries.
import type { CallVideoClientFrame, CallVideoServerFrame, MyCall, PictureSource } from "@agent-bus/protocol";
import { PICTURES, STEPS, PIECE_BIT, PIECE_BYTES, PIECES_AHEAD, SCREEN_MS, SCREEN_PIECE, pictureHeader, stepOf } from "../src/call-video";
import { SESSION_KEY } from "./api";
import { backdrop, closeMenu, dress, dressedView, nobodyNote, whenBackdropChanges, type Dressing } from "./backdrop";
import { draw, showNotice, type Sound } from "./calls";
import { reportVoice } from "./crashlog";
import { HANDHELD } from "./dom";
import { h } from "./html";
import { icon, setIcon } from "./icons";
import { Pace } from "./pace";
import { PictureSize } from "./picture-size";
import { arrange } from "./picturegrid";
import type { ScreenView } from "./screen-worker";
import { participantDisplayName, state as page } from "./state";
import { openMedia } from "./voice";

/** Without a new picture for this long a camera's last one goes: its person is not frozen, their connection is. */
const STALE_MS = 3000;
/** A shared screen on which nothing changes is sent again this often, and taken away later than that. */
const SCREEN_AGAIN_MS = 5000;
const SCREEN_STALE_MS = 12_000;
/** Sound of mine the connection has not taken yet (0.1 s) above which no picture is sent. */
const SOUND_WAITS_BYTES = 3200;
/** The largest step a phone or tablet gets and gives: for its battery, its heat and what its contract carries. */
const MOST = HANDHELD ? 1 : STEPS.length - 1;
/** A picture may be drawn this much larger than it is before a larger one is wanted. */
const STRETCH = 1.15;

type Facing = "user" | "environment";

/** What each step of my camera, and my screen, have of their own. */
interface Source {
  /** How many more pictures the Hub wants. */
  asked: number;
  /** When the last one was taken, and when the next one is. */
  takenAt: number;
  pace: Pace;
}
interface Step extends Source {
  size: PictureSize;
  /** One is being made. */
  busy: boolean;
  /** Where my camera was at the last picture, or which one with a backdrop it was: the same again is an old picture (a phone holds its camera back at times). */
  takenOf: number;
  /** A picture that waits for its turn beside the screen's pieces (sendOut), and those on their way, until the Hub asks for more. */
  ready?: Blob;
  onItsWay: number;
}
interface Camera {
  facing: Facing;
  /** As STEPS. */
  steps: Step[];
  /** The largest step it can make, as the Hub was told. */
  gives?: number;
  /** Once the browser gave it. */
  stream?: MediaStream;
  /** The Hub's log knows that it is slow: once for each press, whatever else it waits for (Codex #44492). */
  told?: true;
  /** With a backdrop chosen (backdrop.ts): pictures come from here. */
  dressing?: Dressing;
  /** I chose no backdrop: without this nothing the camera sees itself is sent, whatever fails (Codex #42959). */
  bare?: true;
}
interface Screen extends Source {
  stream: MediaStream;
  /** Makes its pictures, one at a time. */
  worker: Worker;
  busy: boolean;
  /** What of the last one is still to be sent, for each "more" a piece, and how many are on their way. */
  left?: Blob;
  ahead: number;
  /** When the last one was sent, and whom it was for. */
  sentAt: number;
  shown?: string;
}

/** The call whose sound this page carries, and who is in it. */
let here: Sound | undefined;
let people: MyCall["people"] = [];
/** My camera, from the press on. A stream that comes once it is off, or another one, is closed at once. */
let camera: Camera | undefined;
/** My screen, once the browser gave it. */
let screen: Screen | undefined;
/** Mine was on when the page went to the background: on again by itself when it is back, or by my press on a HANDHELD. */
let paused: Facing | undefined;
let channel: WebSocket | undefined;

/** The pictures, for the call's feed (callfeed.ts). */
export const pictures = h("div", "call-pictures");
/** What my camera sees: shown to me, and what the pictures are taken from. */
const view = h("video");
view.muted = view.playsInline = true;
const canvas = h("canvas");
/** Where my shared screen plays for its pictures: it is before me already, and shown again it would show itself in itself. */
const screenView = h("video");
screenView.muted = screenView.playsInline = true;
const offstage = h("div", "call-offstage");
offstage.setAttribute("aria-hidden", "true");
offstage.append(screenView);
document.body.append(offstage);
/** The others' pictures and my camera's, by the Hub's number of each camera and screen; `stale`: takes the last one away. */
const tiles = new Map<number, { element: HTMLElement; canvas?: HTMLCanvasElement; stale?: ReturnType<typeof setTimeout> }>();

/** The call as it is now on this page (`mine`: its sound, while this page has it): whatever is over is closed here. */
export function followCameras(mine: Sound | undefined, everyone: MyCall["people"]): void {
  if (mine !== here) {
    closeCamera();
    closeScreen();
    closeMenu();
    paused = undefined;
    disconnect();
    here = mine;
  }
  people = mine ? everyone : [];
  follow();
  drawTiles();
}

// ---- My camera ----

/** What I show, for whoever draws the buttons. */
export function showing(): PictureSource[] {
  return [...(camera ? ["camera" as const] : []), ...(screen ? ["screen" as const] : [])];
}

/** What the call's line says of my camera: what it waits for, or that a phone or tablet, back in front, leaves it off until I press again. */
export function cameraNote(): string {
  return waits || (HANDHELD && paused ? "Your camera went off while you were away." : "");
}

/** Pressed, the camera is on for its button at once: what keeps the picture is said after SLOW_MS, what to do after STUCK_MS (Can #44475). */
const SLOW_MS = 800;
const STUCK_MS = 8000;
let waits = "";
let waitTimers: ReturnType<typeof setTimeout>[] = [];

/** My camera waits for `what`: `now` is said, then `stuck`, and the Hub's log is told. Until waitOver. */
function wait(what: string, now: string, stuck: string): void {
  waitOver();
  const since = performance.now();
  const say = (words: string): void => {
    waits = words;
    draw();
  };
  waitTimers = [
    setTimeout(say, SLOW_MS, now),
    setTimeout(async () => {
      say(stuck);
      if (!camera || camera.told) return;
      camera.told = true;
      const allowed = await navigator.permissions?.query({ name: "camera" as PermissionName }).then(({ state }) => state, () => "?");
      reportVoice(`the camera in a call waits for ${what} since ${Math.round(performance.now() - since)} ms; permission ${allowed}; backdrop ${backdrop()}.`);
    }, STUCK_MS),
  ];
}

function waitOver(): void {
  for (const timer of waitTimers) clearTimeout(timer);
  waitTimers = [];
  if (!waits) return;
  waits = "";
  draw();
}

/** Its first picture is there, with the backdrop if one is chosen. */
function pictureCame(): void {
  if (camera?.stream && (camera.dressing ? camera.dressing.count > 0 : view.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA)) waitOver();
}
view.addEventListener("loadeddata", pictureCame);

export function pressCamera(): void {
  if (camera) turnOff();
  else void openCamera("user");
}

export function drawCamera(button: HTMLButtonElement): void {
  button.hidden = here === undefined;
  const on = camera !== undefined;
  setIcon(button, on ? "video" : "video-off");
  button.classList.toggle("live", on);
  button.title = on ? "Camera off" : "Camera on";
  button.setAttribute("aria-label", button.title);
}

/** Mine on, or the other one of a phone, which opens one at a time. */
async function openCamera(facing: Facing): Promise<void> {
  // To the Hub the other one is the same camera: what it asked of the first it gets from this one.
  const before = camera;
  closeCamera();
  paused = undefined;
  const steps = STEPS.map((_, k): Step => {
    const { asked = 0, onItsWay = 0 } = before?.steps[k] ?? {};
    return { asked, onItsWay, size: new PictureSize(STEPS[k]!), busy: false, takenAt: 0, takenOf: -1, pace: new Pace(() => takeCamera(mine, k)) };
  });
  const mine: Camera = { facing, steps };
  camera = mine;
  draw();
  wait(
    "the browser",
    HANDHELD ? "Your phone is opening the camera…" : "Your browser is opening the camera…",
    HANDHELD
      ? "Your phone has not opened the camera yet. Answer its question, or allow the camera for Agent Hub in its settings."
      : "Your browser has not opened the camera yet. Answer its question at the top of the window, or allow the camera in your computer's privacy settings."
  );
  try {
    const { side } = STEPS[MOST]!;
    const stream = await openMedia({ video: { facingMode: facing, width: { ideal: side }, height: { ideal: (side * 3) / 4 } } });
    // Turned off, hung up or moved while the browser asked.
    if (camera !== mine) return stop(stream);
    const track = stream.getVideoTracks()[0]!;
    view.classList.toggle("mirrored", track.getSettings().facingMode !== "environment");
    mine.stream = stream;
    track.addEventListener("ended", () => {
      if (camera !== mine) return;
      turnOff();
      showNotice("Your camera stopped: unplugged, or taken by another app.");
    });
    play(view, stream);
    dressCamera();
    if (camera !== mine) return;
    sayCamera();
    draw();
  } catch (error) {
    if (camera !== mine) return;
    turnOff();
    showNotice(cameraError(error));
  }
}

function play(video: HTMLVideoElement, stream: MediaStream): void {
  video.srcObject = stream;
  void video.play().catch(() => undefined);
}

/** Puts the chosen backdrop behind me, or takes the last one away. Should it fail, my camera goes off: the room stays mine. */
function dressCamera(): void {
  const mine = camera;
  if (!mine?.stream) return;
  looks++;
  mine.dressing?.close();
  delete mine.dressing;
  delete mine.bare;
  for (const step of mine.steps) {
    delete step.ready;
    step.takenOf = -1;
  }
  if (backdrop() === "none") mine.bare = true;
  else {
    const dressing = dress(view, () => aim(mine), shownPeople, () => (drawMine(), pictureCame(), sayGives()), () => {
      if (camera !== mine) return;
      turnOff();
      showNotice("Your background could not be put in, so your camera went off. Turn it on again to show your room as it is.");
    });
    if (!dressing) return;
    mine.dressing = dressing;
  }
  wait(
    "the first picture",
    mine.dressing ? "Putting in your background…" : "Waiting for your camera's picture…",
    mine.dressing ? "Your background is taking long. Choose another one, or None, with Background beside the camera." : "Your camera is on but sends no picture. Another app may be using it."
  );
  pictureCame();
  drawMine();
  sayGives();
  for (const step of mine.steps) if (step.asked) step.pace.in(0);
}
whenBackdropChanges(dressCamera);

/** The largest step the Hub has just asked for: a backdrop is put in once, for all of them. */
function aim({ steps }: Camera): number {
  const since = performance.now() - 1000;
  return Math.max(0, steps.findLastIndex(({ asked, takenAt }) => asked > 0 || takenAt > since));
}

/** The largest step my camera can make: no more than it sees, and with a backdrop what that keeps up with, on a phone the first. */
function canGive({ dressing }: Camera): number {
  const seen = Math.max(view.videoWidth, view.videoHeight);
  const sharp = STEPS.findLastIndex((_, k) => k === 0 || seen > STEPS[k - 1]!.side);
  return Math.min(MOST, sharp, dressing ? (HANDHELD ? 0 : dressing.most) : MOST);
}

function sayGives(): void {
  if (!camera?.stream || channel?.readyState !== WebSocket.OPEN) return;
  const most = canGive(camera);
  if (most === camera.gives) return;
  camera.gives = most;
  // The Hub takes back what it asked for above that.
  for (const step of camera.steps.slice(most + 1)) dropStep(step);
  // A phone makes one size at a time, for its battery, its heat and what it sends: two at once were 3.4 times as much.
  say({ type: "gives", side: STEPS[most]!.side, ...(HANDHELD ? { one: true as const } : {}) });
}
view.addEventListener("resize", sayGives);

function dropStep(step: Step): void {
  step.pace.stop();
  step.asked = step.onItsWay = step.takenAt = 0;
  delete step.ready;
}

/** My camera is on: when it comes on, and again on each new channel. */
function sayCamera(): void {
  say({ type: "showing", of: "camera", on: true });
  delete camera!.gives;
  sayGives();
}

/** My own picture: the camera's, or the one with the backdrop in, once there is one. */
function drawMine(): void {
  const { dressing } = camera ?? {};
  dressedView.hidden = !dressing;
  // Nothing of the last backdrop, or the last call, until the first picture of this one.
  if (!dressing?.count) dressedView.width = dressedView.height = 0;
}

// ---- My screen ----

const CAN_SHARE = !HANDHELD && typeof navigator.mediaDevices?.getDisplayMedia === "function";

export function drawScreen(button: HTMLButtonElement): void {
  button.hidden = here === undefined || !CAN_SHARE;
  const on = screen !== undefined;
  setIcon(button, "monitor-up");
  button.classList.toggle("live", on);
  button.title = on ? "Stop sharing your screen" : "Share your screen";
  button.setAttribute("aria-label", button.title);
}

export function pressScreen(): void {
  if (screen) stopScreen();
  else void openScreen();
}

/** My camera stays as it is, on or off. */
async function openScreen(): Promise<void> {
  const call = here;
  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: { ideal: 5 } }, audio: false });
  } catch (error) {
    // Closed without a choice; only what the computer itself forbids is news.
    if (!(error instanceof DOMException && error.name === "NotAllowedError" && !/system/i.test(error.message)))
      showNotice("Your screen cannot be shared: allow this browser to record the screen in your computer's privacy settings.");
    return;
  }
  // Hung up, moved, or asked twice meanwhile.
  if (!call || here !== call || screen) return stop(stream);
  let worker: Worker;
  try {
    worker = new Worker("/screen-worker.js", { type: "module" });
  } catch {
    stop(stream);
    return showNotice(SCREEN_FAILED);
  }
  const mine: Screen = { stream, worker, asked: 0, busy: false, ahead: 0, takenAt: 0, sentAt: 0, pace: new Pace(() => void takeScreen(mine)) };
  screen = mine;
  worker.onerror = () => failScreen(mine);
  stream.getVideoTracks()[0]!.addEventListener("ended", () => screen === mine && stopScreen());
  play(screenView, stream);
  say({ type: "showing", of: "screen", on: true });
  // The browser may have shown the chosen tab, and hidden this one, before it said so.
  if (paused) void openCamera(paused);
  draw();
}

const SCREEN_FAILED = "Your screen could not be shared. The call goes on without it.";

function failScreen(mine: Screen): void {
  if (screen !== mine) return;
  stopScreen();
  showNotice(SCREEN_FAILED);
}

function stopScreen(): void {
  closeScreen();
  say({ type: "showing", of: "screen", on: false });
  pauseUnseen();
  draw();
}

function closeScreen(): void {
  if (!screen) return;
  stop(screen.stream);
  screen.pace.stop();
  screen.worker.terminate();
  screen = undefined;
  screenView.srcObject = null;
  // My camera's picture may have waited for a piece's turn.
  sendOut();
}

function stop(stream: MediaStream): void {
  for (const track of stream.getTracks()) track.stop();
}

function closeCamera(): void {
  waitOver();
  if (camera?.stream) stop(camera.stream);
  camera?.dressing?.close();
  for (const step of camera?.steps ?? []) step.pace.stop();
  camera = undefined;
  view.srcObject = null;
  drawMine();
}

function turnOff(): void {
  closeCamera();
  say({ type: "showing", of: "camera", on: false });
  draw();
}

function cameraError(error: unknown): string {
  const name = error instanceof DOMException ? error.name : "";
  const why =
    name === "NotAllowedError" || name === "SecurityError"
      ? "The camera is not allowed for this site"
      : name === "NotFoundError" || name === "OverconstrainedError"
        ? "This device has no camera"
        : name === "NotReadableError" || name === "AbortError"
          ? "The camera is in use by another app"
          : "The camera did not open";
  return `${why}. The call goes on without it.`;
}

// In the background a phone cuts a page's camera off, and nobody looks at the call: it is closed meanwhile. Whoever
// looks at another window of their computer is still in the call; one who unlocks a phone may not think of its camera.
// While a screen is shared both go on: whoever shares one works in another window, and presents (Ümit #43556).
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState !== "visible") pauseUnseen();
  else if (paused && !HANDHELD) void openCamera(paused);
  draw();
});

function pauseUnseen(): void {
  if (!camera || screen || document.visibilityState === "visible") return;
  paused = camera.facing;
  closeCamera();
}

// ---- The channel ----

function follow(): void {
  const looking = document.visibilityState === "visible" && (camera?.stream || people.some((p) => p.id !== page.me && (p.camera ?? p.screen) !== undefined));
  const wanted = here && (looking || screen);
  if (!wanted) disconnect();
  // Beside the sound: the Hub refuses it before that is signed in.
  else if (!channel && here!.socket?.readyState === WebSocket.OPEN) connect(here!.ticket!);
}

function connect(ticket: string): void {
  const socket = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws/call-video`);
  socket.binaryType = "arraybuffer";
  channel = socket;
  // Of a picture the last channel broke off, which comes whole again on this one.
  partial = undefined;
  came = 0;
  wants = "";
  socket.addEventListener("open", () => {
    if (channel !== socket) return;
    say({ type: "auth", session: localStorage.getItem(SESSION_KEY) ?? "", ticket, pictures: PICTURES });
    // Nothing is asked for on this one yet, and nothing on its way.
    camera?.steps.forEach(dropStep);
    if (screen) Object.assign(screen, { asked: 0, ahead: 0, left: undefined, shown: undefined });
    sayWants();
    if (camera?.stream) sayCamera();
    if (screen) say({ type: "showing", of: "screen", on: true });
  });
  socket.addEventListener("message", (event: MessageEvent<string | ArrayBuffer>) => {
    if (channel !== socket) return;
    if (typeof event.data !== "string") return receive(socket, event.data);
    const frame = JSON.parse(event.data) as CallVideoServerFrame;
    if (frame.type === "clock") return say({ type: "clock", n: frame.n, at: performance.now() });
    if (frame.type === "next" && frame.of === "screen" && screen) {
      screen.asked = 1;
      screen.pace.in(Math.max(0, screen.takenAt + SCREEN_MS - performance.now()));
    }
    if (frame.type === "next" && frame.of === "camera" && camera) {
      const k = stepOf(frame.side);
      const step = camera.steps[k]!;
      // Above what I have just said I give: the Hub knows by now.
      if (k <= (camera.gives ?? 0)) {
        step.asked = 1;
        step.onItsWay = 0;
        nextOf(k, step);
      }
    }
    if (frame.type === "more" && screen) screen.ahead = Math.max(0, screen.ahead - 1);
    sendOut();
  });
  socket.addEventListener("close", () => {
    // Broken: made again as long as the sound is here.
    setTimeout(() => {
      if (channel !== socket) return;
      channel = undefined;
      follow();
    }, 1000);
  });
}

function disconnect(): void {
  const old = channel;
  channel = undefined;
  old?.close();
}

function say(frame: CallVideoClientFrame): void {
  if (channel?.readyState === WebSocket.OPEN) channel.send(JSON.stringify(frame));
}

// ---- Taking my pictures ----

function nextOf(k: number, step: Step): void {
  step.pace.in(Math.max(0, step.takenAt + STEPS[k]!.ms - performance.now()));
}

function takeCamera(mine: Camera, k: number): void {
  const socket = channel;
  const step = mine.steps[k]!;
  if (!step.asked || step.ready || step.busy || !here || !mine.stream || socket?.readyState !== WebSocket.OPEN) return;
  const { dressing } = mine;
  if (!dressing && !mine.bare) return;
  const now = dressing ? dressing.count : view.currentTime;
  const nothingNew = (dressing ? now === 0 : view.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) || now === step.takenOf || mine.stream.getVideoTracks()[0]!.muted;
  const { ms, kind } = STEPS[k]!;
  if (nothingNew || (here.socket?.bufferedAmount ?? 0) > SOUND_WAITS_BYTES) return step.pace.in(ms / 4);
  step.takenAt = performance.now();
  step.takenOf = now;
  step.busy = true;
  const look = looks;
  const shown = dressing?.shown ?? shownPeople();
  const write = (): void => {
    const { side, quality } = step.size.next();
    const [from, wide, high] = dressing ? [dressing.others, dressing.others.width, dressing.others.height] : [view, view.videoWidth, view.videoHeight];
    const scale = Math.min(1, side / Math.max(wide, high));
    if (!dressing || scale < 1) {
      canvas.width = Math.round(wide * scale);
      canvas.height = Math.round(high * scale);
      canvas.getContext("2d")!.drawImage(from, 0, 0, canvas.width, canvas.height);
    }
    // In a hidden page Chrome takes a second for it: that many pictures come from there.
    (dressing && scale === 1 ? dressing.others : canvas).toBlob(
      (jpeg) => {
        // Too large, it is taken again at once, smaller.
        if (jpeg && camera === mine && look === looks && !step.size.fits(jpeg.size)) return write();
        step.busy = false;
        // Off, or the other camera, since it was taken; or another backdrop.
        if (camera !== mine || !step.asked) return;
        if (!jpeg || look !== looks || channel !== socket) return step.pace.in(0);
        step.ready = new Blob([Uint8Array.of(kind), pictureHeader(shown), jpeg]);
        sendOut();
      },
      "image/jpeg",
      quality
    );
  };
  write();
}

const shownPeople = (): number[] => people.filter((p) => here!.shown.has(p.entry)).map((p) => p.entry);

/** A picture of my screen, once it changed, someone new is there to see it, or the last one is a while ago. */
async function takeScreen(mine: Screen): Promise<void> {
  const socket = channel;
  if (!mine.asked || !here || socket?.readyState !== WebSocket.OPEN) return;
  // Still at the last one; or a window that was made small shows nothing.
  if (mine.busy || mine.left || screenView.readyState < HTMLMediaElement.HAVE_CURRENT_DATA || screenView.videoWidth * screenView.videoHeight === 0 || (here.socket?.bufferedAmount ?? 0) > SOUND_WAITS_BYTES) return mine.pace.in(SCREEN_MS / 4);
  mine.takenAt = performance.now();
  const shown = shownPeople();
  const again = mine.shown !== String(shown) || mine.takenAt - mine.sentAt >= SCREEN_AGAIN_MS;
  mine.busy = true;
  const jpeg = await screenPicture(mine.worker, again).catch(() => "failed" as const);
  mine.busy = false;
  if (jpeg === "failed") return failScreen(mine);
  if (screen !== mine || channel !== socket) return;
  if (jpeg === "same") return mine.pace.in(Math.max(0, mine.takenAt + SCREEN_MS - performance.now()));
  mine.shown = String(shown);
  mine.sentAt = mine.takenAt;
  mine.asked = 0;
  // The Hub asks for one once it has all of the last.
  mine.ahead = 0;
  mine.left = new Blob([pictureHeader(shown), jpeg]);
  sendOut();
}

/**
 * Sends what is ready, my camera's picture before the next piece of my screen's: PIECES_AHEAD on their way at most, the two
 * together, so that the sound waits no longer for both than for a screen alone.
 */
function sendOut(): void {
  const socket = channel;
  if (socket?.readyState !== WebSocket.OPEN) return;
  const steps = camera?.steps ?? [];
  for (const [k, step] of steps.entries()) {
    // Beside a screen there is only the first step.
    if (screen && k > 0) dropStep(step);
    if (!step.ready || (screen?.ahead ?? 0) >= PIECES_AHEAD) continue;
    say({ type: "sending", at: performance.now() });
    socket.send(step.ready);
    delete step.ready;
    step.asked--;
    step.onItsWay++;
    if (step.asked) nextOf(k, step);
  }
  const most = PIECES_AHEAD - (steps.some((step) => step.ready || step.onItsWay) ? 1 : 0);
  while (screen?.left && screen.ahead < most) {
    const { left } = screen;
    const after = left.slice(PIECE_BYTES);
    socket.send(new Blob([Uint8Array.of(SCREEN_PIECE), Uint32Array.of(after.size), left.slice(0, PIECE_BYTES)]));
    if (after.size > 0) screen.left = after;
    else delete screen.left;
    screen.ahead++;
  }
}

async function screenPicture(worker: Worker, again: boolean): Promise<Blob | "same" | "failed"> {
  const now = await createImageBitmap(screenView);
  return new Promise((resolve) => {
    worker.onmessage = (event: MessageEvent<Blob | "same" | "failed">) => resolve(event.data);
    worker.postMessage({ view: now, again } satisfies ScreenView, [now]);
  });
}

// ---- Everyone's pictures ----

/** The screen's picture of which pieces are here: one at a time comes, so another's first piece ends one that broke off. */
let partial: { screen: number; pieces: Uint8Array<ArrayBuffer>[] } | undefined;
/** How many frames of pictures this channel has brought. */
let came = 0;

/** A picture from the Hub: the camera's number, then the JPEG; or a piece of a screen's. */
function receive(socket: WebSocket, data: ArrayBuffer): void {
  const got: Got = { type: "got", n: ++came, at: performance.now() };
  const head = new DataView(data);
  const id = head.getUint32(0, true);
  if (id < PIECE_BIT) return show(socket, id, [new Uint8Array(data, 4)], got);
  const screen = id - PIECE_BIT;
  if (partial?.screen !== screen) partial = { screen, pieces: [] };
  const { pieces } = partial;
  pieces.push(new Uint8Array(data, 8));
  if (head.getUint32(4, true) > 0) return say(got);
  partial = undefined;
  show(socket, screen, pieces, got);
}

type Got = Extract<CallVideoClientFrame, { type: "got" }>;
/** Pictures are decoded side by side, a small one done before a large one that came first, and drawn in the order they came. */
let drawn: Promise<void> = Promise.resolve();
function show(socket: WebSocket, id: number, jpeg: Uint8Array<ArrayBuffer>[], got: Got): void {
  const decoded = createImageBitmap(new Blob(jpeg, { type: "image/jpeg" })).catch(() => undefined);
  const next = async (): Promise<void> => drawPicture(socket, id, await decoded, got);
  // One that cannot be drawn does not hold back the rest.
  drawn = drawn.then(next, next);
}

/** Of a camera that is off meanwhile there is no tile. */
function drawPicture(socket: WebSocket, id: number, picture: ImageBitmap | undefined, got: Got): void {
  if (channel !== socket) return picture?.close();
  const tile = tiles.get(id);
  if (picture && tile?.canvas) {
    const another = tile.canvas.width !== picture.width || tile.canvas.height !== picture.height || tile.element.classList.contains("blank");
    tile.canvas.width = picture.width;
    tile.canvas.height = picture.height;
    tile.canvas.getContext("2d")!.drawImage(picture, 0, 0);
    tile.element.classList.remove("blank");
    if (another) {
      tile.element.style.setProperty(tile.element.classList.contains("call-screen") ? "--screen-shape" : "--own-shape", String(picture.width / picture.height));
      drawShapes();
    }
    clearTimeout(tile.stale);
    tile.stale = setTimeout(() => tile.element.classList.add("blank"), tile.element.classList.contains("call-screen") ? SCREEN_STALE_MS : STALE_MS);
  }
  picture?.close();
  say(got);
}

/** What the Hub was last told on this channel of how large I need the others' cameras. */
let wants = "";
function sayWants(): void {
  if (channel?.readyState !== WebSocket.OPEN) return;
  const sides: Record<number, number> = {};
  for (const [id, { element, canvas }] of tiles) {
    if (!canvas || element.classList.contains("call-screen") || document.visibilityState !== "visible") continue;
    // The whole picture is seen in its place, which may be of another shape.
    const { width, height } = canvas.getBoundingClientRect();
    const [wide, high] = element.classList.contains("blank") ? [4, 3] : [canvas.width, canvas.height];
    const drawn = Math.min(width / wide, height / high) * Math.max(wide, high) * devicePixelRatio;
    const enough = STEPS.findIndex(({ side }) => side * STRETCH >= drawn);
    sides[id] = STEPS[Math.min(MOST, enough < 0 ? MOST : enough)]!.side;
  }
  const frame: CallVideoClientFrame = { type: "wants", sides };
  if (wants === JSON.stringify(frame)) return;
  wants = JSON.stringify(frame);
  say(frame);
}
/** The feed made smaller, the whole screen, another row: each changes the pictures' places. */
const places = new ResizeObserver(sayWants);
document.addEventListener("visibilitychange", sayWants);

/** One place for each camera that is on, and for each screen but mine. */
function drawTiles(): void {
  const on = people.flatMap(({ id: person, entry, camera: theirs, screen: shared }) => {
    const me = person === page.me;
    return [
      ...(theirs !== undefined && (!me || camera) ? [{ person, entry, me, id: theirs, large: false }] : []),
      ...(shared !== undefined && !me ? [{ person, entry, me, id: shared, large: true }] : []),
    ];
  });
  for (const { person, entry, me, id, large } of on) {
    if (tiles.has(id)) continue;
    const element = h("figure", `call-picture${me ? " call-mine" : " blank"}${large ? " call-screen" : ""}`);
    // Whose it is, for callfeed.ts.
    element.dataset.entry = String(entry);
    const seen = me ? undefined : h("canvas");
    const name = me ? "You" : participantDisplayName(person);
    element.append(seen ?? view, icon(large ? "monitor-up" : "video-off"), h("figcaption", "", large ? `${name}'s screen` : name));
    if (me) {
      view.after(dressedView, nobodyNote);
      element.append(...flipButtons());
    }
    if (large) pictures.prepend(element);
    tiles.set(id, { element, ...(seen ? { canvas: seen } : {}) });
    if (seen) places.observe(seen);
  }
  // The camera of whoever shares is in the corner of their screen, and in the row again after it (Ümit #43626).
  for (const { person, id } of on.filter((p) => !p.large)) {
    const { element } = tiles.get(id)!;
    const shared = on.find((p) => p.large && p.person === person);
    const place = shared ? tiles.get(shared.id)!.element : pictures;
    if (element.parentElement !== place) place.append(element);
    element.classList.toggle("call-corner", shared !== undefined);
  }
  for (const [id, tile] of tiles) {
    if (on.some((p) => p.id === id)) continue;
    clearTimeout(tile.stale);
    if (tile.canvas) places.unobserve(tile.canvas);
    tile.element.remove();
    tiles.delete(id);
  }
  // Screens large, one over the other; the cameras of those who share none in one row under them (styles.css).
  const screens = pictures.querySelectorAll(".call-screen").length;
  pictures.classList.toggle("with-screen", screens > 0);
  pictures.style.setProperty("--screens", String(screens));
  pictures.style.setProperty("--small", String(pictures.childElementCount - screens));
  pictures.classList.toggle("only-mine", pictures.querySelector(".call-mine") !== null && tiles.size === 1);
  drawShapes();
  // Taken out of the page and put back, it may have stopped.
  if (camera?.stream && view.paused) void view.play().catch(() => undefined);
}

/** A picture alone has its own shape: a phone's, held upright, stood in a wide black box. Several side by side are alike. */
function drawShapes(): void {
  const shape = (width: number, height: number): string => (width > 0 && height > 0 ? String(width / height) : "");
  const others = [...tiles.values()].filter((tile) => tile.canvas);
  const lone = others.length === 1 && !others[0]!.element.classList.contains("blank") ? others[0]!.canvas : undefined;
  pictures.style.setProperty("--mine-shape", shape(view.videoWidth, view.videoHeight) || String(4 / 3));
  pictures.style.setProperty("--lone-shape", (lone && shape(lone.width, lone.height)) || String(4 / 3));
  arrange(pictures);
}
view.addEventListener("resize", drawShapes);

/** A phone's button for its other camera: on my own picture, or where that is small, among the call's buttons. */
export function flipButtons(): HTMLButtonElement[] {
  return HANDHELD && camera ? [flipButton()] : [];
}

/** Counts what may change what the others see of me: another camera or backdrop. */
let looks = 0;
/** The longest side of a still of my screen: its text stays readable. */
const STILL_SIDE = 2000;

/**
 * One picture of what I show, as a file: my screen, which one asks about, also beside my camera; or my camera's as the
 * others get it, so with a backdrop only one it is already in, never the bare room (Codex #42997). Undefined while there is
 * none, or when I changed what I show meanwhile (Codex #43022).
 */
export async function still(): Promise<{ file: File; of: PictureSource } | undefined> {
  const mine = screen ?? camera;
  const look = looks;
  const dressing = screen ? undefined : camera?.dressing;
  const taken = h("canvas");
  if (dressing) {
    if (!dressing.count) return undefined;
    taken.width = dressing.others.width;
    taken.height = dressing.others.height;
    taken.getContext("2d")!.drawImage(dressing.others, 0, 0);
  } else {
    const from = screen ? screenView : view;
    if ((!screen && !camera?.bare) || from.readyState < HTMLMediaElement.HAVE_CURRENT_DATA || from.videoWidth === 0) return undefined;
    const scale = Math.min(1, STILL_SIDE / Math.max(from.videoWidth, from.videoHeight));
    taken.width = Math.round(from.videoWidth * scale);
    taken.height = Math.round(from.videoHeight * scale);
    taken.getContext("2d")!.drawImage(from, 0, 0, taken.width, taken.height);
  }
  const of = screen ? "screen" : "camera";
  const jpeg = await new Promise<Blob | null>((resolve) => taken.toBlob(resolve, "image/jpeg", 0.9));
  return jpeg && (screen ?? camera) === mine && look === looks ? { file: new File([jpeg], `${of}.jpg`, { type: "image/jpeg" }), of } : undefined;
}

/** Who sees what I show: my screen, or that nobody does while only agents listen, who only hear (Ümit #42972, #42989). */
export function seenByNote(agents: readonly string[]): string {
  if (!camera && !screen) return "";
  const named = (ids: readonly string[]): string => ids.map(participantDisplayName).join(", ").replace(/, ([^,]*)$/, " and $1");
  const others = people.filter((p) => p.id !== page.me).map((p) => p.id);
  if (others.length === 0) return agents.length > 0 ? `${named(agents)} can't see this, only hear you` : "Nobody else is in the call to see this";
  return screen ? `${named(others)} ${others.length === 1 ? "sees" : "see"} your screen` : "";
}

function flipButton(): HTMLButtonElement {
  const button = h("button", "call-control call-flip");
  button.type = "button";
  setIcon(button, "switch-camera");
  button.title = "Use the other camera";
  button.setAttribute("aria-label", button.title);
  button.addEventListener("click", () => camera && void openCamera(camera.facing === "user" ? "environment" : "user"));
  return button;
}
