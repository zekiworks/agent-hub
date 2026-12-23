// A commit reported to a bug (its commit> notice from @system): the first line, "commit> <sha> by @… in <repo>:
// <subject>", is monospace on a yellow band across the whole message, not only behind its words (Can #35779), in the
// room, the bug's thread, on the bug's page and on its Inbox card when taken as My task (Codex #35933), on a computer
// and a phone. The commit's body and Files list are monospace too, without the band (Can #35942), and someone else's
// message starting "commit> " is not marked.
import { afterAll, beforeAll, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { BugCommitRequest, PostMessageResponse } from "@agent-bus/protocol";
import type { Locator, Page } from "playwright-core";
import { BusConnection } from "../../packages/client/src/connection";
import { startTaskExtension, type TaskExtension } from "../helpers";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { post, startHub, type TestHub } from "../support/hub";

const TOKEN = `commit-line-${crypto.randomUUID()}`;
const FOLDER = "/work/inkling";
const REPO = "acme/shop";
// IMDb's yellow, and the dark text on it, its @names and links too (Can #38619).
const YELLOW = "rgb(245, 197, 24)";
const DARK = "rgb(17, 17, 17)";

let dataDir: string;
let taskExt: TaskExtension;
let hub: TestHub;
let ink: { id: string; connection: BusConnection };
let room: string;
let bug: number;

beforeAll(async () => {
  dataDir = mkdtempSync(path.join(tmpdir(), "commit-line-"));
  taskExt = await startTaskExtension(dataDir);
  hub = startHub({ humans: ["carol", "uma"], dataDir, taskExtension: taskExt.url });
  hub.approveAgent(TOKEN);
  const joined = Promise.withResolvers<string>();
  const connection = new BusConnection({ url: hub.url, host: "test-host", harness: "omp", path: FOLDER, token: TOKEN, onDeliver: async () => {}, onJoined: (id) => joined.resolve(id) });
  connection.connect();
  ink = { id: await joined.promise, connection };
  room = (await post<PostMessageResponse>(hub, "/api/messages", "carol", { from: "carol", to: "@@shop", text: "start" })).conversation.id;
  await ink.connection.write({ to: "@@shop" }, "here", { wake: [] });
  bug = (await ink.connection.write({ to: "@@shop" }, "Coupons apply to gift cards", { wake: [], task: { type: "bug", title: "Coupons apply to gift cards" } })).message.seq;
  const request: BugCommitRequest = {
    sha: "3bdeca5".padEnd(40, "0"),
    subject: "Leave gift cards out of coupons",
    body: "Gift cards are paid for already.",
    files: ["M cart.ts"],
    repo: REPO,
    path: FOLDER,
    fixes: false,
  };
  const res = await fetch(`${hub.url}/api/bugs/${bug}/commits`, { method: "POST", headers: { "Content-Type": "application/json", "X-Agent-Token": TOKEN }, body: JSON.stringify(request) });
  expect(res.status).toBe(200);
  // Not from @system: plain text, as any message.
  await post(hub, "/api/messages", "carol", { from: "carol", conversationId: room, text: "commit> 1234567 by @carol in acme/shop: typed by hand\n\nmore" });
}, 30_000);

afterAll(async () => {
  ink?.connection.close();
  await closeBrowser();
  await hub?.stop();
  await taskExt?.stop();
  rmSync(dataDir, { recursive: true, force: true });
});

/** A message's first line and the line after it, and how far the first line's width is from its message's. */
interface Looks {
  first: { font: string; background: string };
  next: { font: string; background: string };
  /** The message's last block: the Files list. */
  last: { font: string; background: string };
  firstText: string | null;
  /** The colours of the first line's text, and of what is in it. */
  firstColors: string[];
  gap: number;
}

/** How a message's first line and the line after it look, and the first line's width against its message's. */
async function looks(text: Locator): Promise<Looks> {
  await text.waitFor({ timeout: 10_000 });
  return text.evaluate((box) => {
    const [first, next, last] = [box.children[0] as HTMLElement, box.children[1] as HTMLElement, box.lastElementChild as HTMLElement];
    const style = (el: HTMLElement) => ({ font: getComputedStyle(el).fontFamily, background: getComputedStyle(el).backgroundColor });
    const outer = getComputedStyle(box);
    const inner = box.getBoundingClientRect().width - parseFloat(outer.paddingLeft) - parseFloat(outer.paddingRight);
    return { first: style(first), next: style(next), last: style(last), firstText: first.textContent, firstColors: [...new Set([first, ...first.querySelectorAll("*")].map((el) => getComputedStyle(el).color))], gap: Math.abs(inner - first.getBoundingClientRect().width) };
  });
}

function expectCommitLine(seen: Looks): void {
  expect(seen.firstText).toBe(`commit> 3bdeca5 by @${ink.id} in ${REPO}: Leave gift cards out of coupons`);
  expect(seen.first.font).toMatch(/monospace/);
  expect(seen.first.background).toBe(YELLOW);
  expect(seen.firstColors).toEqual([DARK]);
  expect(seen.gap).toBeLessThan(3);
  // The commit's body and Files list: monospace too (Can #35942), without the band.
  expect(seen.next.font).toMatch(/monospace/);
  expect(seen.next.background).toBe("rgba(0, 0, 0, 0)");
  expect(seen.last.font).toMatch(/monospace/);
  expect(seen.last.background).toBe("rgba(0, 0, 0, 0)");
}

const notice = (page: Page, within: string) => page.locator(`${within} .msg-text`, { hasText: "commit> 3bdeca5" }).first();

async function openBugPage(page: Page): Promise<Locator> {
  await page.getByRole("button", { name: "Bugs", exact: true }).locator("visible=true").first().click({ timeout: 10_000 });
  await page.getByRole("button", { name: /Coupons apply to gift cards/ }).first().click({ timeout: 10_000 });
  await page.getByRole("heading", { name: "Coupons apply to gift cards" }).waitFor({ timeout: 10_000 });
  return page.locator(".bug-comments .msg-text", { hasText: "commit> 3bdeca5" });
}

browserTest("a commit notice's first line is monospace on a yellow band across the message in the room, as My task in the Inbox, on the bug's page and in the bug's thread", async () => {
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${room}`, width: 1280 });
  try {
    expectCommitLine(await looks(notice(page, "#message-list")));
    // Carol's message that only starts like one: as any message.
    const typed = await looks(page.locator("#message-list .msg-text", { hasText: "typed by hand" }));
    expect(typed.first.font).not.toMatch(/monospace/);
    expect(typed.first.background).toBe("rgba(0, 0, 0, 0)");
    // Taken as My task: its Inbox card, whose text is fetched from the Hub (Codex #35933).
    const seq = Number(await notice(page, "#message-list").evaluate((text) => text.closest(".msg")?.getAttribute("data-seq")));
    await post(hub, "/api/own-tasks", "carol", { from: "carol", seq, state: "open" });
    await page.getByRole("button", { name: /^Your inbox/ }).locator("visible=true").first().click({ timeout: 10_000 });
    expectCommitLine(await looks(page.locator(".inbox-item .inbox-text", { hasText: "commit> 3bdeca5" })));
    expectCommitLine(await looks(await openBugPage(page)));
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
  // The bug's thread, for Uma, who has threads on (threads.ts; a person's setting, so not Carol's): its way back to the
  // room shows above it.
  await post(hub, "/api/settings", "uma", { from: "uma", key: "threads", value: true });
  const thread = await openSite(hub, { human: "uma", hash: `#/c/${room}/t/${bug}`, width: 1280 });
  try {
    await thread.page.locator("#thread-crumb").waitFor({ timeout: 10_000 });
    expectCommitLine(await looks(notice(thread.page, "#message-list")));
    expect(thread.errors).toEqual([]);
  } finally {
    await thread.context.close();
  }
}, 60_000);

browserTest("on a phone, a commit notice's first line is monospace on a yellow band across the message, in the room and on the bug's page", async () => {
  const { page, context, errors } = await openSite(hub, { phone: true, hash: `#/c/${room}` });
  try {
    expectCommitLine(await looks(notice(page, "#message-list")));
    // Bugs is on the phone's first screen, not in a room's.
    const first = await context.newPage();
    first.on("pageerror", (e) => errors.push(e.message));
    await first.goto(`${hub.url}/`);
    expectCommitLine(await looks(await openBugPage(first)));
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);
