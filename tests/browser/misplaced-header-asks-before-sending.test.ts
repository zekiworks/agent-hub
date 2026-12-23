// Ümit #35075: her "v3 room" message went to the wrong room. Before sending a message whose first line names a room or
// thread she always sends that line elsewhere, the website asks, from every box she writes in (the message box, a
// banner's reply, a bug's comment box; Codex #35131); Cancel keeps the text, OK sends it, and the message then says it
// may be in the wrong place, without saying where (Codex #35131: others read it too).
import { afterAll, beforeAll, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { PostMessageResponse } from "@agent-bus/protocol";
import type { Page } from "playwright-core";
import { startTaskExtension, type TaskExtension } from "../helpers";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { post, startHub, type TestHub } from "../support/hub";

// Each test has its own line: one sent anyway lands where the next test asks, and would blur that habit.
const question = (line: string) => `This starts "${line}", which you usually send to #Bench upgrades › v3medium and big models. Send here anyway?`;

let dataDir: string;
let taskExt: TaskExtension;
let hub: TestHub;
let decision: string;

beforeAll(async () => {
  dataDir = mkdtempSync(path.join(tmpdir(), "misplaced-browser-"));
  taskExt = await startTaskExtension(dataDir);
  hub = startHub({ humans: ["umit", "maya"], dataDir, taskExtension: taskExt.url });
  const as = (route: string, body: Record<string, unknown>) => post(hub, route, "umit", { from: "umit", ...body });
  const bench = (await as("/api/messages", { to: "#bench", text: "Bench starts." })).conversation.id as string;
  await as(`/api/conversations/${bench}/project`, { title: "Bench upgrades" });
  const root = (await as("/api/messages", { conversationId: bench, text: "Which big models?" })).message.seq as number;
  await as(`/api/messages/${root}/title`, { title: "v3medium and big models" });
  await as("/api/messages", { replyToSeq: root, text: "v3 room\nRun the 7B first." });
  await as("/api/messages", { replyToSeq: root, text: "v3 room\nThen the 13B." });
  for (const line of ["small models room", "windows thread", "slogan room"]) {
    for (const n of ["one", "two"]) await as("/api/messages", { replyToSeq: root, text: `${line}\n${n}` });
  }
  decision = (await as("/api/messages", { to: "#decision", text: "Decision models start." })).conversation.id as string;
  await as(`/api/conversations/${decision}/project`, { title: "decision models_new" });
});
afterAll(async () => {
  await closeBrowser();
  await hub?.stop();
  await taskExt?.stop();
  rmSync(dataDir, { recursive: true, force: true });
});

/**
 * The questions the page asks, each answered as it opens (Enter's key-up waits for an open question, so a press
 * resolves only once it is answered), Cancel until `answer.ok`; and the messages it posts.
 */
function watch(page: Page): { asked: string[]; posts: string[]; answer: { ok: boolean }; askedOnce: () => Promise<void> } {
  const asked: string[] = [];
  const posts: string[] = [];
  const answer = { ok: false };
  page.on("dialog", (dialog) => {
    asked.push(dialog.message());
    void (answer.ok ? dialog.accept() : dialog.dismiss());
  });
  page.on("request", (r) => {
    if (r.method() === "POST" && new URL(r.url()).pathname === "/api/messages") posts.push(r.postData() ?? "");
  });
  const askedOnce = async () => {
    for (let i = 0; i < 100 && asked.length === 0; i++) await page.waitForTimeout(50);
    // A moment for anything Cancel might still have sent.
    await page.waitForTimeout(300);
  };
  return { asked, posts, answer, askedOnce };
}

browserTest("sending a line she always sends to another room asks first: Cancel keeps the text, OK sends it with a warning on it", async () => {
  const { page, context, errors } = await openSite(hub, { human: "umit", hash: `#/c/${encodeURIComponent(decision)}` });
  try {
    const { asked, posts, answer, askedOnce } = watch(page);
    const box = page.getByRole("textbox", { name: "Message" });
    await page.getByText("Decision models start.").first().waitFor({ timeout: 10_000 });
    const text = "v3 room\nCompare the two runs.";
    await box.fill(text);
    await box.press("Enter");
    await askedOnce();
    expect(asked).toEqual([question("v3 room")]);
    expect(posts).toEqual([]);
    expect(await box.inputValue()).toBe(text);

    answer.ok = true;
    await box.press("Enter");
    const sent = page.locator("li.msg").filter({ hasText: "Compare the two runs." });
    await sent.waitFor({ timeout: 10_000 });
    expect(asked.length).toBe(2);
    expect(posts.length).toBe(1);
    // Where she usually sends it is not on the message: others read it too.
    expect(await sent.locator(".msg-misplaced").innerText()).toBe('⚠ May be in the wrong place: you usually send "v3 room" somewhere else');
    await page.waitForFunction(() => document.querySelector("textarea")?.value === "", null, { timeout: 5_000 });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 30_000);

browserTest("a reply typed in an answer banner asks the same before it goes, and Cancel keeps it in the banner", async () => {
  const { page, context, errors } = await openSite(hub, { human: "umit", width: 1440, height: 800, hash: `#/c/${encodeURIComponent(decision)}` });
  try {
    await page.waitForLoadState("networkidle");
    const { asked, posts, answer, askedOnce } = watch(page);
    await post(hub, "/api/messages", "maya", { from: "maya", to: "@umit", text: "Which runs first?" });
    const reply = page.getByTitle(/^Reply to @maya here/).first();
    await reply.waitFor({ timeout: 10_000 });
    await reply.click();
    await page.keyboard.type("small models room");
    await page.keyboard.press("Enter");
    await askedOnce();
    expect(asked).toEqual([question("small models room")]);
    expect(posts).toEqual([]);
    expect(await page.locator(".answer-toast-input").first().inputValue()).toBe("small models room");

    answer.ok = true;
    await page.keyboard.press("Enter");
    await page.getByText(/Sent to/).first().waitFor({ timeout: 5_000 });
    expect(posts.length).toBe(1);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 30_000);

browserTest("a comment on a bug's page asks the same before it goes, and Cancel keeps it in the comment box", async () => {
  await post<PostMessageResponse>(hub, "/api/messages", "umit", { from: "umit", conversationId: decision, text: "Scores differ between runs", task: { type: "bug" } });
  const { page, context, errors } = await openSite(hub, { human: "umit", hash: `#/c/${encodeURIComponent(decision)}`, width: 1400 });
  try {
    const { asked, posts, answer, askedOnce } = watch(page);
    await page.getByRole("button", { name: "Bugs", exact: true }).locator("visible=true").first().click({ timeout: 10_000 });
    await page.locator(".bug-title", { hasText: "Scores differ between runs" }).click();
    const comment = page.getByLabel("Comment on this bug");
    await comment.fill("windows thread");
    await page.getByRole("button", { name: "Send comment" }).click();
    await askedOnce();
    expect(asked).toEqual([question("windows thread")]);
    expect(posts).toEqual([]);
    expect(await comment.inputValue()).toBe("windows thread");

    answer.ok = true;
    await page.getByRole("button", { name: "Send comment" }).click();
    await page.getByRole("list", { name: "Comments" }).getByText("windows thread", { exact: true }).waitFor({ timeout: 10_000 });
    expect(posts.length).toBe(1);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 30_000);

browserTest("a bug comment stays as it was while the Hub is asked, and what goes is what was checked", async () => {
  await post<PostMessageResponse>(hub, "/api/messages", "umit", { from: "umit", conversationId: decision, text: "Slogan reads badly", task: { type: "bug" } });
  const { page, context, errors } = await openSite(hub, { human: "umit", hash: `#/c/${encodeURIComponent(decision)}`, width: 1400 });
  try {
    const { asked, posts, answer } = watch(page);
    // The Hub's answer held until released, as on a slow connection (Codex #35184: an edit meanwhile went unchecked).
    let release = () => {};
    let gate = Promise.resolve();
    await context.route((url) => url.pathname === "/api/misplaced", async (route) => {
      await gate;
      await route.continue();
    });
    const held = () => page.waitForRequest((r) => new URL(r.url()).pathname === "/api/misplaced");
    await page.getByRole("button", { name: "Bugs", exact: true }).locator("visible=true").first().click({ timeout: 10_000 });
    await page.locator(".bug-title", { hasText: "Slogan reads badly" }).click();
    const comment = page.getByLabel("Comment on this bug");
    await comment.fill("slogan room");
    for (const ok of [false, true]) {
      answer.ok = ok;
      ({ promise: gate, resolve: release } = Promise.withResolvers<void>());
      const asking = held();
      await page.getByRole("button", { name: "Send comment" }).click();
      await asking;
      // Typing while it is asked changes nothing.
      await comment.focus();
      await page.keyboard.type(" and more");
      expect(await comment.inputValue()).toBe("slogan room");
      release();
      if (!ok) {
        for (let i = 0; i < 100 && asked.length === 0; i++) await page.waitForTimeout(50);
        // Cancel: the box is hers again, with what it held.
        await page.waitForFunction(() => !(document.querySelector('[aria-label="Comment on this bug"]') as HTMLTextAreaElement).readOnly, null, { timeout: 5_000 });
        expect(await comment.inputValue()).toBe("slogan room");
        expect(posts).toEqual([]);
      }
    }
    await page.getByRole("list", { name: "Comments" }).getByText("slogan room", { exact: true }).waitFor({ timeout: 10_000 });
    expect(asked.length).toBe(2);
    expect(posts.map((body) => JSON.parse(body).text)).toEqual(["slogan room"]);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 30_000);
