// A voice call as two people have it (Can #40083): 📞 on a person's row, Join on the other's page, each hearing the other
// through the page's own microphone and speaker code, and ⏻ beside PEOPLE. Chrome's test microphone beeps.
import { afterAll, beforeAll, expect } from "bun:test";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core";
import { browserTest, chromePath } from "../support/browser";
import { post, startHub, type TestHub } from "../support/hub";

let hub: TestHub;
let chrome: Browser;
const stt = Bun.serve({ port: 0, fetch: () => Response.json({ text: "we ship on friday", language: "en", duration: 1 }) });
beforeAll(async () => {
  // A test's pages go without a word: their call is over soon after, not in the next test.
  hub = startHub({ humans: ["can", "umit", "zarife"], calls: { lostMs: 1000 }, sttUrl: `http://127.0.0.1:${stt.port}` });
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
});

interface Someone {
  page: Page;
  context: BrowserContext;
  errors: string[];
  /** How loud the page's speaker has been at its loudest since asked. */
  loudest(ms: number): Promise<number>;
  live(): Promise<number>;
}

/** `person`'s page. What it plays and the microphones it holds are watched from inside the page. */
async function open(person: string, phone = false): Promise<Someone> {
  const context = await chrome.newContext({ viewport: phone ? { width: 390, height: 800 } : { width: 1280, height: 900 }, isMobile: phone, hasTouch: phone, permissions: ["microphone"] });
  await context.addInitScript(
    ([session, me]) => {
      if (window !== window.top) return;
      localStorage.setItem("agent-bus.session", session!);
      localStorage.setItem("agent-bus.profile", me!);
      const w = window as unknown as { tracks: MediaStreamTrack[]; meters: AnalyserNode[] };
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
    await umit.page.locator(".call-with", { hasText: "can (muted)" }).first().waitFor({ timeout: 5000 });
    await umit.page.waitForTimeout(600);
    expect(await umit.loudest(1500)).toBeLessThan(0.01);
    // In a call, 🎤 records nothing.
    await can.page.locator("#people-list .side-item").first().click();
    await can.page.locator("#voice-btn").click();
    await can.page.getByText("You are in a call, which has the microphone.").waitFor({ timeout: 5000 });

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
    // Into a room: the sidebar with ⏻ is gone from the screen.
    await umit.page.locator("#people-list .side-item").first().tap();
    const bar = umit.page.locator(".call-bar");
    await bar.getByRole("button", { name: "Hang up" }).tap({ timeout: 5000 });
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
    for (const { page } of [can, umit]) {
      await page.locator("#conv-settings-btn").click({ timeout: 10_000, trial: true });
      await page.locator("#conv-files-btn").click({ timeout: 5000, trial: true });
      await button(page, "Call everyone in this room").click({ timeout: 5000, trial: true });
    }
    await umit.page.locator("#conv-more-btn").tap();
    await umit.page.getByRole("menuitem", { name: "Call everyone here…" }).waitFor({ timeout: 5000 });
    await umit.page.keyboard.press("Escape");
    await button(can.page, "Call everyone in this room").click({ timeout: 10_000 });
    const ask = can.page.getByRole("dialog").filter({ hasText: "is written into this room" });
    await ask.getByRole("button", { name: "Call", exact: true }).click({ timeout: 5000 });
    const prompt = umit.page.getByRole("alertdialog", { name: /can is calling #launch/ });
    await prompt.getByText("written into the room").waitFor({ timeout: 10_000 });
    // The button beside his name is for a private call: it does not take her into this one.
    await umit.page.evaluate(() => document.querySelector<HTMLButtonElement>('#people-list button[aria-label="Call can"]')!.click());
    await umit.page.getByText("Press Join or Not now in that prompt first.").waitFor({ timeout: 5000 });
    expect(await umit.live()).toBe(0);
    await prompt.getByRole("button", { name: "Join" }).click();
    await can.page.locator("#call-line", { hasText: "written down there" }).waitFor({ timeout: 10_000 });
    const opening = can.page.locator("#message-list li", { hasText: "can started a call in this room" }).first();
    await opening.waitFor({ timeout: 5000 });
    expect(await opening.locator(".msg-delete-btn").count()).toBe(0);
    // The button that called the room also leaves it.
    await umit.page.goto(`${hub.url}/#/c/${room}`);
    await button(umit.page, "Hang up this room's call").click({ timeout: 5000, trial: true });
    await umit.page.locator("#conv-more-btn").tap();
    await umit.page.getByRole("menuitem", { name: "Hang up" }).waitFor({ timeout: 5000 });
    await umit.page.keyboard.press("Escape");
    await button(can.page, "Hang up this room's call").click({ timeout: 5000 });
    await can.page.locator("#call-line").waitFor({ state: "hidden", timeout: 5000 });
    expect(await can.live()).toBe(0);
    await button(can.page, "Call everyone in this room").waitFor({ timeout: 5000 });
    expect([...can.errors, ...umit.errors]).toEqual([]);
  } finally {
    await can.context.close();
    await umit.context.close();
  }
}, 60_000);
