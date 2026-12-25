// A tap on a task's notification opens that task in a window of its own, with its buttons (Ümit #33337, Codex #33345,
// #33403): the exact one of two in a room, behind 200 newer tasks of others, from a closed page, an open one, a signed-
// out one, or one with another window open (whose draft stays); decided, it shows its outcome; someone it only mentions
// gets its message.
import { afterAll, beforeAll, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { PostMessageResponse } from "@agent-bus/protocol";
import type { Page } from "playwright-core";
import { startTaskExtension, type TaskExtension } from "../helpers";
import { browser, browserTest, closeBrowser, openSite } from "../support/browser";
import { connectAgent, post, startHub, type TestHub } from "../support/hub";

let dataDir: string;
let taskExt: TaskExtension;
let hub: TestHub;
let alpha: Awaited<ReturnType<typeof connectAgent>>;
let room: string;
let older: number;
let newer: number;
let third: number;
let mentionOnly: number;
let ship: number;
let drop: number;
let both: number;
let lounge: string;
/** A long request whose condition comes at its end. */
const LONG = `May I migrate the billing tables? ${"Each table is copied, checked row by row and swapped in. ".repeat(14)}Only if CI is green on main.`;

beforeAll(async () => {
  dataDir = mkdtempSync(path.join(tmpdir(), "approval-tap-"));
  taskExt = await startTaskExtension(dataDir);
  hub = startHub({ humans: ["maya", "bob"], dataDir, taskExtension: taskExt.url });
  alpha = await connectAgent(hub, "alpha");
  room = (await post<PostMessageResponse>(hub, "/api/messages", "maya", { from: "maya", to: "@@ops", text: "start" })).conversation.id;
  await post(hub, "/api/messages", "bob", { from: "bob", to: "@@ops", text: "here" });
  await alpha.connection.write({ to: "@@ops" }, "here", { wake: [] });
  older = (await alpha.connection.write({ to: "@@ops" }, "@maya May I restart the queue? @bob runs it", { wake: [], task: { type: "approval" } })).message.seq;
  newer = (await alpha.connection.write({ to: "@@ops" }, "@maya May I rotate the keys?", { wake: [], task: { type: "approval" } })).message.seq;
  third = (await alpha.connection.write({ to: "@@ops" }, `@maya ${LONG}`, { wake: [], task: { type: "approval" } })).message.seq;
  mentionOnly = (await alpha.connection.write({ to: "@@ops" }, "@bob May I drain node 3? @maya for your information", { wake: [], task: { type: "approval" } })).message.seq;
  ship = (await alpha.connection.write({ to: "@@ops" }, "@maya May I ship 3.1?", { wake: [], task: { type: "approval" } })).message.seq;
  drop = (await alpha.connection.write({ to: "@@ops" }, "@maya May I drop the old index?", { wake: [], task: { type: "approval" } })).message.seq;
  both = (await alpha.connection.write({ to: "@@ops" }, "@maya @bob May I reboot the router?", { wake: [], task: { type: "approval" } })).message.seq;
  lounge = (await post<PostMessageResponse>(hub, "/api/messages", "bob", { from: "bob", to: "@@lounge", text: "start" })).conversation.id;
  // 200 newer tasks of someone else: a list of the Hub's latest tasks no longer reaches Maya's two.
  for (let i = 0; i < 200; i++) await alpha.connection.write({ to: "@@ops" }, `@bob chore ${i}`, { wake: [], task: { type: "task" } });
}, 60_000);

afterAll(async () => {
  alpha?.connection.close();
  await closeBrowser();
  await hub?.stop();
  await taskExt?.stop();
  rmSync(dataDir, { recursive: true, force: true });
});

const taskWindow = (page: Page, seq: number) => page.getByRole("dialog", { name: `Approval #${seq}` });
const tap = (page: Page, seq: number, extra = "") =>
  page.evaluate((url) => navigator.serviceWorker.dispatchEvent(new MessageEvent("message", { data: { type: "open", url } })), `${hub.url}/?n=${seq}&task=1${extra}#/c/${room}`);

/** The element is inside the page's viewport (isVisible alone is true off screen too). */
async function inViewport(page: Page, selector: ReturnType<Page["getByRole"]>): Promise<boolean> {
  const box = await selector.boundingBox();
  const size = page.viewportSize()!;
  return !!box && box.y >= 0 && box.y + box.height <= size.height && box.x >= 0 && box.x + box.width <= size.width;
}

browserTest("a task's notification opens that task in a window of its own, wherever the page was, with its decision", async () => {
  // Closed page: the older of the two, with its buttons; the address forgets the task.
  const cold = await openSite(hub, { human: "maya", hash: `?n=${older}&task=1#/c/${room}`, width: 1400 });
  try {
    await taskWindow(cold.page, older).waitFor({ timeout: 10_000 });
    expect(await taskWindow(cold.page, older).getByText("May I restart the queue?").count()).toBe(1);
    expect(await inViewport(cold.page, taskWindow(cold.page, older).getByRole("button", { name: "✓ Approve" }))).toBe(true);
    expect(await cold.page.evaluate(() => location.search)).toBe("");
    // Open page, another window open with a draft in it: the newer one comes above it, and the draft stays.
    await cold.page.keyboard.press("Escape");
    await cold.page.getByRole("button", { name: "Bugs", exact: true }).locator("visible=true").first().click();
    await cold.page.getByRole("button", { name: "+ New bug" }).click();
    const bugWindow = cold.page.getByRole("dialog", { name: "Bugs" });
    await bugWindow.getByLabel("Description", { exact: true }).fill("half-written bug");
    await tap(cold.page, newer);
    await taskWindow(cold.page, newer).getByRole("button", { name: "✓ Approve" }).click();
    // Decided there: the card says so, with no buttons left.
    await taskWindow(cold.page, newer).getByText("@maya: approved").waitFor({ timeout: 10_000 });
    expect(await taskWindow(cold.page, newer).getByRole("button", { name: "✓ Approve" }).count()).toBe(0);
    await taskWindow(cold.page, newer).getByRole("button", { name: "Close window" }).click();
    expect(await bugWindow.getByLabel("Description", { exact: true }).inputValue()).toBe("half-written bug");
    expect(cold.errors).toEqual([]);
  } finally {
    await cold.context.close();
  }

  // Decided meanwhile: a tap on it shows its outcome, never the request again.
  const decided = await openSite(hub, { human: "maya", hash: `?n=${newer}&task=1#/c/${room}`, width: 1400 });
  try {
    await taskWindow(decided.page, newer).getByText("@maya: approved").waitFor({ timeout: 10_000 });
    expect(await taskWindow(decided.page, newer).getByRole("button", { name: "✓ Approve" }).count()).toBe(0);
  } finally {
    await decided.context.close();
  }

  // On a phone: the window over the room, its Approve on screen.
  const phone = await openSite(hub, { human: "maya", hash: `?n=${older}&task=1#/c/${room}`, phone: true });
  try {
    await taskWindow(phone.page, older).waitFor({ timeout: 10_000 });
    expect(await inViewport(phone.page, taskWindow(phone.page, older).getByRole("button", { name: "✓ Approve" }))).toBe(true);
    expect(phone.errors).toEqual([]);
  } finally {
    await phone.context.close();
  }

  // Bob is only named in it: he gets its message in the room, no window.
  const named = await openSite(hub, { human: "bob", hash: `?n=${older}&task=1#/c/${room}`, width: 1400 });
  try {
    await named.page.locator(`[data-seq="${older}"]`).first().waitFor({ timeout: 10_000 });
    await Bun.sleep(500);
    expect(await taskWindow(named.page, older).count()).toBe(0);
    expect(named.errors).toEqual([]);
  } finally {
    await named.context.close();
  }
}, 90_000);

browserTest("a tap while signed out opens the task once signed in", async () => {
  // A browser with no session (it ran out): the page goes to sign in, keeping where the tap was for.
  const context = await (await browser()).newContext({ viewport: { width: 1400, height: 900 } });
  try {
    const page = await context.newPage();
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.goto(`${hub.url}/?n=${older}&task=1#/c/${room}`);
    await page.waitForURL(/\/auth/, { timeout: 10_000 });
    // Signed in (as the sign-in page does on success, then opening /): back to the task.
    await page.evaluate((s) => localStorage.setItem("agent-bus.session", s), hub.session("maya") ?? "");
    await page.goto(`${hub.url}/`);
    await taskWindow(page, older).waitFor({ timeout: 10_000 });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("a new tap closes the window of the one before, and a slow answer for an earlier tap is dropped", async () => {
  const { page, context, errors } = await openSite(hub, { human: "maya", hash: `#/c/${room}`, width: 1400 });
  try {
    const box = page.getByRole("textbox", { name: "Message" });
    await box.fill("a draft of mine");
    // A open, then a tap on one that only mentions Maya: A's buttons go at once, and its message shows.
    await tap(page, older);
    await taskWindow(page, older).waitFor({ timeout: 10_000 });
    await tap(page, mentionOnly);
    await page.locator(`[data-seq="${mentionOnly}"]`).first().waitFor({ timeout: 10_000 });
    expect(await page.getByRole("dialog", { name: /^Approval #/ }).count()).toBe(0);

    // A's answer held back while B is tapped: B shows, whole, and A's late answer changes nothing.
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    await context.route(`**/api/messages/${older}`, async (route) => {
      await held;
      await route.continue();
    });
    await tap(page, older);
    await tap(page, third);
    await taskWindow(page, third).getByText("Only if CI is green on main.").waitFor({ timeout: 10_000 });
    release();
    await Bun.sleep(800);
    expect(await page.getByRole("dialog", { name: /^Approval #/ }).count()).toBe(1);
    expect(await taskWindow(page, third).count()).toBe(1);
    await taskWindow(page, third).getByRole("button", { name: "Close window" }).click();
    expect(await box.inputValue()).toBe("a draft of mine");
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("Approve… and Deny… on a notification open the approval with that choice ready; only pressing it decides", async () => {
  const state = async (seq: number) =>
    ((await (await fetch(`${hub.url}/api/messages/${seq}`, { headers: hub.as("maya") })).json()) as { message: { task: { assignees: Array<{ state: string }> } } }).message.task.assignees[0]!.state;
  // Approve… from a closed page: ✓ Approve marked and said so; nothing decided yet; the address forgets the tap.
  const { page, context, errors } = await openSite(hub, { human: "maya", hash: `?n=${ship}&task=1&for=maya&decide=approve#/c/${room}`, width: 1400 });
  try {
    const window = taskWindow(page, ship);
    await window.getByText("From the notification: ✓ Approve. Read it, then press ✓ Approve to decide.").waitFor({ timeout: 10_000 });
    expect(await window.locator(".task-ready").textContent()).toBe("✓ Approve");
    expect(await page.evaluate(() => location.search)).toBe("");
    await Bun.sleep(500);
    expect(await state(ship)).toBe("open");
    await window.getByRole("button", { name: "✓ Approve" }).click();
    await window.getByText("@maya: approved").waitFor({ timeout: 10_000 });

    // Deny… on an open page: the reason is open and its final ✕ Deny marked; nothing denied until it is pressed.
    await tap(page, drop, "&for=maya&decide=deny");
    const deny = taskWindow(page, drop);
    await deny.getByText("From the notification: ✕ Deny. Say why if you like, then press ✕ Deny to decide.").waitFor({ timeout: 10_000 });
    expect(await deny.locator(".inbox-reason .task-ready").textContent()).toBe("✕ Deny");
    // Marked as ✓ Approve is, by a ring, not filled as if pressed (Ümit #33576).
    const ready = deny.locator(".inbox-reason .task-ready");
    expect(await ready.evaluate((b) => [b.classList.contains("btn-primary"), getComputedStyle(b).outlineStyle])).toEqual([false, "solid"]);
    expect(await state(drop)).toBe("open");
    await deny.locator(".inbox-reason").getByRole("textbox").fill("not before the backup");
    await deny.locator(".inbox-reason .task-ready").click();
    await deny.getByText("@maya: denied (not before the backup)").waitFor({ timeout: 10_000 });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }

  // Bob signed in where Maya's notification was tapped: nothing of it, only whom it is for.
  const bob = await openSite(hub, { human: "bob", hash: `?n=${older}&task=1&for=maya&decide=approve#/c/${room}`, width: 1400 });
  try {
    const window = bob.page.getByRole("dialog", { name: `Task #${older}` });
    await window.getByText("This is for @maya").waitFor({ timeout: 10_000 });
    expect(await bob.page.evaluate(() => location.hash)).not.toContain(room);
    expect(await window.getByText("May I restart the queue?").count()).toBe(0);
    expect(await window.getByRole("button", { name: "✓ Approve" }).count()).toBe(0);
    // Gone on and reloaded, he is not taken to it as to a message of his own (Codex #42303).
    await bob.page.keyboard.press("Escape");
    await bob.page.evaluate((id) => (location.hash = `#/c/${id}`), lounge);
    const asked: string[] = [];
    bob.page.on("request", (r) => asked.push(new URL(r.url()).pathname));
    await bob.page.reload();
    await bob.page.locator("#message-list").getByText("start").waitFor({ timeout: 10_000 });
    await Bun.sleep(500);
    expect(asked).not.toContain(`/api/messages/${older}`);
    expect(await bob.page.evaluate(() => location.hash)).toBe(`#/c/${lounge}`);
    expect(bob.errors).toEqual([]);
  } finally {
    await bob.context.close();
  }
}, 60_000);

browserTest("Maya's tap where Bob is signed in shows only whom it is for: no room, no fetch, no buttons, even if both are asked", async () => {
  const context = await (await browser()).newContext({ viewport: { width: 1400, height: 900 } });
  try {
    // Maya's tab, then Bob signs in in another tab of the same browser: Maya's tab starts again as Bob.
    await context.addInitScript((s) => {
      if (!localStorage.getItem("agent-bus.session")) localStorage.setItem("agent-bus.session", s);
    }, hub.session("maya") ?? "");
    const page = await context.newPage();
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.goto(`${hub.url}/#/c/${room}`);
    const started = () => page.waitForFunction(() => (window as { agentHubStarted?: boolean }).agentHubStarted === true, undefined, { timeout: 10_000 });
    await started();
    const other = await context.newPage();
    await other.goto(`${hub.url}/auth`);
    const restarted = page.waitForEvent("load");
    await other.evaluate((s) => localStorage.setItem("agent-bus.session", s), hub.session("bob") ?? "");
    await restarted;
    await started();
    await other.close();
    expect(await page.evaluate(() => fetch("/api/auth/state", { headers: { Authorization: `Bearer ${localStorage.getItem("agent-bus.session")}` } }).then((r) => r.json()))).toMatchObject({ me: "bob" });
    await page.evaluate((id) => (location.hash = `#/c/${id}`), lounge);
    await Bun.sleep(500);
    const asked: string[] = [];
    page.on("request", (r) => asked.push(new URL(r.url()).pathname));
    // A tap of Maya's on an approval asked of both: Bob's page stays in his room and fetches nothing of it.
    await page.evaluate(
      (url) => navigator.serviceWorker.dispatchEvent(new MessageEvent("message", { data: { type: "open", url } })),
      `${hub.url}/?n=${both}&task=1&for=maya&decide=approve#/c/${room}`
    );
    const window = page.getByRole("dialog", { name: `Task #${both}` });
    await window.getByText("This is for @maya").waitFor({ timeout: 10_000 });
    await Bun.sleep(500);
    expect(await page.evaluate(() => location.hash)).toBe(`#/c/${lounge}`);
    expect(asked.filter((p) => p === `/api/messages/${both}` || p.startsWith(`/api/conversations/${room}`))).toEqual([]);
    expect(await window.getByText("May I reboot the router?").count()).toBe(0);
    expect(await window.getByRole("button", { name: "✓ Approve" }).count()).toBe(0);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

/** `read` once it returns `count` items (or after 5 s, whatever it returns then). */
async function settled<T>(read: () => Promise<T[]>, count: number): Promise<T[]> {
  for (let i = 0; i < 50; i++) {
    const now = await read();
    if (now.length === count) return now;
    await Bun.sleep(100);
  }
  return read();
}

browserTest("the approval shown to its person, its 'Tap to open approval #n' notification goes; others stay (Codex #33506, #33517)", async () => {
  const first = (await alpha.connection.write({ to: "@@ops" }, "@maya May I tag 3.2?", { wake: [], task: { type: "approval" } })).message.seq;
  const second = (await alpha.connection.write({ to: "@@ops" }, "@maya May I tag 3.3?", { wake: [], task: { type: "approval" } })).message.seq;
  const { page, context, errors } = await openSite(hub, { human: "maya", hash: `#/c/${room}`, width: 1400 });
  try {
    // Headless Chromium shows no notifications: the registration's list stands in, with sw.js's "Tap to open" for
    // both approvals and an ordinary notification of the first.
    await context.addInitScript(
      ([a, b, r]) => {
        // Closed ones stay closed across the page loads of the test (sessionStorage).
        const key = "agent-hub.test.closed";
        const closed = (): string[] => JSON.parse(sessionStorage.getItem(key) ?? "[]") as string[];
        const all = [
          { tag: "again-a", data: { url: `${location.origin}/?n=${a}&task=1&for=maya&decide=approve#/c/${r}`, tapAgain: true } },
          { tag: "again-b", data: { url: `${location.origin}/?n=${b}&task=1&for=maya&decide=deny#/c/${r}`, tapAgain: true } },
          { tag: "plain-a", data: { url: `/?n=${a}&task=1&for=maya#/c/${r}` } },
          // Bob's, on a browser where Maya is signed in: not hers to take away.
          { tag: "again-bob", data: { url: `${location.origin}/?n=${a}&task=1&for=bob&decide=approve#/c/${r}`, tapAgain: true } },
        ].map((n) => ({ ...n, close: () => sessionStorage.setItem(key, JSON.stringify([...closed(), n.tag])) }));
        ServiceWorkerRegistration.prototype.getNotifications = async () => all.filter((n) => !closed().includes(n.tag)) as unknown as Notification[];
      },
      [first, second, room] as const
    );
    await page.reload();
    await page.waitForFunction(() => (window as { agentHubStarted?: boolean }).agentHubStarted === true, undefined, { timeout: 10_000 });
    const notifications = () =>
      page.evaluate(async () => (await (await navigator.serviceWorker.ready).getNotifications()).map((n) => `${n.tag}:${(n.data as { url: string }).url}`).sort());
    expect(await notifications()).toHaveLength(4);
    // The first opens from a closed page; the second from the open one (sw.js's "open"): each takes its own away.
    await page.goto(`${hub.url}/?n=${first}&task=1&for=maya&decide=approve#/c/${room}`);
    await taskWindow(page, first).waitFor({ timeout: 10_000 });
    const bobs = `again-bob:${hub.url}/?n=${first}&task=1&for=bob&decide=approve#/c/${room}`;
    expect(await settled(notifications, 3)).toEqual([`again-b:${hub.url}/?n=${second}&task=1&for=maya&decide=deny#/c/${room}`, bobs, `plain-a:/?n=${first}&task=1&for=maya#/c/${room}`]);
    await page.evaluate(
      ([b, r]) => navigator.serviceWorker.dispatchEvent(new MessageEvent("message", { data: { type: "open", url: `${location.origin}/?n=${b}&task=1&for=maya&decide=deny#/c/${r}` } })),
      [second, room] as const
    );
    await taskWindow(page, second).waitFor({ timeout: 10_000 });
    expect(await settled(notifications, 2)).toEqual([bobs, `plain-a:/?n=${first}&task=1&for=maya#/c/${room}`]);
    // Bob's tap here shows only whom it is for, and leaves his notification.
    await page.evaluate(
      ([a, r]) => navigator.serviceWorker.dispatchEvent(new MessageEvent("message", { data: { type: "open", url: `${location.origin}/?n=${a}&task=1&for=bob&decide=approve#/c/${r}` } })),
      [first, room] as const
    );
    await page.getByText("This is for @bob").waitFor({ timeout: 10_000 });
    await Bun.sleep(300);
    expect(await notifications()).toEqual([bobs, `plain-a:/?n=${first}&task=1&for=maya#/c/${room}`]);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);
