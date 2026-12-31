// A voice call as two people have it (Can #40083): 📞 on a person's row, Join on the other's page, each hearing the other
// through the page's own microphone and speaker code, and ⏻ beside PEOPLE. Chrome's test microphone beeps.
import { afterAll, beforeAll, expect } from "bun:test";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core";
import { browserTest, chromePath } from "../support/browser";
import { connectAgent, post, startHub, type TestHub } from "../support/hub";
import { toneWav } from "../support/tone";

let hub: TestHub;
let chrome: Browser;
let sttWaits: Promise<void> | undefined;
let sttAsked = 0;
const stt = Bun.serve({
  port: 0,
  async fetch() {
    sttAsked++;
    await sttWaits;
    return Response.json({ text: "we ship on friday", language: "en", duration: 1 });
  },
});
// An agent's answer read aloud: two seconds of a tone.
const tts = Bun.serve({ port: 0, fetch: () => new Response(toneWav(2)) });
beforeAll(async () => {
  // A test's pages go without a word: their call is over soon after, not in the next test.
  hub = startHub({ humans: ["can", "umit", "zarife"], calls: { lostMs: 1000 }, sttUrl: `http://127.0.0.1:${stt.port}`, ttsUrl: `http://127.0.0.1:${tts.port}` });
  if (chromePath) {
    chrome = await chromium.launch({
      executablePath: chromePath,
      args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", "--autoplay-policy=no-user-gesture-required"],
    });
  }
});
afterAll(async () => {
  await chrome?.close();
  await hub.stop();
  stt.stop(true);
  tts.stop(true);
});

interface Someone {
  page: Page;
  context: BrowserContext;
  errors: string[];
  /** How loud the page's speaker has been at its loudest since asked. */
  loudest(ms: number): Promise<number>;
  live(): Promise<number>;
  /** Pieces of sound the page sent into its call within `ms`: what arrives waits in a buffer, and says less (Codex #43818). */
  sent(ms: number): Promise<number>;
}

/** `person`'s page. What it plays and the microphones it holds are watched from inside the page. */
async function open(person: string, phone = false): Promise<Someone> {
  const context = await chrome.newContext({ viewport: phone ? { width: 390, height: 800 } : { width: 1280, height: 900 }, isMobile: phone, hasTouch: phone, permissions: ["microphone"] });
  await context.addInitScript(
    ([session, me]) => {
      if (window !== window.top) return;
      localStorage.setItem("agent-bus.session", session!);
      localStorage.setItem("agent-bus.profile", me!);
      const w = window as unknown as { tracks: MediaStreamTrack[]; meters: AnalyserNode[]; sent: number; sentAt: number };
      w.sent = 0;
      const send = WebSocket.prototype.send;
      WebSocket.prototype.send = function (data) {
        if (typeof data !== "string" && new URL(this.url).pathname === "/ws/call") {
          w.sent++;
          w.sentAt = Date.now();
        }
        send.call(this, data);
      };
      w.tracks = [];
      w.meters = [];
      const ask = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
      navigator.mediaDevices.getUserMedia = async (c) => {
        const stream = await ask(c);
        w.tracks.push(...stream.getTracks());
        return stream;
      };
      const connect = AudioNode.prototype.connect as (this: AudioNode, ...args: unknown[]) => AudioNode;
      AudioNode.prototype.connect = function (this: AudioNode, ...args: unknown[]) {
        if (this instanceof AudioWorkletNode && args[0] instanceof AudioDestinationNode) {
          const meter = this.context.createAnalyser();
          w.meters.push(meter);
          connect.call(this, meter);
        }
        return connect.apply(this, args);
      } as typeof AudioNode.prototype.connect;
    },
    [hub.session(person)!, person]
  );
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto(`${hub.url}/`);
  await page.locator("#people-list .call-btn").first().waitFor({ timeout: 10_000 });
  return {
    page,
    context,
    errors,
    sent: async (ms) => {
      const count = () => page.evaluate(() => (window as unknown as { sent: number }).sent);
      const before = await count();
      await Bun.sleep(ms);
      return (await count()) - before;
    },
    loudest: (ms) =>
      page.evaluate(async (ms) => {
        const meter = (window as unknown as { meters: AnalyserNode[] }).meters.at(-1);
        const data = new Float32Array(2048);
        let top = 0;
        for (const end = performance.now() + ms; performance.now() < end; await new Promise((r) => setTimeout(r, 20))) {
          meter?.getFloatTimeDomainData(data);
          for (const v of data) top = Math.max(top, Math.abs(v));
        }
        return top;
      }, ms),
    live: () => page.evaluate(() => (window as unknown as { tracks: MediaStreamTrack[] }).tracks.filter((t) => t.readyState === "live").length),
  };
}
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });

browserTest("📞 rings the other, Join starts the call, both hear each other, and ⏻ ends it with both microphones off", async () => {
  const can = await open("can");
  const umit = await open("umit", true);
  try {
    await button(can.page, "Call umit").click();
    const prompt = umit.page.getByRole("alertdialog", { name: "can is calling" });
    await prompt.waitFor({ timeout: 10_000 });
    expect(await can.page.locator("#call-line").innerText()).toContain("Calling umit…");
    expect(await can.loudest(300)).toBe(0);
    await prompt.getByRole("button", { name: "Join" }).click();
    await can.page.locator("#call-line", { hasText: "With umit" }).waitFor({ timeout: 10_000 });
    expect(await prompt.count()).toBe(0);
    // Chrome's test microphone beeps once a second.
    expect(await can.loudest(2500)).toBeGreaterThan(0.05);
    expect(await umit.loudest(2500)).toBeGreaterThan(0.05);

    // Off, my microphone reaches nobody.
    await button(can.page, "Turn your microphone off").first().click();
    await umit.page.locator(".call-with", { hasText: "can (muted)" }).locator("visible=true").first().waitFor({ timeout: 5000 });
    await umit.page.waitForTimeout(600);
    expect(await umit.loudest(1500)).toBeLessThan(0.01);
    await can.page.locator("#call-hangup").click();
    await umit.page.getByText("can left. The call ended.").waitFor({ timeout: 5000 });
    expect([await can.live(), await umit.live()]).toEqual([0, 0]);
    await can.page.locator("#call-hangup").waitFor({ state: "hidden", timeout: 5000 });
    expect([...can.errors, ...umit.errors]).toEqual([]);
  } finally {
    await can.context.close();
    await umit.context.close();
  }
}, 60_000);

