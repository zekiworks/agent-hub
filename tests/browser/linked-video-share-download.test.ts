// A video linked in a message is as easy to send on as an attached one (Ümit #37690: the demo films posted as links
// could not be shared or saved from a phone). Its card has Share, the attached file's (the device's share sheet, with
// "Ready — tap Share again" when the tap has gone stale), and Download, which is what a browser that cannot share files
// gets. Both take the whole video through the Hub, never from its site and never a part (Codex #37697): the film here
// is the Sleeping film's 7,770,248 bytes, more than one part of the relay (4 MiB), and what is shared or saved must be
// that file to the byte. The test browser has no share sheet: navigator.share is a stand-in that, as iPhone Safari's,
// refuses a call made after the tap's handler went on waiting (the film was still loading), or one that takes any call.
import { afterAll, beforeAll, expect } from "bun:test";
import path from "node:path";
import type { Page } from "playwright-core";
import type { PostMessageResponse } from "@agent-bus/protocol";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { post, startHub, type TestHub } from "../support/hub";

const FIXTURE = path.resolve(import.meta.dir, "../fixtures/black-then-colour.webm");
/** The Sleeping film's size: longer than one 4 MiB part of the relay. */
const SIZE = 7_770_248;
const FILM = "/films/the%20sleeping%20film.webm";
const NAME = "the sleeping film.webm";
let film: Uint8Array<ArrayBuffer>;
let filmHash = "";
let site: ReturnType<typeof Bun.serve>;
let hub: TestHub;
let room = "";
/** The User-Agent of each request the site got: only the Hub's (the reader's browser never asks it). */
const siteAgents: string[] = [];

/** The fixture made SIZE bytes long by an EBML Void element (which players skip) at the end of its Segment. */
async function sleepingFilm(): Promise<Uint8Array<ArrayBuffer>> {
  const fixture = new Uint8Array(await Bun.file(FIXTURE).arrayBuffer());
  const pad = SIZE - fixture.length;
  const out = new Uint8Array(SIZE);
  out.set(fixture);
  const view = new DataView(out.buffer);
  const eightBytes = 0x01n << 56n;
  view.setBigUint64(0x28, ((view.getBigUint64(0x28) & (eightBytes - 1n)) + BigInt(pad)) | eightBytes);
  out[fixture.length] = 0xec;
  view.setBigUint64(fixture.length + 1, BigInt(pad - 9) | eightBytes);
  return out;
}

beforeAll(async () => {
  film = await sleepingFilm();
  filmHash = new Bun.CryptoHasher("sha256").update(film).digest("hex");
  site = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      if (new URL(req.url).pathname !== FILM) return new Response("Not found", { status: 404 });
      siteAgents.push(req.headers.get("user-agent") ?? "");
      // As a web server serves a file: whole, or the range asked.
      const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.get("range") ?? "");
      if (!range) return new Response(film, { headers: { "Content-Type": "video/webm", "Accept-Ranges": "bytes" } });
      const start = Number(range[1]);
      const end = Math.min(range[2] ? Number(range[2]) : Infinity, film.length - 1);
      return new Response(film.slice(start, end + 1), { status: 206, headers: { "Content-Type": "video/webm", "Content-Range": `bytes ${start}-${end}/${film.length}` } });
    },
  });
  hub = startHub({ humans: ["umit"], linkPreviewHosts: [`127.0.0.1:${site.port}`] });
  const text = `The Sleeping film: http://127.0.0.1:${site.port}${FILM}`;
  room = (await post<PostMessageResponse>(hub, "/api/messages", "umit", { from: "umit", to: "#films", text })).conversation.id;
}, 30_000);
afterAll(async () => {
  site.stop(true);
  await closeBrowser();
  await hub.stop();
});

type Shared = { onTap: boolean; name: string; type: string; size: number; sha256: string };

