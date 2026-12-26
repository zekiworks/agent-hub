// An iPhone Home Screen app that refuses the microphone without asking offers "Reload Agent Hub now and tap 🎤 again".
// Whether that reload helps was never known (#31833): the page now reports it by itself. A refusal in a page the
// button started says the reload did not help; the first microphone that opens there says it did, once.
import { afterAll, beforeAll, expect } from "bun:test";
import type { Page } from "playwright-core";
import { browser, browserTest, closeBrowser } from "../support/browser";
import { startHub, type TestHub } from "../support/hub";

const IPHONE_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.7 Mobile/15E148 Safari/604.1";

let hub: TestHub;
beforeAll(async () => {
  hub = startHub({ humans: ["maya"] });
  for (const asset of ["/", "/app.js", "/styles.css"]) await (await fetch(`${hub.url}${asset}`)).arrayBuffer();
});
afterAll(async () => {
  await closeBrowser();
  await hub.stop();
});

async function press(page: Page, name: RegExp): Promise<void> {
  // The buttons are drawn before the page knows who is signed in, and 🎤 does nothing until then: the room's title
  // comes with it. A slow start in CI lost the press.
  await page.waitForFunction(() => document.getElementById("conv-title")?.textContent, undefined, { timeout: 10_000 });
  const button = page.getByRole("button", { name }).filter({ visible: true }).first();
  await button.waitFor({ state: "visible", timeout: 10_000 });
  const box = (await button.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.waitForTimeout(80);
  await page.mouse.up();
}

browserTest("the page reports whether the microphone reload button helped_case33171", async () => {
  const context = await (await browser()).newContext({ viewport: { width: 390, height: 750 }, userAgent: IPHONE_UA, isMobile: true, hasTouch: true });
  try {
    await context.addInitScript((session) => {
      localStorage.setItem("agent-bus.session", session);
      localStorage.setItem("agent-bus.profile", "maya");
      Object.defineProperty(navigator, "vendor", { get: () => "Apple Computer, Inc." });
      Object.defineProperty(navigator, "maxTouchPoints", { get: () => 5 });
      Object.defineProperty(navigator, "standalone", { get: () => true });
      // iOS's case: the permission still says "prompt", yet the microphone is refused without a question, until the
      // test lets it open (a sessionStorage switch, which survives the reload as the page's own mark does).
      Object.defineProperty(navigator, "permissions", { value: { query: async () => ({ state: "prompt" }) }, configurable: true });
      const md = {
        enumerateDevices: async () => [] as MediaDeviceInfo[],
        addEventListener: () => {},
        removeEventListener: () => {},
        getUserMedia: async () => {
          if (sessionStorage.getItem("test.micOpens") !== "1") {
            // After the reload the refusal takes as long as a question read and answered (Ümit #42753).
            if (sessionStorage.getItem("test.slow")) await new Promise((resolve) => setTimeout(resolve, 900));
            throw new DOMException("The request is not allowed", "NotAllowedError");
          }
          const ctx = new AudioContext();
          const osc = ctx.createOscillator();
          const dest = ctx.createMediaStreamDestination();
          osc.connect(dest);
          osc.start();
          return dest.stream;
        },
      };
      Object.defineProperty(navigator, "mediaDevices", { value: md, configurable: true });
    }, hub.session("maya") ?? "");
    const reports: string[] = [];
    await context.route((url) => url.pathname === "/api/bug-reports", async (route) => {
      reports.push(String((route.request().postDataJSON() as { text: string }).text));
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ sent: true }) });
    });
    const voiceReports = () => reports.filter((r) => r.startsWith("Voice:"));
    const reportCount = async (n: number) => {
      const end = Date.now() + 5_000;
      while (voiceReports().length < n && Date.now() < end) await Bun.sleep(50);
      return voiceReports().length;
    };
    const page = await context.newPage();
    await page.goto(`${hub.url}/#/c/all`);
    const reload = page.getByRole("button", { name: "Reload Agent Hub now and tap 🎤 again" });

    // Refused in a page opened normally.
    await press(page, /^Voice message$/);
    expect(await reportCount(1)).toBe(1);
    expect(voiceReports()[0]).toContain("microphone refused");
    expect(voiceReports()[0]).toContain("page started by the reload button no");
    const refusedAfter = (report: string) => Number(/refused (\d+) ms after the request/.exec(report)?.[1]);
    expect(refusedAfter(voiceReports()[0]!)).toBeLessThan(600);
    await page.evaluate(() => sessionStorage.setItem("test.slow", "1"));

    // Reloaded with the button, and refused again: the reload did not help.
    await reload.click();
    await page.waitForLoadState("load");
    await press(page, /^Voice message$/);
    expect(await reportCount(2)).toBe(2);
    expect(voiceReports()[1]).toContain("page started by the reload button yes");
    expect(voiceReports()[1]).toContain("(the reload did not help)");
    expect(refusedAfter(voiceReports()[1]!)).toBeGreaterThanOrEqual(890);

    // Reloaded with the button, and this time the microphone opens: said once, not for later openings.
    await page.evaluate(() => sessionStorage.setItem("test.micOpens", "1"));
    await reload.click();
    await page.waitForLoadState("load");
    await press(page, /^Voice message$/);
    expect(await reportCount(3)).toBe(3);
    expect(voiceReports()[2]).toContain('the microphone opened after the "Reload Agent Hub now" button');
    await page.keyboard.press("Escape");
    await page.waitForTimeout(500);
    await press(page, /^Voice message$/);
    await page.waitForTimeout(1_000);
    await page.keyboard.press("Escape");
    expect(voiceReports()).toHaveLength(3);
  } finally {
    await context.close();
  }
}, 40_000);

