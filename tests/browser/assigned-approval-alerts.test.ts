// An approval or task assigned to a person tells them, though its @names are taken off its text (Ümit #33337): one
// alert per device. A subscribed device gets the push, held back only for a message the person's page in front says it
// shows; a browser without push shows the page's own notification. Never for a bystander or a muted conversation
// (Codex #33345, #33371, #33381, #33383).
import { afterAll, beforeAll, expect } from "bun:test";
import { createECDH } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { PostMessageResponse } from "@agent-bus/protocol";
import type { BrowserContext, Page } from "playwright-core";
import { SEEN_WAIT_MS } from "../../packages/server/src/push";
import { startTaskExtension, type TaskExtension } from "../helpers";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { connectAgent, post, startHub, type TestHub } from "../support/hub";

const people = ["carol", "uma", "maya", "bob"];
let dataDir: string;
let taskExt: TaskExtension;
let hub: TestHub;
let service: ReturnType<typeof Bun.serve>;
let alpha: Awaited<ReturnType<typeof connectAgent>>;
/** The device each push went to, by its owner's name. */
let pushed: string[] = [];

beforeAll(async () => {
  dataDir = mkdtempSync(path.join(tmpdir(), "assigned-alerts-"));
  taskExt = await startTaskExtension(dataDir);
  service = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      pushed.push(new URL(req.url).pathname.split("/").at(-1)!);
      return new Response(null, { status: 201 });
    },
  });
  hub = startHub({ humans: people, dataDir, taskExtension: taskExt.url, pushAnyEndpoint: true });
  alpha = await connectAgent(hub, "alpha");
});

afterAll(async () => {
  alpha?.connection.close();
  await closeBrowser();
  await hub?.stop();
  await taskExt?.stop();
  service?.stop(true);
  rmSync(dataDir, { recursive: true, force: true });
});

const settle = () => Bun.sleep(300);
/** Past the wait for a page in front to say it shows the message. */
const settleLooking = () => Bun.sleep(SEEN_WAIT_MS + 500);

async function subscribe(person: string): Promise<void> {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  const subscription = { endpoint: endpointOf(person), keys: { p256dh: ecdh.getPublicKey().toString("base64url"), auth: Buffer.alloc(16, 7).toString("base64url") } };
  await post(hub, "/api/push/subscribe", person, { from: person, subscription });
}

type Shown = Array<{ title: string; tag?: string; url?: string }>;

/** The endpoint `person`'s device subscribed with (subscribe). */
const endpointOf = (person: string): string => `http://127.0.0.1:${service.port}/push/${person}`;

/**
 * `person`'s Agent Hub, in front on conversation `at`, notifications allowed. `push`: this browser has the Hub's push
 * on: marked, and holding the subscription the Hub has for `person` (the page checks that at start, Can #36028; headless
 * Chromium has no push service, so PushManager stands in). Like a phone's browser, `new Notification` throws; what the
 * page shows through its service worker is recorded.
 */
async function openPage(person: string, at: string, push: boolean, width = 1280): Promise<{ page: Page; context: BrowserContext; errors: string[]; shown: () => Promise<Shown> }> {
  const site = await openSite(hub, { human: person, hash: `#/c/${at}`, width });
  await site.context.addInitScript(([pushOn, endpoint]: readonly [boolean, string]) => {
    const shown: Shown = [];
    (window as unknown as { shown: Shown }).shown = shown;
    class PhoneNotification {
      static permission = "granted";
      static requestPermission = async () => "granted";
      constructor() {
        throw new TypeError("Illegal constructor. Use ServiceWorkerRegistration.showNotification() instead.");
      }
    }
    Object.defineProperty(window, "Notification", { value: PhoneNotification, configurable: true });
    ServiceWorkerRegistration.prototype.showNotification = async function (title: string, options?: NotificationOptions) {
      shown.push({ title, tag: options?.tag, url: (options?.data as { url?: string } | undefined)?.url });
    };
    if (pushOn) {
      localStorage.setItem("agent-bus.push", "1");
      // A browser that doesn't say a subscription's key: the page asks the Hub whether it has this endpoint.
      const sub = { endpoint, expirationTime: null, options: { userVisibleOnly: true, applicationServerKey: null }, toJSON: () => ({ endpoint }), unsubscribe: async () => true };
      PushManager.prototype.getSubscription = async () => sub as unknown as PushSubscription;
    } else localStorage.removeItem("agent-bus.push");
  }, [push, endpointOf(person)] as const);
  await site.page.reload();
  await site.page.evaluate(() => navigator.serviceWorker.ready.then(() => undefined));
  await site.page.waitForLoadState("networkidle");
  await Bun.sleep(500);
  return { ...site, shown: () => site.page.evaluate(() => (window as unknown as { shown: Shown }).shown) };
}

