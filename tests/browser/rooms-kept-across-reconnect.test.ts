// Ümit #33906: on a phone over Tailscale, the page's connection comes back after every few seconds away, and each time
// every room but the open one lost its messages: going back to a room showed "Loading…" and reloaded it. Now a room
// keeps what it showed through a reconnect and, opened again, fetches what it missed (Codex #33921, #33922): from where
// it was before the connection dropped, however many pages, with what was edited or deleted meanwhile as it is now and
// a message that came live after the reconnect kept; a jump to a missed message waits for it; a room the person may
// no longer read keeps nothing.
import { afterAll, beforeAll, expect } from "bun:test";
import type { BrowserContext, Page, WebSocketRoute } from "playwright-core";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { post, startHub, type TestHub } from "../support/hub";

let hub: TestHub;
beforeAll(() => {
  hub = startHub({ humans: ["carol", "uma", "maya"] });
});
afterAll(async () => {
  await closeBrowser();
  await hub.stop();
});

const say = (body: Record<string, unknown>) => {
  const from = (body.from as string | undefined) ?? "carol";
  return post(hub, "/api/messages", from, { wake: [], ...body, from });
};

/**
 * The page's viewer socket through a relay that can lose what the Hub sends (`cut`), as a phone's dropped connection
 * does, and then drop the connection (`restore`): the page connects afresh, and only then hears from the Hub again.
 */
async function relay(context: BrowserContext, page: Page) {
  let losing = false;
  const sockets: WebSocketRoute[] = [];
  await context.routeWebSocket(/\/ws\/viewer/, (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((m) => server.send(m));
    server.onMessage((m) => {
      if (!losing) ws.send(m);
    });
    sockets.push(ws);
  });
  await page.reload();
  return {
    cut: () => (losing = true),
    restore: async () => {
      const opened = sockets.length;
      losing = false;
      await sockets.at(-1)?.close();
      for (let i = 0; i < 100 && sockets.length === opened; i++) await Bun.sleep(100);
    },
  };
}

const open = (page: Page, id: string) => page.evaluate((c) => (location.hash = `#/c/${c}`), id);

