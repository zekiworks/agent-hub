// Cameras in a voice call (calls.ts): everyone comes in with theirs off, and the camera button turns mine on for the
// others. The pictures stand in the call's window, each with its person's name, mine too.
//
// In the place of my camera I can share my screen, a window or a tab (Ümit #41583): the browser asks which. The others see
// it large, the cameras small under it. Browsers of phones do not offer it; there one can look on.
//
// They go through the Hub on a channel of their own (WS /ws/call-video), which this page has only while it carries the
// call's sound, is in front, and a camera or screen is on; or while it shares mine, which is mostly from behind. The Hub asks for each picture of mine once someone can take it, and
// sends more of the others' as I have drawn the last: a slow connection has fewer pictures, never a line of them in
// front of the sound. A picture says whom this page had shown when it was taken (`shown`, as for my voice), and the Hub
// gives it to nobody else.
import type { CallVideoClientFrame, CallVideoServerFrame, MyCall } from "@agent-bus/protocol";
import { PICTURE_MS, PICTURE_QUALITY, PICTURE_SIDE, PIECE_BIT, PIECE_BYTES, PIECES_AHEAD, SCREEN_MS, pictureHeader } from "../src/call-video";
import { SESSION_KEY } from "./api";
import { backdrop, backdropButton, closeMenu, dress, dressedView, nobodyNote, type Dressing } from "./backdrop";
import { draw, showNotice, type Sound } from "./calls";
import { HANDHELD } from "./dom";
import { h } from "./html";
import { icon, setIcon } from "./icons";
import type { ScreenView } from "./screen-worker";
import { participantDisplayName, state as page } from "./state";

/** Without a new picture for this long a camera's last one goes: its person is not frozen, their connection is. */
const STALE_MS = 3000;
/** A shared screen on which nothing changes is sent again this often, and taken away later than that. */
const SCREEN_AGAIN_MS = 5000;
const SCREEN_STALE_MS = 12_000;
/** Sound of mine the connection has not taken yet (0.1 s) above which no picture is sent. */
const SOUND_WAITS_BYTES = 3200;

type Facing = "user" | "environment";

/** My camera, or my screen in its place. */
interface Camera {
  facing: Facing;
  /** Once the browser gave it. */
  stream?: MediaStream;
  screen?: Screen;
  /** With a backdrop chosen (backdrop.ts): pictures come from here. */
  dressing?: Dressing;
  /** I chose no backdrop: without this nothing the camera sees itself is sent, whatever fails (Codex #42959). */
  bare?: true;
}
interface Screen {
  /** My camera was on before: on again after. */
  before?: Facing;
  /** Makes its pictures, one at a time. */
  worker: Worker;
  busy: boolean;
  /** What of the last one is still to be sent, for each "more" a piece. */
  left?: Blob;
  /** When the last one was sent, and whom it was for. */
  sentAt: number;
  shown?: string;
}

/** The call whose sound this page carries, and who is in it. */
let here: Sound | undefined;
let people: MyCall["people"] = [];
/** My camera, from the press on. A stream that comes once it is off, or another one, is closed at once. */
let camera: Camera | undefined;
/** Mine was on when the page went to the background: on again by itself when it is back, or by my press on a HANDHELD. */
let paused: Facing | undefined;
let channel: WebSocket | undefined;

/** The pictures, for the call's feed (callfeed.ts). */
export const pictures = h("div", "call-pictures");
/** What my camera sees: shown to me, and what the pictures are taken from. */
const view = h("video");
view.muted = view.playsInline = true;
const canvas = h("canvas");
/** The others' pictures and mine by camera; `stale`: takes the last one away. */
const tiles = new Map<number, { element: HTMLElement; canvas?: HTMLCanvasElement; stale?: ReturnType<typeof setTimeout> }>();

