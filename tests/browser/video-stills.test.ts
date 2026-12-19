// Every video shows a still of itself, not a bare ▷ (Can #34459): a video attachment in a message, a published video in
// the Files tab, and a message's link to a video file. The still is a frame that is not blank: the fixture is black for
// its first 1.5 s of 4 (made with `ffmpeg -f lavfi -i color=c=black:s=160x90:r=10:d=1.5 -f lavfi -i
// testsrc2=s=160x90:r=10:d=2.5 -filter_complex concat=n=2:v=1 -c:v libvpx -b:v 150k -g 5 -an`; WebM, which the test
// browser plays), so its first frames are passed over. What a still costs of a large video is bounded, and every video
// a message links to gets one (Codex #34585). A malformed link beside it, or a Hub that has forgotten the link, does
// not cost the still (Codex #34691).
import { afterAll, beforeAll, expect } from "bun:test";
import path from "node:path";
import type { Locator } from "playwright-core";
import type { PostMessageResponse } from "@agent-bus/protocol";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { post, startHub, type TestHub } from "../support/hub";

const VIDEO = path.resolve(import.meta.dir, "../fixtures/black-then-colour.webm");
/** The most one relay of a linked video carries (VIDEO_PART in link-preview.ts). */
const PART = 4 * 1024 * 1024;
/** The most one answer of the Hub to an attached video's still reader carries (STILL_PART in files.ts). */
const STILL_PART = 1024 * 1024;
/** A long talk: the fixture made 64 MiB longer, by an EBML Void element (which players skip) at its end. */
const LONG_PAD = 64 * 1024 * 1024;
const LONG = "/clips/long%20talk.webm";
let longTalk: Uint8Array<ArrayBuffer>;
let longId = "";
let site: ReturnType<typeof Bun.serve>;
let hub: TestHub;
let room = "";
let talks = "";
let clips = "";
let broken = "";
let later = "";
/** Who asked the linked site for what (the reader's browser never should), and how many bytes it sent. */
const siteRequests: Array<{ path: string; agent: string; range: string | null; bytes: number; open: boolean }> = [];

/** The fixture with a Void element of LONG_PAD bytes at the end of its Segment (whose 8-byte size is at 0x28). */
async function longVideo(): Promise<Uint8Array<ArrayBuffer>> {
  const fixture = new Uint8Array(await Bun.file(VIDEO).arrayBuffer());
  const out = new Uint8Array(fixture.length + LONG_PAD);
  out.set(fixture);
  const view = new DataView(out.buffer);
  const eightBytes = 0x01n << 56n;
  view.setBigUint64(0x28, ((view.getBigUint64(0x28) & (eightBytes - 1n)) + BigInt(LONG_PAD)) | eightBytes);
  out[fixture.length] = 0xec;
  view.setBigUint64(fixture.length + 1, BigInt(LONG_PAD - 9) | eightBytes);
  return out;
}

