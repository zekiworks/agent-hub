// "Share all files" in a message's ⋯ (Ümit #37402: seven demo films to send on to WhatsApp, Mail or X, one Share each):
// one share sheet with every file of the message. The test browser has no share sheet, so navigator.share is a stand-in
// that, as iPhone Safari's, refuses a call made after the tap's handler went on waiting (the files were still loading)
// and takes one made right on a tap. Where the browser cannot share files, or refuses these, each file downloads. The
// button says in words what it does and how far it got: a phone has no hover for its title (Codex #37504).
import { afterAll, beforeAll, expect } from "bun:test";
import type { Locator, Page } from "playwright-core";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { post, startHub, type TestHub } from "../support/hub";

const FILES = [
  { name: "demo 1.mp4", type: "video/mp4", size: 1000 },
  { name: "demo 2.mp4", type: "video/mp4", size: 2000 },
  { name: "poster.png", type: "image/png", size: 3000 },
];
let hub: TestHub;
let chat = "";
const ids: string[] = [];

async function upload(name: string, type: string, size: number): Promise<string> {
  const res = await fetch(`${hub.url}/api/files?from=maya&name=${encodeURIComponent(name)}`, {
    method: "POST",
    headers: { "Content-Type": type, ...hub.as("maya") },
    body: new Uint8Array(size).fill(7),
  });
  if (!res.ok) throw new Error(`upload: ${res.status}`);
  return ((await res.json()) as { file: { id: string } }).file.id;
}

beforeAll(async () => {
  hub = startHub({ humans: ["maya"] });
  for (const f of FILES) ids.push(await upload(f.name, f.type, f.size));
  const sent = await post(hub, "/api/messages", "maya", { from: "maya", to: "#general", text: "the demo films", fileIds: ids });
  chat = (sent.conversation?.id ?? sent.message?.conversationId ?? sent.conversationId)!;
  await post(hub, "/api/messages", "maya", { from: "maya", to: "#general", text: "one film only", fileIds: [await upload("single.mp4", "video/mp4", 500)] });
  const batch = [await upload("clip a.mp4", "video/mp4", 700), await upload("clip b.mp4", "video/mp4", 800)];
  await post(hub, "/api/messages", "maya", { from: "maya", to: "#general", text: "the second batch", fileIds: batch });
});
afterAll(async () => {
  await closeBrowser();
  await hub.stop();
});

type ShareCall = { onTap: boolean; files: { name: string; type: string; size: number }[] };

/**
 * The page with a stand-in for the share sheet: "sheet" shares what is handed to it right on a tap, "refuses" refuses
 * everything (Chrome over 10 files or 50 MB), "none" is a browser that cannot share files. Downloads are recorded.
 */
async function open(mode: "sheet" | "refuses" | "none", phone: boolean): Promise<Page> {
  const { page, context } = await openSite(hub, { human: "maya", phone, hash: `#/c/${encodeURIComponent(chat)}` });
  await context.addInitScript((mode) => {
    const w = window as unknown as { shares: unknown[]; downloads: unknown[] };
    w.shares = [];
    w.downloads = [];
    const click = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function (this: HTMLAnchorElement) {
      if (!this.download) return click.call(this);
      w.downloads.push({ name: this.download, href: this.getAttribute("href") });
    };
    const share =
      mode === "none"
        ? undefined
        : async (data: { files: File[] }) => {
            // Right on a tap the click is still being handled; after an await it no longer is.
            const onTap = window.event?.type === "click";
            w.shares.push({ onTap, files: data.files.map((f) => ({ name: f.name, type: f.type, size: f.size })) });
            if (!onTap || mode === "refuses") throw new DOMException("Permission denied", "NotAllowedError");
          };
    Object.defineProperty(navigator, "share", { value: share, configurable: true });
    Object.defineProperty(navigator, "canShare", { value: share && ((data: { files?: File[] }) => !!data.files?.length), configurable: true });
  }, mode);
  await page.reload();
  return page;
}

/**
 * The message's ⋯ column, opened as a person does: hover and click on a computer, tap the message then ⋯ on a phone. A
 * column left open shows again with the message's buttons; ⋯ is pressed only when it is closed.
 */
