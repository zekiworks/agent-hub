// The Workspace's Bugs tab (Can #31580): a person files a bug from the form, works it on its page, and changes several
// at once from the list, on the real website against a Hub with the real task extension.
import { afterAll, beforeAll, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { BugsResponse, Message, PostMessageResponse } from "@agent-bus/protocol";
import { startTaskExtension, type TaskExtension } from "../helpers";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { connectAgent, post, startHub, type TestHub } from "../support/hub";

let dataDir: string;
let taskExt: TaskExtension;
let hub: TestHub;
let close: () => void;
let web: string;

const bugs = async (query = ""): Promise<Message[]> =>
  ((await (await fetch(`${hub.url}/api/bugs?${query}`, { headers: hub.as("carol") })).json()) as BugsResponse).messages;

beforeAll(async () => {
  dataDir = mkdtempSync(path.join(tmpdir(), "bugs-tab-"));
  taskExt = await startTaskExtension(dataDir);
  hub = startHub({ humans: ["carol"], dataDir, taskExtension: taskExt.url });
  const alpha = await connectAgent(hub, "alpha");
  close = () => alpha.connection.close();
  web = (await post<PostMessageResponse>(hub, "/api/messages", "carol", { from: "carol", to: "@@web", text: "the web app" })).conversation.id;
  await alpha.connection.write({ to: "@@web" }, "here", { wake: [] });
  // The project's owner is who new bugs go to (Can #31609).
  await post(hub, `/api/conversations/${web}/owner`, "carol", { from: "carol", owner: alpha.id });
});

afterAll(async () => {
  close?.();
  await closeBrowser();
  await hub?.stop();
  await taskExt?.stop();
  rmSync(dataDir, { recursive: true, force: true });
});

browserTest("a person files a bug from the Bugs tab, comments on it and closes it as won't fix", async () => {
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${web}`, width: 1400 });
  try {
    await page.getByRole("button", { name: /^Workspace/ }).click({ timeout: 10_000 });
    await page.getByRole("menuitemcheckbox", { name: "Bugs" }).click();
    await page.getByText("No bugs here.").waitFor({ timeout: 10_000 });

    await page.getByRole("button", { name: "+ New bug" }).click();
    // The form starts in the project on the left, with its owner as the assignee.
    expect(await page.getByLabel("Project", { exact: true }).inputValue()).toBe(web);
    expect(await page.getByLabel("Assignee", { exact: true }).inputValue()).toBe("alpha");
    await page.getByLabel("Description", { exact: true }).fill("Login fails on Safari\n\nOpen /login in Safari 18 and press Enter.");
    await page.getByText("More", { exact: true }).click();
    await page.getByLabel("Priority", { exact: true }).selectOption("P1");
    await page.getByRole("button", { name: "Create" }).click();

    // Its page: title from the first line, its state, and it is on the Hub as filed.
    await page.getByRole("heading", { name: "Login fails on Safari" }).waitFor({ timeout: 10_000 });
    const [filed] = await bugs(`conversation=${web}`);
    expect(filed?.task).toMatchObject({ type: "bug", assignees: [{ id: "alpha" }], bug: { priority: "P1", status: "open" } });
    // What agents are told with it is on its page, folded: every bug's rule with its number.
    await page.getByText("Agent instructions", { exact: true }).click();
    await page.getByText(`FIXES=${filed!.seq}`, { exact: false }).first().waitFor({ timeout: 10_000 });

    await page.getByLabel("Comment on this bug").fill("Seen on iOS too.");
    await page.getByRole("button", { name: "Comment" }).click();
    await page.getByRole("list", { name: "Comments" }).getByText("Seen on iOS too.").waitFor({ timeout: 10_000 });

    await page.getByLabel("Why it won't be fixed").selectOption("obsolete");
    await page.getByRole("button", { name: "Won't fix" }).click();
    await page.getByText("Won't fix (obsolete)").first().waitFor({ timeout: 10_000 });
    expect((await bugs(`conversation=${web}&status=closed`)).map((m) => m.task?.bug?.resolution)).toEqual(["obsolete"]);

    // The form remembers where and to whom the last bug went.
    await page.getByRole("button", { name: "← Bugs" }).click();
    await page.getByRole("button", { name: "+ New bug" }).click();
    expect(await page.getByLabel("Project", { exact: true }).inputValue()).toBe(web);
    expect(await page.getByLabel("Assignee", { exact: true }).inputValue()).toBe("alpha");
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("selecting bugs in the list and pressing Fixed closes them all", async () => {
  for (const text of ["Bulk one", "Bulk two"]) {
    await post(hub, "/api/messages", "carol", { from: "carol", conversationId: web, text, task: { type: "bug" } });
  }
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${web}`, width: 1400 });
  try {
    await page.getByRole("button", { name: /^Workspace/ }).click({ timeout: 10_000 });
    await page.getByRole("menuitemcheckbox", { name: "Bugs" }).click();
    await page.getByText("Bulk two").waitFor({ timeout: 10_000 });
    await page.getByLabel("Select every bug shown").check();
    await page.getByRole("toolbar", { name: "Change the selected bugs" }).getByRole("button", { name: "Fixed" }).click();
    await page.getByText("No bugs here.").waitFor({ timeout: 10_000 });
    expect((await bugs(`conversation=${web}&status=fixed`)).map((m) => m.threadTitle).sort()).toEqual(["Bulk one", "Bulk two"]);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("a person changes what agents are told on every bug, in Settings", async () => {
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${web}`, width: 1280 });
  try {
    await page.getByRole("button", { name: "Settings", exact: true }).click({ timeout: 10_000 });
    const area = page.getByLabel("Instructions for agents on bugs", { exact: true });
    expect(await area.inputValue()).toContain("FIXES={n}");
    await area.fill("Write a failing test for bug #{n} before fixing it.");
    await page.getByRole("button", { name: "Save instructions", exact: true }).click();
    await page.getByText("Set by @carol.").waitFor({ timeout: 10_000 });
    const kinds = (await (await fetch(`${hub.url}/api/instructions`, { headers: hub.as("carol") })).json()) as { kinds: Array<{ text: string }> };
    expect(kinds.kinds[0]?.text).toBe("Write a failing test for bug #{n} before fixing it.");
    await page.getByRole("button", { name: "Back to the Hub's own" }).click();
    await page.getByText("The Hub's own text.").waitFor({ timeout: 10_000 });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("on a phone the list and a bug's page fit the screen", async () => {
  await post(hub, "/api/messages", "carol", {
    from: "carol",
    conversationId: web,
    text: "A rather long bug title that has to wrap on a phone instead of running off the right edge",
    task: { type: "bug" },
  });
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${web}`, phone: true });
  try {
    // A phone keeps the Workspace in the conversation's menu (⋯).
    await page.getByRole("button", { name: "Conversation menu" }).click({ timeout: 10_000 });
    await page.getByRole("menuitem", { name: "Workspace" }).click();
    await page.getByRole("menuitemcheckbox", { name: "Bugs" }).click();
    const title = page.getByRole("button", { name: /A rather long bug title/ });
    await title.waitFor({ timeout: 10_000 });
    const wide = () => page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
    expect(await wide()).toBe(false);
    await title.click();
    await page.getByRole("heading", { name: /A rather long bug title/ }).waitFor({ timeout: 10_000 });
    expect(await wide()).toBe(false);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);
