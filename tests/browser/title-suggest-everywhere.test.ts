// ↻ beside every title box writes a title with the Hub's title model (Ümit #33544): Rename thread from the thread's
// messages (read by the Hub, as far as the person may read), New thread from its first message; a thread elsewhere is
// refused; an answer for a box or a form that changed meanwhile is not used; a file sent on its own gives only its
// name. Without a model, no ↻.
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { BoxTitleBody, Message, PostMessageResponse } from "@agent-bus/protocol";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { connectAgent, post, startHub, type TestHub } from "../support/hub";

let hub: TestHub;
let bare: TestHub;
let titleModel: ReturnType<typeof Bun.serve>;
let alpha: Awaited<ReturnType<typeof connectAgent>>;
let room: string;
let elsewhere: string;
let root: number;
let shop: string;
const asked: BoxTitleBody[] = [];

beforeAll(async () => {
  // A stand-in title model: "<for>: <first line, without the @name: prefix>".
  titleModel = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const body = (await req.json()) as BoxTitleBody;
      asked.push(body);
      if (body.text.includes("SLOW")) await Bun.sleep(1500);
      return Response.json({ title: `${body.for ?? "none"}: ${body.text.split("\n")[0]!.replace(/^@\S+: /, "")}` });
    },
  });
  hub = startHub({ humans: ["carol", "dana"], boxes: { title: { url: `http://127.0.0.1:${titleModel.port}`, role: "title" } } });
  bare = startHub({ humans: ["carol"] });
  alpha = await connectAgent(hub, "alpha");
  for (const who of ["carol", "dana"]) await post(hub, "/api/settings", who, { from: who, key: "threads", value: true });
  const first = await post<PostMessageResponse>(hub, "/api/messages", "carol", { from: "carol", to: "#coupons", text: "Coupons apply to gift cards" });
  room = first.conversation.id;
  root = first.message.seq;
  await alpha.connection.write({ to: "#coupons" }, "here", { wake: [] });
  await post(hub, "/api/messages", "carol", { from: "carol", replyToSeq: root, text: "A $50 card costs $40." });
  // Dana's DM with alpha: not Carol's to read.
  shop = (await post<PostMessageResponse>(hub, "/api/messages", "carol", { from: "carol", to: "@@shop", text: "the shop" })).conversation.id;
  elsewhere = (await post<PostMessageResponse>(hub, "/api/messages", "dana", { from: "dana", to: `@${alpha.id}`, text: "Salaries" })).conversation.id;
}, 30_000);

afterAll(async () => {
  alpha?.connection.close();
  await closeBrowser();
  await hub?.stop();
  await bare?.stop();
  titleModel?.stop(true);
});

const titles = (who: string, body: Record<string, unknown>, on = hub) =>
  fetch(`${on.url}/api/titles`, { method: "POST", headers: { ...on.as(who), "Content-Type": "application/json" }, body: JSON.stringify({ from: who, ...body }) });

test("a thread's title is written from its messages, as the Hub reads them; one the person cannot read, or of another room, is refused", async () => {
  const res = await titles("carol", { conversationId: room, for: "thread", thread: root });
  expect(res.status).toBe(200);
  expect(((await res.json()) as { title: string }).title).toBe("thread: Coupons apply to gift cards");
  expect(asked.at(-1)).toMatchObject({ kind: "title", for: "thread", conversation: { id: room }, text: "@carol: Coupons apply to gift cards\n\n@carol: A $50 card costs $40." });
  // Dana's DM: not Carol's to read, whatever thread she names.
  const danaRoot = (await (await fetch(`${hub.url}/api/conversations/${elsewhere}/messages?limit=5`, { headers: hub.as("dana") })).json()) as { messages: Message[] };
  expect((await titles("carol", { conversationId: elsewhere, for: "thread", thread: danaRoot.messages[0]!.seq })).status).toBe(404);
  // Her thread named under a room it is not in.
  expect((await titles("carol", { conversationId: room, for: "thread", thread: danaRoot.messages[0]!.seq })).status).toBe(404);
  expect((await titles("carol", { conversationId: room, for: "note", text: "x" })).status).toBe(400);
  expect((await titles("carol", { conversationId: room, for: "bug", text: "  " })).status).toBe(400);
  // A Hub without a title model says so.
  expect((await titles("carol", { conversationId: room, for: "bug", text: "Anything" }, bare)).status).toBe(503);
});

test("one source only: text or thread, and a thread's for \"thread\"", async () => {
  expect((await titles("carol", { conversationId: room, for: "thread", text: "x", thread: root })).status).toBe(400);
  expect((await titles("carol", { conversationId: room, for: "bug", thread: root })).status).toBe(400);
  expect((await titles("carol", { conversationId: room, for: "thread" })).status).toBe(400);
});

