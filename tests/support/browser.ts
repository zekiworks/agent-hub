// The website in a real headless browser, for tests of what a person sees and does (Can #31364). Uses a local
// Chrome: CHROME_PATH, else Playwright's headless shell under ~/.cache/ms-playwright. Without one, `browserTest`
// skips with a notice instead of failing on machines that never installed a browser.
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { test } from "bun:test";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core";
import type { TestHub } from "./hub";

function findChrome(): string | undefined {
  if (process.env.CHROME_PATH && existsSync(process.env.CHROME_PATH)) return process.env.CHROME_PATH;
  const cache = path.join(homedir(), ".cache/ms-playwright");
  if (!existsSync(cache)) return undefined;
  for (const dir of readdirSync(cache).filter((d) => d.startsWith("chromium_headless_shell-")).sort().reverse()) {
    const exe = path.join(cache, dir, "chrome-headless-shell-linux64/chrome-headless-shell");
    if (existsSync(exe)) return exe;
  }
  return undefined;
}

export const chromePath = findChrome();
if (!chromePath) console.warn("browser tests skipped: no headless Chrome (set CHROME_PATH)");

/** `test`, or `test.skip` where no browser is available. */
export const browserTest: typeof test = (chromePath ? test : test.skip) as typeof test;

/**
 * The full Chromium (in its new headless mode), for tests of notifications: Chrome's headless shell reports every
 * notification permission as "denied", even a granted one; the full browser keeps the grant. CHROME_FULL_PATH, else
 * Playwright's under ~/.cache/ms-playwright.
 */
export const fullChromePath = ((): string | undefined => {
  if (process.env.CHROME_FULL_PATH && existsSync(process.env.CHROME_FULL_PATH)) return process.env.CHROME_FULL_PATH;
  const cache = path.join(homedir(), ".cache/ms-playwright");
  if (!existsSync(cache)) return undefined;
  for (const dir of readdirSync(cache).filter((d) => /^chromium-\d+$/.test(d)).sort().reverse()) {
    const exe = path.join(cache, dir, "chrome-linux64/chrome");
    if (existsSync(exe)) return exe;
  }
  return undefined;
})();

let shared: Browser | undefined;

/** One browser per test file; closed by `closeBrowser()` in `afterAll`. */
export async function browser(): Promise<Browser> {
  shared ??= await chromium.launch({ executablePath: chromePath });
  return shared;
}

export async function closeBrowser(): Promise<void> {
  // Forgotten before the wait: a close that outlasts its file's hook leaves the next file a browser of its own, not
  // one being closed under it ("Target page, context or browser has been closed").
  const closing = shared;
  shared = undefined;
  // A browser that had a page crash can hang in close() on CI (case261): its process is killed with the test run's
  // other leftovers, and the file's hook ends instead of timing out.
  await Promise.race([closing?.close(), Bun.sleep(10_000)]);
}

export interface OpenOptions {
  /** Who is signed in (default "carol"). */
  human?: string;
  /** Hash route to open, e.g. "#/c/<id>" (default the Hub's start page). */
  hash?: string;
  width?: number;
  height?: number;
  /** A phone: touch, mobile viewport. */
  phone?: boolean;
  /** The browser's time zone, e.g. "Etc/GMT-3" (default the machine's). */
  timezoneId?: string;
}

export interface OpenPage {
  page: Page;
  context: BrowserContext;
  /** Uncaught errors the page threw. */
  errors: string[];
}

/** The website as `human` in a fresh browser context, the way a signed-in person's tab starts. */
export async function openSite(hub: TestHub, options: OpenOptions = {}): Promise<OpenPage> {
  const human = options.human ?? "carol";
  const context = await (await browser()).newContext({
    viewport: { width: options.width ?? (options.phone ? 390 : 1280), height: options.height ?? (options.phone ? 844 : 900) },
    isMobile: !!options.phone,
    hasTouch: !!options.phone,
    ...(options.timezoneId ? { timezoneId: options.timezoneId } : {}),
  });
  const session = hub.session(human);
  await context.addInitScript(
    ([s, h]) => {
      // Runs in every frame; a sandboxed one (an opened HTML file, an extension page) has no storage to sign in to.
      if (window !== window.top) return;
      if (s) localStorage.setItem("agent-bus.session", s);
      localStorage.setItem("agent-bus.profile", h);
    },
    [session ?? "", human] as const,
  );
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto(`${hub.url}/${options.hash ?? ""}`);
  return { page, context, errors };
}

/** The conversation's Files, from its ⋯ menu, opened in the Workspace. */
export async function openFilesTab(page: Page): Promise<void> {
  await page.locator("#conv-more-btn").click({ timeout: 10_000 });
  await page.getByRole("menuitem", { name: "Files ▸" }).click({ timeout: 5000 });
  await page.getByRole("menuitem", { name: "All files" }).click({ timeout: 5000 });
}
