// A page left open with a draft but not in use takes a newly deployed website and keeps the draft; the page someone
// is typing in waits.
import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync, utimesSync } from "node:fs";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core";
import { createBusServer } from "../../packages/server/src/server";

// Whether a window is in front needs a full Chrome: the headless shell reports every page as focused.
function findFullChrome(): string | undefined {
  if (process.env.CHROME_FULL_PATH && existsSync(process.env.CHROME_FULL_PATH)) return process.env.CHROME_FULL_PATH;
  const cache = path.join(homedir(), ".cache/ms-playwright");
  if (!existsSync(cache)) return undefined;
  for (const dir of readdirSync(cache).filter((d) => /^chromium-\d+$/.test(d)).sort().reverse()) {
    const exe = path.join(cache, dir, "chrome-linux64/chrome");
    if (existsSync(exe)) return exe;
  }
  return undefined;
}
const chromePath = findFullChrome();
if (!chromePath) console.warn("background-page tests skipped: no full Chrome (set CHROME_FULL_PATH)");
const browserTest = (chromePath ? test : test.skip) as typeof test;
let shared: Browser | undefined;
const browser = async (): Promise<Browser> => (shared ??= await chromium.launch({ executablePath: chromePath }));
afterAll(() => shared?.close());

const DRAFT = "half a sentence";
// A website source file: the Hub serves a new website version when its sources are newer.
const UI_SOURCE = path.join(import.meta.dir, "../../packages/server/ui/dom.ts");

interface Hub {
  url: string;
  signIn(human: string): string;
  stop(): Promise<void>;
}

function freePort(): Promise<number> {
  const { promise, resolve } = Promise.withResolvers<number>();
  const s = createServer().listen(0, "127.0.0.1", () => {
    const port = (s.address() as { port: number }).port;
    s.close(() => resolve(port));
  });
  return promise;
}

const start = (port: number, dataDir: string): Hub =>
  (createBusServer as unknown as (o: Record<string, unknown>) => Hub)({ host: "127.0.0.1", port, dataDir, humans: ["maya"] });

/**
 * maya's page on the "all" conversation; `draft` is typed into the message box. `background` brings another window
 * to the front first. Then the website is redeployed (Hub stopped, newer sources, Hub started on the same port and
 * data). Returns whether the page reloaded within 20 s (a reconnect may back off), and the message box afterwards.
 */
async function deployWith(draft: string, background: boolean): Promise<{ reloaded: boolean; box: string }> {
  const port = await freePort();
  const dataDir = mkdtempSync(path.join(tmpdir(), "behaviour-hub-"));
  const original = statSync(UI_SOURCE);
  let hub = start(port, dataDir);
  const session = hub.signIn("maya");
  let context: BrowserContext | undefined;
  try {
    context = await (await browser()).newContext({ viewport: { width: 1280, height: 800 } });
    await context.addInitScript((s) => {
      localStorage.setItem("agent-bus.session", s);
      localStorage.setItem("agent-bus.profile", "maya");
    }, session);
    const page: Page = await context.newPage();
    // Without this every page counts as focused; with it, focus follows which window is in front.
    await (await context.newCDPSession(page)).send("Emulation.setFocusEmulationEnabled", { enabled: false });
    const other = await context.newPage();
    await page.bringToFront();
    await page.goto(`${hub.url}/#/c/all`);
    const box = page.getByRole("textbox").first();
    await box.waitFor({ state: "visible", timeout: 10_000 });
    if (draft) {
      await box.click();
      await page.keyboard.type(draft, { delay: 10 });
    }
    await page.evaluate(() => Reflect.set(window, "before", true));
    if (background) {
      await other.bringToFront();
      expect(await page.evaluate(() => [document.visibilityState, document.hasFocus()])).toEqual(["visible", false]);
    }

    await hub.stop();
    const later = Date.now() / 1000 + 60;
    utimesSync(UI_SOURCE, later, later);
    hub = start(port, dataDir);

    const reloaded = await page
      .waitForFunction(() => !Reflect.get(window, "before"), null, { timeout: 20_000 })
      .then(() => true, () => false);
    await box.waitFor({ state: "visible", timeout: 10_000 });
    // A restored draft is put back once the app has loaded.
    if (reloaded && draft) await page.waitForFunction((d) => [...document.querySelectorAll("textarea")].some((t) => t.value === d), draft, { timeout: 5_000 }).catch(() => {});
    return { reloaded, box: await box.inputValue() };
  } finally {
    await context?.close();
    await hub.stop();
    utimesSync(UI_SOURCE, original.atime, original.mtime);
    rmSync(dataDir, { recursive: true, force: true });
  }
}

browserTest("a visible page not in use with a draft reloads to a new website and keeps the draft_case293", async () => {
  expect(await deployWith(DRAFT, true)).toEqual({ reloaded: true, box: DRAFT });
}, 30_000);

browserTest("the page someone is typing in keeps its draft and does not reload under them_case293", async () => {
  expect(await deployWith(DRAFT, false)).toEqual({ reloaded: false, box: DRAFT });
}, 30_000);

browserTest("a focused page with an empty box reloads to a new website_case293", async () => {
  expect((await deployWith("", false)).reloaded).toBe(true);
}, 30_000);
