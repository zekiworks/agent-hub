// An approval's card says what it is asked for, each line with its source (Ümit #33337, Codex #33424): the bug and
// commit as reported to the Hub, the tests as their reporter gave them, no independent review recorded; once a newer
// commit is reported to the bug, it says so and offers no ✓ Approve. One without evidence: tied to no commit.
import { afterAll, beforeAll, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { BugCommitRequest, PostMessageResponse } from "@agent-bus/protocol";
import type { Page } from "playwright-core";
import { BusConnection } from "../../packages/client/src/connection";
import { startTaskExtension, type TaskExtension } from "../helpers";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { post, startHub, type TestHub } from "../support/hub";

const TOKEN = `evidence-card-${crypto.randomUUID()}`;
const FOLDER = "/work/inkling";
const REPO = "acme/shop";
const sha = (n: number): string => `${n.toString(16)}${"b".repeat(40)}`.slice(0, 40);

let dataDir: string;
let taskExt: TaskExtension;
let hub: TestHub;
let ink: { id: string; connection: BusConnection };
let room: string;
let bug: number;

beforeAll(async () => {
  dataDir = mkdtempSync(path.join(tmpdir(), "evidence-card-"));
  taskExt = await startTaskExtension(dataDir);
  hub = startHub({ humans: ["maya"], dataDir, taskExtension: taskExt.url });
  hub.approveAgent(TOKEN);
  const joined = Promise.withResolvers<string>();
  const connection = new BusConnection({ url: hub.url, host: "test-host", harness: "omp", path: FOLDER, token: TOKEN, onDeliver: async () => {}, onJoined: (id) => joined.resolve(id) });
  connection.connect();
  ink = { id: await joined.promise, connection };
  room = (await post<PostMessageResponse>(hub, "/api/messages", "maya", { from: "maya", to: "@@shop", text: "start" })).conversation.id;
  await ink.connection.write({ to: "@@shop" }, "here", { wake: [] });
  bug = (await ink.connection.write({ to: "@@shop" }, "Coupons apply to gift cards", { wake: [], task: { type: "bug" } })).message.seq;
}, 30_000);

afterAll(async () => {
  ink?.connection.close();
  await closeBrowser();
  await hub?.stop();
  await taskExt?.stop();
  rmSync(dataDir, { recursive: true, force: true });
});

async function report(commit: string): Promise<void> {
  const request: BugCommitRequest = { sha: commit, subject: "Leave gift cards out of coupons", body: "", files: ["M cart.ts"], repo: REPO, path: FOLDER, fixes: false };
  const res = await fetch(`${hub.url}/api/bugs/${bug}/commits`, { method: "POST", headers: { "Content-Type": "application/json", "X-Agent-Token": TOKEN }, body: JSON.stringify(request) });
  expect(res.status).toBe(200);
}

const window = (page: Page, seq: number) => page.getByRole("dialog", { name: `Approval #${seq}` });

browserTest("an approval's card shows its evidence and sources; a newer commit takes its Approve away; plain ones say so", async () => {
  await report(sha(1));
  const asked = await ink.connection.write({ to: "@@shop" }, "@maya May I merge the coupon fix?", {
    wake: [],
    task: { type: "approval", evidence: { bug, repo: REPO, commit: sha(1), tests: { command: "bun test", passed: 113, failed: 0 } } },
  });
  const plain = await ink.connection.write({ to: "@@shop" }, "@maya May I restart the shop?", { wake: [], task: { type: "approval" } });
  const { page, context, errors } = await openSite(hub, { human: "maya", hash: `?n=${asked.message.seq}&task=1&for=maya#/c/${room}`, width: 1400 });
  try {
    const card = window(page, asked.message.seq);
    await card.getByText(`Bug #${bug} · commit`).waitFor({ timeout: 10_000 });
    expect(await card.locator(".task-evidence-line:not(.task-evidence-status)").allTextContents()).toEqual([
      `Bug #${bug} · commit ${sha(1).slice(0, 12)} in ${REPO}`,
      expect.stringMatching(new RegExp(`^Commit reported to the Hub by @${ink.id} \\(omp\\) `)),
      `Tests: 113 passed, 0 failed, reported by @${ink.id}: bun test`,
      "No independent review recorded.",
    ]);
    expect(await card.getByRole("button", { name: "✓ Approve" }).count()).toBe(1);
    await card.getByRole("button", { name: "Close window" }).click();

    // Open from the notification's Approve…, then a newer commit is reported: the open card learns of it, says so,
    // drops ✓ Approve and the prompt to press it.
    await page.goto(`${hub.url}/?n=${asked.message.seq}&task=1&for=maya&decide=approve#/c/${room}`);
    const open = window(page, asked.message.seq);
    await open.getByText("From the notification: ✓ Approve.", { exact: false }).waitFor({ timeout: 10_000 });
    await open.getByRole("button", { name: "✓ Approve" }).and(page.locator(":enabled")).waitFor({ timeout: 10_000 });
    await report(sha(2));
    await open.getByText(`Newer commit reported: ${sha(2).slice(0, 12)} by @${ink.id}. Ask again for it.`).waitFor({ timeout: 10_000 });
    expect(await open.getByRole("button", { name: "✓ Approve" }).count()).toBe(0);
    expect(await open.getByText("From the notification: ✓ Approve.", { exact: false }).isVisible()).toBe(false);
    expect(await open.getByRole("button", { name: "✕ Deny" }).count()).toBe(1);
    // The whole hash on a tap.
    await open.getByRole("button", { name: `Commit ${sha(2)}` }).click();
    await open.getByText(sha(2), { exact: true }).waitFor({ timeout: 10_000 });
    await open.getByRole("button", { name: "Close window" }).click();

    // One without evidence.
    await page.goto(`${hub.url}/?n=${plain.message.seq}&task=1&for=maya#/c/${room}`);
    await window(page, plain.message.seq).getByText("Not tied to a commit.").waitFor({ timeout: 10_000 });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("✓ Approve waits for each check: a late answer to an earlier one changes nothing, and a failed one disables it", async () => {
  // Fresh when asked: sha(5) is the newest reported.
  await report(sha(5));
  const ask = async (commit: string) =>
    (await ink.connection.write({ to: "@@shop" }, "@maya May I merge it?", { wake: [], task: { type: "approval", evidence: { bug, repo: REPO, commit } } })).message.seq;
  const first = await ask(sha(5));
  const { page, context, errors } = await openSite(hub, { human: "maya", hash: `#/c/${room}`, width: 1400 });
  try {
    await page.waitForFunction(() => (window as { agentHubStarted?: boolean }).agentHubStarted === true, undefined, { timeout: 10_000 });
    // The first check's answer, fetched while sha(5) is the newest ("fresh"), is held back; a newer commit is
    // reported, and the next check says stale; then the held "fresh" arrives late.
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const ready = Promise.withResolvers<{ stale: boolean; latest: { sha: string } | null }>();
    const delivered = Promise.withResolvers<void>();
    let calls = 0;
    await context.route(`**/api/tasks/${first}/evidence`, async (route) => {
      if (++calls !== 1) return route.continue();
      const response = await route.fetch();
      const json = (await response.json()) as { stale: boolean; latest: { sha: string } | null };
      ready.resolve(json);
      await held;
      await route.fulfill({ response, json });
      delivered.resolve();
    });
    await page.goto(`${hub.url}/?n=${first}&task=1&for=maya#/c/${room}`);
    const card = window(page, first);
    expect(await ready.promise).toMatchObject({ stale: false, latest: { sha: sha(5) } });
    expect(await card.getByRole("button", { name: "✓ Approve" }).isDisabled()).toBe(true);
    await report(sha(6));
    const warning = card.getByText(`Newer commit reported: ${sha(6).slice(0, 12)}`, { exact: false });
    await warning.waitFor({ timeout: 10_000 });
    release();
    await delivered.promise;
    // The late "fresh" is handled (a frame for the page to run its answer), and changes nothing.
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => setTimeout(r, 50))));
    expect(await warning.isVisible()).toBe(true);
    expect(await card.getByRole("button", { name: "✓ Approve" }).count()).toBe(0);
    await card.getByRole("button", { name: "Close window" }).click();
    await context.unroute(`**/api/tasks/${first}/evidence`);

    // Fresh and enabled; then a commit is reported and its check fails: ✓ Approve is disabled, and says why.
    const second = await ask(sha(6));
    await page.goto(`${hub.url}/?n=${second}&task=1&for=maya#/c/${room}`);
    const open = window(page, second);
    await open.getByRole("button", { name: "✓ Approve" }).and(page.locator(":enabled")).waitFor({ timeout: 10_000 });
    await context.route(`**/api/tasks/${second}/evidence`, (route) => route.abort());
    await report(sha(7));
    await open.getByText("Not checked for a newer commit (offline?); ✓ Approve waits until it is.").waitFor({ timeout: 10_000 });
    expect(await open.getByRole("button", { name: "✓ Approve" }).isDisabled()).toBe(true);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);
