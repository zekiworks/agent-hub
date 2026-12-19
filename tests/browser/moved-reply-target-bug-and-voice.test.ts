// A reply goes only where its box said (Codex #35131, #35197): a bug's comment and a voice reply whose message moved to
// another room while they were on their way are not sent; the comment keeps its text and files and a warning above
// it names the new room until it is sent (the box has no To: line: Ümit #35351; Codex #35354, #35379), and the
// recording is kept and goes there only once she confirms that room.
import { afterAll, beforeAll, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { MessagesResponse, PostMessageResponse } from "@agent-bus/protocol";
import type { BrowserContext } from "playwright-core";
import { startTaskExtension, type TaskExtension } from "../helpers";
import { browser, browserTest, closeBrowser, openSite } from "../support/browser";
import { post, startHub, type TestHub } from "../support/hub";

let dataDir: string;
let taskExt: TaskExtension;
let hub: TestHub;
let web: string;
let ops: string;

beforeAll(async () => {
  dataDir = mkdtempSync(path.join(tmpdir(), "moved-reply-target-"));
  taskExt = await startTaskExtension(dataDir);
  hub = startHub({ humans: ["carol", "maya"], dataDir, taskExtension: taskExt.url });
  web = (await post<PostMessageResponse>(hub, "/api/messages", "carol", { from: "carol", to: "@@web", text: "the web app" })).conversation.id;
  ops = (await post<PostMessageResponse>(hub, "/api/messages", "carol", { from: "carol", to: "@@ops", text: "operations" })).conversation.id;
  for (const [id, title] of [[web, "Web app"], [ops, "Ops"]] as const) {
    await post(hub, `/api/conversations/${id}/project`, "carol", { from: "carol", title });
    await post(hub, `/api/conversations/${id}/members`, "carol", { from: "carol", ids: ["maya"] });
  }
});
afterAll(async () => {
  await closeBrowser();
  await hub?.stop();
  await taskExt?.stop();
  rmSync(dataDir, { recursive: true, force: true });
});

/** Holds every file upload of `context` until `release()`; `started` resolves once one is waiting. */
async function holdUploads(context: BrowserContext): Promise<{ started: Promise<void>; release: () => void }> {
  const { promise: started, resolve: start } = Promise.withResolvers<void>();
  const { promise: released, resolve: release } = Promise.withResolvers<void>();
  await context.route((url) => url.pathname === "/api/files", async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    start();
    await released;
    await route.continue();
  });
  return { started, release };
}

/** `check` once it holds within `ms` (the Hub has what was sent), else its last answer. */
async function eventually(check: () => Promise<boolean>, ms = 10_000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return true;
    await Bun.sleep(100);
  }
  return check();
}

const threadTexts = async (conversation: string, root: number): Promise<string[]> =>
  ((await (await fetch(`${hub.url}/api/conversations/${conversation}/threads/${root}/messages`, { headers: hub.as("carol") })).json()) as MessagesResponse).messages.map((m) => m.text);

