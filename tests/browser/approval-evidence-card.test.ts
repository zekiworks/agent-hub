// An approval's card says what it is asked for, each line with its source (Ümit #33337, Codex #33424): the bug and
// commit as reported to the Hub, the tests as their reporter gave them, no independent review recorded; once a newer
// commit is reported to the bug, it says so and offers no ✓ Approve. One without evidence: tied to no commit. Verdicts on
// the commit (Codex #33439) show on it, a changed one marked new; a ✓ on verdicts it had not shown yet is refused and the
// card shows them.
import { afterAll, beforeAll, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ApprovalEvidenceStatus, BugCommitRequest, Message, PostMessageResponse } from "@agent-bus/protocol";
import type { Page } from "playwright-core";
import { BusConnection } from "../../packages/client/src/connection";
import { startTaskExtension, type TaskExtension } from "../helpers";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { post, startHub, type TestHub } from "../support/hub";

const TOKEN = `evidence-card-${crypto.randomUUID()}`;
const REVIEWER_TOKEN = `evidence-card-reviewer-${crypto.randomUUID()}`;
const FOLDER = "/work/inkling";
const REPO = "acme/shop";
const sha = (n: number): string => `${n.toString(16)}${"b".repeat(40)}`.slice(0, 40);

let dataDir: string;
let taskExt: TaskExtension;
let hub: TestHub;
let ink: { id: string; connection: BusConnection };
let owl: { id: string; connection: BusConnection };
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
  hub.approveAgent(REVIEWER_TOKEN);
  const owlJoined = Promise.withResolvers<string>();
  const owlConnection = new BusConnection({ url: hub.url, host: "other-host", harness: "omp", path: "/work/owl", token: REVIEWER_TOKEN, onDeliver: async () => {}, onJoined: (id) => owlJoined.resolve(id) });
  owlConnection.connect();
  owl = { id: await owlJoined.promise, connection: owlConnection };
  await owl.connection.write({ to: "@@shop" }, "here", { wake: [] });
}, 30_000);

