// DOM building helpers shared by the conversations page (app.ts) and the sign-in page (auth.ts).
import { markPageClosed } from "./crashlog";

/** When this tab last reloaded itself for a page older than its script; a second miss soon after is a real bug. */
const STALE_RELOAD_KEY = "agent-bus.staleReload";
const STALE_RELOAD_MS = 60_000;
let reloading = false;

/**
 * The page's element `id`. Missing, the page is most likely older than the script it runs (Ümit #30007: an iPhone
 * restored a tab from before the Back button, then fetched today's app.js, and the app died at its first line): it
 * reloads once, as a deliberate reload, and goes on with a stand-in meanwhile. Missing again within a minute, it fails.
 */
export function el<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (node) return node as T;
  if (!reloading) {
    if (Date.now() - Number(sessionStorage.getItem(STALE_RELOAD_KEY) ?? 0) < STALE_RELOAD_MS) throw new Error(`Missing #${id}`);
    reloading = true;
    sessionStorage.setItem(STALE_RELOAD_KEY, String(Date.now()));
    markPageClosed();
    location.reload();
  }
  return document.createElement("div") as HTMLElement as T;
}

export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}