browserTest("a bug's comment whose bug moved to another room during its upload is not sent; text and files stay, a warning names the new room while she edits it, and Send posts it there once", async () => {
  const bug = (await post<PostMessageResponse>(hub, "/api/messages", "carol", { from: "carol", conversationId: web, text: "Login fails on Safari", task: { type: "bug" } })).message.seq;
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${web}`, width: 1400 });
  try {
    const uploads = await holdUploads(context);
    await page.getByRole("button", { name: "Bugs", exact: true }).locator("visible=true").first().click({ timeout: 10_000 });
    await page.locator(".bug-title", { hasText: "Login fails on Safari" }).click();
    const form = page.locator(".bug-reply");
    expect(await form.locator(".send-dest").count()).toBe(0);
    const chooser = page.waitForEvent("filechooser");
    await form.getByRole("button", { name: "Attach files" }).click();
    await (await chooser).setFiles({ name: "trace.txt", mimeType: "text/plain", buffer: Buffer.from("stack trace\n") });
    const area = page.getByLabel("Comment on this bug");
    await area.fill("Trace attached.");
    await page.getByRole("button", { name: "Send comment", exact: true }).click();
    await uploads.started;
    // The bug goes to @@ops while its file uploads.
    await post(hub, `/api/messages/${bug}/move-thread`, "carol", { from: "carol", toConversationId: ops });
    uploads.release();
    const warning = `#${bug} moved to Ops › Login fails on Safari while you were writing. Your comment and files are still here; Send posts it there.`;
    const moved = form.locator(".bug-moved");
    await moved.filter({ hasText: "Send posts it there." }).waitFor({ timeout: 10_000 });
    expect({
      text: await area.inputValue(),
      files: await form.locator(".new-thread-files li").allTextContents(),
      moved: await moved.textContent(),
      sent: (await threadTexts(ops, bug)).includes("Trace attached."),
    }).toEqual({ text: "Trace attached.", files: ["📎 trace.txt ✕"], moved: warning, sent: false });
    // She edits it: the warning stays (Codex #35379: the next keystroke cleared the only line naming @@ops).
    await area.press("End");
    await area.pressSequentially(" Safari 18 only.");
    expect({ moved: await moved.textContent(), visible: await moved.isVisible() }).toEqual({ moved: warning, visible: true });
    // Send again: it goes to the room the warning names, once.
    await page.getByRole("button", { name: "Send comment", exact: true }).click();
    const edited = "Trace attached. Safari 18 only.";
    expect(await eventually(async () => (await threadTexts(ops, bug)).includes(edited))).toBe(true);
    await Bun.sleep(500);
    expect((await threadTexts(ops, bug)).filter((text) => text.startsWith("Trace attached."))).toEqual([edited]);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("a voice reply whose message moved to another room while it uploaded is kept, and goes there alone only once she confirms it; both boxes keep their files", async () => {
  const root = (await post<PostMessageResponse>(hub, "/api/messages", "maya", { from: "maya", conversationId: web, text: "Mic test plan" })).message.seq;
  await post(hub, `/api/messages/${root}/title`, "maya", { from: "maya", title: "Mics" });
  const asked = (await post<PostMessageResponse>(hub, "/api/messages", "maya", { from: "maya", replyToSeq: root, text: "Which mic for the demo?" })).message.seq;
  const context = await (await browser()).newContext({ viewport: { width: 1280, height: 900 } });
  const session = hub.session("carol");
  await context.addInitScript((s) => {
    if (s) localStorage.setItem("agent-bus.session", s);
    localStorage.setItem("agent-bus.profile", "carol");
    // A microphone with a steady tone, so the hold records sound.
    const mic = async () => {
      const ac = new AudioContext();
      await ac.resume().catch(() => {});
      const dest = ac.createMediaStreamDestination();
      const osc = ac.createOscillator();
      const level = ac.createGain();
      level.gain.value = 0.5;
      osc.connect(level).connect(dest);
      osc.start();
      return dest.stream;
    };
    if (!navigator.mediaDevices) Object.defineProperty(navigator, "mediaDevices", { value: {}, configurable: true });
    (navigator.mediaDevices as { getUserMedia: unknown }).getUserMedia = mic;
    const start = MediaRecorder.prototype.start;
    MediaRecorder.prototype.start = function (this: MediaRecorder, ...args: [number?]) {
      (window as unknown as { recordingStarted?: boolean }).recordingStarted = true;
      return start.apply(this, args);
    };
  }, session ?? "");
  const uploads = await holdUploads(context);
  await context.route((url) => /^\/api\/files\/[^/]+\/transcript$/.test(url.pathname), (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ text: "the usb one" }) }),
  );
  // What the page posted (Codex #35228: the files that went with the recording).
  const posts: Array<{ fileIds?: string[] }> = [];
  await context.route((url) => url.pathname === "/api/messages", async (route) => {
    if (route.request().method() === "POST") posts.push(JSON.parse(route.request().postData() ?? "{}"));
    await route.continue();
  });
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  const stage = (name: string) => page.locator("#file-input").setInputFiles({ name, mimeType: "text/plain", buffer: Buffer.from(`${name}\n`) });
  const staged = () => page.locator("#staged-files").evaluate((list: HTMLElement) => (list.hidden ? "" : (list.textContent ?? "")));
  const open = async (id: string, shows: string) => {
    await page.evaluate((hash) => (location.hash = hash), `#/c/${id}`);
    await page.getByText(shows, { exact: true }).first().waitFor({ timeout: 10_000 });
  };
  try {
    await page.goto(`${hub.url}/#/c/${ops}`);
    await page.getByText("operations", { exact: true }).first().waitFor({ timeout: 10_000 });
    await page.waitForLoadState("networkidle");
    // A file waits in @@ops's box, another in @@web's, where she records.
    await stage("ops-draft.txt");
    await open(web, "Which mic for the demo?");
    await stage("web-shot.txt");
    const message = page.locator("li").filter({ hasText: "Which mic for the demo?" }).first();
    await message.hover();
    await message.getByTitle(/^Reply to (this|the whole) message/).click();
    // Hold to talk for a moment of speech, then let go: it uploads (held).
    const box = (await page.getByTitle(/^Voice message/).boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.waitForFunction(() => (window as unknown as { recordingStarted?: boolean }).recordingStarted === true, null, { timeout: 5_000 });
    await page.waitForTimeout(1_500);
    await page.mouse.up();
    await uploads.started;
    // The thread goes to @@ops meanwhile.
    await post(hub, `/api/messages/${root}/move-thread`, "maya", { from: "maya", toConversationId: ops });
    uploads.release();
    const confirm = page.getByRole("button", { name: "Send it to Ops › Mics" });
    await confirm.waitFor({ timeout: 10_000 });
    const offer = await page.locator("#voice-bar").textContent();
    expect((await threadTexts(ops, root)).some((text) => text.startsWith("🎤"))).toBe(false);
    // Confirmed: it goes there, as a reply to the message, the recording alone; neither box loses its file.
    await confirm.click();
    expect(await eventually(async () => (await threadTexts(ops, root)).includes("🎤 the usb one"))).toBe(true);
    const sent = ((await (await fetch(`${hub.url}/api/conversations/${ops}/threads/${root}/messages`, { headers: hub.as("carol") })).json()) as MessagesResponse).messages.find((m) => m.text === "🎤 the usb one");
    const webBox = await staged();
    await open(ops, "operations");
    const opsBox = await staged();
    expect({
      offer,
      postedFiles: posts.at(-1)?.fileIds?.length,
      sentFiles: sent?.files.map((f) => (f.name.startsWith("voice-") ? "the recording" : f.name)),
      webBox: webBox.includes("web-shot.txt"),
      opsBox: [opsBox.includes("ops-draft.txt"), opsBox.includes("web-shot.txt")],
    }).toEqual({
      offer: `Your voice message (${offer?.match(/\((\d+:\d\d)\)/)?.[1]}) was not sent: #${asked} moved to another conversation since you began this reply. Nothing was sent. #${asked} is now in Ops › Mics. The recording is kept until you choose. The file waiting with it stays in the message box of Web app. Send it to Ops › Mics · Discard`,
      postedFiles: 1,
      sentFiles: ["the recording"],
      webBox: true,
      opsBox: [true, false],
    });
    expect(errors).toEqual([]);
  } finally {
    uploads.release();
    await context.close();
  }
}, 60_000);