/** The call as it is now on this page (`mine`: its sound, while this page has it): whatever is over is closed here. */
export function followCameras(mine: Sound | undefined, everyone: MyCall["people"]): void {
  if (mine !== here) {
    closeCamera();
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
export function showing(): "camera" | "screen" | undefined {
  return camera && (camera.screen ? "screen" : "camera");
}

/** What the call's line says of my camera: a phone or tablet, back in front, leaves it off until I press again. */
export function cameraNote(): string {
  return HANDHELD && paused ? "Your camera went off while you were away." : "";
}

export function pressCamera(): void {
  if (showing() === "camera") turnOff();
  else void openCamera("user");
}

export function drawCamera(button: HTMLButtonElement): void {
  button.hidden = here === undefined;
  const on = showing() === "camera";
  setIcon(button, on ? "video" : "video-off");
  button.classList.toggle("live", on);
  button.title = on ? "Camera off" : "Camera on";
  button.setAttribute("aria-label", button.title);
}

/** Mine on, or the other one of a phone, which opens one at a time. */
async function openCamera(facing: Facing): Promise<void> {
  if (camera?.screen) turnOff();
  closeCamera();
  paused = undefined;
  const mine: Camera = { facing };
  camera = mine;
  draw();
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: facing, width: { ideal: PICTURE_SIDE }, height: { ideal: (PICTURE_SIDE * 3) / 4 } } });
    // Turned off, hung up or moved while the browser asked.
    if (camera !== mine) return stop(stream);
    view.classList.toggle("mirrored", stream.getVideoTracks()[0]!.getSettings().facingMode !== "environment");
    begin(mine, stream, () => {
      turnOff();
      showNotice("Your camera stopped: unplugged, or taken by another app.");
    });
  } catch (error) {
    if (camera !== mine) return;
    turnOff();
    showNotice(cameraError(error));
  }
}

/** The browser gave `mine` its stream: seen from now on, until `ended`. */
function begin(mine: Camera, stream: MediaStream, ended: () => void): void {
  mine.stream = stream;
  stream.getVideoTracks()[0]!.addEventListener("ended", () => camera === mine && ended());
  view.srcObject = stream;
  void view.play().catch(() => undefined);
  dressCamera();
  if (camera !== mine) return;
  sayOn();
  draw();
  takeIn(0);
}

/** Puts the chosen backdrop behind me, or takes the last one away. Should it fail, my camera goes off: the room stays mine. */
function dressCamera(): void {
  const mine = camera;
  if (!mine?.stream || mine.screen) return;
  looks++;
  mine.dressing?.close();
  delete mine.dressing;
  delete mine.bare;
  takenOf = -1;
  if (backdrop() === "none") mine.bare = true;
  else {
    const dressing = dress(view, shownPeople, drawMine, () => {
      if (camera !== mine) return;
      turnOff();
      showNotice("Your background could not be put in, so your camera went off. Turn it on again to show your room as it is.");
    });
    if (!dressing) return;
    mine.dressing = dressing;
  }
  drawMine();
  takeIn(0);
}

/** My own picture: the camera's, or the one with the backdrop in, once there is one. */
function drawMine(): void {
  const { dressing } = camera ?? {};
  dressedView.hidden = !dressing;
  // Nothing of the last backdrop, or the last call, until the first picture of this one.
  if (!dressing?.count) dressedView.width = dressedView.height = 0;
}

function sayOn(): void {
  if (camera?.stream) say({ type: "camera", on: true, ...(camera.screen ? { screen: true as const } : {}) });
}

// ---- My screen ----

const CAN_SHARE = !HANDHELD && typeof navigator.mediaDevices?.getDisplayMedia === "function";

export function drawScreen(button: HTMLButtonElement): void {
  button.hidden = here === undefined || !CAN_SHARE;
  const on = showing() === "screen";
  setIcon(button, "monitor-up");
  button.classList.toggle("live", on);
  button.title = on ? "Stop sharing your screen" : "Share your screen";
  button.setAttribute("aria-label", button.title);
}

export function pressScreen(): void {
  if (showing() === "screen") stopScreen();
  else void openScreen();
}

