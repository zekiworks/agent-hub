// "Show this to zeki" (Ümit #42990): one picture of my camera goes into the call's thread for the agent listening, the very
// one I saw before I pressed Send, with my backdrop in it (Codex #42997); of my screen while I share it, also beside my
// camera (Ümit #43556).
import { afterAll, beforeAll, expect } from "bun:test";
import path from "node:path";
import type { CallState, Message, PostMessageResponse } from "@agent-bus/protocol";
import { chromium, type Browser, type BrowserContext } from "playwright-core";
import { browserTest, chromePath } from "../support/browser";
import { connectAgent, post, startHub, type TestHub } from "../support/hub";

const photo = `data:image/jpeg;base64,${Buffer.from(await Bun.file(path.join(import.meta.dir, "../fixtures/person.jpg")).arrayBuffer()).toString("base64")}`;
const stt = Bun.serve({ port: 0, fetch: () => Response.json({ text: "", language: "en", duration: 1 }) });
let hub: TestHub;
let chrome: Browser;
beforeAll(async () => {
  if (!chromePath) return;
  hub = startHub({ humans: ["umit"], sttUrl: `http://127.0.0.1:${stt.port}` });
  chrome = await chromium.launch({ executablePath: chromePath, args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", "--autoplay-policy=no-user-gesture-required"] });
});
afterAll(async () => {
  await chrome?.close();
  await hub?.stop();
  stt.stop(true);
});

browserTest("a picture of my camera is sent to the agent listening as I saw it, backdrop and all; cancelled, nothing leaves the page", async () => {
  const { id, connection } = await connectAgent(hub, "zeki");
  const other = await connectAgent(hub, "scribe");
  const room = (await post<PostMessageResponse>(hub, "/api/messages", "umit", { from: "umit", to: "#studio", text: "the studio" })).message.conversationId;
  await post(hub, `/api/conversations/${room}/members`, "umit", { from: "umit", ids: [id, other.id] });
  const context = await chrome.newContext({ viewport: { width: 390, height: 780 }, isMobile: true, hasTouch: true, permissions: ["microphone", "camera"] });
  await context.addInitScript(([session, photo]) => {
    if (window !== window.top) return;
    localStorage.setItem("agent-bus.session", session!);
    localStorage.setItem("agent-bus.profile", "umit");
    const ask = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = async (c) => {
      if (!c?.video) return ask(c);
      const image = new Image();
      image.src = photo!;
      await image.decode();
      const canvas = Object.assign(document.createElement("canvas"), { width: 320, height: 240 });
      setInterval(() => canvas.getContext("2d")!.drawImage(image, 0, 0), 50);
      return canvas.captureStream(15);
    };
  }, [hub.session("umit")!, photo]);
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  let call = "";
  page.on("websocket", (socket) => socket.on("framereceived", ({ payload }) => {
    const frame = typeof payload === "string" && payload.startsWith("{") ? (JSON.parse(payload) as { type?: string; state?: CallState }) : {};
    if (frame.type === "call" && frame.state?.call) call = frame.state.call.id;
  }));
  const uploads: Buffer[] = [];
  let desk: BrowserContext | undefined;
  page.on("request", (r) => void (r.method() === "POST" && r.url().includes("/api/files") && uploads.push(r.postDataBuffer() ?? Buffer.alloc(0))));
  const button = (name: string) => page.getByRole("button", { name, exact: true }).filter({ visible: true }).first();
  try {
    await page.goto(`${hub.url}/#/c/${room}`);
    await button("Call people in this room").tap({ timeout: 10_000 });
    const calling = page.getByRole("dialog", { name: "Call in #studio" });
    await calling.getByRole("checkbox", { name: "zeki", exact: true }).tap({ timeout: 5000 });
    await calling.getByRole("button", { name: "Call", exact: true }).tap();
    await button("Camera on").tap({ timeout: 10_000 });
    await button("Background").tap({ timeout: 10_000 });
    await page.getByRole("menuitemradio", { name: /Blur/ }).tap();
    await page.locator(".call-mine video ~ canvas:not([hidden])").waitFor({ timeout: 10_000 });

    const show = page.getByRole("dialog").filter({ hasText: "Show this to zeki" });
    const open = async () => {
      for (const by = Date.now() + 10_000; ; await Bun.sleep(100)) {
        await button("Show this to zeki").tap({ timeout: 5000 });
        await show.waitFor({ timeout: 5000 });
        if ((await show.locator("img").count()) === 1) return;
        await show.getByRole("button", { name: "Cancel" }).tap(); // no picture with the blur in it yet
        if (Date.now() > by) throw new Error("no picture came");
      }
    };
    await open();
    await show.getByRole("button", { name: "Cancel" }).tap();
    await show.waitFor({ state: "detached", timeout: 5000 });
    await Bun.sleep(300);
    expect(uploads).toHaveLength(0);

    // The bare room, taken with no backdrop, is not shown once one is chosen while the picture is made (Codex #43022).
    const choose = async (name: RegExp) => {
      await button("Background").tap({ timeout: 5000 });
      await page.getByRole("menuitemradio", { name }).tap();
    };
    await choose(/None/);
    await page.locator(".call-mine video ~ canvas[hidden]").waitFor({ state: "attached", timeout: 5000 });
    await page.evaluate(() => {
      const w = window as unknown as { made?: () => void };
      const real = HTMLCanvasElement.prototype.toBlob;
      HTMLCanvasElement.prototype.toBlob = function (done, type, quality) {
        // The still's, not the pictures for the others (smaller quality).
        if (quality !== 0.9) return real.call(this, done, type, quality);
        HTMLCanvasElement.prototype.toBlob = real;
        real.call(this, (blob) => (w.made = () => done(blob)), type, quality);
      };
    });
    await button("Show this to zeki").tap();
    await page.waitForFunction(() => (window as unknown as { made?: () => void }).made, undefined, { timeout: 5000 });
    await choose(/Blur/);
    await page.evaluate(() => (window as unknown as { made: () => void }).made());
    await show.getByText("There is no picture yet").waitFor({ timeout: 5000 });
    expect(await show.locator("img").count()).toBe(0);
    await show.getByRole("button", { name: "Cancel" }).tap();
    await show.waitFor({ state: "detached", timeout: 5000 });

    // Another agent listens in his place, before Send or while the picture is on its way: nothing is posted, also once he is back
    // (Codex #43019).
    const listen = (agents: string[]) => post(hub, "/api/calls/listen", "umit", { call, agents });
    const send = show.getByRole("button", { name: "Send to the call thread" });
    const posted = async () => ((await (await fetch(`${hub.url}/api/conversations/${room}/messages`, { headers: hub.as("umit") })).json()) as { messages: Message[] }).messages.filter((m) => m.files.length > 0).length;
    await open();
    await listen([other.id]);
    await show.getByText("zeki no longer listens, so this picture is not sent.").waitFor({ timeout: 5000 });
    await listen([id]);
    await Bun.sleep(300);
    expect([await send.isDisabled(), uploads.length]).toEqual([true, 0]);
    await show.getByRole("button", { name: "Cancel" }).tap();
    await show.waitFor({ state: "detached", timeout: 5000 });
    await page.route("**/api/files?*", async (route) => {
      await Bun.sleep(1000);
      await route.continue();
    });
    await open();
    await send.tap();
    await listen([other.id]);
    await listen([id]);
    await Bun.sleep(1800);
    expect([uploads.length, await posted()]).toEqual([1, 0]);
    await show.getByRole("button", { name: "Cancel" }).tap();
    await show.waitFor({ state: "detached", timeout: 5000 });
    await page.unroute("**/api/files?*");
    uploads.length = 0;

    await open();
    const seen = await show.locator("img").evaluate(async (img: HTMLImageElement) => {
      const canvas = Object.assign(document.createElement("canvas"), { width: img.naturalWidth, height: img.naturalHeight });
      const pen = canvas.getContext("2d")!;
      pen.drawImage(img, 0, 0);
      const colour = (x: number, y: number) => [...pen.getImageData(x, y, 1, 1).data.slice(0, 3)];
      const bytes = [...new Uint8Array(await (await fetch(img.src)).arrayBuffer())];
      return { bytes, wall: colour(63, 130), size: [canvas.width, canvas.height] };
    });
    expect(seen.size).toEqual([320, 240]);
    // The place beside her shoulder where the bare room differs most from the blurred one.
    const bare = await page.evaluate(async (photo) => {
      const image = new Image();
      image.src = photo;
      await image.decode();
      const pen = Object.assign(document.createElement("canvas"), { width: 320, height: 240 }).getContext("2d")!;
      pen.drawImage(image, 0, 0);
      return [...pen.getImageData(63, 130, 1, 1).data.slice(0, 3)];
    }, photo);
    expect(Math.max(...bare.map((v, i) => Math.abs(v - seen.wall[i]!)))).toBeGreaterThan(40);
    if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/show-picture.png` });

    await show.getByLabel("Your question about it").fill("What is on the wall?");
    await show.getByRole("button", { name: "Send to the call thread" }).tap();
    await show.waitFor({ state: "detached", timeout: 5000 });
    expect(uploads).toHaveLength(1);
    const { messages } = (await (await fetch(`${hub.url}/api/conversations/${room}/messages`, { headers: hub.as("umit") })).json()) as { messages: Message[] };
    const sent = messages.find((m) => m.text === "@zeki What is on the wall?")!;
    expect([sent.from, sent.files.length, sent.wake]).toEqual(["umit", 1, [id]]);
    expect(messages.find((m) => m.seq === sent.threadId)?.text).toContain("umit started a call");
    const kept = new Uint8Array(await (await fetch(`${hub.url}/api/files/${sent.files[0]!.id}`, { headers: hub.as("umit") })).arrayBuffer());
    expect(Buffer.from(kept).equals(Buffer.from(seen.bytes))).toBe(true);

    // The call ends (its last agent gone, nobody else is in it) with the window open.
    await open();
    await listen([]);
    await show.getByText("so this picture is not sent").waitFor({ timeout: 5000 });
    expect([await send.isDisabled(), await posted()]).toEqual([true, 1]);
    // With my screen shared beside the camera it is the screen; stopped while the picture is made, there is none; after it, the
    // camera again. In another call, on a computer: a phone shares no screen.
    desk = await chrome.newContext({ viewport: { width: 1280, height: 900 }, permissions: ["microphone", "camera"] });
    await desk.addInitScript(([session]) => {
      if (window !== window.top) return;
      localStorage.setItem("agent-bus.session", session!);
      localStorage.setItem("agent-bus.profile", "umit");
      navigator.mediaDevices.getDisplayMedia = async () => {
        const canvas = Object.assign(document.createElement("canvas"), { width: 1200, height: 700 });
        const pen = canvas.getContext("2d")!;
        setInterval(() => ((pen.fillStyle = "#c00"), pen.fillRect(0, 0, 1200, 700)), 50);
        return canvas.captureStream(15);
      };
    }, [hub.session("umit")!]);
    const own = await desk.newPage();
    own.on("pageerror", (e) => errors.push(e.message));
    await own.goto(`${hub.url}/#/c/${room}`);
    const press = (name: string) => own.getByRole("button", { name, exact: true }).filter({ visible: true }).first().click({ timeout: 10_000 });
    const window_ = own.getByRole("dialog").filter({ hasText: "Show this to zeki" });
    const shows = async (alt: string) => {
      for (const by = Date.now() + 10_000; ; await Bun.sleep(100)) {
        await press("Show this to zeki");
        await window_.waitFor({ timeout: 5000 });
        const seen = await window_.locator("img").evaluateAll((all) => all.map((img) => img.getAttribute("alt")));
        await window_.getByRole("button", { name: "Cancel" }).click();
        await window_.waitFor({ state: "detached", timeout: 5000 });
        if (seen.length === 1) return expect(seen).toEqual([alt]);
        if (Date.now() > by) throw new Error("no picture came");
      }
    };
    await press("Call people in this room");
    const asks = own.getByRole("dialog", { name: "Call in #studio" });
    await asks.getByRole("checkbox", { name: "zeki", exact: true }).check({ timeout: 5000 });
    await asks.getByRole("button", { name: "Call", exact: true }).click();
    await press("Camera on");
    await shows("Your camera's picture, as it is sent");
    await press("Share your screen");
    await own.locator('#call-feed button[aria-label="Stop sharing your screen"]').waitFor({ timeout: 5000 });
    await shows("Your screen, as it is sent");
    await own.getByText("zeki can't see this, only hear you").waitFor({ timeout: 5000 });
    await own.evaluate(() => {
      const w = window as unknown as { made?: () => void };
      const real = HTMLCanvasElement.prototype.toBlob;
      HTMLCanvasElement.prototype.toBlob = function (done, type, quality) {
        if (quality !== 0.9) return real.call(this, done, type, quality);
        HTMLCanvasElement.prototype.toBlob = real;
        real.call(this, (blob) => (w.made = () => done(blob)), type, quality);
      };
    });
    await press("Show this to zeki");
    await own.waitForFunction(() => (window as unknown as { made?: () => void }).made, undefined, { timeout: 5000 });
    await press("Stop sharing your screen");
    await own.evaluate(() => (window as unknown as { made: () => void }).made());
    await window_.getByText("There is no picture yet").waitFor({ timeout: 5000 });
    await window_.getByRole("button", { name: "Cancel" }).click();
    await shows("Your camera's picture, as it is sent");
    expect(errors).toEqual([]);
  } finally {
    await desk?.close();
    await context.close();
    connection.close();
    other.connection.close();
  }
}, 90_000);
