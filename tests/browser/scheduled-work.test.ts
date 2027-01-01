// Scheduled work on the website (Ümit #33323 item 4: "every weekday at 2 am, @inkling runs the full test suite"): on a
// phone, a person opens Scheduled work from the room's ⋯, sets up a weekday 02:00 task for its agent, and pauses,
// resumes, changes and deletes it, against a Hub with the real Tasks service. The Hub's clock for runs is moved here.
import { afterAll, beforeAll, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { PostMessageResponse, ScheduledTaskResponse, ScheduledWorkResponse } from "@agent-bus/protocol";
import type { BusConnection } from "../../packages/client/src/connection";
import { BusTool } from "../../packages/client/src/tool";
import { startTaskExtension, type TaskExtension } from "../helpers";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { connectAgent, post, startHub, type TestHub } from "../support/hub";

/** Where the phone screenshot goes, for a person to look at (set SCHEDULED_SHOT to keep one). */
const SHOT = process.env.SCHEDULED_SHOT;

let dataDir: string;
let taskExt: TaskExtension;
let hub: TestHub;
let close: () => void;
let inkling: BusConnection;
let clock = Date.now();
let lab: string;

const scheduled = async () =>
  ((await (await fetch(`${hub.url}/api/conversations/${lab}/scheduled`, { headers: hub.as("carol") })).json()) as ScheduledWorkResponse).scheduled;

beforeAll(async () => {
  dataDir = mkdtempSync(path.join(tmpdir(), "scheduled-work-browser-"));
  taskExt = await startTaskExtension(dataDir);
  hub = startHub({ humans: ["carol"], dataDir, taskExtension: taskExt.url, scheduled: { now: () => clock, checkMs: 20 } });
  const agent = await connectAgent(hub, "inkling");
  inkling = agent.connection;
  close = () => agent.connection.close();
  lab = (await post<PostMessageResponse>(hub, "/api/messages", "carol", { from: "carol", to: "#lab", text: "Lab." })).conversation.id;
  await post(hub, `/api/conversations/${lab}/members`, "carol", { from: "carol", ids: [agent.id] });
});

afterAll(async () => {
  close?.();
  await closeBrowser();
  await hub?.stop();
  await taskExt?.stop();
  rmSync(dataDir, { recursive: true, force: true });
});

browserTest("on a phone, a person sets up a weekday 02:00 task for the room's agent from ⋯, then pauses, resumes, changes and deletes it", async () => {
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${lab}`, phone: true });
  try {
    await page.getByRole("button", { name: "Conversation menu" }).click();
    await page.getByRole("menuitem", { name: "Scheduled work…" }).click();
    await page.getByText("Nothing scheduled here.", { exact: false }).waitFor({ timeout: 10_000 });
    await page.getByRole("button", { name: "New scheduled task…" }).click();

    // The room's agent, weekdays and 02:00 are set already; the zone is chosen.
    expect(await page.getByLabel("Agent", { exact: true }).inputValue()).toBe("inkling");
    expect(await page.getByLabel("Time", { exact: true }).inputValue()).toBe("02:00");
    for (const day of ["Mon", "Tue", "Wed", "Thu", "Fri"]) expect(await page.getByLabel(day, { exact: true }).isChecked()).toBe(true);
    expect(await page.getByLabel("Sat", { exact: true }).isChecked()).toBe(false);
    await page.getByLabel("What to do", { exact: true }).fill("Run the full test suite");
    await page.getByLabel("Time zone", { exact: true }).selectOption("Europe/Istanbul");
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    if (SHOT) await page.screenshot({ path: SHOT.replace(/\.png$/, "-form.png") });
    await page.getByRole("button", { name: "Set up" }).click();

    const list = page.getByRole("list", { name: "Scheduled tasks" });
    await list.getByText("Mon–Fri 02:00 (Europe/Istanbul) → @inkling").waitFor({ timeout: 10_000 });
    await list.getByText("Run the full test suite").waitFor();
    await list.getByText(/^Next run \w{3} \d+ \w{3}, 02:00 · tasks from @carol$/).waitFor();
    const [set] = await scheduled();
    expect(set).toMatchObject({ owner: "carol", assignee: "inkling", days: [1, 2, 3, 4, 5], time: "02:00", timeZone: "Europe/Istanbul" });
    // Nothing runs wider than the phone.
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    if (SHOT) await page.screenshot({ path: SHOT });

    await list.getByRole("button", { name: "Pause" }).click();
    await list.getByText("Paused by @carol · tasks from @carol").waitFor({ timeout: 10_000 });
    await list.getByRole("button", { name: "Resume" }).click();
    await list.getByText(/^Next run /).waitFor({ timeout: 10_000 });

    await list.getByRole("button", { name: "Edit" }).click();
    expect(await page.getByLabel("What to do", { exact: true }).inputValue()).toBe("Run the full test suite");
    await page.getByLabel("Time", { exact: true }).fill("03:30");
    await page.getByLabel("Sat", { exact: true }).check();
    await page.getByRole("button", { name: "Save" }).click();
    await list.getByText("Mon, Tue, Wed, Thu, Fri, Sat 03:30 (Europe/Istanbul) → @inkling").waitFor({ timeout: 10_000 });
    expect((await scheduled())[0]).toMatchObject({ time: "03:30", days: [1, 2, 3, 4, 5, 6] });

    page.once("dialog", (dialog) => void dialog.accept());
    await list.getByRole("button", { name: "Delete" }).click();
    await page.getByText("Nothing scheduled here.", { exact: false }).waitFor({ timeout: 10_000 });
    expect(await scheduled()).toEqual([]);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("the list follows its run's task as the agent works it, and a change made while the list is first loading (Codex #35127)", async () => {
  // A daily run already posted, its task open.
  const set = await post<ScheduledTaskResponse>(hub, "/api/scheduled", "carol", { from: "carol", conversationId: lab, assignee: "inkling", text: "Nightly bench", days: [0, 1, 2, 3, 4, 5, 6], time: "00:00", timeZone: "UTC" });
  clock = set.scheduled!.nextAt! + 1000;
  let run: number | undefined;
  for (let tries = 0; run === undefined && tries < 150; tries++) {
    run = (await scheduled())[0]?.runs[0]?.seq;
    if (run === undefined) await Bun.sleep(20);
  }
  expect(run).toBeDefined();

  const { page, context, errors } = await openSite(hub, { hash: `#/c/${lab}`, phone: true });
  try {
    // The list's first answer is held back until it is out of date: the task is paused meanwhile.
    const fetched = Promise.withResolvers<void>();
    const deliver = Promise.withResolvers<void>();
    let first = true;
    await page.route("**/api/conversations/*/scheduled", async (route) => {
      if (!first) return route.continue();
      first = false;
      const response = await route.fetch();
      fetched.resolve();
      await deliver.promise;
      await route.fulfill({ response });
    });
    await page.getByRole("button", { name: "Conversation menu" }).click();
    await page.getByRole("menuitem", { name: "Scheduled work…" }).click();
    await fetched.promise;
    await post(hub, `/api/scheduled/${set.scheduled!.id}/pause`, "carol", { from: "carol" });
    // The Hub's "scheduled" frame reaches the page while the first answer is held.
    await Bun.sleep(300);
    deliver.resolve();
    const list = page.getByRole("list", { name: "Scheduled tasks" });
    await list.getByText("Paused by @carol · tasks from @carol").waitFor({ timeout: 10_000 });
    await list.getByText(new RegExp(`^Last run .*: open #${run}$`)).waitFor({ timeout: 10_000 });

    // The agent marks its run done: the list says so, without a reload.
    await inkling.taskAction(run!, "done");
    await list.getByText(new RegExp(`^Last run .*: ✓ done #${run}$`)).waitFor({ timeout: 10_000 });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("a run marked done while the list is being loaded again shows done, not the open that load read (Codex #35179)", async () => {
  const set = await post<ScheduledTaskResponse>(hub, "/api/scheduled", "carol", { from: "carol", conversationId: lab, assignee: "inkling", text: "Morning lint", days: [0, 1, 2, 3, 4, 5, 6], time: "06:00", timeZone: "UTC" });
  const id = set.scheduled!.id;
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${lab}`, phone: true });
  try {
    // Once armed, the list's next answer is held back after it was read, until the run's task has changed.
    const fetched = Promise.withResolvers<void>();
    const deliver = Promise.withResolvers<void>();
    let holdNext = false;
    await page.route("**/api/conversations/*/scheduled", async (route) => {
      if (!holdNext) return route.continue();
      holdNext = false;
      const response = await route.fetch();
      fetched.resolve();
      await deliver.promise;
      await route.fulfill({ response });
    });
    await page.getByRole("button", { name: "Conversation menu" }).click();
    await page.getByRole("menuitem", { name: "Scheduled work…" }).click();
    const list = page.getByRole("list", { name: "Scheduled tasks" });
    await list.getByText("Morning lint").waitFor({ timeout: 10_000 });

    // The run is posted: the Hub's "scheduled" frame loads the list again, and that answer is read with the task open.
    holdNext = true;
    clock = set.scheduled!.nextAt! + 1000;
    await fetched.promise;
    const run = (await scheduled()).find((item) => item.id === id)!.runs[0]!.seq!;
    // The agent finishes it at once, while that answer is still on its way.
    await inkling.taskAction(run, "done");
    await Bun.sleep(300);
    deliver.resolve();
    await list.getByText(new RegExp(`^Last run .*: ✓ done #${run}$`)).waitFor({ timeout: 10_000 });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("an agent sets up work for itself with its tool: the room sees whose it is, its run wakes it, and a person can pause it (Can #50534)", async () => {
  const tool = new BusTool(inkling);
  const run = async (params: Record<string, unknown>): Promise<string> => JSON.stringify(await tool.run({ to: "#lab", ...params } as never, dataDir));
  await expect(run({ op: "scheduled", message: "Make the release", days: ["someday"], time: "09:00" })).rejects.toThrow("no weekday");
  await expect(run({ op: "scheduled", message: "Make the release", days: ["mon"] })).rejects.toThrow("scheduled needs");
  const said = await run({ op: "scheduled", message: "Make the release", days: ["mon", "Thursday"], time: "09:00", time_zone: "Europe/Istanbul" });
  expect(said).toContain("Mon, Thu 09:00 (Europe/Istanbul) → @inkling, set up by itself, next run ");
  const own = (await scheduled()).find((item) => item.text === "Make the release")!;
  expect(await run({ op: "scheduled" })).toContain(`${own.id} · Mon, Thu 09:00 (Europe/Istanbul)`);

  const { page, context, errors } = await openSite(hub, { hash: `#/c/${lab}` });
  try {
    clock = own.nextAt! + 1000;
    const posted = page.locator("#message-list > .msg", { hasText: "@inkling set this up for itself: Make the release" }).last();
    await posted.getByText(/Task · @inkling: open/).waitFor({ timeout: 10_000 });
    if (SHOT) await page.screenshot({ path: SHOT.replace(/\.png$/, "-own.png") });
    await page.getByRole("button", { name: "Conversation menu" }).or(page.locator("#conv-more-btn")).first().click();
    await page.getByRole("menuitem", { name: "Scheduled work…" }).click();
    const item = page.getByRole("list", { name: "Scheduled tasks" }).getByRole("listitem").filter({ hasText: "Make the release" });
    await item.getByText(/· @inkling set it up for itself$/).waitFor({ timeout: 10_000 });
    if (SHOT) await page.screenshot({ path: SHOT.replace(/\.png$/, "-own-list.png") });
    await item.getByRole("button", { name: "Pause" }).click();
    await item.getByText("Paused by @carol · @inkling set it up for itself").waitFor({ timeout: 10_000 });
    await expect(run({ op: "unschedule", scheduled_id: own.id })).rejects.toThrow("@carol paused it");
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
  const other = await run({ op: "scheduled", message: "Water the plants", days: ["sun"], time: "08:00" });
  const id = Number(/(\d+) · Sun 08:00/.exec(other)![1]);
  expect(await run({ op: "unschedule", scheduled_id: id })).toContain(`Scheduled task ${id} is deleted`);
  expect((await scheduled()).some((item) => item.id === id)).toBe(false);
}, 60_000);