/**
 * The room on a phone `width` px wide, with a stand-in share sheet: "sheet" shares only right on a tap (iPhone Safari),
 * "any" shares whenever asked, "none" is a browser that cannot share files. Shares and downloads are recorded.
 */
async function open(mode: "sheet" | "any" | "none", width = 390): Promise<Page> {
  const { page, context } = await openSite(hub, { human: "umit", phone: true, width, hash: `#/c/${encodeURIComponent(room)}` });
  await context.addInitScript((mode) => {
    const w = window as unknown as { shares: Promise<Shared>[]; downloads: { name: string; href: string }[] };
    w.shares = [];
    w.downloads = [];
    const click = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function (this: HTMLAnchorElement) {
      if (!this.download) return click.call(this);
      w.downloads.push({ name: this.download, href: this.href });
    };
    const digest = async (file: File) =>
      [...new Uint8Array(await crypto.subtle.digest("SHA-256", await file.arrayBuffer()))].map((b) => b.toString(16).padStart(2, "0")).join("");
    const share =
      mode === "none"
        ? undefined
        : async (data: { files: File[] }) => {
            // Right on a tap the click is still being handled; after an await it no longer is.
            const onTap = window.event?.type === "click";
            for (const f of data.files) w.shares.push(digest(f).then((sha256) => ({ onTap, name: f.name, type: f.type, size: f.size, sha256 })));
            if (!onTap && mode === "sheet") throw new DOMException("Permission denied", "NotAllowedError");
          };
    Object.defineProperty(navigator, "share", { value: share, configurable: true });
    Object.defineProperty(navigator, "canShare", { value: share && ((data: { files?: File[] }) => !!data.files?.length), configurable: true });
  }, mode);
  await page.reload();
  await page.getByRole("link", { name: `Link preview: ${NAME}` }).waitFor({ timeout: 15_000 });
  return page;
}

const shares = (page: Page) => page.evaluate(() => Promise.all((window as unknown as { shares: Promise<Shared>[] }).shares));
const shareButton = (page: Page) => page.getByRole("button", { name: `Share ${NAME} with another app` });
const downloadButton = (page: Page) => page.getByRole("button", { name: `Download ${NAME}` });
/** The words a button shows on screen, as someone without hover sees them. */
const shownText = (page: Page, name: string | RegExp) => page.getByRole("button", { name }).evaluate((b: HTMLElement) => (b.checkVisibility() ? b.innerText.trim() : ""));

browserTest("on a phone, Share on a linked video's card gets the whole film through the Hub and shares it on the second tap", async () => {
  const page = await open("sheet");
  try {
    expect(await shownText(page, `Share ${NAME} with another app`)).toBe("Share");
    expect(await shownText(page, `Download ${NAME}`)).toBe("Download");
    // The words in the page's text colour, as Share all files' (the accent's blue on the soft accent read poorly).
    const colours = await shareButton(page).evaluate((b) => {
      const probe = document.body.appendChild(Object.assign(document.createElement("span"), { style: "color: var(--text)" }));
      const text = getComputedStyle(probe).color;
      probe.remove();
      return [getComputedStyle(b).color, getComputedStyle(b.querySelector(".icon-label")!).color, text];
    });
    expect(colours[0]).toBe(colours[2]!);
    expect(colours[1]).toBe(colours[2]!);
    // The film takes a while: the button says so, in words. It is asked for with the session, never the file key that
    // addresses carry (review of Ümit #37690).
    const { promise: answered, resolve: answer } = Promise.withResolvers<void>();
    const asked: { key: boolean; session: boolean }[] = [];
    await page.route(
      (url) => url.pathname === "/api/link-preview/video" && url.searchParams.has("whole"),
      async (route) => {
        const headers = await route.request().allHeaders();
        asked.push({ key: new URL(route.request().url()).searchParams.has("k"), session: /^Bearer \S/.test(headers.authorization ?? "") });
        await answered;
        await route.continue();
      }
    );
    await shareButton(page).tap();
    await page.getByRole("button", { name: "Getting the file…" }).waitFor({ timeout: 10_000 });
    expect(await shownText(page, "Getting the file…")).toBe("Getting the file…");
    answer();
    // The fetch outlasted the tap, so the sheet refused: the button says to tap again.
    const ready = page.getByRole("button", { name: "Ready — tap Share again" });
    await ready.waitFor({ timeout: 15_000 });
    expect(await shownText(page, "Ready — tap Share again")).toBe("Ready — tap Share again");
    await ready.tap();
    await shareButton(page).waitFor({ timeout: 10_000 });
    const calls = await shares(page);
    const whole = { name: NAME, type: "video/webm", size: SIZE, sha256: filmHash };
    expect(calls).toEqual([
      { onTap: false, ...whole },
      { onTap: true, ...whole },
    ]);
    expect(asked).toEqual([{ key: false, session: true }]);
    // The reader's browser never asked the site: every request it got was the Hub's.
    expect(siteAgents.length).toBeGreaterThan(0);
    expect(siteAgents.filter((agent) => !agent.startsWith("WhatsApp/"))).toEqual([]);
  } finally {
    await page.context().close();
  }
}, 60_000);