/** The camera goes on until a screen is chosen, and comes back after it. */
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
  if (!call || here !== call || camera?.screen) return stop(stream);
  let worker: Worker;
  try {
    worker = new Worker("/screen-worker.js", { type: "module" });
  } catch {
    stop(stream);
    return showNotice(SCREEN_FAILED);
  }
  const before = camera?.facing;
  closeCamera();
  // What the Hub asked for was a picture of the camera: it asks for the screen's itself.
  asked = false;
  paused = undefined;
  view.classList.remove("mirrored");
  const mine: Camera = { facing: "user", screen: { worker, busy: false, sentAt: 0, ...(before ? { before } : {}) } };
  camera = mine;
  worker.onerror = () => failScreen(mine);
  begin(mine, stream, stopScreen);
}

const SCREEN_FAILED = "Your screen could not be shared. The call goes on without it.";

function failScreen(mine: Camera): void {
  if (camera !== mine) return;
  stopScreen();
  showNotice(SCREEN_FAILED);
}

function stopScreen(): void {
  const before = camera?.screen?.before;
  turnOff();
  if (!before) return;
  if (document.visibilityState === "visible") void openCamera(before);
  else paused = before;
}

function stop(stream: MediaStream): void {
  for (const track of stream.getTracks()) track.stop();
}

function closeCamera(): void {
  if (camera?.stream) stop(camera.stream);
  camera?.screen?.worker.terminate();
  camera?.dressing?.close();
  camera = undefined;
  view.srcObject = null;
  drawMine();
  closeMenu();
}

