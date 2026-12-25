// Notifications while Agent Hub is closed (Ümit #13927, #13934): this device subscribes to the bus's Web Push, and the
// service worker (sw.js) shows them, as a banner on the iPhone or a desktop notification. On an iPhone only a site added
// to the Home Screen and opened from there may (iOS 16.4+). Off until turned on in Settings, per device.
import type { PushKeyResponse, PushKnownResponse } from "@agent-bus/protocol";
import { api, postJson } from "./api";
import { noteAttention } from "./attention";
import { APPLE_TOUCH } from "./dom";
import { hooks } from "./hooks";
import { openTask, taskTapOf } from "./inbox";
import { loadSignUps } from "./signups";
import { state } from "./state";

/** This device is subscribed: the page's own notifications (notify.ts) step aside so nothing shows twice. */
const PUSH_KEY = "agent-bus.push";

export type PushState =
  /** No service workers or push here (an old browser, or a page not on https/localhost). */
  | "unsupported"
  /** An iPhone or iPad in Safari: notifications need the Home Screen app. */
  | "home-screen-first"
  | "denied"
  | "off"
  | "on"
  /** Subscribed, but asking the Hub whether it still uses the subscription failed: nothing changes until it answers. */
  | "unknown";

const standalone = (): boolean =>
  window.matchMedia("(display-mode: standalone)").matches || (navigator as Navigator & { standalone?: boolean }).standalone === true;

const supported = (): boolean => window.isSecureContext && "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;

/** The service worker, registered at every page load (it updates itself; nothing is shown unless a device subscribed). */
const registration: Promise<ServiceWorkerRegistration | undefined> =
  window.isSecureContext && "serviceWorker" in navigator
    ? navigator.serviceWorker.register("/sw.js").catch(() => undefined)
    : Promise.resolve(undefined);

// A tap on a notification while the website is open: go to its message here.
if ("serviceWorker" in navigator) {
  navigator.serviceWorker.addEventListener("message", (event) => {
    const data = event.data as { type?: string; url?: string } | undefined;
    if (data?.type !== "open" || !data.url) return;
    const url = new URL(data.url);
    // Someone asks to join (Can #39536): their card shows over whatever is open.
    if (url.searchParams.has("sign-up")) return void loadSignUps();
    const seq = Number(url.searchParams.get("n"));
    // A task's: the approval itself, with its buttons (Ümit #33337), and the choice its Approve… or Deny… made. For
    // someone else than who is signed in here: only whom it is for; its room is not opened (Codex #33418).
    const tapped = taskTapOf(url);
    if (tapped?.tap.for !== undefined && tapped.tap.for !== state.me) return void openTask(tapped.seq, tapped.tap);
    if (seq) noteAttention(seq, "notification");
    if (seq && !tapped) return void hooks.showMessage(seq);
    location.hash = url.hash;
    if (tapped) void openTask(tapped.seq, tapped.tap);
  });
}

export function pushOnHere(): boolean {
  return localStorage.getItem(PUSH_KEY) === "1";
}

async function subscription(): Promise<PushSubscription | null> {
  const reg = await registration;
  return reg ? reg.pushManager.getSubscription() : null;
}

export async function pushState(): Promise<PushState> {
  if (APPLE_TOUCH && !standalone()) return "home-screen-first";
  if (!supported()) return "unsupported";
  if (Notification.permission === "denied") return "denied";
  let on = false;
  try {
    const sub = await subscription();
    on = sub !== null && (await hubUses(sub));
  } catch {
    // The browser or the Hub didn't answer (Codex #36065, #36113): the mark and a pending offer stay; the next check
    // asks again.
    return "unknown";
  }
  // Off for this Hub: the page's own notifications (notify.ts) are this device's alerts again.
  if (!on) localStorage.removeItem(PUSH_KEY);
  return on ? "on" : "off";
}

/** The last answer of hubUses (the sidebar asks at every render: notify.ts renderNotifyButton). */
let checked: { endpoint: string; uses: Promise<boolean> } | undefined;

