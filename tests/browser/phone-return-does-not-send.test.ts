// On a phone the keyboard's Return key sends neither a half-written message nor a running voice recording; only the
// Send button does. On a desktop Enter still sends.
import { afterAll, beforeAll, expect } from "bun:test";
import { chromium, type Browser, type Page } from "playwright-core";
import { browserTest, chromePath } from "../support/browser";
import { startHub, type TestHub } from "../support/hub";

let hub: TestHub;
let browser: Browser;
beforeAll(async () => {
  hub = startHub({ humans: ["maya", "bob"] });
  // Chrome's fake microphone, so recording is real and needs no permission prompt.
  if (chromePath) {
    browser = await chromium.launch({
      executablePath: chromePath,
      args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"],
    });
  }
});
afterAll(async () => {
  await browser?.close();
  await hub.stop();
});

interface Posted {
  text: string;
  files: number;
}

/** Every message in the shared room, as the Hub stores it. */
async function posted(): Promise<Posted[]> {
  const res = await fetch(`${hub.url}/api/conversations/all/messages`, { headers: hub.as("maya") });
  const body = (await res.json()) as { messages?: { text?: string; files?: unknown[] }[] };
  return (body.messages ?? []).map((m) => ({ text: m.text ?? "", files: (m.files ?? []).length }));
}

/** Waits until the room holds `count` messages (or `ms` passed) and returns them. */
async function settle(count: number, ms: number): Promise<Posted[]> {
  const until = Date.now() + ms;
  let seen = await posted();
  while (seen.length < count && Date.now() < until) {
    await Bun.sleep(100);
    seen = await posted();
  }
  return seen;
}

/** The website as maya in the shared room, on a phone or a desktop. */
async function open(phone: boolean): Promise<Page> {
  const context = await browser.newContext({
    viewport: phone ? { width: 390, height: 800 } : { width: 1280, height: 900 },
    isMobile: phone,
    hasTouch: phone,
  });
  await context.grantPermissions(["microphone"], { origin: hub.url });
  const session = hub.session("maya");
  await context.addInitScript((s) => {
    if (s) localStorage.setItem("agent-bus.session", s);
    localStorage.setItem("agent-bus.profile", "maya");
  }, session ?? "");
  // Speech-to-text is not what this is about: it answers at once.
  await context.route((url) => /^\/api\/files\/[^/]+\/transcript$/.test(url.pathname), (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ text: "spoken" }) }),
  );
  const page = await context.newPage();
  await page.goto(`${hub.url}/#/c/all`);
  await messageBox(page).waitFor();
  await page.waitForLoadState("networkidle");
  return page;
}

// The box stays found while the recording panel covers it.
const messageBox = (page: Page) => page.getByRole("textbox", { name: /^Message/, includeHidden: true });
const sendButton = (page: Page) => page.getByRole("button", { name: "Send", exact: true });

browserTest("Return on a phone keeps a half-written message and a running recording unsent_case111", async () => {
  const before = (await posted()).length;
  const page = await open(true);
  try {
    // A half-written message: Return does not send it.
    await messageBox(page).tap();
    await page.keyboard.type("Half written");
    await page.keyboard.press("Enter");
    await page.waitForTimeout(800);
    expect((await posted()).length).toBe(before);
    expect(await messageBox(page).inputValue()).toStartWith("Half written");

    // Send does.
    await sendButton(page).tap();
    const afterSend = await settle(before + 1, 5_000);
    expect(afterSend.length).toBe(before + 1);
    expect(afterSend.at(-1)!.text).toStartWith("Half written");

    // A recording started with a click: Return in the box sends neither it nor the draft.
    await messageBox(page).fill("draft");
    await page.getByRole("button", { name: /^Voice message/ }).click();
    await page.waitForTimeout(1_500); // speaking
    await messageBox(page).evaluate((el) => {
      (el as HTMLElement).focus();
      el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, bubbles: true, cancelable: true }));
    });
    await page.waitForTimeout(4_000);
    expect((await posted()).length).toBe(before + 1);

    // The recording was still running: Send sends it as a voice message.
    await page.getByRole("button", { name: /^Send/ }).click();
    const until = Date.now() + 10_000;
    let afterVoice = await posted();
    while (!afterVoice.some((m) => m.files > 0) && Date.now() < until) {
      await Bun.sleep(100);
      afterVoice = await posted();
    }
    expect(afterVoice.slice(before + 1).map((m) => m.files)).toContain(1);
  } finally {
    await page.context().close();
  }
}, 30_000);

browserTest("Enter on a desktop still sends the message_case111", async () => {
  const before = (await posted()).length;
  const page = await open(false);
  try {
    await messageBox(page).click();
    await page.keyboard.type("From the desk");
    await page.keyboard.press("Enter");
    const after = await settle(before + 1, 5_000);
    expect(after.length).toBe(before + 1);
    expect(after.at(-1)!.text).toBe("From the desk");
  } finally {
    await page.context().close();
  }
}, 30_000);
