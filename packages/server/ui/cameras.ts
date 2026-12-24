// Cameras in a voice call (calls.ts): everyone comes in with theirs off, and the camera button turns mine on for the
// others. The pictures stand in the call's window, each with its person's name, mine too.
//
// They go through the Hub on a channel of their own (WS /ws/call-video), which this page has only while it carries the
// call's sound, is in front, and a camera is on. The Hub asks for each picture of mine once someone can take it, and
// sends more of the others' as I have drawn the last: a slow connection has fewer pictures, never a line of them in
// front of the sound. A picture says whom this page had shown when it was taken (`shown`, as for my voice), and the Hub
// gives it to nobody else.
import { MAX_CAMERAS, type CallVideoClientFrame, type CallVideoServerFrame, type MyCall } from "@agent-bus/protocol";
import { PICTURE_MS, PICTURE_QUALITY, PICTURE_SIDE, pictureHeader } from "../src/call-video";
import { SESSION_KEY } from "./api";
import { draw, showNotice, type Sound } from "./calls";
import { HANDHELD } from "./dom";
import { h } from "./html";
import { icon, setIcon } from "./icons";
import { participantDisplayName, state as page } from "./state";

/** Without a new picture for this long a camera's last one goes: its person is not frozen, their connection is. */
const STALE_MS = 3000;
/** Sound of mine the connection has not taken yet (0.1 s) above which no picture is sent. */
const SOUND_WAITS_BYTES = 3200;
const FULL = `${MAX_CAMERAS} cameras are on already, the most a call can show.`;

type Facing = "user" | "environment";

interface Camera {
  facing: Facing;
  /** Once the browser gave it. */
  stream?: MediaStream;
}

/** The call whose sound this page carries, and who is in it. */
let here: Sound | undefined;
let people: MyCall["people"] = [];
/** My camera, from the press on. A stream that comes once it is off, or another one, is closed at once. */
let camera: Camera | undefined;
/** Mine was on when the page went to the background: on again by itself when it is back, or by my press on a HANDHELD. */
let paused: Facing | undefined;
let channel: WebSocket | undefined;

/** The pictures, for the call's window (calls.ts). */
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

export function cameraOn(): boolean {
  return camera !== undefined;
}

/** What the call's line says of my camera: a phone or tablet, back in front, leaves it off until I press again. */
export function cameraNote(): string {
  return HANDHELD && paused ? "Your camera went off while you were away." : "";
}

export function pressCamera(): void {
  if (camera) turnOff();
  else if (full()) showNotice(FULL);
  else void openCamera("user");
}

export function drawCamera(button: HTMLButtonElement): void {
  button.hidden = here === undefined;
  setIcon(button, camera ? "video" : "video-off");
  button.classList.toggle("live", camera !== undefined);
  button.title = camera ? "Camera off" : full() ? FULL : "Camera on";
  button.setAttribute("aria-label", button.title);
}

const full = (): boolean => people.filter((p) => p.camera !== undefined && p.id !== page.me).length >= MAX_CAMERAS;

/** Mine on, or the other one of a phone, which opens one at a time. */
async function openCamera(facing: Facing): Promise<void> {
  closeCamera();
  paused = undefined;
  const mine: Camera = { facing };
  camera = mine;
  draw();
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: facing, width: { ideal: PICTURE_SIDE }, height: { ideal: (PICTURE_SIDE * 3) / 4 } } });
    // Turned off, hung up or moved while the browser asked.
    if (camera !== mine) return stop(stream);
    mine.stream = stream;
    const track = stream.getVideoTracks()[0]!;
    track.addEventListener("ended", () => {
      if (camera !== mine) return;
      turnOff();
      showNotice("Your camera stopped: unplugged, or taken by another app.");
    });
    view.classList.toggle("mirrored", track.getSettings().facingMode !== "environment");
    view.srcObject = stream;
    void view.play().catch(() => undefined);
    say({ type: "camera", on: true });
    draw();
    takeIn(0);
  } catch (error) {
    if (camera !== mine) return;
    turnOff();
    showNotice(cameraError(error));
  }
}

function stop(stream: MediaStream): void {
  for (const track of stream.getTracks()) track.stop();
}

function closeCamera(): void {
  if (camera?.stream) stop(camera.stream);
  camera = undefined;
  view.srcObject = null;
}

function turnOff(): void {
  closeCamera();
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
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState !== "visible") {
    if (camera) paused = camera.facing;
    closeCamera();
  } else if (paused && !HANDHELD) void openCamera(paused);
  draw();
});

// ---- The channel ----

