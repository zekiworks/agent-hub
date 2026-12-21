// Settings named Whisper and LFM as writing voice messages "on this Hub's computer" on a Hub with no speech-to-text
// (1.2.2 new-user pass). Without one, Settings says voice messages go out as the recording only; with one
// (`serve --stt-url`), it offers the language and the model as before.
import { afterAll, beforeAll, expect } from "bun:test";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { startHub, type TestHub } from "../support/hub";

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