async function openMore(page: Page, text: string, phone: boolean): Promise<Locator> {
  const message = page.locator("li.msg", { hasText: text }).first();
  await message.getByText(text).waitFor({ timeout: 10_000 });
  if (phone) await message.getByText(text).tap();
  else await message.hover();
  const more = message.locator(".msg-overflow-btn");
  if ((await more.getAttribute("aria-expanded")) === "true") return message;
  if (phone) await more.tap();
  else await more.click();
  return message;
}

const shares = (page: Page) => page.evaluate(() => (window as unknown as { shares: ShareCall[] }).shares);
const downloads = (page: Page) => page.evaluate(() => (window as unknown as { downloads: { name: string; href: string }[] }).downloads);
/** The words a button shows on screen, as someone without hover sees them; nothing while it is not on screen. */
const shownText = (button: Locator) => button.evaluate((b: HTMLElement) => (b.checkVisibility() ? b.innerText.trim() : ""));

browserTest("on a phone, one file's Share says in words that it fetches and wants a second tap, and a redraw meanwhile loses nothing (Ümit #46103)", async () => {
  const page = await open("sheet", true);
  try {
    const message = page.locator("li.msg", { hasText: "one film only" }).first();
    const share = message.getByRole("button", { name: "Share single.mp4 with another app" });
    await share.waitFor({ timeout: 10_000 });
    expect(await shownText(share)).toBe("");
    const { promise: answered, resolve: answer } = Promise.withResolvers<void>();
    await page.route(/\/api\/files\//, async (route) => {
      await answered;
      await route.continue();
    });
    await share.evaluate((b: HTMLElement) => (b.dataset.first = ""));
    await share.tap();
    const loading = message.getByRole("button", { name: "Getting the file…" });
    await loading.waitFor({ timeout: 10_000 });
    expect(await shownText(loading)).toBe("Getting the file…");
    if (process.env.SHOTS) await message.screenshot({ path: `${process.env.SHOTS}/share-loading.png` });
    // The room is left and opened again: the message has a new button, which goes on where the first one was.
    await page.evaluate(() => void (location.hash = "#/bugs"));
    await loading.waitFor({ state: "hidden", timeout: 10_000 });
    await page.evaluate((id) => void (location.hash = `#/c/${encodeURIComponent(id)}`), chat);
    await loading.waitFor({ timeout: 10_000 });
    expect(await loading.evaluate((b: HTMLElement) => "first" in b.dataset)).toBe(false);
    answer();
    const ready = message.getByRole("button", { name: "Ready — tap Share again" });
    await ready.waitFor({ timeout: 10_000 });
    expect(await shownText(ready)).toBe("Ready — tap Share again");
    for (const width of [320, 390]) {
      await page.setViewportSize({ width, height: 700 });
      // Both at one moment: the list may scroll between two questions (Codex #46120).
      const { height, inside } = await ready.evaluate((b) => {
        const [button, card] = [b.getBoundingClientRect(), b.closest(".msg-file")!.getBoundingClientRect()];
        return { height: button.height, inside: button.left >= card.left && button.right <= card.right && button.bottom <= card.bottom };
      });
      expect(height).toBeGreaterThanOrEqual(32);
      expect(inside).toBe(true);
      if (process.env.SHOTS) await message.screenshot({ path: `${process.env.SHOTS}/share-ready-${width}.png` });
    }
    await ready.tap();
    await share.waitFor({ timeout: 10_000 });
    expect(await shownText(share)).toBe("");
    expect((await shares(page)).at(-1)).toEqual({ onTap: true, files: [{ name: "single.mp4", type: "video/mp4", size: 500 }] });
  } finally {
    await page.context().close();
  }
});