/**
 * Whether this Hub notifies the signed-in person through the device's subscription (Can #36028). The browser
 * keeps one subscription per site, whichever Hub it was made for: one made for another Hub at this address (or for this
 * one before it was reinstalled with fresh data, so a new key) is still there, and this Hub's pushes to it fail. And
 * one the Hub has not got for this person (another person on this browser turned them on since, or the push service
 * said it was gone) gets nothing. Either way notifications are off here, and turning them on mends it.
 */
function hubUses(sub: PushSubscription): Promise<boolean> {
  if (checked?.endpoint !== sub.endpoint) {
    const uses = (async () => {
      const { publicKey } = await api<PushKeyResponse>("/api/push/key");
      return !otherKey(sub, publicKey) && (await knownHere(sub));
    })();
    // A failed check is not kept: the next one asks again.
    uses.catch(() => {
      if (checked?.uses === uses) checked = undefined;
    });
    checked = { endpoint: sub.endpoint, uses };
  }
  return checked.uses;
}

/** The subscription was made for another key than `publicKey` (false where the browser doesn't say which). */
function otherKey(sub: PushSubscription, publicKey: string): boolean {
  const key = sub.options.applicationServerKey;
  if (!key) return false;
  const made = new Uint8Array(key);
  const wanted = keyBytes(publicKey);
  return made.length !== wanted.length || made.some((b, i) => b !== wanted[i]);
}

async function knownHere(sub: PushSubscription): Promise<boolean> {
  return (await postJson<PushKnownResponse>("/api/push/known", { endpoint: sub.endpoint })).known;
}

function keyBytes(base64url: string): Uint8Array<ArrayBuffer> {
  const raw = atob(base64url.replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
}

/** Asks for permission (from the click itself: iPhones allow it only then), subscribes, and tells the bus. */
export async function turnPushOn(): Promise<PushState> {
  const permission = await Notification.requestPermission();
  if (permission !== "granted") return permission === "denied" ? "denied" : "off";
  const reg = await registration;
  if (!reg) return "unsupported";
  const { publicKey } = await api<PushKeyResponse>("/api/push/key");
  let sub = await reg.pushManager.getSubscription();
  // Made for another Hub's key (hubUses), or one the browser doesn't say the key of and this Hub has not got: a new one
  // for this Hub's key. The Hub forgets the old one, which an older page may have given it (its pushes only fail).
  if (sub && (otherKey(sub, publicKey) || (!sub.options.applicationServerKey && !(await knownHere(sub))))) {
    await postJson("/api/push/unsubscribe", { endpoint: sub.endpoint }).catch(() => undefined);
    await sub.unsubscribe();
    sub = null;
  }
  sub ??= await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(publicKey) });
  await postJson("/api/push/subscribe", { subscription: sub.toJSON() });
  checked = { endpoint: sub.endpoint, uses: Promise.resolve(true) };
  localStorage.setItem(PUSH_KEY, "1");
  return "on";
}

export async function turnPushOff(): Promise<void> {
  const sub = await subscription();
  localStorage.removeItem(PUSH_KEY);
  checked = undefined;
  if (!sub) return;
  await postJson("/api/push/unsubscribe", { endpoint: sub.endpoint }).catch(() => undefined);
  await sub.unsubscribe();
}

/**
 * Has the bus send this device a test notification; throws when the push service refused it. A refused test asks the
 * Hub again at the next pushState: a push service that says the device is gone (404, 410) makes the Hub forget its
 * subscription (server push.ts), and Settings said "On" until a reload (1.2.2 new-user pass). Then the browser's
 * subscription is ended too, or Turn on would give the Hub the same dead endpoint again (Codex #37451). Only on the
 * push service's own answer (`status` in the Hub's reply): a Hub that does not know the subscription answers 404
 * itself, and a push service that failed (5xx, no answer) says nothing about the device.
 */
export async function testPush(): Promise<void> {
  const sub = await subscription();
  if (!sub) throw new Error("This device is not subscribed");
  let status: number;
  try {
    ({ status } = await postJson<{ status: number }>("/api/push/test", { endpoint: sub.endpoint }));
  } catch (err) {
    checked = undefined;
    throw err;
  }
  if (status >= 200 && status < 300) return;
  checked = undefined;
  if (status === 404 || status === 410) await sub.unsubscribe().catch(() => false);
  throw new Error(`the push service answered HTTP ${status}`);
}