test("a sub-thread's title comes from that sub-thread only; a parent's from its own messages; empty and deleted ones left out", async () => {
  const say = async (text: string, reply?: number, fileIds?: string[]) =>
    (await post<PostMessageResponse>(hub, "/api/messages", "carol", { from: "carol", ...(reply ? { replyToSeq: reply } : { to: "#subs" }), text, ...(fileIds ? { fileIds } : {}) })).message;
  const parent = await say("Parent topic: checkout");
  const subs = parent.conversationId;
  await say(`Parent reply one ${"x".repeat(3000)}`, parent.seq);
  const s1 = await say("Sub one: coupons", parent.seq);
  await post(hub, `/api/messages/${s1.seq}/title`, "carol", { from: "carol", title: "Coupons", sub: true });
  await say("Coupon detail", s1.seq);
  const s2 = await say("Sub two: shipping", parent.seq);
  await post(hub, `/api/messages/${s2.seq}/title`, "carol", { from: "carol", title: "Shipping", sub: true });
  await say("Shipping detail", s2.seq);
  const gone = await say("A typo nobody should see", s1.seq);
  await post(hub, `/api/messages/${gone.seq}/delete`, "carol", { from: "carol" });
  const textOf = async (thread: number) => {
    expect((await titles("carol", { conversationId: subs, for: "thread", thread })).status).toBe(200);
    return asked.at(-1)!.text;
  };
  expect(await textOf(s1.seq)).toBe("@carol: Sub one: coupons\n\n@carol: Coupon detail");
  const parentText = await textOf(parent.seq);
  expect(parentText.startsWith("@carol: Parent topic: checkout\n\n@carol: Parent reply one")).toBe(true);
  expect(parentText).toContain("@carol: Sub one: coupons");
  expect(parentText).toContain("@carol: Sub two: shipping");
  expect(parentText).not.toContain("detail");
  expect(parentText.length).toBeLessThanOrEqual(4000);
  // A first message of only a file: the thread still has words, in its replies.
  const upload = await fetch(`${hub.url}/api/files?from=carol&name=plan.pdf`, { method: "POST", headers: { "Content-Type": "application/pdf", ...hub.as("carol") }, body: new Blob([new Uint8Array(64)]) });
  const fileOnly = await say("", undefined, [((await upload.json()) as { file: { id: string } }).file.id]);
  await say("The rollout plan for Friday", fileOnly.seq);
  expect(await textOf(fileOnly.seq)).toBe("@carol: The rollout plan for Friday");
});

