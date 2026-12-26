// What a Workspace tab shows belongs to the room it was opened in (Codex #44068): a file opened in one room is not
// another's, a late answer changes the tab that asked and not the room in view, one left open elsewhere is drawn anew
// with what changed meanwhile, and of Search there is one once it is pinned.
import { afterAll, beforeAll, expect } from "bun:test";
import type { PostMessageResponse } from "@agent-bus/protocol";
import type { Page, Route } from "playwright-core";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { post, startHub, type TestHub } from "../support/hub";

let hub: TestHub;
beforeAll(() => {
  hub = startHub({ humans: ["umit", "can"] });
});
afterAll(async () => {
  await closeBrowser();
  await hub.stop();
});

const send = (to: object, text: string, fileIds: string[] = []): Promise<PostMessageResponse> => post<PostMessageResponse>(hub, "/api/messages", "umit", { from: "umit", ...to, text, fileIds });
const room = async (name: string): Promise<string> => (await send({ to: `#${name}` }, `the ${name} room`)).conversation.id;
/** Shares notes in `id`, published there as "Notes". */
async function publish(id: string, words: string): Promise<void> {
  const res = await fetch(`${hub.url}/api/files?from=umit&name=notes.md`, { method: "POST", headers: { ...hub.as("umit"), "Content-Type": "text/markdown" }, body: `# ${words}` });
  const fileId = ((await res.json()) as { file: { id: string } }).file.id;
  await send({ conversationId: id }, `here is ${words}`, [fileId]);
  await post(hub, `/api/conversations/${id}/published`, "umit", { from: "umit", fileId, name: `Notes of ${words.split(" ")[0]}` });
}

const go = async (page: Page, id: string, name: string): Promise<void> => {
  await page.evaluate((hash) => (location.hash = hash), `#/c/${id}`);
  await page.locator("#message-list").getByText(`the ${name} room`).waitFor({ timeout: 10_000 });
};
const rail = (page: Page, ext: string) => page.locator(`#ws-rail [data-ext="${ext}"]`);
const choose = async (page: Page, item: string): Promise<void> => {
  await page.getByRole("button", { name: /^Workspace/ }).click({ timeout: 10_000 });
  await page.getByRole("menuitemcheckbox", { name: item }).click({ timeout: 10_000 });
};
/** The file shown says `words`. */
const shows = (page: Page, words: string) => page.locator("#pane-body .pane-host:not([hidden]) .doc-body").getByText(words, { exact: true }).waitFor({ timeout: 5000 });
const tabs = (page: Page) => page.locator("#pane-tabs .tab .tab-open").allInnerTexts();
/** Holds the answers to `path` until the returned function is called. */
async function hold(page: Page, path: string): Promise<{ asked: Promise<void>; release: () => Promise<void> }> {
  const routes: Route[] = [];
  let released = false;
  const { promise: asked, resolve } = Promise.withResolvers<void>();
  await page.route(`**${path}`, async (route) => {
    if (released) return route.continue();
    routes.push(route);
    resolve();
  });
  return {
    asked,
    release: async () => {
      const waiting = Promise.all(routes.map((route) => page.waitForResponse((r) => r.request() === route.request())));
      released = true;
      await Promise.all(routes.map((route) => route.continue()));
      await waiting;
      await page.waitForTimeout(150);
    },
  };
}