beforeAll(async () => {
  longTalk = await longVideo();
  const page = `<html><head><meta property="og:title" content="Clip notes"></head></html>`;
  site = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      const path = new URL(req.url).pathname;
      const asked = { path, agent: req.headers.get("user-agent") ?? "", range: req.headers.get("range"), bytes: 0, open: true };
      siteRequests.push(asked);
      if (path === "/notes") return new Response(page, { headers: { "Content-Type": "text/html" } });
      if (path === LONG) {
        // Served a range at a time, counting what goes out as it is read.
        const range = /^bytes=(\d+)-(\d*)$/.exec(asked.range ?? "");
        const start = range ? Number(range[1]) : 0;
        const end = Math.min(range?.[2] ? Number(range[2]) : Infinity, longTalk.length - 1);
        let at = start;
        const body = new ReadableStream<Uint8Array>(
          {
            pull(out) {
              if (at > end) {
                asked.open = false;
                return out.close();
              }
              const piece = longTalk.slice(at, Math.min(at + 65536, end + 1));
              at += piece.length;
              asked.bytes += piece.length;
              out.enqueue(piece);
            },
            cancel() {
              asked.open = false;
            },
          },
          { highWaterMark: 0 }
        );
        const headers = { "Content-Type": "video/webm", "Accept-Ranges": "bytes", ...(range ? { "Content-Range": `bytes ${start}-${end}/${longTalk.length}` } : {}) };
        return new Response(body, { status: range ? 206 : 200, headers });
      }
      asked.open = false;
      if (/^\/clips\/(launch%20demo|first%20clip|second%20clip|third%20clip|fourth%20clip)\.webm$/.test(path)) return new Response(Bun.file(VIDEO), { headers: { "Content-Type": "video/webm" } });
      return new Response("Not found", { status: 404 });
    },
  });
  hub = startHub({ humans: ["carol"], linkPreviewHosts: [`127.0.0.1:${site.port}`] });
  const upload = async (name: string, body: Blob | Uint8Array<ArrayBuffer>) => {
    const res = await fetch(`${hub.url}/api/files?from=carol&name=${encodeURIComponent(name)}`, {
      method: "POST",
      headers: { ...hub.as("carol"), "Content-Type": "video/webm" },
      body,
    });
    if (!res.ok) throw new Error(`upload: HTTP ${res.status}`);
    return ((await res.json()) as { file: { id: string } }).file.id;
  };
  const fileId = await upload("demo.webm", Bun.file(VIDEO));
  room = (await post<PostMessageResponse>(hub, "/api/messages", "carol", { from: "carol", to: "#demos", text: "The demo", fileIds: [fileId] })).conversation.id;
  await post(hub, `/api/conversations/${room}/published`, "carol", { from: "carol", fileId, name: "Launch demo" });
  const base = `http://127.0.0.1:${site.port}`;
  await post(hub, "/api/messages", "carol", { from: "carol", conversationId: room, text: `Also online: ${base}/clips/launch%20demo.webm` });
  longId = await upload("long talk.webm", longTalk);
  talks = (await post<PostMessageResponse>(hub, "/api/messages", "carol", { from: "carol", to: "#talks", text: "The long talk", fileIds: [longId] })).conversation.id;
  await post(hub, "/api/messages", "carol", { from: "carol", conversationId: talks, text: `And online: ${base}${LONG}` });
  const text = `Today's clips: notes at ${base}/notes, then ${base}/clips/first%20clip.webm and ${base}/clips/second%20clip.webm (the first again: ${base}/clips/first%20clip.webm)`;
  clips = (await post<PostMessageResponse>(hub, "/api/messages", "carol", { from: "carol", to: "#clips", text })).conversation.id;
  // A port past 65535: linked as written, but no address a browser can read.
  const brokenText = `Two links: http://127.0.0.1:99999/broken.mp4 and ${base}/clips/third%20clip.webm`;
  broken = (await post<PostMessageResponse>(hub, "/api/messages", "carol", { from: "carol", to: "#broken", text: brokenText })).conversation.id;
  later = (await post<PostMessageResponse>(hub, "/api/messages", "carol", { from: "carol", to: "#later", text: `Seen later: ${base}/clips/fourth%20clip.webm` })).conversation.id;
}, 30_000);
afterAll(async () => {
  site.stop(true);
  await closeBrowser();
  await hub.stop();
});

/** The still's brightness (0–255) and its spread: a blank frame has next to no spread. */
async function stillLight(img: Locator): Promise<{ mean: number; spread: number }> {
  await img.waitFor({ timeout: 20_000 });
  return img.evaluate(async (el) => {
    const still = el as HTMLImageElement;
    await still.decode();
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 16;
    const pen = canvas.getContext("2d")!;
    pen.drawImage(still, 0, 0, 16, 16);
    const data = pen.getImageData(0, 0, 16, 16).data;
    const lights: number[] = [];
    for (let i = 0; i < data.length; i += 4) lights.push(0.299 * data[i]! + 0.587 * data[i + 1]! + 0.114 * data[i + 2]!);
    const mean = lights.reduce((a, b) => a + b, 0) / lights.length;
    return { mean, spread: Math.sqrt(lights.reduce((a, b) => a + (b - mean) ** 2, 0) / lights.length) };
  });
}