browserTest("a microphone refused though it is allowed is asked for once more; refused again, the page says that another app may have it (Ümit #44111)", async () => {
  const context = await (await browser()).newContext({ viewport: { width: 390, height: 750 }, userAgent: IPHONE_UA, isMobile: true, hasTouch: true });
  try {
    await context.addInitScript((session) => {
      localStorage.setItem("agent-bus.session", session);
      localStorage.setItem("agent-bus.profile", "maya");
      Object.defineProperty(navigator, "vendor", { get: () => "Apple Computer, Inc." });
      Object.defineProperty(navigator, "standalone", { get: () => true });
      Object.defineProperty(navigator, "permissions", { value: { query: async () => ({ state: "granted" }) }, configurable: true });
      const w = window as unknown as { asked: number; refuse: number };
      Object.assign(w, { asked: 0, refuse: 2 });
      const getUserMedia = async () => {
        w.asked++;
        if (w.refuse-- > 0) throw new DOMException("The request is not allowed", "NotAllowedError");
        const audio = new AudioContext();
        const tone = audio.createOscillator();
        const out = audio.createMediaStreamDestination();
        tone.connect(out);
        tone.start();
        return out.stream;
      };
      Object.defineProperty(navigator, "mediaDevices", { value: { enumerateDevices: async () => [], addEventListener() {}, removeEventListener() {}, getUserMedia }, configurable: true });
    }, hub.session("maya") ?? "");
    const page = await context.newPage();
    await page.goto(`${hub.url}/#/c/all`);
    const asked = () => page.evaluate(() => (window as unknown as { asked: number }).asked);
    await press(page, /^Voice message/);
    await page.getByText("your device refused the microphone, though Agent Hub may use it").waitFor({ timeout: 5_000 });
    await page.getByRole("button", { name: "Reload Agent Hub now and tap 🎤 again" }).waitFor({ timeout: 5_000 });
    expect(await asked()).toBe(2);
    // Cancelled before the second try: none is made, and no refusal is told (Codex #44151).
    await page.evaluate(() => Object.assign(window, { asked: 0, refuse: 2 }));
    await press(page, /^Voice message/);
    await page.waitForFunction(() => (window as unknown as { asked: number }).asked === 1, undefined, { timeout: 5_000, polling: 10 });
    await page.keyboard.press("Escape");
    await page.getByText("Not recorded: cancelled while the microphone was opening.").waitFor({ timeout: 5_000 });
    await Bun.sleep(600);
    expect([await asked(), await page.getByText("refused the microphone").count()]).toEqual([1, 0]);
    await page.evaluate(() => Object.assign(window, { asked: 0, refuse: 1 }));
    await press(page, /^Voice message/);
    await page.locator("#voice-rec:not(.waiting)").waitFor({ timeout: 10_000 });
    expect(await asked()).toBe(2);
    await page.keyboard.press("Escape");

    // Another box, with a microphone chosen in Settings: refused, no other one is asked for in its place, least of all
    // once the box is closed (Codex #44226).
    await page.setViewportSize({ width: 1200, height: 800 });
    await page.evaluate(() => (localStorage.setItem("agent-bus.microphone", "myMic"), Object.assign(window, { asked: 0, refuse: 9 })));
    await page.getByRole("button", { name: "+ Room" }).click();
    const dictate = page.locator("dialog[open] .dictate-btn").first();
    await dictate.click();
    await page.waitForFunction(() => (window as unknown as { asked: number }).asked === 1, undefined, { timeout: 5_000, polling: 10 });
    await page.keyboard.press("Escape");
    await page.locator("dialog[open]").waitFor({ state: "hidden", timeout: 5_000 });
    await Bun.sleep(700);
    expect(await asked()).toBe(1);
    await page.getByRole("button", { name: "+ Room" }).click();
    await dictate.click();
    await page.locator("dialog[open]").getByText("your device refused the microphone").waitFor({ timeout: 5_000 });
    expect(await asked()).toBe(3);
  } finally {
    await context.close();
  }
}, 40_000);
