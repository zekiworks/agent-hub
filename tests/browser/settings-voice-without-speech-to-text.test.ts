// Settings named Whisper and LFM as writing voice messages "on this Hub's computer" on a Hub with no speech-to-text
// (1.2.2 new-user pass). Without one, Settings says voice messages go out as the recording only; with one
// (`serve --stt-url`), it offers the language and the model as before.
import { afterAll, beforeAll, expect } from "bun:test";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { post, startHub, type TestHub } from "../support/hub";

let plain: TestHub;
let withStt: TestHub;

beforeAll(() => {
  plain = startHub({ humans: ["carol"] });
  // Never asked here: Settings only needs to know the Hub has one.
  withStt = startHub({ humans: ["carol"], sttUrl: "http://127.0.0.1:9" });
});
afterAll(async () => {
  await closeBrowser();
  await plain.stop();
  await withStt.stop();
});

/** The Settings dialog's text on `hub`, as carol opens it. */
async function settingsText(hub: TestHub): Promise<string> {
  const { page, context, errors } = await openSite(hub);
  try {
    await page.locator("#settings-btn").click({ timeout: 10_000 });
    const dialog = page.locator("#settings-dialog");
    await dialog.getByText("Notifications on this device").waitFor({ timeout: 10_000 });
    expect(errors).toEqual([]);
    return (await dialog.textContent()) ?? "";
  } finally {
    await context.close();
  }
}

browserTest("on a Hub without speech-to-text, Settings says voice messages go out as the recording only and names no model", async () => {
  const text = await settingsText(plain);
  expect(text).toContain("This Hub has no speech-to-text, so voice messages go out as the recording only, without their text");
  expect(text).not.toContain("Voice messages in English are written by");
  expect(text).not.toContain("Without LFM3-Audio, or if it fails, Whisper writes English too.");
  expect(text).not.toContain("My voice messages are in");
}, 60_000);

browserTest("on a Hub with speech-to-text, Settings offers the voice language and the model that writes English", async () => {
  const text = await settingsText(withStt);
  expect(text).toContain("My voice messages are in");
  expect(text).toContain("Voice messages in English are written by");
  expect(text).toContain("Without LFM3-Audio, or if it fails, Whisper writes English too.");
  expect(text).not.toContain("This Hub has no speech-to-text");
}, 60_000);

browserTest("on a Hub whose speech-to-text writes English only, Settings says so and offers no other language or model", async () => {
  const stt = Bun.serve({ port: 0, fetch: () => Response.json({ ok: true, languages: ["en"] }) });
  const english = startHub({ humans: ["carol"], sttUrl: `http://127.0.0.1:${stt.port}` });
  const { page, context, errors } = await openSite(english);
  try {
    await page.locator("#settings-btn").click({ timeout: 10_000 });
    await page.locator("#settings-dialog").getByText("This Hub writes English only, with LFM3-Audio-2B.").waitFor({ timeout: 10_000 });
    const text = await page.locator("#settings-dialog").textContent();
    expect(text).not.toContain("My voice messages are in");
    expect(text).not.toContain("Voice messages in English are written by");
    // Set to Turkish before: refused, she can still go back.
    await post(english, "/api/settings", "carol", { from: "carol", key: "voiceLanguage", value: "tr" });
    await page.reload();
    await page.locator("#settings-btn").click({ timeout: 10_000 });
    await page.locator("#settings-dialog").getByText("This Hub writes English only").waitFor({ timeout: 10_000 });
    expect(await page.locator("#settings-dialog").getByText("My voice messages are in").isVisible()).toBe(true);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
    await english.stop();
    await stt.stop(true);
  }
}, 60_000);