browserTest("🎤 held during a call is heard only by the room before me: the call hears nothing until it is over, and hears me again after (Ümit #43674)", async () => {
  const can = await open("can");
  const umit = await open("umit", true);
  try {
    const room = (await post(hub, "/api/messages", "can", { from: "can", to: "#my-secret-room", text: "only me here" })).message.conversationId;
    await button(can.page, "Call umit").click();
    await umit.page.getByRole("alertdialog", { name: "can is calling" }).getByRole("button", { name: "Join" }).click({ timeout: 10_000 });
    await can.page.locator("#call-line", { hasText: "With umit" }).waitFor({ timeout: 10_000 });
    expect(await umit.loudest(2500)).toBeGreaterThan(0.05);
    const microphones = await can.live();
    await can.page.evaluate((room) => void (location.hash = `#/c/${room}`), room);
    const hint = async (text: string) => {
      for (const by = Date.now() + 5000; (await can.page.locator("#composer-input, #input").first().getAttribute("placeholder")) !== text; await Bun.sleep(50)) if (Date.now() > by) throw new Error(`the box does not say "${text}"`);
    };
    await hint("Hold to whisper");

    const voice = (await can.page.locator("#voice-btn").boundingBox())!;
    await can.page.mouse.move(voice.x + voice.width / 2, voice.y + voice.height / 2);
    await can.page.mouse.down();
    await can.page.getByText("Only this room hears you, not the call.").waitFor({ timeout: 10_000 });
    await umit.page.locator(".call-with", { hasText: "can (muted)" }).locator("visible=true").first().waitFor({ timeout: 5000 });
    expect(await can.sent(2500)).toBe(0);
    // No second microphone was opened: on an iPhone that would take the call's.
    expect(await can.live()).toBe(microphones);
    await can.page.mouse.up();
    const sent = async () => ((await (await fetch(`${hub.url}/api/conversations/${room}/messages`, { headers: hub.as("can") })).json()) as { messages: { files: { name: string; size: number }[] }[] }).messages.filter((m) => m.files.length > 0);
    for (const by = Date.now() + 10_000; (await sent()).length === 0; await Bun.sleep(100)) if (Date.now() > by) throw new Error("no voice message came");
    expect((await sent())[0]!.files[0]!.size).toBeGreaterThan(5000);
    const line = can.page.getByText("Only this room heard you", { exact: true });
    await line.waitFor({ timeout: 5000 });
    if (process.env.SHOTS) await can.page.screenshot({ path: `${process.env.SHOTS}/whispered.png` });
    for (const by = Date.now() + 5000; (await umit.page.locator(".call-with", { hasText: "can (muted)" }).count()) > 0; await Bun.sleep(50)) if (Date.now() > by) throw new Error("he stayed muted");
    expect(await umit.loudest(2500)).toBeGreaterThan(0.05);

    // A message played here is not heard in the call through his speaker (Ümit #43719).
    const player = can.page.locator(".msg-audio audio").last();
    await player.evaluate((audio: HTMLAudioElement) => ((audio.loop = true), audio.play()));
    await button(can.page, "The call can't hear you while this plays").locator("visible=true").first().waitFor({ timeout: 5000 });
    await umit.page.locator(".call-with", { hasText: "can (muted)" }).locator("visible=true").first().waitFor({ timeout: 5000 });
    expect(await can.sent(1500)).toBe(0);
    await player.evaluate((audio: HTMLAudioElement) => audio.pause());
    await Bun.sleep(1000);
    expect(await umit.loudest(2500)).toBeGreaterThan(0.05);

    // In the call's own conversation it is no whisper: the others read it (Ümit #43718).
    await can.page.locator("#people-list .side-item", { hasText: "umit" }).first().click();
    await hint("");
    await can.page.mouse.move(voice.x + voice.width / 2, voice.y + voice.height / 2);
    await can.page.mouse.down();
    await can.page.getByText("This goes into the room as a message.").waitFor({ timeout: 10_000 });
    // Let go sooner, or before a word was heard, it goes on recording; the browser's false microphone beeps once a second.
    await Bun.sleep(2000);
    await can.page.mouse.up();
    // The first message between them opens their conversation once it is there.
    await can.page.locator(".msg-audio audio").waitFor({ timeout: 10_000 });
    expect(await line.count()).toBe(0);
    await can.page.evaluate((room) => void (location.hash = `#/c/${room}`), room);
    await hint("Hold to whisper");
    await Bun.sleep(1000);

    // His own mute stays as he had it.
    await button(can.page, "Turn your microphone off").locator("visible=true").first().click();
    await can.page.mouse.move(voice.x + voice.width / 2, voice.y + voice.height / 2);
    await can.page.mouse.down();
    await can.page.getByText("Only this room hears you, not the call.").waitFor({ timeout: 10_000 });
    await Bun.sleep(2000);
    await can.page.mouse.up();
    await Bun.sleep(1500);
    expect(await can.sent(1500)).toBe(0);
    await button(can.page, "Your microphone is off: turn it on").locator("visible=true").first().waitFor({ timeout: 5000 });
    expect([...can.errors, ...umit.errors]).toEqual([]);
  } finally {
    await can.context.close();
    await umit.context.close();
  }
}, 90_000);

browserTest("another tab's recording and what it plays are not heard in the call either; in any box from the press on, and a recorder that fails leaves the call hearing (Codex #43786)", async () => {
  const can = await open("can");
  const umit = await open("umit", true);
  try {
    const room = (await post(hub, "/api/messages", "can", { from: "can", to: "#my-other-room", text: "only me here" })).message.conversationId;
    const hers = (await post(hub, "/api/messages", "umit", { from: "umit", to: "#her-room", text: "only she is here" })).message.conversationId;
    await button(can.page, "Call umit").click();
    await umit.page.getByRole("alertdialog", { name: "can is calling" }).getByRole("button", { name: "Join" }).click({ timeout: 10_000 });
    await can.page.locator("#call-line", { hasText: "With umit" }).waitFor({ timeout: 10_000 });
    const heard = async () => {
      for (const by = Date.now() + 5000; (await umit.loudest(1200)) < 0.05; ) if (Date.now() > by) throw new Error("the call hears him no more");
    };
    await heard();

    // Any other box: held down for a while, it is quiet before the click begins the recording, and hears again without one.
    await can.page.getByRole("button", { name: "+ Room" }).click();
    const mic = can.page.locator("dialog[open] .dictate-btn").first();
    const at = (await mic.boundingBox())!;
    await can.page.mouse.move(at.x + at.width / 2, at.y + at.height / 2);
    await can.page.mouse.down();
    await Bun.sleep(500);
    expect(await can.sent(700)).toBe(0);
    await can.page.mouse.move(at.x + at.width / 2, at.y + 200);
    await can.page.mouse.up();
    await heard();
    const microphones = await can.live();
    await can.page.evaluate(() => {
      const start = MediaRecorder.prototype.start;
      MediaRecorder.prototype.start = () => {
        MediaRecorder.prototype.start = start;
        throw new DOMException("no", "SecurityError");
      };
    });
    await mic.click();
    await Bun.sleep(800);
    expect(await can.live()).toBe(microphones);
    await heard();
    await can.page.keyboard.press("Escape");

    // The call is in the first tab; he whispers and listens in a second one.
    const tab = await can.context.newPage();
    await tab.goto(`${hub.url}/#/c/${room}`);
    await tab.getByText("only me here").first().waitFor({ timeout: 10_000 });
    const voice = (await tab.locator("#voice-btn").boundingBox())!;
    await tab.mouse.move(voice.x + voice.width / 2, voice.y + voice.height / 2);
    await tab.mouse.down();
    await Bun.sleep(500);
    expect(await can.sent(2000)).toBe(0);
    await tab.mouse.up();
    const player = tab.locator(".msg-audio audio").last();
    await player.waitFor({ timeout: 10_000 });
    await heard();
    // Though the tab is busy as it begins, it makes no sound before the call's tab is off; a third tab has no say in that
    // (Codex #43843).
    const idle = await can.context.newPage();
    await idle.goto(`${hub.url}/#/c/${room}`);
    await idle.getByText("only me here").first().waitFor({ timeout: 10_000 });
    await can.page.bringToFront();
    const sounds = await player.evaluate(async (audio: HTMLAudioElement) => {
      audio.preload = "auto";
      for (const by = Date.now() + 5000; audio.readyState < 3 && Date.now() < by; ) await new Promise((r) => setTimeout(r, 50));
      const before = audio.muted;
      const sounding = new Promise<{ at: number; from: number }>((resolve) => audio.addEventListener("volumechange", () => !audio.muted && resolve({ at: Date.now(), from: audio.currentTime })));
      // Near its end: what is left is over before the tab is free again, and is heard all the same (Codex #43861).
      const from = Math.max(0, audio.duration - 0.4);
      audio.currentTime = from;
      audio.addEventListener("play", () => {
        for (const until = Date.now() + 600; Date.now() < until; );
      }, { once: true });
      void audio.play().catch(() => undefined);
      const heard = await sounding;
      await new Promise((resolve) => audio.addEventListener("ended", resolve, { once: true }));
      return { before, ...heard, off: heard.from - from, ready: audio.readyState };
    });
    // Sought to and played in one go, as "at 0:39" does (Codex #43890).
    expect(Math.abs(sounds.off)).toBeLessThan(0.05);
    expect(await can.page.evaluate(() => (window as unknown as { sentAt: number }).sentAt)).toBeLessThanOrEqual(sounds.at);
    expect([sounds.before, sounds.ready >= 3]).toEqual([true, true]);
    await heard();
    // As its own button does: nobody waits for that play.
    await player.evaluate((audio: HTMLAudioElement) => {
      audio.loop = true;
      void audio.play().catch(() => undefined);
    });
    await player.evaluate(async (audio: HTMLAudioElement) => {
      while (audio.muted || audio.paused) await new Promise((r) => setTimeout(r, 20));
    });
    expect(await can.sent(1500)).toBe(0);
    // On her phone: a finger held on 🎤 and lifted sends, and the call hears her again.
    await umit.page.evaluate((id) => void (location.hash = `#/c/${id}`), hers);
    await umit.page.getByText("only she is here").first().waitFor({ timeout: 10_000 });
    const finger = await umit.context.newCDPSession(umit.page);
    const spot = (await umit.page.locator("#voice-btn").boundingBox())!;
    await finger.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: spot.x + spot.width / 2, y: spot.y + spot.height / 2 }] });
    await umit.page.getByText("Only this room hears you, not the call.").waitFor({ timeout: 10_000 });
    await Bun.sleep(2500);
    await finger.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await umit.page.locator(".msg-audio audio").waitFor({ timeout: 10_000 });
    for (const by = Date.now() + 5000; (await can.loudest(1200)) < 0.05; ) if (Date.now() > by) throw new Error("the call hears her no more");

    // Closed in the middle of it, the tab does not leave him muted.
    await tab.close();
    await heard();
    expect([...can.errors, ...umit.errors]).toEqual([]);
  } finally {
    await can.context.close();
    await umit.context.close();
  }
}, 90_000);