browserTest("a file opened in one room stays there: each room shows its own, after a refresh and pinned too", async () => {
  const [a, b, c] = [await room("file-a"), await room("file-b"), await room("file-c")];
  await publish(a, "Alpha one");
  await publish(b, "Beta one");
  const { page, context, errors } = await openSite(hub, { human: "umit", hash: `#/c/${a}`, width: 1400 });
  try {
    await choose(page, "Notes of Alpha");
    await shows(page, "Alpha one");
    await go(page, b, "file-b");
    await choose(page, "Notes of Beta");
    await shows(page, "Beta one");
    await go(page, a, "file-a");
    await shows(page, "Alpha one");
    await page.reload();
    await shows(page, "Alpha one");
    await go(page, b, "file-b");
    await shows(page, "Beta one");
    // A's pinned comes along, beside B's own.
    await go(page, a, "file-a");
    await page.locator("#pane-tabs .tab.active .tab-pin").click();
    await go(page, b, "file-b");
    await shows(page, "Beta one");
    await page.locator("#pane-tabs .tab.pinned .tab-open").click();
    await shows(page, "Alpha one");
    await page.reload();
    await shows(page, "Alpha one");
    await page.locator("#pane-tabs .tab.passing .tab-open").click();
    await shows(page, "Beta one");
    // A room where none was opened has the pinned one only.
    await go(page, c, "file-c");
    expect(await tabs(page)).toHaveLength(1);
    await shows(page, "Alpha one");
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("↻ answered after I went to another room changes the file in its own room, and nothing in the one I am in", async () => {
  const [a, b] = [await room("late-a"), await room("late-b")];
  await publish(a, "Alpha one");
  const { page, context, errors } = await openSite(hub, { human: "umit", hash: `#/c/${a}`, width: 1400 });
  try {
    await choose(page, "Notes of Alpha");
    await shows(page, "Alpha one");
    const held = await hold(page, `/api/conversations/${a}/published`);
    await publish(a, "Alpha two");
    await page.getByRole("button", { name: "Refresh: show the latest version" }).click();
    await held.asked;
    await go(page, b, "late-b");
    await rail(page, "search").click();
    await page.locator(".search-input").waitFor({ timeout: 5000 });
    await held.release();
    expect(await tabs(page)).toEqual(["Search"]);
    expect(await page.locator(".search-input").isVisible()).toBe(true);
    await page.reload();
    await page.locator(".search-input").waitFor({ timeout: 10_000 });
    expect(await tabs(page)).toEqual(["Search"]);
    await go(page, a, "late-a");
    await shows(page, "Alpha two");
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("a tab left open in another room is drawn with what came meanwhile: Files loaded or published since, my last messages", async () => {
  const [a, b] = [await room("left-a"), await room("left-b")];
  await publish(a, "Alpha one");
  const { page, context, errors } = await openSite(hub, { human: "umit", hash: `#/c/${a}`, width: 1400 });
  try {
    const held = await hold(page, `/api/conversations/${a}/files`);
    await choose(page, "Files");
    await held.asked;
    await go(page, b, "left-b");
    expect(await page.locator("#pane").isVisible()).toBe(false);
    await held.release();
    await go(page, a, "left-a");
    const files = page.locator("#pane-body .shared-list .shared-file");
    await files.first().waitFor({ timeout: 5000 });
    expect(await files.count()).toBe(1);

    await page.getByRole("button", { name: "Published", exact: true }).click();
    await page.locator(".published-host").getByText("Notes of Alpha").first().waitFor({ timeout: 5000 });
    await go(page, b, "left-b");
    await rail(page, "search").click();
    await publish(a, "Alpha two");
    await go(page, a, "left-a");
    await page.locator(".published-host").getByText("v2").first().waitFor({ timeout: 5000 });

    // A list for all rooms, open in this one.
    await rail(page, "history").click();
    await page.locator(".bookmark-list").getByText("here is Alpha two").first().waitFor({ timeout: 5000 });
    await go(page, b, "left-b");
    await send({ conversationId: b }, "said in the other room");
    await page.locator("#message-list").getByText("said in the other room").waitFor({ timeout: 5000 });
    await go(page, a, "left-a");
    await page.locator(".bookmark-list").getByText("said in the other room").waitFor({ timeout: 5000 });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("Search pinned in one room takes the place of another room's own, and pinning never makes two", async () => {
  const [a, b] = [await room("one-a"), await room("one-b")];
  const { page, context, errors } = await openSite(hub, { human: "umit", hash: `#/c/${a}`, width: 1400 });
  const all = () => page.locator("#pane-tabs .tab").evaluateAll((els) => els.map((el) => `${el.classList.contains("active") ? "*" : ""}${el.classList.contains("pinned") ? "📌" : ""}${el.querySelector(".tab-open")!.textContent}`));
  try {
    await rail(page, "search").click({ timeout: 10_000 });
    await go(page, b, "one-b");
    await rail(page, "search").click();
    await page.locator("#pane-tabs .tab.active .tab-pin").click();
    await go(page, a, "one-a");
    expect(await all()).toEqual(["*📌Search"]);
    // Unpinned and pinned again here.
    await page.locator("#pane-tabs .tab.active .tab-pin").click();
    await page.locator("#pane-tabs .tab.active .tab-pin").click();
    await go(page, b, "one-b");
    expect(await all()).toEqual(["*📌Search"]);
    await page.reload();
    await page.locator(".search-input").waitFor({ timeout: 10_000 });
    expect(await all()).toEqual(["*📌Search"]);
    // Closed, it is closed: no copy of the room's own comes from under it.
    await go(page, a, "one-a");
    await page.locator("#pane-tabs .tab-close").click();
    expect(await page.locator("#pane").isVisible()).toBe(false);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("Pinned kept on one room names and counts that room's, and follows its changes, while another room is on the left", async () => {
  const [a, b] = [await room("pins-a"), await room("pins-b")];
  const [one, two] = [(await send({ conversationId: a }, "first")).message.seq, (await send({ conversationId: a }, "second")).message.seq];
  const third = (await send({ conversationId: a }, "third")).message.seq;
  const pin = (seq: number) => post(hub, `/api/conversations/${a}/pinned`, "umit", { from: "umit", seq, pinned: true });
  await pin(one);
  await pin(two);
  const { page, context, errors } = await openSite(hub, { human: "umit", hash: `#/c/${a}`, width: 1400 });
  try {
    await page.locator("#checklist-btn").click({ timeout: 10_000 });
    await page.locator("#pane-tabs .tab.active .tab-pin").click();
    await go(page, b, "pins-b");
    const label = () => page.locator("#pane-tabs .tab.active .tab-open").innerText();
    expect(await label()).toBe("Pinned (2) · #pins-a");
    await pin(third);
    await page.locator(".pinned-list").getByText("third").first().waitFor({ timeout: 5000 });
    expect(await label()).toBe("Pinned (3) · #pins-a");
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("a file opened beside a message to someone new is still there once that is sent", async () => {
  await publish(await room("draft-a"), "Delta one");
  const { page, context, errors } = await openSite(hub, { human: "umit", hash: "#/to/can", width: 1400 });
  try {
    await rail(page, "history").click({ timeout: 10_000 });
    await page.locator(".bookmark-item", { hasText: "here is Delta one" }).getByText("notes.md").first().click({ timeout: 5000 });
    await shows(page, "Delta one");
    await page.locator("#composer-input").fill("have you read it?");
    await page.locator("#send-btn").click();
    await page.waitForFunction(() => location.hash.startsWith("#/c/"));
    await shows(page, "Delta one");
    await page.reload();
    await shows(page, "Delta one");
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 30_000);