browserTest("on a phone, sharing a second file drops the first one's late answer and failure, and a file in two messages is fetched once", async () => {
  const page = await open("sheet", true);
  const alerts: string[] = [];
  page.on("dialog", (dialog) => {
    alerts.push(dialog.message());
    void dialog.dismiss();
  });
  try {
    const films = page.locator("li.msg", { hasText: "the demo films" }).first();
    const share = (name: string, message = films) => message.getByRole("button", { name: `Share ${name} with another app` });
    const words = (what: string, message = films) => message.getByRole("button", { name: what });
    for (const late of ["answer", "failure"]) {
      const { promise: released, resolve: release } = Promise.withResolvers<void>();
      const { promise: over, resolve: done } = Promise.withResolvers<void>();
      await page.route(new RegExp(`/api/files/${ids[0]}`), async (route) => {
        await released;
        if (late === "answer") await route.continue();
        else await route.fulfill({ status: 500 });
        done();
      });
      const before = (await shares(page)).length;
      await share("demo 1.mp4").tap();
      await words("Getting the file…").waitFor({ timeout: 10_000 });
      await share("demo 2.mp4").tap();
      await words("Ready — tap Share again").waitFor({ timeout: 10_000 });
      // The first one's button is as it was, not left at Getting the file….
      await share("demo 1.mp4").waitFor({ timeout: 10_000 });
      release();
      await over;
      await page.waitForTimeout(400);
      expect((await shares(page)).slice(before).map((c) => c.files.map((f) => f.name))).toEqual([["demo 2.mp4"]]);
      expect(alerts).toEqual([]);
      await words("Ready — tap Share again").tap();
      await share("demo 2.mp4").waitFor({ timeout: 10_000 });
      expect((await shares(page)).at(-1)).toMatchObject({ onTap: true, files: [{ name: "demo 2.mp4" }] });
      await page.unrouteAll({ behavior: "wait" });
    }
    await post(hub, "/api/messages", "maya", { from: "maya", to: "#general", text: "the same film once more", fileIds: [ids[0]] });
    const again = page.locator("li.msg", { hasText: "the same film once more" }).first();
    let fetched = 0;
    page.on("request", (request) => void (request.url().includes(`/api/files/${ids[0]}`) && request.resourceType() === "fetch" && fetched++));
    await share("demo 1.mp4", again).tap();
    await words("Ready — tap Share again", again).waitFor({ timeout: 10_000 });
    await words("Ready — tap Share again").tap();
    await share("demo 1.mp4", again).waitFor({ timeout: 10_000 });
    await share("demo 1.mp4").waitFor({ timeout: 10_000 });
    expect((await shares(page)).at(-1)).toMatchObject({ onTap: true, files: [{ name: "demo 1.mp4" }] });
    expect(fetched).toBe(1);
  } finally {
    await page.context().close();
  }
}, 60_000);

browserTest("on a phone, Share all files fetches every file on the first tap and shares them all at once on the second", async () => {
  const page = await open("sheet", true);
  try {
    const single = await openMore(page, "one film only", true);
    expect(await single.getByRole("button", { name: /Share all files/ }).count()).toBe(0);

    const message = await openMore(page, "the demo films", true);
    const shareAll = message.getByRole("button", { name: "Share all files (3)" });
    expect(await shownText(shareAll)).toBe("Share all files (3)");
    // The files take a while: the button says so, in words.
    const { promise: answered, resolve: answer } = Promise.withResolvers<void>();
    await page.route(/\/api\/files\//, async (route) => {
      await answered;
      await route.continue();
    });
    await shareAll.tap();
    const loading = message.getByRole("button", { name: "Getting the files…" });
    await loading.waitFor({ state: "visible", timeout: 10_000 });
    expect(await shownText(loading)).toBe("Getting the files…");
    answer();
    // The fetch outlasted the tap, so the sheet refused; ⋯ stays open with the button saying so.
    const ready = message.getByRole("button", { name: "Ready — tap Share again" });
    await ready.waitFor({ state: "visible", timeout: 10_000 });
    expect(await shownText(ready)).toBe("Ready — tap Share again");
    expect((await shares(page)).map((c) => c.onTap)).toEqual([false]);

    // A message arriving redraws the list: the files fetched and ⋯ open stay.
    await post(hub, "/api/messages", "maya", { from: "maya", to: "#general", text: "meanwhile" });
    await page.getByText("meanwhile").waitFor({ timeout: 10_000 });
    await ready.waitFor({ state: "visible", timeout: 10_000 });
    expect(await shownText(ready)).toBe("Ready — tap Share again");

    await ready.tap();
    await message.getByRole("button", { name: "Share all files (3)" }).waitFor({ state: "attached", timeout: 10_000 });
    const calls = await shares(page);
    expect(calls).toHaveLength(2);
    expect(calls[1]).toEqual({ onTap: true, files: FILES });
    expect(await downloads(page)).toEqual([]);
  } finally {
    await page.context().close();
  }
}, 30_000);

