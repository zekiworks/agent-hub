// A bug's page shows its description and comments as the room shows messages, with the same buttons, and has a message
// box of its own that stays in sight (Ümit #39533: "all the icons must exist here and there should be a chat box to
// write comments; all must have voice"). What they do happens on the page: a reply, to a comment or to words in it, by
// typing or by voice, goes from that box; an edit happens in place.
import { afterAll, beforeAll, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Message, MessagesResponse, PostMessageResponse } from "@agent-bus/protocol";
import type { Locator, Page } from "playwright-core";
import { startTaskExtension, type TaskExtension } from "../helpers";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { post, startHub, type TestHub } from "../support/hub";

let dataDir: string;
let taskExt: TaskExtension;
let hub: TestHub;
let web: string;

beforeAll(async () => {
  dataDir = mkdtempSync(path.join(tmpdir(), "bug-page-messages-"));
  taskExt = await startTaskExtension(dataDir);
  hub = startHub({ humans: ["carol", "maya"], dataDir, taskExtension: taskExt.url });
  web = (await post<PostMessageResponse>(hub, "/api/messages", "carol", { from: "carol", to: "@@web", text: "the web app" })).conversation.id;
  await post(hub, `/api/conversations/${web}/members`, "carol", { from: "carol", ids: ["maya"] });
});
afterAll(async () => {
  await closeBrowser();
  await hub?.stop();
  await taskExt?.stop();
  rmSync(dataDir, { recursive: true, force: true });
});

/** A bug in @@web and its comments, by maya unless `from` says otherwise; their numbers. */
async function bugWith(title: string, comments: Array<{ text: string; from?: string }>): Promise<{ bug: number; said: number[] }> {
  const bug = (await post<PostMessageResponse>(hub, "/api/messages", "carol", { from: "carol", conversationId: web, text: `${title}\n\nOpen /login and press Enter.`, task: { type: "bug" } })).message.seq;
  const said: number[] = [];
  for (const { text, from = "maya" } of comments) said.push((await post<PostMessageResponse>(hub, "/api/messages", from, { from, replyToSeq: bug, text })).message.seq);
  return { bug, said };
}

async function openBug(page: Page, title: string): Promise<Locator> {
  await page.getByRole("button", { name: "Bugs", exact: true }).locator("visible=true").first().click({ timeout: 10_000 });
  await page.locator(".bug-title", { hasText: title }).click({ timeout: 10_000 });
  await page.getByRole("heading", { name: title }).waitFor({ timeout: 10_000 });
  return page.locator(".bug-page");
}

const inThread = async (root: number): Promise<Message[]> =>
  ((await (await fetch(`${hub.url}/api/conversations/${web}/threads/${root}/messages`, { headers: hub.as("carol") })).json()) as MessagesResponse).messages;

/** The thread's message with `text`, once the Hub has it. */
async function sent(root: number, text: string): Promise<Message | undefined> {
  for (const end = Date.now() + 10_000; Date.now() < end; await Bun.sleep(100)) {
    const found = (await inThread(root)).find((m) => m.text === text);
    if (found) return found;
  }
  return undefined;
}

const names = (li: Locator) => li.locator(".msg-actions button").evaluateAll((all) => all.map((b) => b.getAttribute("aria-label") ?? ""));
const message = (within: Locator, seq: number) => within.locator(`.msg[data-seq="${seq}"]`);