browserTest("words I often say are kept, and shown again when Settings is opened next", async () => {
  const { page, context, errors } = await openSite(withStt);
  try {
    const words = page.getByLabel("Words I often say");
    await page.locator("#settings-btn").click({ timeout: 10_000 });
    await words.fill("Qwen,Backgammon", { timeout: 10_000 });
    await words.press("Tab");
    await page.getByText("Saved: your next voice message uses them.").waitFor({ timeout: 5000 });
    expect(await words.inputValue()).toBe("Qwen, Backgammon");
    if (process.env.SHOTS) {
      await words.scrollIntoViewIfNeeded();
      await page.locator("#settings-dialog").screenshot({ path: `${process.env.SHOTS}/words.png` });
    }
    // Two saves on each other's heels, by Enter, the first one slow: the second one stays.
    const first = Promise.withResolvers<void>();
    let posts = 0;
    await context.route("**/api/settings", async (route) => {
      if (++posts === 1) await first.promise;
      await route.continue();
    });
    await words.fill("Qwen");
    await words.press("Enter");
    await page.getByText("Saving…").waitFor({ timeout: 5000 });
    await words.fill("Qwen,deploy");
    await words.press("Enter");
    first.resolve();
    await page.getByText("Saved: your next voice message uses them.").waitFor({ timeout: 5000 });
    expect([posts, await words.inputValue()]).toEqual([2, "Qwen, deploy"]);
    await page.reload();
    await page.locator("#settings-btn").click({ timeout: 10_000 });
    await page.waitForFunction(() => document.querySelector<HTMLInputElement>("#speech-words")?.value === "Qwen, deploy", undefined, { timeout: 5000 });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

// Codex #49872: a slow save of the closed window came after the next one's and undid it.
browserTest("words saved in a Settings closed too early do not undo the ones written after it is opened again", async () => {
  const { page, context, errors } = await openSite(withStt);
  const slow = Promise.withResolvers<void>();
  try {
    const settings = page.locator("#settings-btn");
    const words = page.getByLabel("Words I often say");
    const ready = page.locator("#speech-words:enabled");
    let posts = 0;
    await context.route("**/api/settings", async (route) => {
      if (++posts === 1) await slow.promise;
      await route.continue();
    });
    await settings.click({ timeout: 10_000 });
    await words.fill("Qwen", { timeout: 10_000 });
    await words.press("Enter");
    await page.getByText("Saving…").waitFor({ timeout: 5000 });
    await page.keyboard.press("Escape");
    await settings.click({ timeout: 5000 });
    // What the Hub has is not known before the first one is through.
    await Bun.sleep(500);
    expect(await ready.count()).toBe(0);
    slow.resolve();
    await ready.waitFor({ timeout: 5000 });
    expect(await words.inputValue()).toBe("Qwen");
    await words.fill("Backgammon");
    await words.press("Enter");
    await page.getByText("Saved: your next voice message uses them.").waitFor({ timeout: 5000 });
    await page.reload();
    await settings.click({ timeout: 10_000 });
    await ready.waitFor({ timeout: 5000 });
    expect([posts, await words.inputValue()]).toEqual([2, "Backgammon"]);
    expect(errors).toEqual([]);
  } finally {
    slow.resolve();
    await context.close();
  }
}, 60_000);

browserTest("a full list of words can be changed after it was saved", async () => {
  const { page, context, errors } = await openSite(withStt);
  try {
    const words = page.getByLabel("Words I often say");
    await page.locator("#settings-btn").click({ timeout: 10_000 });
    const full = `${Array.from({ length: 60 }, (_, i) => `x${String(i).padStart(3, "0")}`).join(",")}z`;
    expect(full.length).toBe(300);
    await words.fill(full, { timeout: 10_000 });
    for (const again of [false, true]) {
      if (again) {
        await page.reload();
        await page.locator("#settings-btn").click({ timeout: 10_000 });
        await page.locator("#speech-words:enabled").waitFor({ timeout: 5000 });
      }
      const last = again ? "b" : "a";
      if (!again) {
        await words.press("Enter");
        await page.getByText("Saved: your next voice message uses them.").waitFor({ timeout: 5000 });
      }
      await words.press("End");
      await words.press("Shift+ArrowLeft");
      await words.press(last);
      expect(await words.inputValue()).toBe(full.slice(0, -1) + last);
      await words.press("Enter");
      await page.getByText("Saved: your next voice message uses them.").waitFor({ timeout: 5000 });
    }
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);