browserTest("while a phone keeps the microphone off, its button is crossed out and the others see it; back, it says so (Ümit #44106)", async () => {
  const can = await open("can");
  const umit = await open("umit", true);
  try {
    const hers = (await post(hub, "/api/messages", "umit", { from: "umit", to: "#her-own-room", text: "only she is here" })).message.conversationId;
    await button(can.page, "Call umit").click();
    await umit.page.getByRole("alertdialog", { name: "can is calling" }).getByRole("button", { name: "Join" }).click({ timeout: 10_000 });
    await can.page.locator("#call-line", { hasText: "With umit" }).waitFor({ timeout: 10_000 });
    /** As an iPhone does when another app takes the microphone, and gives it back. */
    const phone = (type: "mute" | "unmute") => umit.page.evaluate((type) => {
      for (const track of (window as unknown as { tracks: MediaStreamTrack[] }).tracks) if (track.kind === "audio") track.dispatchEvent(new Event(type));
    }, type);
    const off = button(umit.page, "Your device keeps your microphone off: nobody hears you. Press to open it again").locator("visible=true").first();
    const muted = can.page.locator(".call-with", { hasText: "umit (muted)" }).locator("visible=true").first();
    const cards = umit.page.locator(".call-card");
    await phone("mute");
    await off.waitFor({ timeout: 5000 });
    await muted.waitFor({ timeout: 5000 });
    expect(await umit.sent(800)).toBe(0);
    if (process.env.SHOTS) await umit.page.screenshot({ path: `${process.env.SHOTS}/mic-cut.png` });
    await phone("unmute");
    await cards.getByText("They can hear you again.").waitFor({ timeout: 5000 });
    await button(umit.page, "Turn your microphone off").locator("visible=true").first().waitFor({ timeout: 5000 });
    await muted.waitFor({ state: "hidden", timeout: 5000 });
    expect(await umit.sent(800)).toBeGreaterThan(5);

    // Given back in the middle of a whisper: said once the whisper is over, and nothing says until then that it is off
    // (Codex #44151).
    await umit.page.evaluate((id) => void (location.hash = `#/c/${id}`), hers);
    await umit.page.getByText("only she is here").first().waitFor({ timeout: 10_000 });
    await cards.getByText("They can hear you again.").waitFor({ state: "detached", timeout: 10_000 });
    await umit.page.locator("#voice-btn").tap();
    await umit.page.getByText("Only this room hears you, not the call.").waitFor({ timeout: 10_000 });
    await phone("mute");
    await cards.getByText("Your device has turned your microphone off").waitFor({ timeout: 5000 });
    await phone("unmute");
    await cards.getByText("Your device has turned your microphone off").waitFor({ state: "detached", timeout: 1500 });
    expect([await cards.getByText("They can hear you again.").count(), await umit.sent(500)]).toEqual([0, 0]);
    await Bun.sleep(1200);
    await umit.page.locator("#voice-btn").tap();
    await cards.getByText("They can hear you again.").waitFor({ timeout: 5000 });
    expect(await umit.sent(800)).toBeGreaterThan(5);

    // Off by her own press before: it stays off, and nothing says that they hear her.
    await button(umit.page, "Turn your microphone off").locator("visible=true").first().tap();
    await phone("mute");
    await off.waitFor({ timeout: 5000 });
    await cards.getByText("They can hear you again.").waitFor({ state: "detached", timeout: 10_000 });
    await phone("unmute");
    await button(umit.page, "Your microphone is off: turn it on").locator("visible=true").first().waitFor({ timeout: 5000 });
    expect([await cards.getByText("They can hear you again.").count(), await umit.sent(500)]).toEqual([0, 0]);
    expect([...can.errors, ...umit.errors]).toEqual([]);
  } finally {
    await can.context.close();
    await umit.context.close();
  }
}, 60_000);

browserTest("in a call and another room, a microphone that ends or sends nothing is opened again, by itself or by its button, and the row says meanwhile that nobody hears me (Ümit #48314)", async () => {
  const can = await open("can");
  const umit = await open("umit");
  try {
    // The page's own sources of sound, to be cut off as a browser does that says its microphone runs.
    await umit.page.evaluate(() => {
      const w = window as unknown as { sources: MediaStreamAudioSourceNode[]; asked: number; refuse?: boolean; slow?: boolean };
      w.sources = [];
      (w as unknown as { takers: AudioNode[] }).takers = [];
      w.asked = 0;
      const make = AudioContext.prototype.createMediaStreamSource;
      AudioContext.prototype.createMediaStreamSource = function (stream) {
        const source = make.call(this, stream);
        const connect = source.connect.bind(source) as (to: AudioNode) => AudioNode;
        source.connect = ((to: AudioNode) => {
          // The call's; a recording's meter has one of its own.
          if (to instanceof AudioWorkletNode) {
            (w as unknown as { takers: AudioNode[] }).takers.push(to);
            w.sources.push(source);
          }
          return connect(to);
        }) as typeof source.connect;
        return source;
      };
      const ask = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
      navigator.mediaDevices.getUserMedia = async (c) => {
        w.asked++;
        if (w.refuse) throw new DOMException("busy", "NotReadableError");
        const stream = await ask(c);
        if (w.slow) {
          // Late, and still kept off by the device.
          await new Promise((done) => setTimeout(done, 1500));
          Object.defineProperty(stream.getAudioTracks()[0]!, "muted", { get: () => true });
        }
        return stream;
      };
    });
    const hers = (await post(hub, "/api/messages", "umit", { from: "umit", to: "#her-second-room", text: "she writes here meanwhile" })).message.conversationId;
    await button(can.page, "Call umit").click();
    await umit.page.getByRole("alertdialog", { name: "can is calling" }).getByRole("button", { name: "Join" }).click({ timeout: 10_000 });
    await can.page.locator("#call-line", { hasText: "With umit" }).waitFor({ timeout: 10_000 });
    await umit.page.evaluate((id) => void (location.hash = `#/c/${id}`), hers);
    const row = umit.page.locator("#call-away");
    await row.waitFor({ timeout: 5000 });
    expect(await umit.sent(800)).toBeGreaterThan(5);
    const asked = () => umit.page.evaluate(() => (window as unknown as { asked: number }).asked);
    const deaf = row.getByText("Nobody hears you", { exact: true });
    const muted = can.page.getByText("umit (muted)").locator("visible=true").first();
    const speaks = async (what: string): Promise<void> => {
      for (const end = Date.now() + 8000; (await umit.sent(400)) < 5; ) if (Date.now() > end) throw new Error(`nothing is sent: ${what}`);
    };

    // It ends without a word, as one taken away by the browser: opened again by itself.
    await umit.page.evaluate(() => (window as unknown as { tracks: MediaStreamTrack[] }).tracks.at(-1)!.stop());
    await umit.page.waitForFunction(() => (window as unknown as { asked: number }).asked === 2, undefined, { timeout: 8000 });
    await speaks("after it ended");
    expect(await deaf.count()).toBe(0);

    // Soon after, one that says that it runs and sends nothing: said, to the others too, until the button is pressed.
    await umit.page.evaluate(() => (window as unknown as { sources: AudioNode[] }).sources.at(-1)!.disconnect());
    await deaf.waitFor({ timeout: 8000 });
    await muted.waitFor({ timeout: 5000 });
    if (process.env.SHOTS) await umit.page.screenshot({ path: `${process.env.SHOTS}/deaf-row.png` });
    expect(await asked()).toBe(2);
    const again = row.getByRole("button", { name: "Nothing comes from your microphone: nobody hears you. Press to open it again" });
    // Refused, it says why, and can be pressed again.
    await umit.page.evaluate(() => void ((window as unknown as { refuse: boolean }).refuse = true));
    await again.click({ timeout: 5000 });
    await umit.page.waitForFunction(() => (window as unknown as { asked: number }).asked >= 3, undefined, { timeout: 5000 });
    await umit.page.evaluate(() => void ((window as unknown as { refuse: boolean }).refuse = false));
    await deaf.waitFor({ timeout: 5000 });
    await again.click({ timeout: 5000 });
    await deaf.waitFor({ state: "detached", timeout: 5000 });
    await speaks("after the press");
    await muted.waitFor({ state: "hidden", timeout: 5000 });
    expect(await can.loudest(2500)).toBeGreaterThan(0.01);

    // Kept off by the device, the button opens it again too, and off by her own press it stays off.
    await umit.page.evaluate(() => (window as unknown as { tracks: MediaStreamTrack[] }).tracks.at(-1)!.dispatchEvent(new Event("mute")));
    await deaf.waitFor({ timeout: 5000 });
    await row.getByRole("button", { name: "Your device keeps your microphone off: nobody hears you. Press to open it again" }).click({ timeout: 5000 });
    await speaks("after the device kept it off");
    const before = await asked();
    await row.getByRole("button", { name: "Turn your microphone off" }).click({ timeout: 5000 });
    await Bun.sleep(4500);
    expect([await umit.sent(300), await asked(), await deaf.count()]).toEqual([0, before, 0]);
    await row.getByRole("button", { name: "Your microphone is off: turn it on" }).click({ timeout: 5000 });
    await speaks("turned on again");

    // Kept off while I look at another app, and still so once I am back: opened again by itself then, not before, and not
    // when the device gives it back in time (Ümit #48502).
    const see = (state: "hidden" | "visible") => umit.page.evaluate((state) => {
      Object.defineProperty(document, "visibilityState", { configurable: true, get: () => state });
      document.dispatchEvent(new Event("visibilitychange"));
    }, state);
    const device = (type: "mute" | "unmute") => umit.page.evaluate((type) => void (window as unknown as { tracks: MediaStreamTrack[] }).tracks.at(-1)!.dispatchEvent(new Event(type)), type);
    const away = await asked();
    await see("hidden");
    await device("mute");
    await deaf.waitFor({ timeout: 5000 });
    await Bun.sleep(3500);
    expect(await asked()).toBe(away);
    await see("visible");
    await speaks("back from another app");
    expect([await asked(), await deaf.count()]).toEqual([away + 1, 0]);
    await see("hidden");
    await device("mute");
    await deaf.waitFor({ timeout: 5000 });
    await see("visible");
    await device("unmute");
    await speaks("given back in time");
    await Bun.sleep(2500);
    expect(await asked()).toBe(away + 1);
    // Cut only once I am back, or again after it was given back: something else may be using it (Codex #48509).
    await see("hidden");
    await see("visible");
    await Bun.sleep(500);
    await device("mute");
    await Bun.sleep(3000);
    expect([await asked(), await deaf.count()]).toEqual([away + 1, 1]);
    await see("hidden");
    await see("visible");
    await device("unmute");
    await device("mute");
    await Bun.sleep(3000);
    expect([await asked(), await deaf.count()]).toEqual([away + 1, 1]);
    // Back a second time while it is being opened, and the new one is kept off as well: not asked for over and over.
    const slow = (on: boolean) => umit.page.evaluate((on) => void ((window as unknown as { slow: boolean }).slow = on), on);
    await slow(true);
    await see("hidden");
    await see("visible");
    await umit.page.waitForFunction((n) => (window as unknown as { asked: number }).asked === n, away + 2, { timeout: 5000 });
    await see("hidden");
    await see("visible");
    await Bun.sleep(4500);
    expect([await asked(), await deaf.count()]).toEqual([away + 2, 1]);
    await slow(false);
    await row.getByRole("button", { name: "Your device keeps your microphone off: nobody hears you. Press to open it again" }).click({ timeout: 5000 });
    await speaks("opened by its button after that");

    // Its processor failed: that way stays silent for good, so there is a new one.
    await Bun.sleep(1000);
    const taker = () => umit.page.evaluateHandle(() => (window as unknown as { takers: AudioWorkletNode[] }).takers.at(-1)!);
    const failed = await taker();
    await umit.page.evaluate(() => ((window as unknown as { sources: AudioNode[] }).sources.at(-1)!.disconnect(), undefined));
    await failed.evaluate((node) => void node.dispatchEvent(new Event("processorerror")));
    await deaf.waitFor({ timeout: 5000 });
    await again.click({ timeout: 10_000 });
    await speaks("after its processor failed");
    expect(await umit.page.evaluate((node) => (window as unknown as { takers: AudioWorkletNode[] }).takers.at(-1) !== node, failed)).toBe(true);

    // Ended in the middle of a private recording, which has a copy of it: opened again only after that (Codex #48362).
    const end = () => umit.page.evaluate(() => {
      const w = window as unknown as { sources: MediaStreamAudioSourceNode[] };
      const track = w.sources.at(-1)!.mediaStream.getAudioTracks()[0]!;
      track.stop();
      track.dispatchEvent(new Event("ended"));
    });
    await umit.page.locator("#voice-btn").click();
    await umit.page.getByText("Only this room hears you, not the call.").waitFor({ timeout: 10_000 });
    const sofar = await asked();
    await end();
    await Bun.sleep(2500);
    expect([await asked(), await umit.sent(300)]).toEqual([sofar, 0]);
    await umit.page.locator("#voice-btn").click();
    await deaf.waitFor({ timeout: 10_000 });
    await again.click({ timeout: 10_000 });
    await speaks("after the recording");

    // Ended while the browser holds all sound back: said, and nothing is opened until it lets go.
    await umit.page.evaluate(() => {
      const audio = (window as unknown as { sources: AudioNode[] }).sources.at(-1)!.context as AudioContext;
      audio.resume = () => Promise.resolve();
      return audio.suspend();
    });
    const held = await asked();
    await end();
    await deaf.waitFor({ timeout: 8000 });
    await Bun.sleep(1500);
    expect(await asked()).toBe(held);
    await umit.page.evaluate(() => {
      const audio = (window as unknown as { sources: AudioNode[] }).sources.at(-1)!.context as AudioContext;
      delete (audio as { resume?: unknown }).resume;
    });
    const back = Date.now();
    while ((await umit.sent(300)) < 3) {
      if (Date.now() - back > 10_000) throw new Error("nothing is sent after the browser let go");
      if (await again.isVisible()) await again.click({ timeout: 2000 }).catch(() => undefined);
    }
    expect([...can.errors, ...umit.errors]).toEqual([]);
  } finally {
    await can.context.close();
    await umit.context.close();
  }
}, 90_000);