browserTest("a bug's description and comments have the room's buttons, and a reply to a comment goes from the page's own box, quoting it", async () => {
  const { bug, said } = await bugWith("Login fails on Safari", [{ text: "Seen it on iOS too." }, { text: "Only with a password manager." }]);
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${web}`, width: 1400 });
  try {
    const bugPage = await openBug(page, "Login fails on Safari");
    const comment = message(bugPage, said[0]!);
    for (const li of [comment, message(bugPage, bug)]) {
      expect(await names(li)).toEqual(
        expect.arrayContaining(["Copy the whole message", "Mark this message as read", "Reply to whole message", "Read it aloud"].concat(li === comment ? [`Record a voice reply to message #${said[0]}`] : []))
      );
      expect((await names(li)).some((name) => name.startsWith("Forward"))).toBe(true);
    }
    // The room on the left stays as it is: its box answers nothing.
    await comment.hover();
    await comment.getByRole("button", { name: "Reply to whole message" }).click();
    await bugPage.getByText("Replying to @maya: Seen it on iOS too.").waitFor({ timeout: 5_000 });
    expect(await page.locator("#reply-bar").isVisible()).toBe(false);
    const box = page.getByLabel("Comment on this bug");
    await box.fill("Which version?");
    // Someone writes meanwhile: the page is drawn again, and what is being answered stays.
    await post(hub, "/api/messages", "maya", { from: "maya", replyToSeq: bug, text: "Safari 18.2 here." });
    await bugPage.getByText("Safari 18.2 here.").waitFor({ timeout: 10_000 });
    await bugPage.getByText("Replying to @maya: Seen it on iOS too.").waitFor({ timeout: 5_000 });
    await box.press("Enter");
    expect((await sent(bug, "Which version?"))?.quote).toMatchObject({ seq: said[0] });
    // On the page it shows what it answers; the box is empty and answers the bug again.
    await bugPage.locator(".msg", { hasText: "Which version?" }).locator(".msg-quote", { hasText: "Seen it on iOS too." }).waitFor({ timeout: 10_000 });
    expect(await box.inputValue()).toBe("");
    expect(await bugPage.locator(".reply-bar").isVisible()).toBe(false);
    await box.fill("Fixed in 18.3?");
    await box.press("Enter");
    expect((await sent(bug, "Fixed in 18.3?"))?.quote).toMatchObject({ seq: bug });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("words selected in a comment are answered on the page, and Esc goes back to answering the bug", async () => {
  const { bug, said } = await bugWith("Search drops accents", [{ text: "It happens with é and ü. Not with ñ." }]);
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${web}`, width: 1400 });
  try {
    const bugPage = await openBug(page, "Search drops accents");
    const select = () =>
      message(bugPage, said[0]!).locator(".msg-text").evaluate((el) => {
        el.scrollIntoView({ block: "center" });
        const text = document.createTreeWalker(el, NodeFilter.SHOW_TEXT).nextNode()!;
        const range = document.createRange();
        range.setStart(text, 0);
        range.setEnd(text, "It happens with é and ü.".length);
        getSelection()!.removeAllRanges();
        getSelection()!.addRange(range);
      });
    const box = page.getByLabel("Comment on this bug");
    await select();
    await page.getByRole("button", { name: /^Reply to the selected words/ }).click({ timeout: 5_000 });
    await bugPage.getByText("Replying to part of @maya: It happens with é and ü.").waitFor({ timeout: 5_000 });
    await box.press("Escape");
    expect(await bugPage.locator(".reply-bar").isVisible()).toBe(false);
    await select();
    await page.getByRole("button", { name: /^Reply to the selected words/ }).click({ timeout: 5_000 });
    await box.fill("Also with ö.");
    await box.press("Enter");
    expect((await sent(bug, "Also with ö."))?.quote).toMatchObject({ seq: said[0], text: "It happens with é and ü.", part: true });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("🎤 on a comment opens the microphone of the page's box, which stays while the page is drawn again; the box's own 🎤 is there too", async () => {
  const { bug, said } = await bugWith("Banner covers the menu", [{ text: "On my phone as well." }]);
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${web}`, width: 1400 });
  try {
    await page.evaluate(() => {
      Object.assign(window, { __mic: 0 });
      Object.defineProperty(navigator, "mediaDevices", {
        configurable: true,
        value: {
          getUserMedia: () => {
            (window as unknown as { __mic: number }).__mic++;
            return new Promise(() => {});
          },
          enumerateDevices: async () => [],
          addEventListener() {},
          removeEventListener() {},
        },
      });
    });
    const bugPage = await openBug(page, "Banner covers the menu");
    const form = bugPage.locator(".bug-reply");
    expect(await form.getByRole("button", { name: /^Talk instead of typing/ }).isVisible()).toBe(true);
    const comment = message(bugPage, said[0]!);
    await comment.hover();
    await comment.getByRole("button", { name: `More buttons for message #${said[0]}` }).click();
    await comment.getByRole("button", { name: `Record a voice reply to message #${said[0]}` }).click();
    await form.getByText("Opening the microphone…").waitFor({ timeout: 5_000 });
    await form.evaluate((el) => ((el as HTMLElement).dataset.same = "1"));
    await post(hub, "/api/messages", "maya", { from: "maya", replyToSeq: bug, text: "And on the tablet." });
    await bugPage.getByText("And on the tablet.").waitFor({ timeout: 10_000 });
    expect({
      asked: await page.evaluate(() => (window as unknown as { __mic: number }).__mic),
      same: await form.getAttribute("data-same"),
      answers: await form.locator(".reply-bar-text").textContent(),
    }).toEqual({ asked: 1, same: "1", answers: "Replying to @maya: On my phone as well." });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("my own comment is edited and deleted in place on the bug's page, and an emoji put on one from the page's window shows there", async () => {
  const { bug, said } = await bugWith("Export stops halfway", [{ text: "After 10 rows", from: "carol" }, { text: "Wrong bug, sorry", from: "carol" }, { text: "Same here." }]);
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${web}`, width: 1400 });
  try {
    const bugPage = await openBug(page, "Export stops halfway");
    const first = message(bugPage, said[0]!);
    await first.hover();
    await first.getByRole("button", { name: `Edit message #${said[0]}` }).click();
    const edit = bugPage.getByRole("textbox", { name: `Edit message #${said[0]}` });
    await edit.fill("After 1,000 rows");
    // Drawn again while editing: the words typed so far stay.
    await post(hub, "/api/messages", "maya", { from: "maya", replyToSeq: bug, text: "Any news?" });
    await bugPage.getByText("Any news?").waitFor({ timeout: 10_000 });
    expect(await edit.inputValue()).toBe("After 1,000 rows");
    await bugPage.locator(".msg-edit").getByRole("button", { name: "Save" }).click();
    await first.getByText("After 1,000 rows").waitFor({ timeout: 10_000 });
    const second = message(bugPage, said[1]!);
    await second.hover();
    await second.getByRole("button", { name: `Delete message #${said[1]}` }).click();
    await second.getByRole("group", { name: `Delete message #${said[1]}?` }).getByRole("button", { name: "Delete", exact: true }).click();
    await second.waitFor({ state: "detached", timeout: 10_000 });
    expect((await inThread(bug)).filter((m) => !m.deletedAt).map((m) => m.text)).toEqual(expect.arrayContaining(["After 1,000 rows", "Same here."]));

    // The same page in a window over the room (🐞 in the message's ⋯): what floats beside a message must be over it.
    await page.evaluate((hash) => (location.hash = hash), `#/c/${web}/t/${bug}`);
    const inRoom = page.locator(`#message-list .msg[data-seq="${bug}"]`);
    await inRoom.hover();
    await inRoom.getByRole("button", { name: `More buttons for message #${bug}` }).click();
    await inRoom.getByRole("button", { name: `Open bug #${bug}'s page` }).click();
    const dialog = page.getByRole("dialog", { name: "Bugs" });
    const third = message(dialog, said[2]!);
    await third.hover({ timeout: 10_000 });
    await third.getByRole("button", { name: `Put an emoji on message #${said[2]}` }).click();
    await page.getByRole("menuitem").first().click({ timeout: 5_000 });
    await third.locator(".para-reactions").waitFor({ timeout: 10_000 });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("the comment box stays in sight while a long bug page scrolls, on a computer and on a phone, and covers nothing at its end", async () => {
  const long = Array.from({ length: 14 }, (_, i) => ({ text: `Comment ${i + 1}: ${"the same thing again, with more words. ".repeat(6)}` }));
  const { said } = await bugWith("Long discussion", long);
  for (const phone of [false, true]) {
    const { page, context, errors } = await openSite(hub, phone ? { phone: true } : { hash: `#/c/${web}`, width: 1400 });
    try {
      const bugPage = await openBug(page, "Long discussion");
      await message(bugPage, said.at(-1)!).waitFor({ timeout: 10_000 });
      const form = bugPage.locator(".bug-reply");
      const inSight = () =>
        form.evaluate((el) => {
          const r = el.getBoundingClientRect();
          const at = document.elementFromPoint(r.left + r.width / 2, r.bottom - 6);
          return r.top > 0 && Math.round(r.bottom) <= window.innerHeight && !!at && el.contains(at);
        });
      const scroller = bugPage.locator("xpath=ancestor::*[contains(concat(' ', @class, ' '), ' pane-host ')]");
      expect(await inSight()).toBe(true);
      await scroller.evaluate((el) => (el.scrollTop = el.scrollHeight / 2));
      expect(await inSight()).toBe(true);
      await scroller.evaluate((el) => (el.scrollTop = el.scrollHeight));
      expect(await inSight()).toBe(true);
      const last = (await message(bugPage, said.at(-1)!).boundingBox())!;
      expect(last.y + last.height).toBeLessThanOrEqual((await form.boundingBox())!.y + 1);
      // With ⋯ open and its top scrolled past, a message stays under ← Bugs and the box.
      const open = message(bugPage, said[5]!);
      await open.scrollIntoViewIfNeeded();
      if (phone) await open.locator(".msg-text").tap();
      else await open.hover();
      await open.getByRole("button", { name: `More buttons for message #${said[5]}` }).click();
      await open.evaluate((el) => el.closest(".pane-host")!.scrollBy({ top: el.getBoundingClientRect().top - el.closest(".pane-host")!.getBoundingClientRect().top + 20, behavior: "instant" }));
      const back = bugPage.getByRole("button", { name: "← Bugs" });
      expect(await back.evaluate((el) => {
        const r = el.getBoundingClientRect();
        return el.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2));
      })).toBe(true);
      expect(await inSight()).toBe(true);
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  }
}, 90_000);

browserTest("a comment moved to another bug while it is answered is not answered there: the text stays, and Send posts it on this bug", async () => {
  const other = await bugWith("Cache never expires", []);
  const { bug, said } = await bugWith("Totals are off by one", [{ text: "Is the cache stale?" }]);
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${web}`, width: 1400 });
  try {
    const bugPage = await openBug(page, "Totals are off by one");
    const comment = message(bugPage, said[0]!);
    await comment.hover();
    await comment.getByRole("button", { name: "Reply to whole message" }).click();
    const box = page.getByLabel("Comment on this bug");
    await box.fill("No, it is rounding.");
    await post(hub, `/api/messages/${said[0]}/move`, "maya", { from: "maya", intoThread: other.bug });
    await comment.waitFor({ state: "detached", timeout: 10_000 });
    await box.press("Enter");
    await bugPage.getByText(`#${said[0]} moved while you were writing. Your comment and files are still here; Send posts it on the bug.`).waitFor({ timeout: 10_000 });
    expect(await box.inputValue()).toBe("No, it is rounding.");
    expect([...(await inThread(other.bug)), ...(await inThread(bug))].some((m) => m.text === "No, it is rounding.")).toBe(false);
    await box.press("Enter");
    expect((await sent(bug, "No, it is rounding."))?.quote).toMatchObject({ seq: bug });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("a long comment opens with (more) and is read aloud on the bug's page, and (more) opens it in Your last messages", async () => {
  const words = "The export stops after ten rows and says nothing about why. ".repeat(40);
  const { said } = await bugWith("Export says nothing", [{ text: `${words}The very end.`, from: "carol" }]);
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${web}`, width: 1400 });
  try {
    // The speech server never answers: the comment stays marked as the one being read.
    await context.route((url) => url.pathname === "/api/speech", () => {});
    const bugPage = await openBug(page, "Export says nothing");
    const comment = message(bugPage, said[0]!);
    expect(await comment.getByText("The very end.").count()).toBe(0);
    await comment.getByRole("button", { name: "(more)" }).click();
    await comment.getByText("The very end.").waitFor({ timeout: 5_000 });
    await comment.getByRole("button", { name: "(less)" }).click();
    expect(await comment.getByText("The very end.").count()).toBe(0);
    await comment.hover();
    await comment.getByRole("button", { name: `More buttons for message #${said[0]}` }).click();
    await comment.getByRole("button", { name: "Read it aloud" }).click();
    expect(await comment.evaluate((el) => el.classList.contains("msg-speaking"))).toBe(true);
    await page.getByRole("toolbar", { name: "Workspace rail" }).locator('[data-ext="history"]').click();
    const mine = page.locator(`.bookmark-message .msg[data-seq="${said[0]}"]`);
    await mine.getByRole("button", { name: "(more)" }).click({ timeout: 10_000 });
    await mine.getByText("The very end.").waitFor({ timeout: 5_000 });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

/** A microphone with a steady tone, given at once or, with `hold`, by `window.__grant()`; and speech-to-text that hears "spoken words". */
async function withMicrophone(page: Page, hold = false): Promise<{ heard: () => number; answer: (release: Promise<void>) => void; tracks: () => Promise<string[]> }> {
  let heard = 0;
  let wait: Promise<void> = Promise.resolve();
  await page.context().route((url) => url.pathname === "/api/transcribe", async (route) => {
    heard++;
    if (!route.request().url().includes("live=1")) await wait;
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ text: "spoken words", language: "en", duration: 1 }) }).catch(() => {});
  });
  await page.evaluate((held) => {
    const w = window as unknown as { __tracks: MediaStreamTrack[]; __asked?: boolean; __grant?: () => void };
    w.__tracks = [];
    const granted = held ? new Promise<void>((resolve) => (w.__grant = resolve)) : Promise.resolve();
    const getUserMedia = async () => {
      w.__asked = true;
      await granted;
      const ac = new AudioContext();
      await ac.resume().catch(() => {});
      const dest = ac.createMediaStreamDestination();
      const osc = ac.createOscillator();
      osc.connect(dest);
      osc.start();
      w.__tracks.push(...dest.stream.getTracks());
      return dest.stream;
    };
    Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: { getUserMedia, enumerateDevices: async () => [], addEventListener() {}, removeEventListener() {} } });
  }, hold);
  return {
    heard: () => heard,
    answer: (release) => (wait = release),
    tracks: () => page.evaluate(() => (window as unknown as { __tracks: MediaStreamTrack[] }).__tracks.map((t) => t.readyState)),
  };
}