function turnOff(): void {
  closeCamera();
  asked = false;
  say({ type: "camera", on: false });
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

// In the background a page gets no time to take pictures, and a phone cuts its camera off: it is closed meanwhile. Whoever
// looks at another window of their computer is still in the call; one who unlocks a phone may not think of its camera.
// A shared screen goes on: whoever shares one works in another window.
document.addEventListener("visibilitychange", () => {
  if (camera?.screen) {
    // As before.
  } else if (document.visibilityState !== "visible") {
    if (camera) paused = camera.facing;
    closeCamera();
  } else if (paused && !HANDHELD) void openCamera(paused);
  draw();
});

// ---- The channel ----

function follow(): void {
  const looking = document.visibilityState === "visible" && (camera?.stream || people.some((p) => p.camera !== undefined && p.id !== page.me));
  const wanted = here && (looking || camera?.screen);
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
  socket.addEventListener("open", () => {
    if (channel !== socket) return;
    say({ type: "auth", session: localStorage.getItem(SESSION_KEY) ?? "", ticket });
    if (camera?.screen) camera.screen.shown = camera.screen.left = undefined;
    sayOn();
  });
  socket.addEventListener("message", (event: MessageEvent<string | ArrayBuffer>) => {
    if (channel !== socket) return;
    if (typeof event.data !== "string") return receive(socket, event.data);
    if ((JSON.parse(event.data) as CallVideoServerFrame).type === "more") return sendPiece(socket);
    asked = true;
    takeIn(takenAt + (camera?.screen ? SCREEN_MS : PICTURE_MS) - performance.now());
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
  asked = false;
  old?.close();
}

function say(frame: CallVideoClientFrame): void {
  if (channel?.readyState === WebSocket.OPEN) channel.send(JSON.stringify(frame));
}

// ---- Taking my pictures ----

/** The Hub wants the next one. */
let asked = false;
let takenAt = 0;
/** Where my camera was at the last one, or which one with a backdrop it was: the same again is an old picture (a phone holds its camera back at times). */
let takenOf = -1;
let timer: ReturnType<typeof setTimeout> | undefined;
let due = Infinity;

function takeIn(ms: number): void {
  clearTimeout(timer);
  timer = setTimeout(take, ms);
  due = performance.now() + ms;
}

/** With every frame of my microphone (calls.ts): in a page behind another window timers come late, those do not. */
export function pictureDue(): void {
  if (camera?.screen && performance.now() >= due) take();
}

function take(): void {
  clearTimeout(timer);
  due = Infinity;
  const [mine, socket] = [camera, channel];
  if (!asked || !here || !mine?.stream || socket?.readyState !== WebSocket.OPEN) return;
  if (mine.screen) return void takeScreen(mine, mine.screen, socket);
  const { dressing } = mine;
  if (!dressing && !mine.bare) return;
  const now = dressing ? dressing.count : view.currentTime;
  const nothingNew = (dressing ? now === 0 : view.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) || now === takenOf || mine.stream.getVideoTracks()[0]!.muted;
  if (nothingNew || (here.socket?.bufferedAmount ?? 0) > SOUND_WAITS_BYTES) return takeIn(PICTURE_MS / 4);
  takenAt = performance.now();
  takenOf = now;
  const shown = dressing?.shown ?? shownPeople();
  if (!dressing) {
    const scale = Math.min(1, PICTURE_SIDE / Math.max(view.videoWidth, view.videoHeight));
    canvas.width = Math.round(view.videoWidth * scale);
    canvas.height = Math.round(view.videoHeight * scale);
    canvas.getContext("2d")!.drawImage(view, 0, 0, canvas.width, canvas.height);
  }
  (dressing?.others ?? canvas).toBlob(
    (jpeg) => {
      // Off, the other camera or another backdrop since it was taken.
      if (camera !== mine || mine.dressing !== dressing || channel !== socket || !jpeg) return mine.dressing !== dressing ? takeIn(0) : undefined;
      asked = false;
      socket.send(new Blob([pictureHeader(shown), jpeg]));
    },
    "image/jpeg",
    PICTURE_QUALITY
  );
}

const shownPeople = (): number[] => people.filter((p) => here!.shown.has(p.entry)).map((p) => p.entry);

/** A picture of my screen, once it changed, someone new is there to see it, or the last one is a while ago. */
async function takeScreen(mine: Camera, screen: Screen, socket: WebSocket): Promise<void> {
  // Still at the last one; or a window that was made small shows nothing.
  if (screen.busy || screen.left || view.readyState < HTMLMediaElement.HAVE_CURRENT_DATA || view.videoWidth * view.videoHeight === 0 || (here!.socket?.bufferedAmount ?? 0) > SOUND_WAITS_BYTES) return takeIn(SCREEN_MS / 4);
  takenAt = performance.now();
  const shown = shownPeople();
  const again = screen.shown !== String(shown) || takenAt - screen.sentAt >= SCREEN_AGAIN_MS;
  screen.busy = true;
  const jpeg = await screenPicture(screen.worker, again).catch(() => "failed" as const);
  screen.busy = false;
  if (jpeg === "failed") return failScreen(mine);
  if (camera !== mine || channel !== socket) return;
  if (jpeg === "same") return takeIn(takenAt + SCREEN_MS - performance.now());
  screen.shown = String(shown);
  screen.sentAt = takenAt;
  asked = false;
  screen.left = new Blob([pictureHeader(shown), jpeg]);
  for (let i = 0; i < PIECES_AHEAD; i++) sendPiece(socket);
}

function sendPiece(socket: WebSocket): void {
  const screen = camera?.screen;
  if (!screen?.left) return;
  const [piece, left] = [screen.left.slice(0, PIECE_BYTES), screen.left.slice(PIECE_BYTES)];
  screen.left = left.size > 0 ? left : undefined;
  socket.send(new Blob([Uint32Array.of(left.size), piece]));
}

async function screenPicture(worker: Worker, again: boolean): Promise<Blob | "same" | "failed"> {
  const now = await createImageBitmap(view);
  return new Promise((resolve) => {
    worker.onmessage = (event: MessageEvent<Blob | "same" | "failed">) => resolve(event.data);
    worker.postMessage({ view: now, again } satisfies ScreenView, [now]);
  });
}

// ---- Everyone's pictures ----

/** The screen's picture of which pieces are here: one at a time comes, so another's first piece ends one that broke off. */
let partial: { screen: number; pieces: Uint8Array<ArrayBuffer>[] } | undefined;

/** A picture from the Hub: the camera's number, then the JPEG; or a piece of a screen's. */
function receive(socket: WebSocket, data: ArrayBuffer): void {
  const head = new DataView(data);
  const id = head.getUint32(0, true);
  if (id < PIECE_BIT) return void show(socket, id, [new Uint8Array(data, 4)]);
  const screen = id - PIECE_BIT;
  if (partial?.screen !== screen) partial = { screen, pieces: [] };
  const { pieces } = partial;
  pieces.push(new Uint8Array(data, 8));
  if (head.getUint32(4, true) > 0) return say({ type: "got" });
  partial = undefined;
  void show(socket, screen, pieces);
}

/** Of a camera that is off meanwhile there is no tile. */
async function show(socket: WebSocket, id: number, jpeg: Uint8Array<ArrayBuffer>[]): Promise<void> {
  const picture = await createImageBitmap(new Blob(jpeg, { type: "image/jpeg" })).catch(() => undefined);
  if (channel !== socket) return;
  const tile = tiles.get(id);
  if (picture && tile?.canvas) {
    const another = tile.canvas.width !== picture.width || tile.canvas.height !== picture.height || tile.element.classList.contains("blank");
    tile.canvas.width = picture.width;
    tile.canvas.height = picture.height;
    tile.canvas.getContext("2d")!.drawImage(picture, 0, 0);
    tile.element.classList.remove("blank");
    if (another) drawShapes();
    clearTimeout(tile.stale);
    tile.stale = setTimeout(() => tile.element.classList.add("blank"), tile.element.classList.contains("call-screen") ? SCREEN_STALE_MS : STALE_MS);
  }
  picture?.close();
  say({ type: "got" });
}

/** Where my shared screen plays for its pictures: it is before me already, and shown again it would show itself in itself. */
const offstage = h("div", "call-offstage");
offstage.setAttribute("aria-hidden", "true");
document.body.append(offstage);

/** One place for each camera that is on, and for each screen but mine. */
function drawTiles(): void {
  const on = people.filter((p) => p.camera !== undefined && (p.id !== page.me || (camera && !p.screen)));
  for (const [id, tile] of tiles) {
    if (on.some((p) => p.camera === id)) continue;
    clearTimeout(tile.stale);
    tile.element.remove();
    tiles.delete(id);
  }
  if (camera?.screen && view.parentElement !== offstage) offstage.append(view);
  for (const p of on) {
    if (tiles.has(p.camera!)) continue;
    const me = p.id === page.me;
    const element = h("figure", `call-picture${me ? " call-mine" : " blank"}${p.screen ? " call-screen" : ""}`);
    const seen = me ? undefined : h("canvas");
    const name = p.screen ? `${participantDisplayName(p.id)}'s screen` : me ? "You" : participantDisplayName(p.id);
    element.append(seen ?? view, icon(p.screen ? "monitor-up" : "video-off"), h("figcaption", "", name));
    if (me) {
      view.after(dressedView, nobodyNote);
      element.append(...myPictureButtons());
    }
    if (p.screen) pictures.prepend(element);
    else pictures.append(element);
    tiles.set(p.camera!, { element, ...(seen ? { canvas: seen } : {}) });
  }
  // Screens large, one over the other; the cameras in one row under them (styles.css).
  const screens = pictures.querySelectorAll(".call-screen").length;
  pictures.classList.toggle("with-screen", screens > 0);
  pictures.style.setProperty("--screens", String(screens));
  pictures.style.setProperty("--small", String(tiles.size - screens));
  // Mine is small in a corner on a phone, so there only the others' are counted (Ümit #42971).
  const mine = pictures.querySelector(".call-mine") !== null;
  pictures.classList.toggle("only-mine", mine && tiles.size === 1);
  grid("all", tiles.size);
  grid("others", tiles.size - (mine ? 1 : 0));
  drawShapes();
  // Taken out of the page and put back, it may have stopped.
  if (camera?.stream && view.paused) void view.play().catch(() => undefined);
}

/** One; two side by side; two rows of two; three rows of two; three of three (Can #41257). */
function grid(which: "all" | "others", count: number): void {
  const columns = count <= 1 ? 1 : count <= 6 ? 2 : 3;
  pictures.style.setProperty(`--${which}-columns`, String(columns));
  pictures.style.setProperty(`--${which}-rows`, String(Math.max(1, Math.ceil(count / columns))));
}

/** A picture alone has its own shape: a phone's, held upright, stood in a wide black box. Several side by side are alike. */
function drawShapes(): void {
  const shape = (width: number, height: number): string => (width > 0 && height > 0 ? String(width / height) : "");
  const others = [...tiles.values()].filter((tile) => tile.canvas);
  const lone = others.length === 1 && !others[0]!.element.classList.contains("blank") ? others[0]!.canvas : undefined;
  const mine = shape(view.videoWidth, view.videoHeight);
  const theirs = lone ? shape(lone.width, lone.height) : "";
  pictures.style.setProperty("--mine-shape", mine || "4 / 3");
  pictures.style.setProperty("--others-shape", theirs || "4 / 3");
  pictures.style.setProperty("--all-shape", (tiles.size === 1 && (theirs || mine)) || "4 / 3");
}
view.addEventListener("resize", drawShapes);

/** What can be changed of my own picture: on it, or where it is small, among the call's buttons. */
export function myPictureButtons(): HTMLButtonElement[] {
  return [backdropButton(dressCamera), ...(HANDHELD ? [flipButton()] : [])];
}

/** Counts what may change what the others see of me: another camera, screen or backdrop. */
let looks = 0;
/** The longest side of a still of my screen: its text stays readable. */
const STILL_SIDE = 2000;

/**
 * One picture of what I show, as a file: my screen, or my camera's as the others get it, so with a backdrop only one it
 * is already in, never the bare room (Codex #42997). Undefined while there is none, or when I changed what I show meanwhile
 * (Codex #43022).
 */
export async function still(): Promise<{ file: File; of: "camera" | "screen" } | undefined> {
  const mine = camera;
  if (!mine?.stream) return undefined;
  const { dressing } = mine;
  const look = looks;
  const taken = h("canvas");
  if (dressing) {
    if (!dressing.count) return undefined;
    taken.width = dressing.others.width;
    taken.height = dressing.others.height;
    taken.getContext("2d")!.drawImage(dressing.others, 0, 0);
  } else {
    if ((!mine.screen && !mine.bare) || view.readyState < HTMLMediaElement.HAVE_CURRENT_DATA || view.videoWidth === 0) return undefined;
    const scale = Math.min(1, STILL_SIDE / Math.max(view.videoWidth, view.videoHeight));
    taken.width = Math.round(view.videoWidth * scale);
    taken.height = Math.round(view.videoHeight * scale);
    taken.getContext("2d")!.drawImage(view, 0, 0, taken.width, taken.height);
  }
  const of = mine.screen ? "screen" : "camera";
  const jpeg = await new Promise<Blob | null>((resolve) => taken.toBlob(resolve, "image/jpeg", 0.9));
  return jpeg && camera === mine && look === looks ? { file: new File([jpeg], `${of}.jpg`, { type: "image/jpeg" }), of } : undefined;
}

/** Who sees what I show: my screen, or that nobody does while only agents listen, who only hear (Ümit #42972, #42989). */
export function seenByNote(agents: readonly string[]): string {
  if (!showing()) return "";
  const named = (ids: readonly string[]): string => ids.map(participantDisplayName).join(", ").replace(/, ([^,]*)$/, " and $1");
  const others = people.filter((p) => p.id !== page.me).map((p) => p.id);
  if (others.length === 0) return agents.length > 0 ? `${named(agents)} can't see this, only hear you` : "Nobody else is in the call to see this";
  return showing() === "screen" ? `${named(others)} ${others.length === 1 ? "sees" : "see"} your screen` : "";
}

/** A phone's front or back camera, on my own picture. */
function flipButton(): HTMLButtonElement {
  const button = h("button", "call-control call-flip");
  button.type = "button";
  setIcon(button, "switch-camera");
  button.title = "Use the other camera";
  button.setAttribute("aria-label", button.title);
  button.addEventListener("click", () => camera && void openCamera(camera.facing === "user" ? "environment" : "user"));
  return button;
}