browserTest("where the browser shares after the film has come, one tap on Share hands the whole film to the share sheet", async () => {
  const page = await open("any");
  try {
    await shareButton(page).tap();
    await page.waitForFunction(() => (window as unknown as { shares: unknown[] }).shares.length > 0, undefined, { timeout: 15_000 });
    expect(await shares(page)).toEqual([{ onTap: false, name: NAME, type: "video/webm", size: SIZE, sha256: filmHash }]);
    await shareButton(page).waitFor({ timeout: 10_000 });
    expect(await shownText(page, `Share ${NAME} with another app`)).toBe("Share");
  } finally {
    await page.context().close();
  }
}, 60_000);

browserTest("where the browser cannot share files, the card has Download alone, and it saves the whole film", async () => {
  const page = await open("none", 320);
  try {
    expect(await shareButton(page).count()).toBe(0);
    await downloadButton(page).tap();
    await page.waitForFunction(() => (window as unknown as { downloads: unknown[] }).downloads.length > 0, undefined, { timeout: 15_000 });
    const saved = await page.evaluate(async () => {
      const { downloads } = window as unknown as { downloads: { name: string; href: string }[] };
      const bytes = await (await fetch(downloads[0]!.href)).arrayBuffer();
      const sha256 = [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map((b) => b.toString(16).padStart(2, "0")).join("");
      return { count: downloads.length, name: downloads[0]!.name, blob: downloads[0]!.href.startsWith("blob:"), size: bytes.byteLength, sha256 };
    });
    expect(saved).toEqual({ count: 1, name: NAME, blob: true, size: SIZE, sha256: filmHash });
    await downloadButton(page).waitFor({ timeout: 10_000 });
  } finally {
    await page.context().close();
  }
}, 60_000);

for (const width of [320, 390]) {
  browserTest(`at ${width} px the card's Share, Download and Copy link fit beside each other, and nothing scrolls sideways`, async () => {
    const page = await open("sheet", width);
    try {
      const fit = await page.evaluate(() => {
        const scroll = document.getElementById("message-scroll")!;
        const buttons = [...document.querySelectorAll<HTMLElement>(".link-preview-actions button")].map((b) => b.getBoundingClientRect());
        return {
          buttons: buttons.length,
          oneLine: buttons.every((b) => Math.abs(b.top - buttons[0]!.top) < 1),
          inView: buttons.every((b) => b.left >= 0 && b.right <= window.innerWidth),
          pageSideways: document.documentElement.scrollWidth > window.innerWidth,
          listSideways: scroll.scrollWidth > scroll.clientWidth,
        };
      });
      expect(fit).toEqual({ buttons: 3, oneLine: true, inView: true, pageSideways: false, listSideways: false });
    } finally {
      await page.context().close();
    }
  }, 60_000);
}