browserTest("an approval tells each person assigned it once per device; never a bystander or a muted conversation", async () => {
  // @@ship: everyone and alpha; Carol has it muted. Maya's and Carol's pages are open on another project.
  const ship = (await post<PostMessageResponse>(hub, "/api/messages", "carol", { from: "carol", to: "@@ship", text: "start" })).conversation.id;
  for (const person of ["uma", "maya", "bob"]) await post(hub, "/api/messages", person, { from: person, to: "@@ship", text: "here" });
  await alpha.connection.write({ to: "@@ship" }, "here", { wake: [] });
  await post(hub, `/api/conversations/${ship}/notify`, "carol", { from: "carol", level: "none" });
  const lounge = (await post<PostMessageResponse>(hub, "/api/messages", "maya", { from: "maya", to: "@@lounge", text: "start" })).conversation.id;
  await post(hub, "/api/messages", "carol", { from: "carol", to: "@@lounge", text: "here" });
  for (const person of ["uma", "maya", "carol", "bob"]) await subscribe(person);
  const maya = await openPage("maya", lounge, true);
  const carol = await openPage("carol", lounge, false);
  try {
    pushed = [];
    // Maya and Uma are asked, Uma also named in the text; Carol is asked where she muted it; Bob only reads.
    expect(await maya.page.evaluate(() => localStorage.getItem("agent-bus.push"))).toBe("1");
    const ask = await alpha.connection.write({ to: "@@ship" }, "@maya @uma @carol May I ship 2.0? @uma has the numbers", { wake: [], task: { type: "approval" } });
    expect(ask.message.task?.assignees.map((a) => a.id)).toEqual(["maya", "uma", "carol"]);
    await settle();
    // Uma, with no page open, at once.
    expect(pushed).toEqual(["uma"]);
    await settleLooking();
    // Maya looks at another project: her device gets the push, and her page, whose device has push, adds nothing.
    expect(pushed.sort()).toEqual(["maya", "uma"]);
    expect(await maya.shown()).toEqual([]);
    // Muted: nothing on Carol's page (no push in this browser) and no push.
    expect(await carol.shown()).toEqual([]);

    // Maya opens @@ship: one on her screen there gets no push.
    await maya.page.evaluate((id) => (location.hash = `#/c/${id}`), ship);
    await maya.page.locator("#message-list").getByText("May I ship 2.0?").waitFor({ timeout: 10_000 });
    pushed = [];
    await alpha.connection.write({ to: "@@ship" }, "@maya May I tag the release?", { wake: [], task: { type: "approval" } });
    await settleLooking();
    expect(pushed).toEqual([]);
    expect(maya.errors).toEqual([]);
    expect(carol.errors).toEqual([]);
  } finally {
    await maya.context.close();
    await carol.context.close();
  }
}, 60_000);