const ended = (page: Page) =>
  page.waitForFunction(() => {
    const { __tracks } = window as unknown as { __tracks: MediaStreamTrack[] };
    return __tracks.length > 0 && __tracks.every((t) => t.readyState === "ended");
  }, null, { timeout: 5_000 });

browserTest("leaving a bug's page or closing its window while dictating turns the microphone off and sends no more sound; one allowed only after leaving is closed at once", async () => {
  const { bug } = await bugWith("Mic stays on", [{ text: "Here too." }]);
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${web}`, width: 1400 });
  try {
    const mic = await withMicrophone(page);
    const dictate = (within: Locator) => within.locator(".bug-reply .dictate-btn").click();
    const recording = (within: Locator) => within.locator(".bug-reply .dictate-bar:not([hidden])").waitFor({ timeout: 10_000 });
    const quiet = async () => {
      await ended(page);
      await Bun.sleep(300);
      const now = mic.heard();
      await Bun.sleep(1_500);
      expect(mic.heard()).toBe(now);
    };
    const bugPage = await openBug(page, "Mic stays on");
    await dictate(bugPage);
    await recording(bugPage);
    expect(await mic.tracks()).toEqual(["live"]);
    await bugPage.getByRole("button", { name: "← Bugs" }).click();
    await quiet();
    // The same page in a window over the room, closed.
    const inRoom = page.locator(`#message-list .msg[data-seq="${bug}"]`);
    await page.evaluate((hash) => (location.hash = hash), `#/c/${web}/t/${bug}`);
    await inRoom.hover();
    await inRoom.getByRole("button", { name: `More buttons for message #${bug}` }).click();
    await inRoom.getByRole("button", { name: `Open bug #${bug}'s page` }).click();
    const dialog = page.getByRole("dialog", { name: "Bugs" });
    await dictate(dialog);
    await recording(dialog);
    expect((await mic.tracks()).at(-1)).toBe("live");
    await dialog.locator(".dialog-x").click();
    await quiet();
    // Asked for, left, then allowed.
    const late = await withMicrophone(page, true);
    await page.locator(".bug-title", { hasText: "Mic stays on" }).click();
    await dictate(page.locator(".bug-page"));
    await page.waitForFunction(() => (window as unknown as { __asked?: boolean }).__asked === true, null, { timeout: 5_000 });
    await page.locator(".bug-page").getByRole("button", { name: "← Bugs" }).click();
    const before = mic.heard() + late.heard();
    await page.evaluate(() => (window as unknown as { __grant: () => void }).__grant());
    await ended(page);
    await Bun.sleep(1_500);
    expect(mic.heard() + late.heard()).toBe(before);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 90_000);

browserTest("dictating into a comment being edited goes on while the page is drawn again, and stops when the edit is cancelled", async () => {
  const { bug, said } = await bugWith("Edit by voice", [{ text: "Draft", from: "carol" }]);
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${web}`, width: 1400 });
  try {
    const mic = await withMicrophone(page);
    const bugPage = await openBug(page, "Edit by voice");
    const mine = message(bugPage, said[0]!);
    await mine.hover();
    await mine.getByRole("button", { name: `Edit message #${said[0]}` }).click();
    const edit = bugPage.locator(".msg-edit");
    await edit.locator(".dictate-btn").click();
    await edit.locator(".dictate-bar:not([hidden])").waitFor({ timeout: 10_000 });
    await post(hub, "/api/messages", "maya", { from: "maya", replyToSeq: bug, text: "Drawn again now." });
    await bugPage.getByText("Drawn again now.").waitFor({ timeout: 10_000 });
    await Bun.sleep(600);
    expect(await mic.tracks()).toEqual(["live"]);
    await edit.locator(".dictate-done").click();
    await page.waitForFunction(() => document.querySelector<HTMLTextAreaElement>(".msg-edit-input")?.value === "Draft spoken words", null, { timeout: 10_000 });
    await edit.locator(".dictate-btn").click();
    await edit.locator(".dictate-bar:not([hidden])").waitFor({ timeout: 10_000 });
    await edit.getByRole("button", { name: "Cancel" }).click();
    await ended(page);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("Send pressed while dictating an answer sends it to the comment it was for, whatever is pressed while the last words are written out", async () => {
  const { bug, said } = await bugWith("Two questions", [{ text: "Which browser?" }, { text: "Which version?" }]);
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${web}`, width: 1400 });
  try {
    const mic = await withMicrophone(page);
    const reply = async (within: Locator, seq: number) => {
      await message(within, seq).hover();
      await message(within, seq).getByRole("button", { name: "Reply to whole message" }).click();
    };
    const sendByVoice = async (within: Locator, to: number) => {
      const { promise: release, resolve: letGo } = Promise.withResolvers<void>();
      mic.answer(release);
      await reply(within, to);
      await within.locator(".bug-reply .dictate-btn").click();
      await within.locator(".bug-reply .dictate-bar:not([hidden])").waitFor({ timeout: 10_000 });
      await Bun.sleep(1_200);
      const send = within.getByRole("button", { name: "Send comment", exact: true });
      await send.click();
      await within.getByText("Writing out your last words…", { exact: true }).waitFor({ timeout: 5_000 });
      await reply(within, said.find((seq) => seq !== to)!);
      await within.locator(".bug-reply .reply-bar").getByRole("button").click();
      await within.getByLabel("Comment on this bug").press("Escape");
      await send.press("Escape");
      // The page is still there, answering the same comment.
      expect(await within.locator(".bug-reply").isVisible()).toBe(true);
      expect(await within.locator(".reply-bar-text").textContent()).toBe(`Replying to @maya: ${to === said[0] ? "Which browser?" : "Which version?"}`);
      letGo();
      for (const end = Date.now() + 10_000; Date.now() < end; await Bun.sleep(100)) if ((await inThread(bug)).some((m) => m.text === "spoken words" && m.quote?.seq === to)) return true;
      return false;
    };
    expect(await sendByVoice(await openBug(page, "Two questions"), said[0]!)).toBe(true);
    // In a window over the room, which Esc closes by itself.
    const inRoom = page.locator(`#message-list .msg[data-seq="${bug}"]`);
    await inRoom.hover();
    await inRoom.getByRole("button", { name: `More buttons for message #${bug}` }).click();
    await inRoom.getByRole("button", { name: `Open bug #${bug}'s page` }).click();
    const dialog = page.getByRole("dialog", { name: "Bugs" });
    await dialog.getByRole("heading", { name: "Two questions" }).waitFor({ timeout: 10_000 });
    expect(await sendByVoice(dialog, said[1]!)).toBe(true);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("with the bug's thread open beside its page, Esc there leaves the thread open, and its text has one editor at a time: the room's, the page's or its window's", async () => {
  const { bug, said } = await bugWith("One editor", [{ text: "My note", from: "carol" }]);
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${web}/t/${bug}`, width: 1400 });
  try {
    await page.evaluate(() => localStorage.setItem("agent-bus.threads", "1"));
    await page.reload();
    await page.getByRole("button", { name: "All threads" }).or(page.locator(".thread-crumb")).first().waitFor({ timeout: 10_000 });
    const thread = () => page.evaluate(() => location.hash);
    const open = await thread();
    const bugPage = await openBug(page, "One editor");
    const comment = message(bugPage, said[0]!);
    await comment.hover();
    await comment.getByRole("button", { name: "Reply to whole message" }).click();
    await page.getByLabel("Comment on this bug").press("Escape");
    expect(await bugPage.locator(".reply-bar").isVisible()).toBe(false);
    await comment.getByRole("button", { name: `Edit message #${said[0]}` }).click();
    await bugPage.getByRole("textbox", { name: `Edit message #${said[0]}` }).press("Escape");
    expect(await bugPage.locator(".msg-edit").count()).toBe(0);
    expect(await thread()).toBe(open);

    // The bug's own text: edited in the room, then as the description on its page.
    const editors = page.getByRole("textbox", { name: `Edit message #${bug}` });
    const inRoom = page.locator(`#message-list .msg[data-seq="${bug}"]`);
    await inRoom.hover();
    await inRoom.getByRole("button", { name: `Edit message #${bug}` }).click();
    expect(await editors.count()).toBe(1);
    await bugPage.getByRole("button", { name: "Edit", exact: true }).click();
    expect(await editors.count()).toBe(1);
    expect(await bugPage.locator(".msg-edit").count()).toBe(1);
    // The same page in a window as well: its editor takes over from the pane's.
    await inRoom.hover();
    await inRoom.getByRole("button", { name: `More buttons for message #${bug}` }).click();
    await inRoom.getByRole("button", { name: `Open bug #${bug}'s page` }).click();
    const dialog = page.getByRole("dialog", { name: "Bugs" });
    await dialog.getByRole("heading", { name: "One editor" }).waitFor({ timeout: 10_000 });
    expect(await dialog.locator(".msg-edit").count()).toBe(0);
    await dialog.getByRole("button", { name: "Edit", exact: true }).click();
    expect(await page.locator(".msg-edit").count()).toBe(1);
    await dialog.getByRole("textbox", { name: `Edit message #${bug}` }).fill("One editor\n\nPress Enter twice.");
    await dialog.locator(".msg-edit").getByRole("button", { name: "Save" }).click();
    await dialog.locator(".bug-text").getByText("Press Enter twice.").waitFor({ timeout: 10_000 });
    expect(await page.locator(".msg-edit").count()).toBe(0);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);