browserTest("an answer for a title typed meanwhile, or for a form switched to a new room, is not used", async () => {
  const slow = (await post<PostMessageResponse>(hub, "/api/messages", "carol", { from: "carol", to: "#coupons", text: "SLOW thread about refunds" })).message;
  const { page, context, errors } = await openSite(hub, { human: "carol", hash: `#/c/${room}/t/${slow.seq}`, width: 1280 });
  try {
    await page.locator(".thread-title").click();
    const rename = page.getByRole("dialog").filter({ hasText: "Rename this thread" });
    await rename.getByRole("button", { name: "Write a title" }).click();
    await rename.locator("input[type=text]").fill("Refunds, typed by hand");
    await page.waitForTimeout(2000);
    expect(await rename.locator("input[type=text]").inputValue()).toBe("Refunds, typed by hand");
    await rename.getByRole("button", { name: "Cancel" }).click();

    // New thread in a project, then New room before the answer comes: the room's name stays empty.
    await page.goto(`${hub.url}/#/c/${shop}`);
    await page.getByRole("button", { name: "Conversation menu" }).click();
    await page.getByRole("menuitem", { name: "New thread…" }).click();
    const form = page.getByRole("dialog").filter({ hasText: "First message" });
    await form.getByLabel("First message").fill("SLOW about the new storefront");
    await form.getByRole("button", { name: "Write a title" }).click();
    await form.getByText("A sub-group: a new room", { exact: false }).click();
    await page.waitForTimeout(2000);
    expect(await form.locator("input[type=text]").first().inputValue()).toBe("");
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("a file sent on its own from a DM gets a title from its name and the note, never the message's words", async () => {
  const upload = await fetch(`${hub.url}/api/files?from=carol&name=quarterly-numbers.txt`, { method: "POST", headers: { "Content-Type": "text/plain", ...hub.as("carol") }, body: "1,2,3" });
  const fileId = ((await upload.json()) as { file: { id: string } }).file.id;
  const dm = await post<PostMessageResponse>(hub, "/api/messages", "carol", { from: "carol", to: `@${alpha.id}`, text: "Private: Dana's salary is in here", fileIds: [fileId] });
  const { page, context, errors } = await openSite(hub, { human: "carol", hash: `#/c/${dm.conversation.id}`, width: 1280 });
  try {
    await page.getByRole("button", { name: "Send quarterly-numbers.txt in Agent Hub" }).first().click();
    const dialog = page.locator("dialog[open]");
    await dialog.getByRole("combobox").fill("coupons");
    await dialog.getByRole("option", { name: /#coupons/ }).first().click();
    await dialog.getByText("New thread", { exact: true }).click();
    await dialog.getByRole("button", { name: "Write a title" }).click();
    await page.waitForFunction(() => document.querySelector<HTMLInputElement>("dialog[open] .forward-thread-title")?.value !== "", undefined, { timeout: 10_000 });
    expect(asked.at(-1)!.text).toBe("quarterly-numbers.txt");
    expect(await dialog.locator(".forward-thread-title").inputValue()).toBe("thread: quarterly-numbers.txt");
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("↻ in Rename thread writes the title from the thread; in New thread, from its first message", async () => {
  const { page, context, errors } = await openSite(hub, { human: "carol", hash: `#/c/${room}/t/${root}`, width: 1280 });
  try {
    await page.locator(".thread-title").click();
    const rename = page.getByRole("dialog").filter({ hasText: "Rename this thread" });
    await rename.getByRole("button", { name: "Write a title" }).click();
    await page.waitForFunction(() => document.querySelector<HTMLInputElement>("dialog[open] input[type=text]")?.value === "thread: Coupons apply to gift cards", undefined, { timeout: 10_000 });
    await rename.getByRole("button", { name: "Save" }).click();
    await page.locator(".thread-title-text", { hasText: "thread: Coupons apply to gift cards" }).waitFor({ timeout: 10_000 });

    // New thread: ↻ asks for the first message first, then writes the title from it.
    await page.goto(`${hub.url}/#/c/${room}`);
    await page.getByRole("button", { name: "Conversation menu" }).click();
    await page.getByRole("menuitem", { name: "New thread…" }).click();
    const form = page.getByRole("dialog").filter({ hasText: "First message" });
    await form.getByRole("button", { name: "Write a title" }).click();
    await form.getByText("Write the first message, then ↻.").waitFor({ timeout: 10_000 });
    await form.getByLabel("First message").fill("Gift cards must stay at full price.");
    await form.getByRole("button", { name: "Write a title" }).click();
    await page.waitForFunction(() => [...document.querySelectorAll<HTMLInputElement>("dialog[open] input[type=text]")].some((i) => i.value === "thread: Gift cards must stay at full price"), undefined, { timeout: 10_000 });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("on a phone, tapping the room's name opens New thread with ↻ beside the title, for a thread and a sub-thread (Codex #33563)", async () => {
  const { page, context, errors } = await openSite(hub, { human: "carol", hash: `#/c/${room}`, phone: true });
  try {
    await page.locator("#conv-menu-btn").click();
    const form = page.getByRole("dialog").filter({ hasText: "First message" });
    const title = form.locator("input[type=text]").first();
    const write = form.getByRole("button", { name: "Write a title" });
    await write.waitFor({ timeout: 10_000 });
    await form.getByLabel("First message").fill("Refund rules for damaged items.");
    await write.click();
    await page.waitForFunction((el) => (el as HTMLInputElement).value === "thread: Refund rules for damaged items", await title.elementHandle(), { timeout: 10_000 });
    // A sub-thread: ↻ still beside its title, and writes it from the first message.
    await form.getByText("Inside another thread (a sub-thread)", { exact: true }).click();
    await form.getByText("Sub-thread title", { exact: false }).waitFor({ timeout: 10_000 });
    expect(await write.isVisible()).toBe(true);
    await title.fill("");
    await form.getByLabel("First message").fill("Which carrier for returns?");
    await write.click();
    await page.waitForFunction((el) => (el as HTMLInputElement).value === "thread: Which carrier for returns?", await title.elementHandle(), { timeout: 10_000 });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("without a title model there is no ↻", async () => {
  const first = await post<PostMessageResponse>(bare, "/api/messages", "carol", { from: "carol", to: "#plain", text: "Hello" });
  await post(bare, "/api/settings", "carol", { from: "carol", key: "threads", value: true });
  const { page, context } = await openSite(bare, { human: "carol", hash: `#/c/${first.conversation.id}/t/${first.message.seq}`, width: 1280 });
  try {
    await page.locator(".thread-title").click();
    await page.getByRole("dialog").filter({ hasText: "Rename this thread" }).getByRole("button", { name: "Save" }).waitFor({ timeout: 10_000 });
    expect(await page.getByRole("button", { name: "Write a title" }).count()).toBe(0);
  } finally {
    await context.close();
  }
}, 60_000);