browserTest("a video attachment shows a still of a frame that is not blank, and plays only when ▷ is pressed", async () => {
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${room}`, width: 1280 });
  try {
    const play = page.locator(".msg").filter({ hasText: "The demo" }).getByRole("button", { name: "Play video: demo.webm" });
    const light = await stillLight(play.locator("img.video-still"));
    expect(light.mean).toBeGreaterThan(30);
    expect(light.spread).toBeGreaterThan(20);
    // The still is not the player: that gets the video only on ▷, and then plays it.
    const player = page.locator(".msg").filter({ hasText: "The demo" }).locator("video.msg-video-player");
    expect(await player.getAttribute("src")).toBeNull();
    await play.click();
    await page.waitForFunction((el) => !!(el as HTMLVideoElement).src && !(el as HTMLVideoElement).hidden, await player.elementHandle(), { timeout: 10_000 });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 40_000);

browserTest("a published video in the Files tab shows a still of a frame that is not blank", async () => {
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${room}`, width: 1400 });
  try {
    await page.getByRole("button", { name: "Files", exact: true }).click({ timeout: 10_000 });
    await page.getByRole("button", { name: "Published", exact: true }).click({ timeout: 10_000 });
    const play = page.locator(".pub-version").getByRole("button", { name: "Play video: demo.webm" });
    const light = await stillLight(play.locator("img.video-still"));
    expect(light.mean).toBeGreaterThan(30);
    expect(light.spread).toBeGreaterThan(20);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 40_000);