browserTest("a browser without push shows the page's notification through its service worker, where `new Notification` throws", async () => {
  const room = (await post<PostMessageResponse>(hub, "/api/messages", "uma", { from: "uma", to: "@@docs", text: "start" })).conversation.id;
  await alpha.connection.write({ to: "@@docs" }, "here", { wake: [] });
  const elsewhere = (await post<PostMessageResponse>(hub, "/api/messages", "uma", { from: "uma", to: "@@notes", text: "start" })).conversation.id;
  // Uma's phone has push; this browser does not.
  await subscribe("uma");
  const uma = await openPage("uma", elsewhere, false);
  try {
    const ask = await alpha.connection.write({ to: "@@docs" }, "@uma May I publish the guide?", { wake: [], task: { type: "approval" } });
    await uma.page.waitForFunction(() => (window as unknown as { shown: unknown[] }).shown.length > 0, undefined, { timeout: 10_000 });
    expect(await uma.shown()).toEqual([{ title: "alpha · @@docs", tag: `${room}-${ask.message.seq}`, url: `/?n=${ask.message.seq}&task=1&for=uma#/c/${room}` }]);
    // Her other device, subscribed earlier, gets the push too: this page did not show the message.
    pushed = [];
    await settleLooking();
    expect(pushed).toEqual(["uma"]);
    expect(uma.errors).toEqual([]);
  } finally {
    await uma.context.close();
  }
}, 60_000);

browserTest("the push is held back only for an approval on screen: not under a window, in another thread or sub-thread, or just left", async () => {
  // Codex #33381, #33383. @@deck with threads on; Maya's device has push, her page is in front.
  const deck = (await post<PostMessageResponse>(hub, "/api/messages", "maya", { from: "maya", to: "@@deck", text: "start" })).conversation.id;
  await alpha.connection.write({ to: "@@deck" }, "here", { wake: [] });
  const elsewhere = await post<PostMessageResponse>(hub, "/api/messages", "maya", { from: "maya", to: "@@notes", text: "a note elsewhere" });
  // Thread "Release plan" (#T) with a reply, and under that reply the sub-thread "Side topic" (#S).
  const thread = (await alpha.connection.write({ to: "@@deck" }, "Release plan", { wake: [] })).message.seq;
  await post(hub, `/api/messages/${thread}/title`, "maya", { from: "maya", title: "Release plan" });
  const step = (await alpha.connection.write({ replyToSeq: thread }, "first step", { wake: [] })).message.seq;
  const side = (await alpha.connection.write({ replyToSeq: step }, "a side question", { wake: [] })).message.seq;
  await post(hub, `/api/messages/${side}/title`, "maya", { from: "maya", title: "Side topic", sub: true });
  // An agent's untitled chain: it stays in the room until a person replies or titles it.
  const quick = (await alpha.connection.write({ to: "@@deck" }, "Quick question", { wake: [] })).message.seq;
  await alpha.connection.write({ to: "@@deck" }, `See #${elsewhere.message.seq}`, { wake: [] });
  await subscribe("maya");
  const maya = await openPage("maya", deck, true, 1400);
  const ask = async (text: string, target: { to: string } | { replyToSeq: number } = { to: "@@deck" }): Promise<string[]> => {
    pushed = [];
    await alpha.connection.write(target, text, { wake: [], task: { type: "approval" } });
    await settleLooking();
    return pushed;
  };
  const open = async (hash: string, shows: string): Promise<void> => {
    await maya.page.evaluate((h) => (location.hash = h), hash);
    await maya.page.getByText(shows).first().waitFor({ timeout: 10_000 });
  };
  try {
    await maya.page.evaluate(() => localStorage.setItem("agent-bus.threads", "1"));
    await maya.page.reload();
    await maya.page.getByText("Quick question").first().waitFor({ timeout: 10_000 });
    // In the room: one there is on screen, and so is one answering the agent's untitled chain, still in the room.
    expect(await ask("@maya May I open the deck?")).toEqual([]);
    expect(await ask("@maya May I answer it?", { replyToSeq: quick })).toEqual([]);

    // Under the New bug window: a push.
    await maya.page.getByRole("button", { name: "Bugs", exact: true }).locator("visible=true").first().click();
    await maya.page.getByRole("button", { name: "+ New bug" }).click();
    await maya.page.getByRole("dialog", { name: "Bugs" }).waitFor({ timeout: 10_000 });
    expect(await ask("@maya May I close the deck?")).toEqual(["maya"]);
    await maya.page.keyboard.press("Escape");
    await maya.page.getByRole("dialog", { name: "Bugs" }).waitFor({ state: "detached", timeout: 10_000 });

    // In the thread: one in it is on screen; one in its sub-thread, or in the room, is not.
    await open(`#/c/${deck}/t/${thread}`, "first step");
    expect(await ask("@maya May I take the first step?", { replyToSeq: step })).toEqual([]);
    expect(await ask("@maya May I settle the side question?", { replyToSeq: side })).toEqual(["maya"]);
    expect(await ask("@maya May I start another plan?")).toEqual(["maya"]);
    // In the sub-thread: the reverse.
    await open(`#/c/${deck}/t/${side}`, "a side question");
    expect(await ask("@maya May I close the side question?", { replyToSeq: side })).toEqual([]);
    expect(await ask("@maya May I take the second step?", { replyToSeq: step })).toEqual(["maya"]);

    // Back in the room, Go to message moves to @@notes (no hashchange): one in @@deck right after reaches her device.
    await open(`#/c/${deck}`, "Quick question");
    await maya.page.locator("a.msg-ref").filter({ hasText: `#${elsewhere.message.seq}` }).first().click();
    await maya.page.waitForFunction((id) => location.hash.includes(id), elsewhere.conversation.id, { timeout: 10_000 });
    expect(await ask("@maya May I archive the deck?")).toEqual(["maya"]);
    expect(await maya.shown()).toEqual([]);
    expect(maya.errors).toEqual([]);
  } finally {
    await maya.context.close();
  }
}, 120_000);