browserTest("a room opened again after a gap: shown at once, then every missed page, the deletion, and the live message after the reconnect", async () => {
  const roomA = (await say({ to: "#coupons", text: "Coupon list for the sale" })).conversation.id;
  const first = (await say({ conversationId: roomA, text: "First draft of the rules" })).message.seq;
  const roomB = (await say({ to: "#shipping", text: "Shipping rates" })).conversation.id;
  const { page, context, errors } = await openSite(hub, { phone: true, hash: `#/c/${roomA}` });
  try {
    const link = await relay(context, page);
    const shown = page.locator("#message-scroll");
    await shown.getByText("First draft of the rules").waitFor({ timeout: 10_000 });
    await open(page, roomB);
    await shown.getByText("Shipping rates").waitFor({ timeout: 10_000 });

    // The connection drops: more than a page of messages comes to the first room, and its draft is deleted.
    link.cut();
    for (let i = 1; i <= 105; i++) await say({ conversationId: roomA, text: `Missed ${i} of 105` });
    await post(hub, `/api/messages/${first}/delete`, "carol", { from: "carol" });

    // It comes back. The page's state is held back; meanwhile a message comes live over the new connection.
    let releaseState!: () => void;
    const stateHeld = new Promise<void>((resolve) => (releaseState = resolve));
    let stateAsked = false;
    await page.route("**/api/state", async (route) => {
      stateAsked = true;
      await stateHeld;
      await route.continue().catch(() => undefined);
    });
    await link.restore();
    for (let i = 0; i < 50 && !stateAsked; i++) await Bun.sleep(100);
    expect(stateAsked).toBe(true);
    await say({ conversationId: roomA, text: "Live after the reconnect" });
    await Bun.sleep(500);
    releaseState();
    await page.unroute("**/api/state");

    // Back to the first room, its fetch held: what it showed is there at once, not "Loading…".
    let releaseRoom!: () => void;
    const roomHeld = new Promise<void>((resolve) => (releaseRoom = resolve));
    await page.route(`**/api/conversations/${roomA}/messages**`, async (route) => {
      await roomHeld;
      await route.continue().catch(() => undefined);
    });
    await open(page, roomA);
    await shown.getByText("Coupon list for the sale").waitFor({ timeout: 2_000 });
    expect(await shown.getByText("Loading…").isVisible()).toBe(false);
    releaseRoom();
    // Then all of it: the earliest missed message, the live one, and the draft as deleted.
    await shown.getByText("Missed 1 of 105", { exact: true }).waitFor({ state: "attached", timeout: 10_000 });
    await shown.getByText("Missed 105 of 105", { exact: true }).waitFor({ state: "attached", timeout: 10_000 });
    await shown.getByText("Live after the reconnect").waitFor({ state: "attached", timeout: 10_000 });
    expect(await shown.getByText("First draft of the rules").count()).toBe(0);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 90_000);

browserTest("a jump to a message a kept room missed waits for it, and shows it", async () => {
  const roomA = (await say({ to: "#returns", text: "Returns policy" })).conversation.id;
  const roomB = (await say({ to: "#payments", text: "Payment providers" })).conversation.id;
  const { page, context, errors } = await openSite(hub, { phone: true, hash: `#/c/${roomA}` });
  try {
    const link = await relay(context, page);
    const shown = page.locator("#message-scroll");
    await shown.getByText("Returns policy").waitFor({ timeout: 10_000 });
    await open(page, roomB);
    await shown.getByText("Payment providers").waitFor({ timeout: 10_000 });
    link.cut();
    const target = (await say({ conversationId: roomA, text: "Refunds within 30 days" })).message.seq;
    await link.restore();
    await Bun.sleep(1_000);
    await page.evaluate((seq) => (location.hash = `#/m/${seq}`), target);
    // Shown and flashed as the jump's target, not just loaded later (Codex #33922: the flash ran before the fetch).
    await shown.locator(`.msg.msg-flash[data-seq="${target}"]`).getByText("Refunds within 30 days").waitFor({ timeout: 10_000 });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("a kept group the person left while away keeps nothing: back to it, its messages are gone", async () => {
  const group = (await say({ from: "uma", to: "@{carol,maya}", text: "Group plan: launch on Friday" })).conversation.id;
  const roomB = (await say({ to: "#press", text: "Press notes" })).conversation.id;
  const { page, context } = await openSite(hub, { phone: true, hash: `#/c/${group}` });
  try {
    const link = await relay(context, page);
    const shown = page.locator("#message-scroll");
    await shown.getByText("Group plan: launch on Friday").waitFor({ timeout: 10_000 });
    await open(page, roomB);
    await shown.getByText("Press notes").waitFor({ timeout: 10_000 });
    link.cut();
    // From another device of hers.
    await post(hub, `/api/conversations/${group}/leave`, "carol", { from: "carol" });
    await link.restore();
    await Bun.sleep(1_500);
    await page.goBack();
    await Bun.sleep(1_500);
    expect(await shown.getByText("Group plan: launch on Friday").count()).toBe(0);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("a room that was empty when the connection dropped can still reach every page that came meanwhile", async () => {
  // A Hub of its own: its @all has no messages yet.
  const empty = startHub({ humans: ["carol"] });
  try {
    const roomB = (await post(empty, "/api/messages", "carol", { from: "carol", wake: [], to: "#notes", text: "Notes room" })).conversation.id;
    const { page, context, errors } = await openSite(empty, { phone: true, hash: "#/c/all" });
    try {
      const link = await relay(context, page);
      const shown = page.locator("#message-scroll");
      await page.waitForFunction(() => !document.querySelector("#message-empty")?.textContent?.includes("Loading"), undefined, { timeout: 10_000 });
      await open(page, roomB);
      await shown.getByText("Notes room").waitFor({ timeout: 10_000 });
      link.cut();
      for (let i = 1; i <= 105; i++) await post(empty, "/api/messages", "carol", { from: "carol", wake: [], conversationId: "all", text: `Away ${i} of 105` });
      await link.restore();
      await Bun.sleep(1_000);
      await open(page, "all");
      await shown.getByText("Away 105 of 105", { exact: true }).waitFor({ state: "attached", timeout: 10_000 });
      // Codex #33922: the page's own paging, not the empty list's "nothing earlier".
      const earlier = page.locator("#load-earlier-btn");
      await earlier.waitFor({ timeout: 5_000 });
      for (let i = 0; i < 10 && (await shown.getByText("Away 1 of 105", { exact: true }).count()) === 0; i++) {
        await earlier.click();
        await Bun.sleep(500);
      }
      await shown.getByText("Away 1 of 105", { exact: true }).waitFor({ state: "attached", timeout: 5_000 });
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  } finally {
    await empty.stop();
  }
}, 90_000);

browserTest("a thread moved away to a group the person cannot read, while away, is gone from the kept room", async () => {
  // A Hub of its own, so @all holds only this thread.
  const moving = startHub({ humans: ["carol", "uma", "maya", "dana"] });
  const as = (from: string, body: Record<string, unknown>) => post(moving, "/api/messages", from, { wake: [], ...body, from });
  try {
    const root = (await as("uma", { conversationId: "all", text: "Thread: supplier prices" })).message.seq;
    await as("maya", { replyToSeq: root, text: "Reply: prices go up in March" });
    await as("carol", { conversationId: "all", text: "Unrelated note" });
    const privateGroup = (await as("uma", { to: "@{maya,dana}", text: "Just us three" })).conversation.id;
    const roomB = (await as("carol", { to: "#ledger", text: "Ledger room" })).conversation.id;
    const { page, context, errors } = await openSite(moving, { phone: true, hash: "#/c/all" });
    try {
      const link = await relay(context, page);
      const shown = page.locator("#message-scroll");
      await shown.getByText("Thread: supplier prices").waitFor({ timeout: 10_000 });
      await open(page, roomB);
      await shown.getByText("Ledger room").waitFor({ timeout: 10_000 });
      link.cut();
      await post(moving, `/api/messages/${root}/move-thread`, "uma", { from: "uma", toConversationId: privateGroup });
      await as("carol", { conversationId: "all", text: "Marker after the move" });
      await link.restore();
      await Bun.sleep(1_000);
      await open(page, "all");
      await shown.getByText("Marker after the move").waitFor({ timeout: 10_000 });
      expect(await shown.getByText("Thread: supplier prices").count()).toBe(0);
      expect(await shown.getByText("Unrelated note").count()).toBe(1);
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  } finally {
    await moving.stop();
  }
}, 60_000);

browserTest("a message deleted while away on an earlier page the room had loaded shows as deleted", async () => {
  const first = await say({ to: "#archive", text: "Old 0" });
  const roomA = first.conversation.id;
  const oldest = first.message.seq;
  for (let i = 1; i <= 120; i++) await say({ conversationId: roomA, text: `Old ${i}` });
  const roomB = (await say({ to: "#inventory", text: "Inventory room" })).conversation.id;
  const { page, context, errors } = await openSite(hub, { phone: true, hash: `#/c/${roomA}` });
  try {
    const link = await relay(context, page);
    const shown = page.locator("#message-scroll");
    await shown.getByText("Old 120", { exact: true }).waitFor({ timeout: 10_000 });
    const earlier = page.locator("#load-earlier-btn");
    for (let i = 0; i < 10 && (await shown.getByText("Old 0", { exact: true }).count()) === 0; i++) {
      await earlier.click();
      await Bun.sleep(500);
    }
    await shown.getByText("Old 0", { exact: true }).waitFor({ state: "attached", timeout: 5_000 });
    await open(page, roomB);
    await shown.getByText("Inventory room").waitFor({ timeout: 10_000 });
    link.cut();
    await post(hub, `/api/messages/${oldest}/delete`, "carol", { from: "carol" });
    await say({ conversationId: roomA, text: "Marker after the deletion" });
    await link.restore();
    await Bun.sleep(1_000);
    await open(page, roomA);
    await shown.getByText("Marker after the deletion").waitFor({ state: "attached", timeout: 10_000 });
    await shown.getByText("Old 1", { exact: true }).waitFor({ state: "attached", timeout: 10_000 });
    expect(await shown.getByText("Old 0", { exact: true }).count()).toBe(0);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 90_000);

browserTest("a thread moved away while the room's refresh is under way does not come back with the page fetched before", async () => {
  const racing = startHub({ humans: ["carol", "uma", "maya", "dana"] });
  const as = (from: string, body: Record<string, unknown>) => post(racing, "/api/messages", from, { wake: [], ...body, from });
  try {
    const root = (await as("uma", { conversationId: "all", text: "Thread: freight quotes" })).message.seq;
    await as("maya", { replyToSeq: root, text: "Reply: the cheapest is by sea" });
    const privateGroup = (await as("uma", { to: "@{maya,dana}", text: "Just us three" })).conversation.id;
    const roomB = (await as("carol", { to: "#customs", text: "Customs room" })).conversation.id;
    const { page, context, errors } = await openSite(racing, { phone: true, hash: "#/c/all" });
    try {
      const link = await relay(context, page);
      const shown = page.locator("#message-scroll");
      await shown.getByText("Thread: freight quotes").waitFor({ timeout: 10_000 });
      await open(page, roomB);
      await shown.getByText("Customs room").waitFor({ timeout: 10_000 });
      link.cut();
      await as("carol", { conversationId: "all", text: "Marker while away" });
      await link.restore();
      await Bun.sleep(1_000);
      // The refresh's page is fetched from the Hub (with the thread in it) and held back on its way to the page.
      let fetchedOnce = false;
      let release!: () => void;
      const held = new Promise<void>((resolve) => (release = resolve));
      await page.route("**/api/conversations/all/messages**", async (route) => {
        const response = await route.fetch();
        fetchedOnce = true;
        await held;
        await route.fulfill({ response }).catch(() => undefined);
      });
      await open(page, "all");
      for (let i = 0; i < 100 && !fetchedOnce; i++) await Bun.sleep(100);
      expect(fetchedOnce).toBe(true);
      // Meanwhile the thread moves away: the live frame takes it out of the list on screen.
      await post(racing, `/api/messages/${root}/move-thread`, "uma", { from: "uma", toConversationId: privateGroup });
      for (let i = 0; i < 50 && (await shown.getByText("Thread: freight quotes").count()) > 0; i++) await Bun.sleep(100);
      expect(await shown.getByText("Thread: freight quotes").count()).toBe(0);
      release();
      await shown.getByText("Marker while away").waitFor({ timeout: 10_000 });
      await Bun.sleep(300);
      expect(await shown.getByText("Thread: freight quotes").count()).toBe(0);
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  } finally {
    await racing.stop();
  }
}, 60_000);

/**
 * A Hub whose @all holds a thread of @uma's (two replies of @maya's) and `filler` messages after it, and a group of
 * @uma, @maya and @dana that @carol cannot read, for a thread to move to.
 */
async function threadHub(filler: number, threads = false) {
  const own = startHub({ humans: ["carol", "uma", "maya", "dana"] });
  const as = (from: string, body: Record<string, unknown>) => post(own, "/api/messages", from, { wake: [], ...body, from });
  if (threads) await post(own, "/api/settings", "carol", { from: "carol", key: "threads", value: true });
  const root = (await as("uma", { conversationId: "all", text: "Thread: warehouse lease" })).message.seq;
  await as("maya", { replyToSeq: root, text: "Reply one: the lease ends in May" });
  await as("maya", { replyToSeq: root, text: "Reply two: renewal costs more" });
  for (let i = 1; i <= filler; i++) await as("carol", { conversationId: "all", text: `Filler ${i}` });
  const group = (await as("uma", { to: "@{maya,dana}", text: "Just us three" })).conversation.id;
  const move = () => post(own, `/api/messages/${root}/move-thread`, "uma", { from: "uma", toConversationId: group });
  return { own, root, move };
}

/** Holds the responses to requests matching `url` once fetched from the Hub; `release` lets them through. */
async function holdFetched(page: Page, url: string | RegExp) {
  let fetched = false;
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route(url, async (route) => {
    const response = await route.fetch();
    fetched = true;
    await held;
    await route.fulfill({ response }).catch(() => undefined);
  });
  return {
    release,
    fetched: async () => {
      for (let i = 0; i < 100 && !fetched; i++) await Bun.sleep(100);
      return fetched;
    },
  };
}

const threadGone = async (page: Page) => {
  const shown = page.locator("#message-scroll");
  return {
    root: await shown.getByText("Thread: warehouse lease").count(),
    replies: await shown.getByText(/^Reply (one|two):/).count(),
  };
};

browserTest("a thread moved away while an earlier page of its room is on its way does not come back with that page", async () => {
  const { own, move } = await threadHub(105);
  try {
    const { page, context, errors } = await openSite(own, { phone: true, hash: "#/c/all" });
    try {
      const shown = page.locator("#message-scroll");
      await shown.getByText("Filler 105", { exact: true }).waitFor({ timeout: 10_000 });
      const earlier = await holdFetched(page, /\/api\/conversations\/all\/messages\?.*before/);
      await page.locator("#load-earlier-btn").click();
      expect(await earlier.fetched()).toBe(true);
      await move();
      await Bun.sleep(1_000);
      earlier.release();
      await shown.getByText("Filler 1", { exact: true }).waitFor({ state: "attached", timeout: 10_000 });
      await Bun.sleep(300);
      expect(await threadGone(page)).toEqual({ root: 0, replies: 0 });
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  } finally {
    await own.stop();
  }
}, 60_000);

browserTest("a thread moved away while its reply chain is on its way does not come back with the chain", async () => {
  const { own, root, move } = await threadHub(3, true);
  try {
    const { page, context, errors } = await openSite(own, { phone: true, hash: "#/c/all" });
    try {
      const shown = page.locator("#message-scroll");
      await shown.getByText("Thread: warehouse lease").waitFor({ timeout: 10_000 });
      const chain = await holdFetched(page, `**/api/conversations/all/threads/${root}/messages**`);
      await page.evaluate((seq) => (location.hash = `#/c/all/t/${seq}`), root);
      expect(await chain.fetched()).toBe(true);
      await move();
      await Bun.sleep(1_000);
      chain.release();
      await Bun.sleep(1_000);
      expect(await threadGone(page)).toEqual({ root: 0, replies: 0 });
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  } finally {
    await own.stop();
  }
}, 60_000);

browserTest("a reply chain fetched before a reconnect, its thread moved away while the connection was down, is not merged", async () => {
  const { own, root, move } = await threadHub(3, true);
  try {
    const { page, context, errors } = await openSite(own, { phone: true, hash: "#/c/all" });
    try {
      const link = await relay(context, page);
      const shown = page.locator("#message-scroll");
      await shown.getByText("Thread: warehouse lease").waitFor({ timeout: 10_000 });
      const chain = await holdFetched(page, `**/api/conversations/all/threads/${root}/messages**`);
      await page.evaluate((seq) => (location.hash = `#/c/all/t/${seq}`), root);
      expect(await chain.fetched()).toBe(true);
      // The move's frames are lost with the connection.
      link.cut();
      await move();
      await link.restore();
      await Bun.sleep(1_000);
      chain.release();
      await Bun.sleep(1_500);
      expect(await threadGone(page)).toEqual({ root: 0, replies: 0 });
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  } finally {
    await own.stop();
  }
}, 60_000);

browserTest("a reply chain asked for before a reconnect that never answers does not stop the thread loading after it", async () => {
  const { own, root } = await threadHub(3, true);
  try {
    const { page, context, errors } = await openSite(own, { phone: true, hash: "#/c/all" });
    try {
      const link = await relay(context, page);
      const shown = page.locator("#message-scroll");
      await shown.getByText("Thread: warehouse lease").waitFor({ timeout: 10_000 });
      // Only the first request for the chain hangs (a phone's request lost with its connection); later ones answer.
      let asked = 0;
      let release!: () => void;
      const held = new Promise<void>((resolve) => (release = resolve));
      await page.route(`**/api/conversations/all/threads/${root}/messages**`, async (route) => {
        if (++asked > 1) return route.continue().catch(() => undefined);
        const response = await route.fetch();
        await held;
        await route.fulfill({ response }).catch(() => undefined);
      });
      await page.evaluate((seq) => (location.hash = `#/c/all/t/${seq}`), root);
      for (let i = 0; i < 100 && asked === 0; i++) await Bun.sleep(100);
      link.cut();
      await post(own, "/api/messages", "maya", { from: "maya", wake: [], replyToSeq: root, text: "Reply three: signed today" });
      await link.restore();
      // The thread loads again on the new connection, the old request still hanging.
      await shown.getByText("Reply three: signed today").waitFor({ timeout: 10_000 });
      expect(await shown.getByText("Reply one: the lease ends in May").count()).toBe(1);
      release();
      await Bun.sleep(500);
      expect(await shown.getByText("Reply three: signed today").count()).toBe(1);
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  } finally {
    await own.stop();
  }
}, 60_000);