function follow(): void {
  const wanted = here && document.visibilityState === "visible" && (camera?.stream || people.some((p) => p.camera !== undefined && p.id !== page.me));
  if (!wanted) disconnect();
  // Beside the sound: the Hub refuses it before that is signed in.
  else if (!channel && here!.socket?.readyState === WebSocket.OPEN) connect(here!.ticket!);
}

function connect(ticket: string): void {
  const socket = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws/call-video`);
  socket.binaryType = "arraybuffer";
  channel = socket;
  socket.addEventListener("open", () => {
    if (channel !== socket) return;
    say({ type: "auth", session: localStorage.getItem(SESSION_KEY) ?? "", ticket });
    if (camera?.stream) say({ type: "camera", on: true });
  });
  socket.addEventListener("message", (event: MessageEvent<string | ArrayBuffer>) => {
    if (channel !== socket) return;
    if (typeof event.data !== "string") return void show(socket, event.data);
    const frame = JSON.parse(event.data) as CallVideoServerFrame;
    if (frame.type === "next") {
      asked = true;
      takeIn(takenAt + PICTURE_MS - performance.now());
    } else {
      closeCamera();
      showNotice(FULL);
    }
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
/** Where my camera was at the last one: the same again is an old picture (a phone holds its camera back at times). */
let takenOf = -1;
let timer: ReturnType<typeof setTimeout> | undefined;

function takeIn(ms: number): void {
  clearTimeout(timer);
  timer = setTimeout(take, ms);
}

function take(): void {
  const [mine, socket] = [camera, channel];
  if (!asked || !here || !mine?.stream || socket?.readyState !== WebSocket.OPEN) return;
  const nothingNew = view.readyState < HTMLMediaElement.HAVE_CURRENT_DATA || view.currentTime === takenOf || mine.stream.getVideoTracks()[0]!.muted;
  if (nothingNew || (here.socket?.bufferedAmount ?? 0) > SOUND_WAITS_BYTES) return takeIn(PICTURE_MS / 4);
  takenAt = performance.now();
  takenOf = view.currentTime;
  const shown = people.filter((p) => here!.shown.has(p.entry)).map((p) => p.entry);
  const scale = Math.min(1, PICTURE_SIDE / Math.max(view.videoWidth, view.videoHeight));
  canvas.width = Math.round(view.videoWidth * scale);
  canvas.height = Math.round(view.videoHeight * scale);
  canvas.getContext("2d")!.drawImage(view, 0, 0, canvas.width, canvas.height);
  canvas.toBlob(
    (jpeg) => {
      // Off, or the other camera, since it was taken.
      if (camera !== mine || channel !== socket || !jpeg) return;
      asked = false;
      socket.send(new Blob([pictureHeader(shown), jpeg]));
    },
    "image/jpeg",
    PICTURE_QUALITY
  );
}

// ---- Everyone's pictures ----

/** A picture from the Hub: the camera's number, then the JPEG. Of a camera that is off meanwhile there is no tile. */
async function show(socket: WebSocket, data: ArrayBuffer): Promise<void> {
  const picture = await createImageBitmap(new Blob([new Uint8Array(data, 4)], { type: "image/jpeg" })).catch(() => undefined);
  if (channel !== socket) return;
  const tile = tiles.get(new DataView(data).getUint32(0, true));
  if (picture && tile?.canvas) {
    tile.canvas.width = picture.width;
    tile.canvas.height = picture.height;
    tile.canvas.getContext("2d")!.drawImage(picture, 0, 0);
    tile.element.classList.remove("blank");
    clearTimeout(tile.stale);
    tile.stale = setTimeout(() => tile.element.classList.add("blank"), STALE_MS);
  }
  picture?.close();
  say({ type: "got" });
}

/** One place for each camera that is on. */
function drawTiles(): void {
  const on = people.filter((p) => p.camera !== undefined && (p.id !== page.me || camera));
  for (const [id, tile] of tiles) {
    if (on.some((p) => p.camera === id)) continue;
    clearTimeout(tile.stale);
    tile.element.remove();
    tiles.delete(id);
  }
  for (const p of on) {
    if (tiles.has(p.camera!)) continue;
    const element = h("figure", p.id === page.me ? "call-picture" : "call-picture blank");
    const seen = p.id === page.me ? undefined : h("canvas");
    element.append(seen ?? view, icon("video-off"), h("figcaption", "", p.id === page.me ? "You" : participantDisplayName(p.id)));
    if (!seen && HANDHELD) element.append(flipButton());
    pictures.append(element);
    tiles.set(p.camera!, { element, ...(seen ? { canvas: seen } : {}) });
  }
  // Taken out of the page and put back, it may have stopped.
  if (camera?.stream && view.paused) void view.play().catch(() => undefined);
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