browserTest("a message's link to a video gets a card with a still of it, through the Hub, never from the reader's browser", async () => {
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${room}`, width: 1280 });
  try {
    const card = page.getByRole("link", { name: "Link preview: launch demo.webm" });
    await card.waitFor({ timeout: 10_000 });
    const light = await stillLight(card.locator(".link-preview-still img"));
    expect(light.mean).toBeGreaterThan(30);
    expect(light.spread).toBeGreaterThan(20);
    expect(await card.locator(".link-preview-site").innerText()).toBe("127.0.0.1");
    // Only the Hub asked the site (as it asks for any preview), and for the video in parts.
    const asked = siteRequests.filter((r) => r.path === "/clips/launch%20demo.webm");
    expect(asked.length).toBeGreaterThan(1);
    expect(asked.every((r) => r.agent.startsWith("WhatsApp/"))).toBe(true);
    expect(asked.slice(1).every((r) => r.range?.startsWith("bytes="))).toBe(true);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 40_000);

browserTest("a large video costs a few MB before ▷, not the whole file, as an attachment and as a link", async () => {
  // Opened on another room, so devtools listens before the talks room (and its still reader) is shown (Codex #34854).
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${room}`, width: 1280 });
  // What the Hub answers the browser of the attachment (Can #26475): the parts it sends, from their Content-Range, so
  // the bound is the Hub's own, not a race with how soon the browser stops reading.
  const cdp = await context.newCDPSession(page);
  await cdp.send("Network.enable");
  const answers: Array<{ status: number; bytes: number }> = [];
  cdp.on("Network.responseReceived", (e) => {
    if (!e.response.url.includes(`/api/files/${longId}`)) return;
    const range = Object.entries(e.response.headers).find(([name]) => name.toLowerCase() === "content-range")?.[1];
    const part = /^bytes (\d+)-(\d+)\/\d+$/.exec(range ?? "");
    answers.push({ status: e.response.status, bytes: part ? Number(part[2]) - Number(part[1]) + 1 : Infinity });
  });
  await page.evaluate((hash) => (location.hash = hash), `#/c/${talks}`);
  try {
    const play = page.getByRole("button", { name: "Play video: long talk.webm" });
    await play.locator("img.video-still").waitFor({ timeout: 20_000 });
    await page.getByRole("link", { name: "Link preview: long talk.webm" }).locator(".link-preview-still img").waitFor({ timeout: 20_000 });
    // Both stills made: nothing of either video is read on, here or at the site.
    const parts = siteRequests.filter((r) => r.path === LONG && r.range);
    for (let i = 0; i < 100 && parts.some((r) => r.open); i++) await page.waitForTimeout(50);
    expect(parts.some((r) => r.open)).toBe(false);
    // The attachment: a part of at most STILL_PART at a time, a few MB in all of its 64.
    expect(answers.length).toBeGreaterThan(0);
    expect(answers.filter((a) => a.status !== 206 || a.bytes > STILL_PART)).toEqual([]);
    expect(answers.reduce((n, a) => n + a.bytes, 0)).toBeLessThan(2 * PART);
    // The link: only bounded ranges asked of the site, a few MB in all of its 64.
    expect(parts.length).toBeGreaterThan(0);
    expect(parts.filter((r) => !/^bytes=\d+-\d+$/.test(r.range!))).toEqual([]);
    expect(parts.reduce((n, r) => n + r.bytes, 0)).toBeLessThan(3 * PART);
    // ▷: now the player gets the video.
    const player = page.locator(".msg").filter({ hasText: "The long talk" }).locator("video.msg-video-player");
    expect(await player.getAttribute("src")).toBeNull();
    await play.click();
    await page.waitForFunction((el) => !!(el as HTMLVideoElement).src && (el as HTMLVideoElement).readyState >= 1, await player.elementHandle(), { timeout: 10_000 });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("a message with a page link and two video links shows the page's card and a still card for each video, once each", async () => {
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${clips}`, width: 1280 });
  try {
    const message = page.locator(".msg").filter({ hasText: "Today's clips" });
    await message.getByRole("link", { name: "Link preview: Clip notes" }).waitFor({ timeout: 10_000 });
    for (const name of ["first clip.webm", "second clip.webm"]) {
      const light = await stillLight(message.getByRole("link", { name: `Link preview: ${name}` }).locator(".link-preview-still img"));
      expect([name, light.spread > 20]).toEqual([name, true]);
    }
    expect(await message.locator(".link-preview").count()).toBe(3);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 40_000);

browserTest("a message with a malformed link beside a video link still shows, with the video's still card", async () => {
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${broken}`, width: 1280 });
  try {
    const message = page.locator(".msg").filter({ hasText: "Two links:" });
    const light = await stillLight(message.getByRole("link", { name: "Link preview: third clip.webm" }).locator(".link-preview-still img"));
    expect(light.spread).toBeGreaterThan(20);
    // The malformed link gets no card of its own.
    expect(await message.locator(".link-preview").count()).toBe(1);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 40_000);

browserTest("a linked video the Hub has forgotten (a restart, its cache full) is asked of it again once, and gets its still", async () => {
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${room}`, width: 1280 });
  try {
    await page.locator(".msg").first().waitFor({ timeout: 10_000 });
    // The page learns the link is a video from an answer the Hub did not keep, as after a restart; asked again, the Hub
    // answers itself.
    const fourth = `http://127.0.0.1:${site.port}/clips/fourth%20clip.webm`;
    let asked = 0;
    await page.route((url) => url.pathname === "/api/link-preview" && url.searchParams.get("url") === fourth, async (route) => {
      if (asked++ > 0) return route.continue();
      await route.fulfill({ json: { preview: { url: fourth, title: "fourth clip.webm", site: "127.0.0.1", video: true } } });
    });
    await page.evaluate((hash) => (location.hash = hash), `#/c/${later}`);
    const light = await stillLight(page.getByRole("link", { name: "Link preview: fourth clip.webm" }).locator(".link-preview-still img"));
    expect(light.spread).toBeGreaterThan(20);
    expect(asked).toBe(2);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 40_000);