browserTest("words whispered into the box are marked once sent, though sent by Retry; not what was typed in their place, nor another room's draft (Codex #44070)", async () => {
  const can = await open("can");
  const umit = await open("umit", true);
  const { page } = can;
  try {
    const [first, second] = [
      (await post(hub, "/api/messages", "can", { from: "can", to: "#box-one", text: "room one" })).message.conversationId,
      (await post(hub, "/api/messages", "can", { from: "can", to: "#box-two", text: "room two" })).message.conversationId,
    ];
    await page.evaluate((key) => localStorage.setItem(key, "1"), "agent-bus.voiceIntoBox");
    await button(page, "Call umit").click();
    await umit.page.getByRole("alertdialog", { name: "can is calling" }).getByRole("button", { name: "Join" }).click({ timeout: 10_000 });
    await page.locator("#call-line", { hasText: "With umit" }).waitFor({ timeout: 10_000 });
    const box = page.locator("#composer-input");
    const go = async (room: string, sight: string) => {
      await page.evaluate((id) => void (location.hash = `#/c/${id}`), room);
      await page.locator("#message-list").getByText(sight).first().waitFor({ timeout: 10_000 });
    };
    const dictate = async () => {
      await page.locator("#voice-btn").click();
      await page.getByText("Only this room hears you, not the call.").waitFor({ timeout: 10_000 });
      await Bun.sleep(1500);
      await page.locator("#voice-btn").click();
      for (const by = Date.now() + 10_000; !((await box.inputValue()) === "we ship on friday" && (await box.isEditable())); await Bun.sleep(50)) if (Date.now() > by) throw new Error(`the box has "${await box.inputValue()}"`);
    };
    const marked = async (text: string) => {
      const message = page.locator("#message-list .msg", { hasText: text }).last();
      await message.waitFor({ timeout: 10_000 });
      await Bun.sleep(300);
      return (await message.getByText("Only this room heard you").count()) > 0;
    };
    // Two drafts; each keeps its own.
    await go(first, "room one");
    await dictate();
    await go(second, "room two");
    await dictate();
    await go(first, "room one");
    // Unconfirmed at first, and sent by Retry; what is typed after it is no whisper.
    await page.route("**/api/messages", (route) => (route.request().method() === "POST" ? route.abort() : route.continue()));
    await box.press("Enter");
    const retry = page.getByRole("button", { name: "Retry" }).first();
    await retry.waitFor({ timeout: 60_000 });
    await page.unroute("**/api/messages");
    await retry.click();
    expect(await marked("we ship on friday")).toBe(true);
    await box.fill("typed after it");
    await box.press("Enter");
    expect(await marked("typed after it")).toBe(false);
    // Replaced in one go, it is typed.
    await go(second, "room two");
    expect(await box.inputValue()).toBe("we ship on friday");
    await box.fill("something else entirely");
    await box.press("Enter");
    expect(await marked("something else entirely")).toBe(false);
    // Emptied and written again, though with nearly the same words.
    await dictate();
    await box.fill("");
    await box.fill("we ship on Monday");
    await box.press("Enter");
    expect(await marked("we ship on Monday")).toBe(false);
    await dictate();
    await box.press("Enter");
    expect(await marked("we ship on friday")).toBe(true);
    expect([...can.errors, ...umit.errors]).toEqual([]);
  } finally {
    await can.context.close();
    await umit.context.close();
  }
}, 120_000);

