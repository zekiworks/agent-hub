// The viewer WebSocket (/ws/viewer): connects, reconnects with backoff, shows the link status.
import { isJsonObject, ownCallTimes, type ViewerClientFrame, type ViewerServerFrame } from "@agent-bus/protocol";
import { SESSION_KEY } from "./api";
import { dom } from "./dom";
import { presenceChanged } from "./presence";

const RECONNECT_MIN_MS = 1000;
const RECONNECT_MAX_MS = 15000;

export interface ViewerHandlers {
  /** The socket is open; `reconnected` when an earlier connection of this page was open before. */
  onOpen(reconnected: boolean): void;
  onFrame(frame: ViewerServerFrame): void;
}

let handlers: ViewerHandlers | undefined;
let socket: WebSocket | null = null;
let reconnectDelay = RECONNECT_MIN_MS;
let reconnectTimer: Timer | null = null;
let everConnected = false;

export function setLinkStatus(stateName: "connecting" | "live" | "offline", text: string): void {
  dom.linkStatus.dataset.state = stateName;
  dom.linkStatus.textContent = text;
  // On one line, a long error is cut short (styles.css; Can #37151): all of it on hover.
  dom.linkStatus.title = text;
}

/** Connects (once, at boot); the socket reconnects on its own after that. */
export function connectViewer(viewerHandlers: ViewerHandlers): void {
  handlers = viewerHandlers;
  connect();
}

/** Sends `frame` when the socket is open; false when it is not. */
export function sendViewer(frame: ViewerClientFrame): boolean {
  if (!socket || socket.readyState !== WebSocket.OPEN) return false;
  socket.send(JSON.stringify(frame));
  return true;
}

function connect(): void {
  const url = `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws/viewer`;
  const ws = new WebSocket(url);
  socket = ws;
  setLinkStatus("connecting", everConnected ? "reconnecting…" : "connecting…");
  // Who was here says nothing any more, until the Hub says it anew (Codex #47259).
  presenceChanged({});

  ws.addEventListener("open", () => {
    // The browser cannot send the session as a header here; the first frame signs in.
    ws.send(JSON.stringify({ type: "auth", session: localStorage.getItem(SESSION_KEY) ?? "" } satisfies ViewerClientFrame));
    reconnectDelay = RECONNECT_MIN_MS;
    setLinkStatus("live", "live");
    const reconnected = everConnected;
    everConnected = true;
    handlers?.onOpen(reconnected);
    sayVisible();
  });
  ws.addEventListener("message", (event) => {
    if (typeof event.data !== "string") return;
    let frame: unknown;
    try {
      frame = JSON.parse(ownCallTimes(event.data));
    } catch {
      return;
    }
    if (!isJsonObject(frame)) return;
    // Only the answer to the "ping" waiting shows the socket carries frames both ways: frames queued before it do not.
    if (frame.type === "pong") {
      if (ws === socket && frame.id === pingId) {
        clearTimeout(pingTimer ?? undefined);
        pingTimer = null;
      }
      return;
    }
    handlers?.onFrame(frame as ViewerServerFrame);
  });
  ws.addEventListener("close", () => {
    if (socket !== ws) return;
    socket = null;
    presenceChanged({});
    setLinkStatus("offline", `offline — retrying in ${Math.round(reconnectDelay / 1000)}s`);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connect();
    }, reconnectDelay);
    reconnectDelay = Math.min(reconnectDelay * 2, RECONNECT_MAX_MS);
  });
}

window.addEventListener("online", () => {
  if (socket || reconnectTimer === null) return;
  clearTimeout(reconnectTimer);
  reconnectTimer = null;
  connect();
});

/** Away longer than this, a page coming back reconnects rather than trust its socket (a desktop one: if it is dead). */
const RESUME_RECONNECT_MS = 5000;
let hiddenAt: number | undefined;
/** A phone or tablet, which stops a page in the background. */
const TOUCH_DEVICE = window.matchMedia("(hover: none) and (pointer: coarse)");

// A phone stops a page in the background (the Home Screen app above all) and its socket dies without a "close": back
// in front, the page said "live" and showed nothing new (Ümit #14473, #14475: no messages, the bus had no connection
// of hers). Coming back after a while it connects afresh; the fresh connection reloads what it missed (onOpen).
// A desktop tab in the background hears all that comes on its socket, also when the browser held it back meanwhile
// (its frames wait for it): it keeps the socket if the socket still answers (checkAlive). Reconnecting every time it
// came back after 5 s (another tab, another window over it) loaded everything again and drew the whole page anew, the
// link saying "reconnecting…" (Can #37151). Nor does a gap in its timers tell a dead socket: Chrome holds back the
// timers of a busy background tab for seconds (budget throttling), so a desktop Mac tab back from 10 s on GitHub still
// reconnected (Can #37484).
function resume(): void {
  const away = hiddenAt === undefined ? 0 : Date.now() - hiddenAt;
  hiddenAt = undefined;
  if (socket && socket.readyState === WebSocket.OPEN) {
    if (away < RESUME_RECONNECT_MS) return;
    if (!TOUCH_DEVICE.matches) return checkAlive(socket);
  }
  reconnectNow();
}

/** A kept socket answers a "ping" this soon, or the page connects afresh. */
const PING_TIMEOUT_MS = 3000;
let pingTimer: ReturnType<typeof setTimeout> | null = null;
let pingId = 0;

/**
 * A desktop tab's kept socket may have died without a "close" (a network gone while it was in the background, Codex and
 * antigravity on #37151; a sleeping laptop): it asks, and without the answer soon it connects afresh.
 */
function checkAlive(ws: WebSocket): void {
  clearTimeout(pingTimer ?? undefined);
  pingId++;
  ws.send(JSON.stringify({ type: "ping", id: pingId } satisfies ViewerClientFrame));
  pingTimer = setTimeout(() => {
    pingTimer = null;
    if (socket === ws) reconnectNow();
  }, PING_TIMEOUT_MS);
}

function reconnectNow(): void {
  clearTimeout(pingTimer ?? undefined);
  pingTimer = null;
  clearTimeout(reconnectTimer ?? undefined);
  reconnectTimer = null;
  const old = socket;
  socket = null;
  old?.close();
  reconnectDelay = RECONNECT_MIN_MS;
  connect();
}

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") hiddenAt = Date.now();
  else resume();
  sayVisible();
});
// Back from the page cache (iOS keeps the whole page and its dead socket).
window.addEventListener("pageshow", (event) => {
  if (event.persisted) resume();
});

/**
 * Tells the bus whether this page is in front (shown and focused): while it is, the bus sends the person no phone or
 * desktop notification, the page shows the message already (Ümit #14595: a banner on top of the open app). Repeated
 * every 30 s while in front; the bus stops counting a page it has not heard from for a minute.
 */
function sayVisible(): void {
  sendViewer({ type: "visible", visible: document.visibilityState === "visible" && document.hasFocus() });
}
window.addEventListener("focus", sayVisible);
window.addEventListener("blur", sayVisible);
setInterval(() => {
  if (document.visibilityState === "visible" && document.hasFocus()) sayVisible();
}, 30_000);