afterAll(async () => {
  ink?.connection.close();
  owl?.connection.close();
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
    // The first checks' answers (the window's, and the one under the message in the room), fetched while sha(5) is the
    // newest ("fresh"), are held back; a newer commit is reported, and the next checks say stale; then the held
    // "fresh" ones arrive late.
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const ready = Promise.withResolvers<{ stale: boolean; latest: { sha: string } | null }>();
    const late: Array<Promise<void>> = [];
    await context.route(`**/api/tasks/${first}/evidence`, async (route) => {
      const response = await route.fetch();
      const json = (await response.json()) as { stale: boolean; latest: { sha: string } | null };
      if (json.stale) return route.fulfill({ response, json });
      const answered = held.then(() => route.fulfill({ response, json }));
      late.push(answered);
      ready.resolve(json);
      await answered;
    });
    await page.goto(`${hub.url}/?n=${first}&task=1&for=maya#/c/${room}`);
    const card = window(page, first);
    expect(await ready.promise).toMatchObject({ stale: false, latest: { sha: sha(5) } });
    expect(await card.getByRole("button", { name: "✓ Approve" }).isDisabled()).toBe(true);
    await report(sha(6));
    const warning = card.getByText(`Newer commit reported: ${sha(6).slice(0, 12)}`, { exact: false });
    await warning.waitFor({ timeout: 10_000 });
    release();
    await Promise.all(late);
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

browserTest("verdicts show on the card; one changed while it is open is marked new, and a ✓ before it was shown is refused", async () => {
  await report(sha(8));
  const verdict = (v: "approved" | "changes", reason: string) => owl.connection.reviewCommit(bug, { repo: REPO, commit: sha(8), verdict: v, reason });
  await verdict("approved", "Reads right");
  const seq = (await ink.connection.write({ to: "@@shop" }, "@maya May I merge it?", { wake: [], task: { type: "approval", evidence: { bug, repo: REPO, commit: sha(8) } } })).message.seq;
  const { page, context, errors } = await openSite(hub, { human: "maya", hash: `?n=${seq}&task=1&for=maya#/c/${room}`, width: 1400 });
  try {
    const card = window(page, seq);
    const lines = card.locator(".task-review");
    await card.getByText(`✓ Review approved by @${owl.id} (an agent of another machine)`, { exact: false }).waitFor({ timeout: 10_000 });
    expect(await card.getByText("No independent review recorded.").count()).toBe(0);
    await card.getByRole("button", { name: "✓ Approve" }).and(page.locator(":enabled")).waitFor({ timeout: 10_000 });

    // owl requests changes while the card is open: its notice makes the card check again, and the change is marked new.
    await verdict("changes", "Bundles still get the coupon");
    await card.locator(".task-review-new.task-review-changes").waitFor({ timeout: 10_000 });
    expect(await lines.first().textContent()).toMatch(new RegExp(`^New: ✕ Review: changes requested by @${owl.id} \\(an agent of another machine\\), .*: Bundles still get the coupon$`));

    // The card misses owl's next change (its check answers with what it showed): its ✓ is refused, and it shows it.
    let shown: unknown;
    const answered = Promise.withResolvers<void>();
    // Asked after the verdict by both: the window, and the approval under its message in the room behind it.
    let given = false;
    let asked = 0;
    await context.route(`**/api/tasks/${seq}/evidence`, async (route) => {
      if (shown === undefined) {
        const response = await route.fetch();
        shown = await response.json();
        await route.fulfill({ response, json: shown });
        return;
      }
      await route.fulfill({ json: shown });
      if (given && ++asked === 2) answered.resolve();
    });
    await card.getByRole("button", { name: "Close window" }).click();
    await page.goto(`${hub.url}/?n=${seq}&task=1&for=maya#/c/${room}`);
    await card.getByRole("button", { name: "✓ Approve" }).and(page.locator(":enabled")).waitFor({ timeout: 10_000 });
    given = true;
    await verdict("approved", "Bundles fixed in a follow-up");
    await answered.promise;
    await context.unroute(`**/api/tasks/${seq}/evidence`);
    await card.getByRole("button", { name: "✓ Approve" }).click();
    await card.getByText("was given since you looked", { exact: false }).waitFor({ timeout: 10_000 });
    await card.getByText("Bundles fixed in a follow-up", { exact: false }).waitFor({ timeout: 10_000 });
    // Not a veto: seen, her ✓ counts.
    await card.getByRole("button", { name: "✓ Approve" }).and(page.locator(":enabled")).click();
    await card.getByRole("button", { name: "✓ Approve" }).waitFor({ state: "detached", timeout: 10_000 });
    const decided = (await (await fetch(`${hub.url}/api/messages/${seq}`, { headers: hub.as("maya") })).json()) as { message: Message };
    expect(decided.message.task?.assignees.find((a) => a.id === "maya")?.state).toBe("done");
    // Opened again, the card says what she decided on.
    await page.goto(`${hub.url}/?n=${seq}&task=1&for=maya#/c/${room}`);
    await window(page, seq)
      .getByText(`@maya approved just now, seeing ✓ @${owl.id} (an agent of another machine): Bundles fixed in a follow-up.`)
      .waitFor({ timeout: 10_000 });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("each card sends the revision it showed: a window left behind is refused though the Inbox showed the newer one", async () => {
  await report(sha(9));
  const verdict = (v: "approved" | "changes", reason: string) => owl.connection.reviewCommit(bug, { repo: REPO, commit: sha(9), verdict: v, reason });
  await verdict("approved", "Reads right");
  const seq = (await ink.connection.write({ to: "@@shop" }, "@maya May I merge the ninth?", { wake: [], task: { type: "approval", evidence: { bug, repo: REPO, commit: sha(9) } } })).message.seq;
  const { page, context, errors } = await openSite(hub, { human: "maya", hash: `#/c/${room}`, width: 1400 });
  try {
    await page.waitForFunction(() => (window as { agentHubStarted?: boolean }).agentHubStarted === true, undefined, { timeout: 10_000 });
    await page.getByRole("button", { name: /^Your inbox/ }).locator("visible=true").first().click();
    const listed = page.locator(".inbox-item").filter({ hasText: "May I merge the ninth?" }).filter({ has: page.locator(".task-evidence") }).first();
    await listed.getByText("Reads right", { exact: false }).waitFor({ timeout: 10_000 });
    // The same approval in its own window, as a notification's tap opens it here.
    await page.evaluate(
      ([n, r]) => navigator.serviceWorker.dispatchEvent(new MessageEvent("message", { data: { type: "open", url: `${location.origin}/?n=${n}&task=1&for=maya#/c/${r}` } })),
      [seq, room] as const
    );
    const card = window(page, seq);
    await card.getByRole("button", { name: "✓ Approve" }).and(page.locator(":enabled")).waitFor({ timeout: 10_000 });
    // owl requests changes: the Inbox card checks again and shows it; the window's check answers with what it showed.
    let shown: unknown;
    let calls = 0;
    await context.route(`**/api/tasks/${seq}/evidence`, async (route) => {
      calls += 1;
      if (calls <= 2) return route.continue(); // the room's and the Inbox card's, first in the page
      await route.fulfill({ json: shown });
    });
    shown = await (await fetch(`${hub.url}/api/tasks/${seq}/evidence`, { headers: hub.as("maya") })).json();
    await verdict("changes", "Bundles still get the coupon");
    await listed.getByText("Bundles still get the coupon", { exact: false }).waitFor({ timeout: 10_000 });
    await card.getByRole("button", { name: "✓ Approve" }).and(page.locator(":enabled")).waitFor({ timeout: 10_000 });
    expect(await card.getByText("Bundles still get the coupon", { exact: false }).count()).toBe(0);
    await context.unroute(`**/api/tasks/${seq}/evidence`);
    // Its ✓ sends the revision it showed, not the Inbox's: refused, and then it shows the change.
    await card.getByRole("button", { name: "✓ Approve" }).click();
    await card.getByText("was given since you looked", { exact: false }).waitFor({ timeout: 10_000 });
    await card.getByText("Bundles still get the coupon", { exact: false }).waitFor({ timeout: 10_000 });
    const still = (await (await fetch(`${hub.url}/api/messages/${seq}`, { headers: hub.as("maya") })).json()) as { message: Message };
    expect(still.message.task?.assignees.find((a) => a.id === "maya")?.state).not.toBe("done");
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("✕ Deny keeps what its card showed: a window left behind records its verdicts; after a failed check, not known", async () => {
  await report(sha(10));
  const verdict = (v: "approved" | "changes", reason: string) => owl.connection.reviewCommit(bug, { repo: REPO, commit: sha(10), verdict: v, reason });
  await verdict("approved", "Reads right");
  const ask = async () =>
    (await ink.connection.write({ to: "@@shop" }, "@maya May I merge the tenth?", { wake: [], task: { type: "approval", evidence: { bug, repo: REPO, commit: sha(10) } } })).message.seq;
  const evidence = async (seq: number) => (await (await fetch(`${hub.url}/api/tasks/${seq}/evidence`, { headers: hub.as("maya") })).json()) as ApprovalEvidenceStatus;
  const deny = async (page: Page, seq: number) => {
    const card = window(page, seq);
    await card.getByRole("button", { name: "✕ Deny" }).click();
    await card.locator(".inbox-reason").getByRole("textbox").fill("not before the release");
    await card.locator(".inbox-reason").getByRole("button", { name: "✕ Deny" }).click();
    await card.getByRole("button", { name: "✕ Deny" }).first().waitFor({ state: "detached", timeout: 10_000 });
  };
  const first = await ask();
  const { page, context, errors } = await openSite(hub, { human: "maya", hash: `#/c/${room}`, width: 1400 });
  try {
    // The window's checks answer with what it first showed; owl requests changes meanwhile.
    const shown = await evidence(first);
    await context.route(`**/api/tasks/${first}/evidence`, (route) => route.fulfill({ json: shown }));
    await page.goto(`${hub.url}/?n=${first}&task=1&for=maya#/c/${room}`);
    await window(page, first).getByText("Reads right", { exact: false }).waitFor({ timeout: 10_000 });
    await verdict("changes", "Coupons stack on bundles");
    await deny(page, first);
    await context.unroute(`**/api/tasks/${first}/evidence`);
    expect((await evidence(first)).decisions).toMatchObject([{ by: "maya", action: "reject", reviews: [{ by: owl.id, verdict: "approved", reason: "Reads right" }] }]);

    // Its check fails: denied all the same, and what she was shown is recorded as not known.
    const second = await ask();
    await context.route(`**/api/tasks/${second}/evidence`, (route) => route.abort());
    await page.goto(`${hub.url}/?n=${second}&task=1&for=maya#/c/${room}`);
    await window(page, second).getByText("Not checked for a newer commit (offline?)", { exact: false }).waitFor({ timeout: 10_000 });
    await deny(page, second);
    await context.unroute(`**/api/tasks/${second}/evidence`);
    const decisions = (await evidence(second)).decisions;
    expect(decisions).toMatchObject([{ by: "maya", action: "reject" }]);
    expect(decisions[0]?.reviews).toBeUndefined();
    await page.goto(`${hub.url}/?n=${second}&task=1&for=maya#/c/${room}`);
    await window(page, second).getByText("@maya denied just now, the reviews shown are not known.").waitFor({ timeout: 10_000 });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("an agent on the requester's machine credential is shown apart from independent reviews (Ümit #33480)", async () => {
  await report(sha(11));
  // quill joins from ink's machine (the same agent token) and approves ink's commit.
  const joined = Promise.withResolvers<string>();
  const quill = new BusConnection({ url: hub.url, host: "test-host", harness: "omp", path: "/work/quill", token: TOKEN, onDeliver: async () => {}, onJoined: (id) => joined.resolve(id) });
  quill.connect();
  const quillId = await joined.promise;
  try {
    await quill.write({ to: "@@shop" }, "here", { wake: [] });
    await quill.reviewCommit(bug, { repo: REPO, commit: sha(11), verdict: "approved", reason: "Looks fine to me" });
    const seq = (await ink.connection.write({ to: "@@shop" }, "@maya May I merge the eleventh?", { wake: [], task: { type: "approval", evidence: { bug, repo: REPO, commit: sha(11) } } })).message.seq;
    const { page, context, errors } = await openSite(hub, { human: "maya", hash: `?n=${seq}&task=1&for=maya#/c/${room}`, width: 1400 });
    try {
      const card = window(page, seq);
      await card
        .getByText(`✓ Review approved by @${quillId} (an agent on the same machine credential, or one the Hub cannot tell apart: not independent)`, { exact: false })
        .waitFor({ timeout: 10_000 });
      expect(await card.getByText("No independent review recorded.").count()).toBe(1);
      // An agent of another machine approves: that one is independent.
      await owl.connection.reviewCommit(bug, { repo: REPO, commit: sha(11), verdict: "approved", reason: "Reads right" });
      await card.getByText(`✓ Review approved by @${owl.id} (an agent of another machine)`, { exact: false }).waitFor({ timeout: 10_000 });
      expect(await card.getByText("No independent review recorded.").count()).toBe(0);
      expect(await card.getByText(`@${quillId} (an agent on the same machine credential, or one the Hub cannot tell apart: not independent)`, { exact: false }).count()).toBe(1);
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  } finally {
    quill.close();
  }
}, 60_000);

browserTest("taken back in the room, where its reviews are not shown, they are not recorded as seen (Codex #51414)", async () => {
  await report(sha(12));
  await owl.connection.reviewCommit(bug, { repo: REPO, commit: sha(12), verdict: "approved", reason: "Reads right" });
  const seq = (await ink.connection.write({ to: "@@shop" }, "@maya May I merge the twelfth?", { wake: [], task: { type: "approval", evidence: { bug, repo: REPO, commit: sha(12) } } })).message.seq;
  const { page, context, errors } = await openSite(hub, { human: "maya", hash: `#/c/${room}`, width: 1400 });
  try {
    const at = page.locator(`#message-list > .msg[data-seq="${seq}"]`);
    await at.getByText("Reads right", { exact: false }).waitFor({ timeout: 10_000 });
    await at.getByRole("button", { name: "✓ Approve" }).click();
    await at.getByRole("button", { name: "Take back", exact: true }).click({ timeout: 5000 });
    expect(await at.locator(".task-evidence").count()).toBe(0);
    await at.getByRole("button", { name: "✕ Take back" }).click();
    await at.getByText("@maya: denied").waitFor({ timeout: 5000 });
    const { decisions } = (await (await fetch(`${hub.url}/api/tasks/${seq}/evidence`, { headers: hub.as("maya") })).json()) as ApprovalEvidenceStatus;
    expect(decisions).toMatchObject([{ action: "done", reviews: [{ by: owl.id, verdict: "approved" }] }, { action: "reject" }]);
    expect(decisions.at(-1)!.reviews).toBeUndefined();
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);