browserTest("Share all files on a second message lets go of the first's files: the first offers Share all files again and fetches anew", async () => {
  const page = await open("sheet", true);
  try {
    const first = await openMore(page, "the demo films", true);
    await first.getByRole("button", { name: "Share all files (3)" }).tap();
    await first.getByRole("button", { name: "Ready — tap Share again" }).waitFor({ state: "visible", timeout: 10_000 });

    const second = await openMore(page, "the second batch", true);
    await second.getByRole("button", { name: "Share all files (2)" }).tap();
    const secondReady = second.getByRole("button", { name: "Ready — tap Share again" });
    await secondReady.waitFor({ state: "visible", timeout: 10_000 });
    expect(await shownText(secondReady)).toBe("Ready — tap Share again");

    // The first message's files were let go: its button no longer says Ready, and a tap fetches them again.
    await openMore(page, "the demo films", true);
    const again = first.locator(".msg-share-all-btn");
    await again.waitFor({ state: "visible", timeout: 10_000 });
    expect(await shownText(again)).toBe("Share all files (3)");
    await again.tap();
    await first.getByRole("button", { name: "Ready — tap Share again" }).waitFor({ state: "visible", timeout: 10_000 });
    await first.getByRole("button", { name: "Ready — tap Share again" }).tap();
    await first.getByRole("button", { name: "Share all files (3)" }).waitFor({ state: "visible", timeout: 10_000 });
    const calls = await shares(page);
    expect(calls.map((c) => [c.onTap, c.files.map((f) => f.name)])).toEqual([
      [false, FILES.map((f) => f.name)],
      [false, ["clip a.mp4", "clip b.mp4"]],
      [false, FILES.map((f) => f.name)],
      [true, FILES.map((f) => f.name)],
    ]);
  } finally {
    await page.context().close();
  }
}, 30_000);

browserTest("where the browser cannot share files, Share all files downloads each file of the message", async () => {
  const page = await open("none", false);
  try {
    const message = await openMore(page, "the demo films", false);
    const shareAll = message.getByRole("button", { name: "Share all files (3)" });
    expect(await shownText(shareAll)).toBe("Share all files (3)");
    await shareAll.click();
    await page.waitForFunction(() => (window as unknown as { downloads: unknown[] }).downloads.length >= 3, undefined, { timeout: 10_000 });
    const got = await downloads(page);
    expect(got.map((d) => d.name)).toEqual(FILES.map((f) => f.name));
    expect(got.map((d) => d.href.split("?")[0])).toEqual(ids.map((id) => `/api/files/${encodeURIComponent(id)}`));
    expect(await shares(page)).toEqual([]);
  } finally {
    await page.context().close();
  }
}, 30_000);

browserTest("when the browser refuses the files even right on a tap, Share all files downloads each instead", async () => {
  const page = await open("refuses", true);
  try {
    const message = await openMore(page, "the demo films", true);
    await message.getByRole("button", { name: "Share all files (3)" }).tap();
    const ready = message.getByRole("button", { name: "Ready — tap Share again" });
    await ready.waitFor({ state: "visible", timeout: 10_000 });
    expect(await downloads(page)).toEqual([]);
    await ready.tap();
    await page.waitForFunction(() => (window as unknown as { downloads: unknown[] }).downloads.length >= 3, undefined, { timeout: 10_000 });
    expect((await downloads(page)).map((d) => d.name)).toEqual(FILES.map((f) => f.name));
    expect((await shares(page)).map((c) => c.onTap)).toEqual([false, true]);
  } finally {
    await page.context().close();
  }
}, 30_000);