browserTest("a voice message shows its words while they are spoken, leaves the draft alone and sends the recording (Ümit #44354)", async () => {
  const umit = await open("umit", true);
  const { page } = umit;
  try {
    const room = (await post(hub, "/api/messages", "umit", { from: "umit", to: "#words-as-i-talk", text: "a quiet room" })).message.conversationId;
    await page.evaluate((id) => void (location.hash = `#/c/${id}`), room);
    await page.getByText("a quiet room").first().waitFor({ timeout: 10_000 });
    const [box, words] = [page.locator("#composer-input"), page.locator("#voice-words")];
    await box.fill("a draft");
    await page.locator("#voice-btn").click();
    await words.getByText("we ship on friday").waitFor({ timeout: 10_000 });
    if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/live-words.png` });
    const [wave, said] = [(await page.locator("#voice-wave").boundingBox())!, (await words.boundingBox())!];
    expect(said.y).toBeGreaterThanOrEqual(wave.y + wave.height);
    // In the box as one thin row they are under the recorder, whose buttons stay free (Codex #45349).
    await page.evaluate(() => document.querySelector(".app")!.classList.add("box-thin"));
    const [rec, row] = [(await page.locator("#voice-rec").boundingBox())!, (await words.boundingBox())!];
    expect([row.y >= rec.y + rec.height - 1, row.width > 200]).toEqual([true, true]);
    for (const name of ["#voice-delete", "#voice-pause", "#voice-btn", "#send-btn"]) await page.locator(name).click({ trial: true, timeout: 2000 });
    await page.evaluate(() => document.querySelector(".app")!.classList.remove("box-thin"));
    await page.locator("#voice-btn").click();
    await page.locator(".msg-audio audio").waitFor({ timeout: 10_000 });
    expect([await words.isVisible(), await words.textContent(), await box.inputValue()]).toEqual([false, "", "a draft"]);
    // With a length of its own, which one recorded in slices has not.
    const seconds = await page.locator(".msg-audio audio").evaluate(async (audio: HTMLAudioElement) => {
      for (const by = Date.now() + 5000; !(audio.duration > 0) && Date.now() < by; ) await new Promise((r) => setTimeout(r, 50));
      return audio.duration;
    });
    expect([Number.isFinite(seconds), seconds > 1]).toEqual([true, true]);
    // Deleted, the next one begins without its words. (A press right after another is a finger's second click.)
    await Bun.sleep(800);
    await page.locator("#voice-btn").click();
    await words.getByText("we ship on friday").waitFor({ timeout: 10_000 });
    await page.getByRole("button", { name: "Delete the recording" }).click();
    expect(await words.isVisible()).toBe(false);

    // The small recording for the words ends by itself: Pause and Go on still work the message's own (Codex #44476).
    await page.evaluate(() => {
      const w = window as unknown as { recorders: MediaRecorder[] };
      w.recorders = [];
      const start = MediaRecorder.prototype.start;
      MediaRecorder.prototype.start = function (slice) {
        w.recorders.push(this);
        start.call(this, slice);
      };
    });
    const states = () => page.evaluate(() => (window as unknown as { recorders: MediaRecorder[] }).recorders.map((r) => r.state));
    await Bun.sleep(800);
    await page.locator("#voice-btn").click();
    await words.getByText("we ship on friday").waitFor({ timeout: 10_000 });
    await page.getByRole("button", { name: "Pause the recording" }).click();
    expect(await states()).toEqual(["paused", "paused"]);
    await page.locator("#voice-pause").click();
    expect(await states()).toEqual(["recording", "recording"]);
    await page.evaluate(() => (window as unknown as { recorders: MediaRecorder[] }).recorders[1]!.stop());
    await page.locator("#voice-pause").click();
    expect([await states(), await page.locator("#voice-pause").getAttribute("title")]).toEqual([["paused", "inactive"], "Go on recording"]);
    await page.locator("#voice-pause").click();
    expect(await states()).toEqual(["recording", "inactive"]);
    await page.getByRole("button", { name: "Delete the recording" }).click();

    // A phone that records only once at a time still records.
    await page.evaluate(() => {
      const start = MediaRecorder.prototype.start;
      MediaRecorder.prototype.start = function (slice) {
        if (slice) throw new DOMException("one at a time", "InvalidStateError");
        start.call(this);
      };
    });
    await Bun.sleep(800);
    await page.locator("#voice-btn").click();
    await Bun.sleep(2500);
    expect([await words.isVisible(), await page.locator("#voice-rec").isVisible()]).toEqual([false, true]);
    await page.locator("#voice-btn").click();
    for (const by = Date.now() + 10_000; (await page.locator(".msg-audio audio").count()) < 2; await Bun.sleep(100)) if (Date.now() > by) throw new Error("the recording was not sent");
    expect(umit.errors).toEqual([]);
  } finally {
    await umit.context.close();
  }
}, 60_000);

browserTest("on a phone in a room the call's buttons stay in sight, and a prompt can be answered over an open window", async () => {
  const can = await open("can");
  const umit = await open("umit", true);
  try {
    await umit.page.evaluate(() => {
      const dialog = document.createElement("dialog");
      dialog.id = "test-window";
      dialog.textContent = "A window";
      document.body.append(dialog);
      dialog.showModal();
    });
    await button(can.page, "Call umit").click();
    await umit.page.getByRole("alertdialog", { name: "can is calling" }).getByRole("button", { name: "Join" }).click({ timeout: 10_000 });
    await umit.page.locator("#call-line", { hasText: "With can" }).waitFor({ state: "attached", timeout: 10_000 });
    await umit.page.evaluate(() => document.querySelector<HTMLDialogElement>("#test-window")!.close());
    // Joined from the list, the call is in front, in the main pane (Can #41257); on the list again its buttons are there.
    const end = umit.page.locator("#call-feed").getByRole("button", { name: "Hang up" });
    await end.tap({ timeout: 5000, trial: true });
    await umit.page.locator("#back-btn").tap();
    await button(umit.page, "Hang up").locator("visible=true").first().tap({ timeout: 5000, trial: true });
    await umit.page.locator("#call-away").getByRole("button", { name: /^In a call/ }).tap({ timeout: 5000 });
    await end.tap({ timeout: 5000 });
    await can.page.getByText("umit left. The call ended.").waitFor({ timeout: 5000 });
    expect(await umit.live()).toBe(0);
  } finally {
    await can.context.close();
    await umit.context.close();
  }
}, 60_000);

browserTest("answered on one device, the other stops ringing and never keeps its microphone", async () => {
  const can = await open("can");
  const desk = await open("umit");
  const phone = await open("umit", true);
  try {
    await button(can.page, "Call umit").click();
    const joins = [desk, phone].map((p) => p.page.getByRole("alertdialog").getByRole("button", { name: "Join" }));
    for (const join of joins) await join.waitFor({ timeout: 10_000 });
    // The first answer takes the other's prompt away, perhaps under its tap.
    await Promise.allSettled([joins[0]!.click({ timeout: 3000 }), joins[1]!.tap({ timeout: 3000 })]);
    await can.page.locator("#call-line", { hasText: "With umit" }).waitFor({ timeout: 10_000 });
    for (const end = Date.now() + 5000; (await desk.live()) + (await phone.live()) !== 1; ) {
      if (Date.now() > end) throw new Error("not exactly one microphone");
      await Bun.sleep(50);
    }
    // The other page can take the call over.
    const [has, not] = (await desk.live()) === 1 ? [desk, phone] : [phone, desk];
    await not.page.getByRole("button", { name: "Move here" }).first().click();
    for (const end = Date.now() + 5000; (await not.live()) !== 1 || (await has.live()) !== 0; ) {
      if (Date.now() > end) throw new Error("the call did not move");
      await Bun.sleep(50);
    }
    expect(await not.loudest(2500)).toBeGreaterThan(0.05);
  } finally {
    for (const p of [can, desk, phone]) await p.context.close();
  }
}, 60_000);

browserTest("calling someone in another call asks first, and puts the two together", async () => {
  await Bun.sleep(1500);
  const [can, umit, zarife] = [await open("can"), await open("umit"), await open("zarife")];
  try {
    await button(umit.page, "Call zarife").click();
    await zarife.page.getByRole("button", { name: "Join" }).click({ timeout: 10_000 });
    await umit.page.locator("#call-line", { hasText: "With zarife" }).waitFor({ timeout: 10_000 });
    await button(can.page, "Call umit").click();
    const ask = can.page.getByRole("dialog").filter({ hasText: "umit is in a call" });
    expect(await ask.innerText()).not.toContain("zarife");
    await ask.getByRole("button", { name: "Ask to join" }).click({ timeout: 10_000 });
    await umit.page.getByRole("alertdialog", { name: "can wants to join your call" }).getByRole("button", { name: "Let in" }).click({ timeout: 10_000 });
    await can.page.locator("#call-line", { hasText: /With umit(, | and )zarife|With zarife(, | and )umit/ }).waitFor({ timeout: 10_000 });
    await zarife.page.getByText("can joined.").waitFor({ timeout: 5000 });
  } finally {
    for (const p of [can, umit, zarife]) await p.context.close();
  }
}, 60_000);

browserTest("a call that cannot start closes the microphone again", async () => {
  // The last test's call is over first.
  await Bun.sleep(1500);
  const can = await open("can");
  try {
    await can.page.evaluate(() => {
      AudioWorklet.prototype.addModule = () => Promise.reject(new Error("The sound code did not load"));
    });
    await button(can.page, "Call umit").click();
    await can.page.getByText("The sound code did not load").waitFor({ timeout: 10_000 });
    for (const end = Date.now() + 5000; (await can.live()) !== 0; ) {
      if (Date.now() > end) throw new Error("the microphone is still on");
      await Bun.sleep(50);
    }
    expect(await can.page.locator("#call-hangup").isVisible()).toBe(false);
  } finally {
    await can.context.close();
  }
}, 60_000);

browserTest("whoever gives up while the phone still asks for the microphone is not in the call, and no microphone stays open (Codex #43010)", async () => {
  const can = await open("can");
  const umit = await open("umit", true);
  try {
    // The question of her phone stays until it is answered here.
    await umit.page.evaluate(() => {
      const w = window as unknown as { allow?: () => void; answers: unknown[] };
      const real = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
      navigator.mediaDevices.getUserMedia = async (c) => {
        await new Promise<void>((resolve) => (w.allow = resolve));
        return real(c);
      };
    });
    const allow = () => umit.page.evaluate(() => (window as unknown as { allow: () => void }).allow());
    const answers: boolean[] = [];
    let slow = false;
    await umit.page.route("**/api/calls/*", async (route) => {
      if (route.request().url().endsWith("/answer")) answers.push((route.request().postDataJSON() as { accept: boolean }).accept);
      if (slow) await Bun.sleep(1200);
      await route.continue();
    });
    const prompt = umit.page.getByRole("alertdialog", { name: "can is calling" });
    const nobody = async () => {
      await Bun.sleep(1000);
      expect(await umit.live()).toBe(0);
      expect(await can.page.locator(".call-line").getByText("With umit").count()).toBe(0);
    };

    // Not now, while its way to the Hub is slow and the phone's answer comes first.
    await button(can.page, "Call umit").click();
    await prompt.getByRole("button", { name: "Join" }).tap({ timeout: 10_000 });
    slow = true;
    await prompt.getByRole("button", { name: "Not now" }).tap();
    await allow();
    await prompt.waitFor({ state: "detached", timeout: 5000 });
    await nobody();
    expect(answers).toEqual([false]);

    // Join is on its way to the Hub already: she leaves as soon as she is in.
    slow = false;
    await button(can.page, "Call umit").first().click({ timeout: 10_000 });
    await prompt.getByRole("button", { name: "Join" }).tap({ timeout: 10_000 });
    slow = true;
    await allow();
    for (const by = Date.now() + 5000; answers.length < 2; await Bun.sleep(20)) if (Date.now() > by) throw new Error("no answer went out");
    await prompt.getByRole("button", { name: "Not now" }).tap();
    await prompt.waitFor({ state: "detached", timeout: 5000 });
    await nobody();
    expect(answers).toEqual([false, true]);
    slow = false;

    // The caller gives up while her phone still asks.
    const hangUp = can.page.locator("#call-hangup");
    if (await hangUp.isVisible()) await hangUp.click();
    await button(can.page, "Call umit").first().click({ timeout: 10_000 });
    await prompt.getByRole("button", { name: "Join" }).tap({ timeout: 10_000 });
    await hangUp.click();
    await prompt.waitFor({ state: "detached", timeout: 5000 });
    await allow();
    await nobody();
    expect(answers).toEqual([false, true]);

    // And the next call works.
    await button(can.page, "Call umit").first().click({ timeout: 10_000 });
    await prompt.getByRole("button", { name: "Join" }).tap({ timeout: 10_000 });
    await allow();
    await can.page.locator("#call-line", { hasText: "With umit" }).waitFor({ timeout: 10_000 });
    expect([...can.errors, ...umit.errors]).toEqual([]);
  } finally {
    await can.context.close();
    await umit.context.close();
  }
}, 90_000);

browserTest("📞 in a room says that it is written down, calls the room, and opens its thread", async () => {
  await Bun.sleep(1500);
  const { message } = await post(hub, "/api/messages", "can", { from: "can", to: "#launch", text: "the launch room" });
  const room = message.conversationId;
  await post(hub, `/api/conversations/${room}/members`, "can", { from: "can", ids: ["umit"] });
  const [can, umit] = [await open("can"), await open("umit", true)];
  try {
    await can.page.goto(`${hub.url}/#/c/${room}`);
    // Every button of the bar on a place of its own, 📞 too, on a phone as on a desktop (Ümit #40605).
    await umit.page.goto(`${hub.url}/#/c/${room}`);
    for (const { page } of [can, umit]) await button(page, "Call people in this room").click({ timeout: 10_000, trial: true });
    await umit.page.locator("#conv-more-btn").click({ timeout: 5000, trial: true });
    await button(can.page, "Call people in this room").click({ timeout: 10_000 });
    const ask = can.page.getByRole("dialog").filter({ hasText: "is written into this room" });
    await ask.waitFor({ timeout: 5000 });
    // The microphone opens with Call, not while he still chooses (Ümit #42968).
    await Bun.sleep(300);
    expect(await can.live()).toBe(0);
    await ask.getByRole("button", { name: "Call", exact: true }).click({ timeout: 5000 });
    const prompt = umit.page.getByRole("alertdialog", { name: /can is calling #launch/ });
    await prompt.getByText("written into the room").waitFor({ timeout: 10_000 });
    // The button beside his name is for a private call: it does not take her into this one.
    await umit.page.evaluate(() => document.querySelector<HTMLButtonElement>('#people-list button[aria-label="Call can"]')!.click());
    await umit.page.getByText("Press Join or Not now in that prompt first.").waitFor({ timeout: 5000 });
    expect(await umit.live()).toBe(0);
    await prompt.getByRole("button", { name: "Join" }).click();
    await can.page.locator("#call-line", { hasText: "With umit · #launch" }).waitFor({ timeout: 10_000 });
    const opening = can.page.locator("#message-list li", { hasText: "can started a call in this room" }).first();
    await opening.waitFor({ timeout: 5000 });
    expect(await opening.locator(".msg-delete-btn").count()).toBe(0);
    // The button that called the room also leaves it.
    await umit.page.goto(`${hub.url}/#/c/${room}`);
    // On a phone the open call's own button does, and is the only one (Ümit #42912).
    await umit.page.locator("#call-feed").getByRole("button", { name: "Hang up" }).click({ timeout: 5000, trial: true });
    expect(await umit.page.locator(".call-end").filter({ visible: true }).count()).toBe(1);
    await button(can.page, "Hang up this room's call").click({ timeout: 5000 });
    await can.page.locator("#call-line").waitFor({ state: "hidden", timeout: 5000 });
    expect(await can.live()).toBe(0);
    await button(can.page, "Call people in this room").waitFor({ timeout: 5000 });
    expect([...can.errors, ...umit.errors]).toEqual([]);
  } finally {
    await can.context.close();
    await umit.context.close();
  }
}, 60_000);

browserTest("in a room open since before the call, what is said stays in the call's thread, for who called and for who did not join (Can #46813)", async () => {
  await Bun.sleep(1500);
  const room = (await post(hub, "/api/messages", "can", { from: "can", to: "#harbour", text: "the harbour room" })).message.conversationId;
  await post(hub, `/api/conversations/${room}/members`, "can", { from: "can", ids: ["umit", "zarife"] });
  for (const id of ["can", "umit"]) await post(hub, "/api/settings", id, { from: id, key: "threads", value: true });
  const [can, umit, zarife] = [await open("can"), await open("umit"), await open("zarife")];
  try {
    for (const { page } of [can, umit]) {
      await page.evaluate((hash) => void (location.hash = hash), `#/c/${room}`);
      await page.locator("#message-list .msg", { hasText: "the harbour room" }).waitFor({ timeout: 10_000 });
    }
    // He speaks for a second, and pauses.
    await can.page.evaluate(() => {
      navigator.mediaDevices.getUserMedia = async () => {
        const audio = new AudioContext();
        const [tone, loud, out] = [audio.createOscillator(), audio.createGain(), audio.createMediaStreamDestination()];
        tone.connect(loud).connect(out);
        tone.start();
        for (let s = 0; s < 60; s += 2.5) loud.gain.setValueAtTime(0.2, s).setValueAtTime(0, s + 1);
        return out.stream;
      };
    });
    await button(can.page, "Call people in this room").click({ timeout: 10_000 });
    await can.page.getByRole("dialog").filter({ hasText: "is written into this room" }).getByRole("button", { name: "Call", exact: true }).click({ timeout: 5000 });
    await umit.page.getByRole("alertdialog", { name: /can is calling #harbour/ }).getByRole("button", { name: "Not now" }).click({ timeout: 10_000 });
    await zarife.page.getByRole("alertdialog", { name: /can is calling #harbour/ }).getByRole("button", { name: "Join" }).click({ timeout: 10_000 });
    // Over the messages the call shows what is written of him; the room lists only that a call began.
    await can.page.locator("#call-feed .call-said", { hasText: "we ship on friday" }).first().waitFor({ timeout: 20_000 });
    for (const { page } of [can, umit]) {
      const thread = page.locator("#message-list").getByText(/↳ Call, /).first();
      await thread.waitFor({ timeout: 5000 });
      expect(await page.locator("#message-list .msg-call .msg-text").allInnerTexts()).toEqual(["📞 can started a call in this room."]);
      if (process.env.SHOTS && page === umit.page) await page.screenshot({ path: `${process.env.SHOTS}/live-room.png` });
      await thread.click({ timeout: 5000 });
      await page.locator("#message-list .call-spoken", { hasText: "we ship on friday" }).first().waitFor({ timeout: 5000 });
    }
    expect([...can.errors, ...umit.errors, ...zarife.errors]).toEqual([]);
  } finally {
    for (const id of ["can", "umit"]) await post(hub, "/api/settings", id, { from: id, key: "threads", value: false });
    for (const { context } of [can, umit, zarife]) await context.close();
  }
}, 60_000);

browserTest("on a phone the call window shows a room's seven agents without scrolling, and its paragraphs folded under one line (Ümit #41576, #41578)", async () => {
  const agents = await Promise.all(["antigravity-benchmark", "compactor", "hermes", "logic", "message-bus", "zeki", "tester"].map((name) => connectAgent(hub, name)));
  const { message } = await post(hub, "/api/messages", "can", { from: "can", to: "#many-agents", text: "seven agents here" });
  const room = message.conversationId;
  await post(hub, `/api/conversations/${room}/members`, "can", { from: "can", ids: ["umit", ...agents.map(({ id }) => id)] });
  const umit = await open("umit", true);
  try {
    await umit.page.goto(`${hub.url}/#/c/${room}`);
    await button(umit.page, "Call people in this room").tap({ timeout: 10_000 });
    const ask = umit.page.getByRole("dialog", { name: "Call in #many-agents" });
    await ask.waitFor({ timeout: 10_000 });
    const aloud = ask.getByText("Read their answers aloud in the call");
    const paragraphs = [ask.getByText("The sound is not kept."), ask.getByText("A listening agent gets a turn")];
    const cost = ask.getByText("uses its own model");
    const seen = () => Promise.all([aloud, cost, ...paragraphs].map((one) => one.isVisible()));
    if (process.env.SHOTS) await umit.page.screenshot({ path: `${process.env.SHOTS}/call-window.png` });
    expect(await seen()).toEqual([false, false, false, false]);
    // Every agent whole in its list, which is no longer than four lines of names.
    const list = ask.locator(".new-thread-member-list").last();
    expect(await list.evaluate((el) => [el.childElementCount, el.scrollHeight <= el.clientHeight, el.clientHeight < 180])).toEqual([7, true, true]);
    expect((await ask.boundingBox())!.height).toBeLessThan(420);
    await ask.getByRole("checkbox", { name: "zeki", exact: true }).tap();
    await aloud.waitFor({ timeout: 5000 });
    expect(await seen()).toEqual([true, true, false, false]);
    // Its voice is heard and changed from here (Ümit #42856), the window staying as it is.
    await ask.getByRole("button", { name: "Voice of zeki…" }).tap();
    const voice = umit.page.getByRole("dialog").filter({ has: umit.page.getByRole("heading", { name: "Voice of @zeki" }) });
    await voice.getByRole("combobox").selectOption("male-4");
    await voice.getByRole("button", { name: "Save" }).tap();
    await voice.waitFor({ state: "detached", timeout: 5000 });
    await ask.getByText("What everyone says is written into this room").tap();
    for (const one of paragraphs) await one.waitFor({ timeout: 5000 });
    if (process.env.SHOTS) await umit.page.screenshot({ path: `${process.env.SHOTS}/call-window-ticked.png` });
    await ask.getByText("What everyone says is written into this room").tap();
    await ask.getByRole("checkbox", { name: "zeki", exact: true }).tap();
    expect(await seen()).toEqual([false, false, false, false]);
    expect(await ask.getByRole("button", { name: /^Voice of/ }).count()).toBe(0);
  } finally {
    await umit.context.close();
    for (const { connection } of agents) connection.close();
  }
}, 60_000);

browserTest("📞 asks whom to ring and which agents listen; everyone sees who listens and can change it; the choice is kept for the room", async () => {
  await Bun.sleep(1500);
  const codex = await connectAgent(hub, "codex");
  const jack = await connectAgent(hub, "jack");
  const { message } = await post(hub, "/api/messages", "can", { from: "can", to: "#picks", text: "the room to pick in" });
  const room = message.conversationId;
  await post(hub, `/api/conversations/${room}/members`, "can", { from: "can", ids: ["umit", "zarife", codex.id, jack.id] });
  const [can, umit, zarife] = [await open("can"), await open("umit", true), await open("zarife")];
  try {
    await can.page.goto(`${hub.url}/#/c/${room}`);
    await button(can.page, "Call people in this room").click({ timeout: 10_000 });
    const ask = can.page.getByRole("dialog", { name: "Call in #picks" });
    const tick = (name: string) => ask.getByRole("checkbox", { name, exact: true });
    await ask.waitFor({ timeout: 10_000 });
    expect(await Promise.all(["umit", "zarife", codex.id, jack.id].map((name) => tick(name).isChecked()))).toEqual([true, true, false, false]);
    for (const name of ["umit", "zarife"]) await tick(name).uncheck();
    await ask.getByText("Tick someone to ring, or an agent to listen.").waitFor({ timeout: 5000 });
    expect(await ask.getByRole("button", { name: "Call", exact: true }).isDisabled()).toBe(true);
    await tick("umit").check();
    await tick(codex.id).check();
    if (process.env.SHOTS) await can.page.screenshot({ path: `${process.env.SHOTS}/pick.png` });
    await ask.getByRole("button", { name: "Call", exact: true }).click();

    const prompt = umit.page.getByRole("alertdialog", { name: /can is calling #picks/ });
    await prompt.getByText("codex is listening.").waitFor({ timeout: 10_000 });
    expect(await zarife.page.getByRole("alertdialog").count()).toBe(0);
    await prompt.getByRole("button", { name: "Join" }).click();
    await can.page.locator("#call-line", { hasText: "With umit" }).waitFor({ timeout: 10_000 });
    await can.page.locator("#message-list li", { hasText: "codex is listening, asked by" }).first().waitFor({ timeout: 5000 });

    // On her phone, in the room: the bar shows who listens, and she adds jack.
    await umit.page.goto(`${hub.url}/#/c/${room}`);
    const ears = (page: Page) => page.locator(".call-ears:visible").first();
    await ears(umit.page).getByText("👂 codex is listening").waitFor({ timeout: 10_000 }).catch(async () => expect(await ears(umit.page).textContent()).toBe("👂 codex is listening"));
    if (process.env.SHOTS) await umit.page.screenshot({ path: `${process.env.SHOTS}/bar.png` });
    await ears(umit.page).tap();
    const change = umit.page.getByRole("dialog", { name: "Agents listening to this call" });
    expect(await change.getByRole("checkbox", { name: "umit" }).count()).toBe(0);
    await change.getByRole("checkbox", { name: jack.id, exact: true }).check();
    if (process.env.SHOTS) await umit.page.screenshot({ path: `${process.env.SHOTS}/change.png` });
    await change.getByRole("button", { name: "Save" }).click();
    await can.page.locator(".call-ears", { hasText: "👂 codex, jack are listening" }).first().waitFor({ timeout: 5000 });

    // 📞 is three in one (Can #40926): off the call, she and zarife, who was never rung, have Join in a word, also on a
    // narrow phone.
    await zarife.page.goto(`${hub.url}/#/c/${room}`);
    await button(zarife.page, "Join the call in this room").getByText("Join").waitFor({ timeout: 10_000 });
    if (process.env.SHOTS) await zarife.page.screenshot({ path: `${process.env.SHOTS}/join-computer.png` });
    // She joins, so that he is not the only one left when umit goes, which would end it (Can #49950).
    await button(zarife.page, "Join the call in this room").click();
    await zarife.page.getByRole("dialog").filter({ hasText: "Join the call in #picks?" }).getByRole("button", { name: "Join" }).click({ timeout: 5000 });
    await button(zarife.page, "Hang up this room's call").waitFor({ timeout: 10_000 });
    await umit.page.locator("#call-feed").getByRole("button", { name: "Hang up" }).tap();
    const join = button(umit.page, "Join the call in this room");
    for (const width of [390, 340]) {
      await umit.page.setViewportSize({ width, height: 800 });
      await join.getByText("Join").waitFor({ timeout: 5000 });
      await join.click({ timeout: 5000, trial: true });
      await umit.page.locator("#conv-more-btn").click({ timeout: 5000, trial: true });
      expect(await umit.page.locator("#conv-title").evaluate((el) => el.getBoundingClientRect().width)).toBeGreaterThan(40);
      expect(await umit.page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      if (process.env.SHOTS) await umit.page.screenshot({ path: `${process.env.SHOTS}/join-${width}.png` });
    }
    await join.tap();
    const joining = umit.page.getByRole("dialog").filter({ hasText: "Join the call in #picks?" }).getByRole("button", { name: "Join" });
    await joining.waitFor({ timeout: 5000 });
    // The microphone opens with Join, not before (Ümit #42968).
    await Bun.sleep(300);
    expect(await umit.live()).toBe(0);
    await joining.tap();
    await umit.page.locator("#call-feed").getByRole("button", { name: "Hang up" }).click({ timeout: 10_000, trial: true });

    // An answer in the call's thread is heard, and the line says whose it is (Chrome's test microphones, which beep, off).
    for (const { page } of [can, umit, zarife]) await button(page, "Turn your microphone off").locator("visible=true").first().click();
    const opening = Number(await can.page.locator("#message-list li", { hasText: "can started a call in this room" }).first().getAttribute("data-seq"));
    await codex.connection.write({ replyToSeq: opening }, "It is live.", { wake: [] });
    await can.page.locator(".call-ears", { hasText: "🔊 codex" }).first().waitFor({ timeout: 10_000 });
    expect(await can.loudest(600)).toBeGreaterThan(0.02);

    await button(can.page, "Hang up this room's call").click();
    await button(can.page, "Join the call in this room").waitFor({ timeout: 5000 });
    await umit.page.locator("#call-feed").getByRole("button", { name: "Hang up" }).tap();
    await button(can.page, "Call people in this room").click({ timeout: 10_000 });
    await ask.waitFor({ timeout: 5000 });
    expect(await Promise.all(["umit", "zarife", codex.id, jack.id].map((name) => tick(name).isChecked()))).toEqual([true, false, true, false]);
    await ask.getByRole("button", { name: "Cancel" }).click();
    expect(await can.live()).toBe(0);
    expect([...can.errors, ...umit.errors, ...zarife.errors]).toEqual([]);
  } finally {
    for (const one of [can, umit, zarife]) await one.context.close();
    codex.connection.close();
    jack.connection.close();
  }
}, 90_000);

browserTest("alone with a listening agent, the call shows what is written of me and what the agent answers, and my voice in the waveform (Ümit #42207)", async () => {
  const listener = await connectAgent(hub, "scribe");
  const { message } = await post(hub, "/api/messages", "can", { from: "can", to: "#heard", text: "is anyone listening" });
  const room = message.conversationId;
  await post(hub, `/api/conversations/${room}/members`, "can", { from: "can", ids: ["umit", listener.id] });
  await post(hub, "/api/settings", "umit", { from: "umit", key: "threads", value: true });
  const umit = await open("umit", true);
  try {
    await umit.page.goto(`${hub.url}/#/c/${room}`);
    // A voice for her: a second of a tone, then a pause. The test microphone only clicks.
    await umit.page.evaluate(() => {
      navigator.mediaDevices.getUserMedia = async () => {
        const audio = new AudioContext();
        const [tone, loud, out] = [audio.createOscillator(), audio.createGain(), audio.createMediaStreamDestination()];
        tone.connect(loud).connect(out);
        tone.start();
        for (let s = 0; s < 60; s += 2.5) loud.gain.setValueAtTime(0.2, s).setValueAtTime(0, s + 1);
        return out.stream;
      };
    });
    await button(umit.page, "Call people in this room").tap({ timeout: 10_000 });
    const ask = umit.page.getByRole("dialog", { name: "Call in #heard" });
    await ask.getByRole("checkbox", { name: "scribe", exact: true }).tap({ timeout: 5000 });
    await ask.getByRole("button", { name: "Call", exact: true }).tap();
    const feed = umit.page.locator("#call-feed");
    // What she says, the service writes down as this.
    const line = feed.locator(".call-said", { hasText: "umit we ship on friday" });
    await line.last().waitFor({ timeout: 15_000 });
    const tall = () => feed.locator(".call-wave").evaluate((c: HTMLCanvasElement) => {
      const { data, width } = c.getContext("2d")!.getImageData(0, 0, c.width, c.height);
      const rows = new Set<number>();
      for (let i = 3; i < data.length; i += 4) if (data[i]! > 0) rows.add(Math.floor(i / 4 / width));
      return rows.size / devicePixelRatio;
    });
    const end = Date.now() + 5000;
    while ((await tall()) <= 6 && Date.now() < end) await Bun.sleep(50);
    expect(await tall()).toBeGreaterThan(6);
    // Off, so that no more lines push the answer out.
    await button(umit.page, "Turn your microphone off").first().tap();
    const seq = await umit.page.locator("#message-list > .msg").last().getAttribute("data-seq");
    await listener.connection.write({ replyToSeq: Number(seq) }, "**Friday** it is.", { wake: [] } as never);
    await feed.getByText("scribe Friday it is.").waitFor({ timeout: 5000 });
    expect(await feed.locator(".call-said").count()).toBeLessThanOrEqual(2);
    // What is answered in a sub-thread is not part of the call (Codex #42315).
    const mine = (await post(hub, "/api/messages", "umit", { from: "umit", replyToSeq: Number(seq), text: "one more thing" })).message;
    await post(hub, `/api/messages/${mine.seq}/title`, "umit", { from: "umit", title: "Side topic", sub: true });
    await listener.connection.write({ replyToSeq: mine.seq }, "Only the side topic.", { wake: [] } as never);
    await listener.connection.write({ replyToSeq: Number(seq) }, "Back to the call.", { wake: [] } as never);
    await feed.getByText("scribe Back to the call.").waitFor({ timeout: 5000 });
    expect(await feed.getByText("Only the side topic.").count()).toBe(0);
    // An answer the call shows comes with no banner, which lay over the call's buttons; one it does not show has one.
    const banners = umit.page.locator(".answer-toast");
    await banners.filter({ hasText: "Only the side topic." }).waitFor({ timeout: 5000 });
    expect(await banners.filter({ hasText: "Back to the call." }).count()).toBe(0);
    await banners.first().getByRole("button", { name: /Close|Dismiss/ }).tap();
    if (process.env.SHOTS) await umit.page.screenshot({ path: `${process.env.SHOTS}/call-words.png` });
    // Her camera, held upright: a low picture of its own shape, no black beside it, and a line that the agent sees none
    // of it (Ümit #42971, #42989).
    await umit.page.evaluate(() => {
      navigator.mediaDevices.getUserMedia = async () => {
        const canvas = Object.assign(document.createElement("canvas"), { width: 480, height: 640 });
        const pen = canvas.getContext("2d")!;
        setInterval(() => ((pen.fillStyle = `hsl(${Date.now() % 360} 60% 60%)`), pen.fillRect(0, 0, 480, 640)), 50);
        return canvas.captureStream(20);
      };
    });
    await button(umit.page, "Camera on").locator("visible=true").first().tap({ timeout: 5000 });
    await feed.getByText("scribe can't see this, only hear you").waitFor({ timeout: 5000 });
    const own = feed.locator(".call-mine");
    for (const by = Date.now() + 5000; ; await Bun.sleep(50)) {
      const box = await own.boundingBox();
      if (box && Math.abs(box.width / box.height - 0.75) < 0.03 && box.height <= 112) break;
      if (Date.now() > by) throw new Error(`her picture is ${JSON.stringify(box)}`);
    }
    if (process.env.SHOTS) await umit.page.screenshot({ path: `${process.env.SHOTS}/own-upright.png` });
    await button(umit.page, "Camera off").locator("visible=true").first().tap({ timeout: 5000 });
    await own.waitFor({ state: "detached", timeout: 5000 });
    expect(await feed.getByText("can't see this").count()).toBe(0);
    await umit.page.evaluate(() => {
      navigator.mediaDevices.getUserMedia = async () => new AudioContext().createMediaStreamDestination().stream;
    });
    // Her last words come only once she is in the next call: they are not that one's.
    let written!: () => void;
    sttWaits = new Promise((resolve) => (written = resolve));
    const asked = sttAsked;
    await button(umit.page, "Your microphone is off: turn it on").first().tap();
    while (sttAsked === asked) await Bun.sleep(50);
    await feed.getByRole("button", { name: "Hang up", exact: true }).tap();
    await feed.waitFor({ state: "hidden", timeout: 5000 });
    await umit.page.evaluate(() => {
      navigator.mediaDevices.getUserMedia = async () => new AudioContext().createMediaStreamDestination().stream;
    });
    await button(umit.page, "Call people in this room").tap({ timeout: 10_000 });
    await ask.getByRole("button", { name: "Call", exact: true }).tap({ timeout: 5000 });
    await feed.getByText("What is said shows here a moment later.").waitFor({ timeout: 5000 });
    const lines = async () => (await (await fetch(`${hub.url}/api/conversations/${room}/messages`, { headers: hub.as("umit") })).json() as { messages: { text: string }[] }).messages.filter((m) => m.text.includes("we ship on friday")).length;
    const before = await lines();
    written();
    sttWaits = undefined;
    while ((await lines()) === before) await Bun.sleep(50);
    await Bun.sleep(300);
    expect(await feed.locator(".call-said").count()).toBe(0);
    expect(umit.errors).toEqual([]);
  } finally {
    await umit.context.close();
    listener.connection.close();
  }
}, 60_000);