browserTest("the notice of a person's own step is no alert on their page either (push off, the room elsewhere)", async () => {
  // Codex #33737: "✕ Denied by @uma" names Uma; her page, which shows its own notifications, must not show it.
  const room = (await post<PostMessageResponse>(hub, "/api/messages", "uma", { from: "uma", to: "@@ops", text: "start" })).conversation.id;
  await alpha.connection.write({ to: "@@ops" }, "here", { wake: [] });
  const elsewhere = (await post<PostMessageResponse>(hub, "/api/messages", "uma", { from: "uma", to: "@@desk", text: "start" })).conversation.id;
  const uma = await openPage("uma", elsewhere, false);
  try {
    const ask = await alpha.connection.write({ to: "@@ops" }, "@uma May I restart the queue?", { wake: [], task: { type: "approval" } });
    await uma.page.waitForFunction(() => (window as unknown as { shown: unknown[] }).shown.length > 0, undefined, { timeout: 10_000 });
    await post(hub, "/api/ext/task/actions/reject", "uma", { from: "uma", message_id: ask.message.seq, reason: "not now" });
    await settle();
    // No banner for it either (Codex #33740): the room's one banner is the approval's own (Can #38941), counting it alone.
    const banners = uma.page.locator(".answer-toast");
    expect(await banners.count()).toBe(1);
    expect(await banners.textContent()).toContain("May I restart the queue?");
    expect(await banners.getAttribute("data-count")).toBe("1");
    // Another message naming her after it shows: the page still alerts, and only on that one.
    const later = await alpha.connection.write({ to: "@@ops" }, "@uma understood, later then", { wake: [] });
    await uma.page.waitForFunction(() => (window as unknown as { shown: unknown[] }).shown.length > 1, undefined, { timeout: 10_000 });
    await settle();
    expect((await uma.shown()).map((s) => s.tag)).toEqual([`${room}-${ask.message.seq}`, `${room}-${later.message.seq}`]);
    expect(uma.errors).toEqual([]);
  } finally {
    await uma.context.close();
  }
}, 60_000);
