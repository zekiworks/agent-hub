// The Workspace survives a refresh (Can #34667): the tabs open in it (global ones and the passing one too) and which one
// is shown, and what each one shows: Bugs on a bug's page with its filters, Search with its words and its results,
// the Inbox's view, Files on the file chosen, File on the file opened. What can no longer be shown (a deleted bug, a
// file in a deleted message) falls back to the list, once, without errors. Each browser tab keeps its own, for the
// account signed in, and what failed to load for a passing reason (a 503) is kept (Codex #34757).
import { afterAll, beforeAll, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { PostMessageResponse } from "@agent-bus/protocol";
import type { Page } from "playwright-core";
import { startTaskExtension, type TaskExtension } from "../helpers";
import { browser, browserTest, closeBrowser, openFilesTab, openSite } from "../support/browser";
import { connectAgent, post, startHub, type TestHub } from "../support/hub";

let dataDir: string;
let taskExt: TaskExtension;
let hub: TestHub;
let alpha: Awaited<ReturnType<typeof connectAgent>>;
let web: string;

async function upload(name: string, type: string, body: string, from = "carol"): Promise<string> {
  const res = await fetch(`${hub.url}/api/files?from=${from}&name=${encodeURIComponent(name)}`, {
    method: "POST",
    headers: { ...hub.as(from), "Content-Type": type },
    body,
  });
  if (!res.ok) throw new Error(`upload ${name}: HTTP ${res.status}`);
  return ((await res.json()) as { file: { id: string } }).file.id;
}

/** Shares a Markdown file in `conversationId`; its message's number. */
async function share(conversationId: string, name: string, text: string, from = "carol"): Promise<number> {
  const fileId = await upload(name, "text/markdown", text, from);
  return (await post<PostMessageResponse>(hub, "/api/messages", from, { from, conversationId, text: `here is ${name}`, fileIds: [fileId] })).message.seq;
}

const fileBug = async (text: string): Promise<number> =>
  (await post<PostMessageResponse>(hub, "/api/messages", "carol", { from: "carol", conversationId: web, text, task: { type: "bug" } })).message.seq;

/** The Workspace's tab shown: its label, and whether it is pinned or the passing one. */
const shownTab = (page: Page) =>
  page.locator("#pane-tabs .tab.active").evaluate((tab) => ({ label: tab.querySelector(".tab-open")?.textContent ?? "", pinned: tab.classList.contains("pinned") }));

const railButton = (page: Page, ext: string) => page.locator(`#ws-rail [data-ext="${ext}"]`);

/** A refresh, waited for until the Workspace's rail is drawn again. */
async function reload(page: Page): Promise<void> {
  await page.reload();
  await page.locator("#ws-rail [data-ext]").first().waitFor({ timeout: 10_000 });
}

/** A browser tab on the sign-in page with nobody signed in yet (openSite signs one person in at every load). */
async function signInPage() {
  const context = await (await browser()).newContext({ viewport: { width: 1400, height: 900 } });
  const page = await context.newPage();
  await page.goto(`${hub.url}/auth`);
  return { page, context };
}

/** Signs `human` in on `page` (on the Hub's site), as the sign-in page does with a passkey. */
const signIn = (page: Page, human: string) =>
  page.evaluate(([s, h]) => {
    localStorage.setItem("agent-bus.session", s);
    localStorage.setItem("agent-bus.profile", h);
  }, [hub.session(human) ?? "", human] as const);

const bugSearch = (page: Page) => page.getByLabel("Search the bugs: their titles and descriptions");

beforeAll(async () => {
  dataDir = mkdtempSync(path.join(tmpdir(), "workspace-reload-"));
  taskExt = await startTaskExtension(dataDir);
  hub = startHub({ humans: ["carol", "dave", "erin"], dataDir, taskExtension: taskExt.url });
  alpha = await connectAgent(hub, "alpha");
  web = (await post<PostMessageResponse>(hub, "/api/messages", "carol", { from: "carol", to: "@@web", text: "the web app" })).conversation.id;
  await alpha.connection.write({ to: "@@web" }, "here", { wake: [] });
});

afterAll(async () => {
  alpha?.connection.close();
  await closeBrowser();
  await hub?.stop();
  await taskExt?.stop();
  rmSync(dataDir, { recursive: true, force: true });
});

browserTest("Bugs on a bug's page comes back on that page after a refresh, and its list keeps the filters", async () => {
  const seq = await fileBug("Kept page bug\n\nIt stays open across a refresh.");
  await fileBug("Other bug\n\nNot searched for.");
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${web}`, width: 1400 });
  try {
    await railButton(page, "bugs").click({ timeout: 10_000 });
    await page.getByLabel("Search the bugs: their titles and descriptions").fill("Kept page");
    await page.locator(".bug-title", { hasText: "Other bug" }).waitFor({ state: "detached", timeout: 10_000 });
    await page.getByLabel("Filter by status").selectOption("all");
    await page.locator(".bug-title", { hasText: "Kept page bug" }).click();
    await page.getByRole("heading", { name: "Kept page bug" }).waitFor({ timeout: 10_000 });

    await reload(page);
    await page.getByRole("heading", { name: "Kept page bug" }).waitFor({ timeout: 10_000 });
    expect(await page.locator(".bug-meta").first().innerText()).toContain(`#${seq}`);
    expect(await railButton(page, "bugs").getAttribute("aria-pressed")).toBe("true");

    await page.getByRole("button", { name: "← Bugs" }).click();
    expect(await page.getByLabel("Search the bugs: their titles and descriptions").inputValue()).toBe("Kept page");
    expect(await page.getByLabel("Filter by status").inputValue()).toBe("all");
    await page.locator(".bug-title", { hasText: "Kept page bug" }).waitFor({ timeout: 10_000 });
    expect(await page.locator(".bug-title", { hasText: "Other bug" }).count()).toBe(0);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("a bug deleted while its page was open gives the list after a refresh, once, without errors", async () => {
  const seq = await fileBug("Soon deleted bug\n\nIts page is open when it goes.");
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${web}`, width: 1400 });
  try {
    await railButton(page, "bugs").click({ timeout: 10_000 });
    await page.locator(".bug-title", { hasText: "Soon deleted bug" }).click({ timeout: 10_000 });
    await page.getByRole("heading", { name: "Soon deleted bug" }).waitFor({ timeout: 10_000 });
    // Deleted elsewhere (another device): the page says so, and a refresh gives the list, not that note again.
    await post(hub, `/api/messages/${seq}/delete`, "carol", { from: "carol" });
    await page.getByText("is no longer a bug").waitFor({ timeout: 10_000 });
    await reload(page);
    await page.getByLabel("Search the bugs: their titles and descriptions").waitFor({ timeout: 10_000 });
    expect(await page.getByText("is no longer a bug").count()).toBe(0);
    // Not kept: the next refresh starts on the list straight away.
    await reload(page);
    await page.getByLabel("Search the bugs: their titles and descriptions").waitFor({ timeout: 10_000 });
    expect(await page.getByRole("button", { name: "← Bugs" }).count()).toBe(0);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("History open in the Workspace is still open after a refresh", async () => {
  await post(hub, "/api/messages", "carol", { from: "carol", conversationId: web, text: "a message for history" });
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${web}`, width: 1400 });
  try {
    await railButton(page, "history").click({ timeout: 10_000 });
    await page.locator(".bookmark-item", { hasText: "a message for history" }).waitFor({ timeout: 10_000 });
    await reload(page);
    await page.locator(".bookmark-item", { hasText: "a message for history" }).waitFor({ timeout: 10_000 });
    expect(await railButton(page, "history").getAttribute("aria-pressed")).toBe("true");
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 30_000);

browserTest("Search keeps its words and where it searches after a refresh, and shows their matches again", async () => {
  await post(hub, "/api/messages", "carol", { from: "carol", conversationId: web, text: "the marmalade jar is empty" });
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${web}`, width: 1400 });
  try {
    await railButton(page, "search").click({ timeout: 10_000 });
    await page.locator(".search-input").fill("marmalade");
    await page.getByLabel(/^This conversation/).check();
    await page.locator(".search-results").getByText("jar is empty").waitFor({ timeout: 10_000 });

    await reload(page);
    await page.locator(".search-results").getByText("jar is empty").waitFor({ timeout: 10_000 });
    expect(await page.locator(".search-input").inputValue()).toBe("marmalade");
    expect(await page.getByLabel(/^This conversation/).isChecked()).toBe(true);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 30_000);

browserTest("the passing tab shown stays shown, still passing, after a refresh, and Files keeps the file chosen", async () => {
  await share(web, "first.md", "# First file");
  await share(web, "second.md", "# Second file");
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${web}`, width: 1400 });
  try {
    await openFilesTab(page);
    await page.locator(".shared-file", { hasText: "first.md" }).click({ timeout: 10_000 });
    await page.locator(".shared-preview").getByText("First file", { exact: true }).waitFor({ timeout: 10_000 });
    expect(await shownTab(page)).toEqual({ label: expect.stringMatching(/^Files · /), pinned: false });

    await reload(page);
    await page.locator(".shared-preview").getByText("First file", { exact: true }).waitFor({ timeout: 10_000 });
    expect(await page.locator(".shared-file.selected").innerText()).toContain("first.md");
    expect(await shownTab(page)).toEqual({ label: expect.stringMatching(/^Files · /), pinned: false });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 30_000);

browserTest("a file opened from a message is still open after a refresh; one whose message was deleted is not", async () => {
  const seq = await share(web, "opened.md", "# Opened file heading");
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${web}`, width: 1400 });
  try {
    await page.locator(`#message-scroll li[data-seq="${seq}"] .file-link`).click({ timeout: 10_000 });
    await page.locator(".pane-host:not([hidden])").getByText("Opened file heading", { exact: true }).waitFor({ timeout: 10_000 });
    expect((await shownTab(page)).label).toBe("File · opened.md");

    await reload(page);
    await page.locator(".pane-host:not([hidden])").getByText("Opened file heading", { exact: true }).waitFor({ timeout: 10_000 });
    expect((await shownTab(page)).label).toBe("File · opened.md");

    await post(hub, `/api/messages/${seq}/delete`, "carol", { from: "carol" });
    await reload(page);
    await page.locator(".pane-host:not([hidden])").getByText("has no File").waitFor({ timeout: 10_000 });
    expect(await page.getByText("Opened file heading", { exact: true }).count()).toBe(0);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 30_000);

browserTest("the Inbox keeps its view after a refresh: Assigned by me, completed tasks shown", async () => {
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${web}`, width: 1400 });
  try {
    await railButton(page, "inbox").click({ timeout: 10_000 });
    await page.getByRole("button", { name: "Assigned by me" }).click();
    await page.getByLabel("Show completed tasks").check();
    await page.locator(".inbox-box.active", { hasText: "Assigned by me" }).waitFor({ timeout: 10_000 });

    await reload(page);
    await page.locator(".inbox-box.active", { hasText: "Assigned by me" }).waitFor({ timeout: 10_000 });
    expect(await page.getByLabel("Show completed tasks").isChecked()).toBe(true);
    expect(await railButton(page, "inbox").getAttribute("aria-pressed")).toBe("true");
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 30_000);

browserTest("a new browser tab opens the pinned tabs, each at its start, and not the tabs another browser tab has passing", async () => {
  await share(web, "passing.md", "# Passing file");
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${web}`, width: 1400 });
  try {
    await openFilesTab(page);
    await page.locator(".shared-file").first().waitFor({ timeout: 10_000 });
    await railButton(page, "search").click();
    await page.locator(".search-input").fill("marmalade");
    await page.locator(".search-results").getByText("jar is empty").waitFor({ timeout: 10_000 });
    await page.locator("#pane-tabs .tab.active .tab-pin").click();
    expect(await shownTab(page)).toEqual({ label: expect.any(String), pinned: true });

    const second = await context.newPage();
    await second.goto(`${hub.url}/#/c/${web}`);
    await second.locator(".search-input").waitFor({ timeout: 10_000 });
    expect(await second.locator(".search-input").inputValue()).toBe("");
    expect(await second.locator("#pane-tabs .tab").count()).toBe(1);
    expect(await shownTab(second)).toEqual({ label: expect.any(String), pinned: true });

    // Unpinned, it is this conversation's own: a new browser tab opens it here, at its start, and nowhere else (Ümit #43759).
    await page.locator("#pane-tabs .tab.active .tab-pin").click();
    const third = await context.newPage();
    await third.goto(`${hub.url}/#/c/${web}`);
    await third.locator(".search-input").waitFor({ timeout: 10_000 });
    expect(await third.locator(".search-input").inputValue()).toBe("");
    expect(await shownTab(third)).toEqual({ label: expect.any(String), pinned: false });
    const fourth = await context.newPage();
    await fourth.goto(`${hub.url}/#/c/all`);
    await fourth.locator("#ws-rail [data-ext]").first().waitFor({ timeout: 10_000 });
    expect(await fourth.locator("#pane-tabs .tab").count()).toBe(0);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 30_000);

browserTest("each browser tab keeps its own Workspace tabs: Bugs shown in one comes back after a refresh while another shows Search", async () => {
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${web}`, width: 1400 });
  try {
    await railButton(page, "bugs").click({ timeout: 10_000 });
    await bugSearch(page).waitFor({ timeout: 10_000 });
    const second = await context.newPage();
    await second.goto(`${hub.url}/#/c/${web}`);
    await railButton(second, "search").click({ timeout: 10_000 });
    await second.locator(".search-input").waitFor({ timeout: 10_000 });

    await reload(page);
    await bugSearch(page).waitFor({ timeout: 10_000 });
    expect(await railButton(page, "bugs").getAttribute("aria-pressed")).toBe("true");
    expect(await page.locator(".search-input").count()).toBe(0);
    await reload(second);
    await second.locator(".search-input").waitFor({ timeout: 10_000 });
    expect(await railButton(second, "search").getAttribute("aria-pressed")).toBe("true");
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 30_000);

browserTest("a pin made in one browser tab stays for new browser tabs when another browser tab, open from before it, switches tabs", async () => {
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${web}`, width: 1400 });
  try {
    await railButton(page, "search").click({ timeout: 10_000 });
    await page.locator("#pane-tabs .tab.active .tab-pin").click();
    const second = await context.newPage();
    await second.goto(`${hub.url}/#/c/${web}`);
    await second.locator(".search-input").waitFor({ timeout: 10_000 });

    // A second pin in the first browser tab; then the second one, open from before, shows something not pinned.
    await railButton(page, "history").click();
    await page.locator("#pane-tabs .tab.active .tab-pin").click();
    expect(await page.locator("#pane-tabs .tab.pinned").count()).toBe(2);
    await railButton(second, "inbox").click();
    await second.locator(".inbox-box").first().waitFor({ timeout: 10_000 });
    const third = await context.newPage();
    await third.goto(`${hub.url}/#/c/${web}`);
    await third.locator("#pane-tabs .tab.pinned").nth(1).waitFor({ timeout: 10_000 });
    expect(await third.locator("#pane-tabs .tab.pinned").count()).toBe(2);

    // Showing a pinned tab there makes it the one a new browser tab shows, among both pins.
    await second.locator("#pane-tabs .tab.pinned .tab-open").click();
    const fourth = await context.newPage();
    await fourth.goto(`${hub.url}/#/c/${web}`);
    await fourth.locator(".search-input").waitFor({ timeout: 10_000 });
    expect(await fourth.locator("#pane-tabs .tab.pinned").count()).toBe(2);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 30_000);

browserTest("after one person signs out, the next one signed in in the same browser tab sees nothing of what their Workspace showed", async () => {
  const notes = (await post<PostMessageResponse>(hub, "/api/messages", "dave", { from: "dave", to: "@@notes", text: "the quince jam is ready" })).conversation.id;
  await share(notes, "quince.md", "# Quince recipe heading", "dave");
  const { page, context } = await signInPage();
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  try {
    await signIn(page, "dave");
    await page.goto(`${hub.url}/#/c/${notes}`);
    await railButton(page, "search").click({ timeout: 10_000 });
    await page.locator(".search-input").fill("quince");
    await page.locator(".search-results").getByText("jam is ready").waitFor({ timeout: 10_000 });
    await railButton(page, "bugs").click();
    await bugSearch(page).fill("quince");
    await page.getByLabel("Filter by status").selectOption("all");
    await page.locator("#message-scroll .file-link", { hasText: "quince.md" }).click();
    await page.locator(".pane-host:not([hidden])").getByText("Quince recipe heading", { exact: true }).waitFor({ timeout: 10_000 });

    // Signed out on the account page, in this browser tab; then erin signs in in it.
    await page.goto(`${hub.url}/auth`);
    await page.locator("#auth-signout-btn").click({ timeout: 10_000 });
    await page.waitForFunction(() => localStorage.getItem("agent-bus.session") === null);
    await signIn(page, "erin");
    await page.goto(`${hub.url}/`);
    await page.locator("#ws-rail [data-ext]").first().waitFor({ timeout: 10_000 });
    expect(await page.locator("#pane-tabs").innerText()).not.toContain("quince.md");
    expect(await page.getByText("Quince recipe heading").count()).toBe(0);
    await railButton(page, "search").click();
    expect(await page.locator(".search-input").inputValue()).toBe("");
    await railButton(page, "bugs").click();
    expect(await bugSearch(page).inputValue()).toBe("");
    expect(await page.getByLabel("Filter by status").inputValue()).toBe("open");
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("someone else signing in in another browser tab gets nothing of what this tab's Workspace showed, nor its search run again", async () => {
  const { page, context } = await signInPage();
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  try {
    await signIn(page, "erin");
    await page.goto(`${hub.url}/`);
    await railButton(page, "search").click({ timeout: 10_000 });
    await page.locator(".search-input").fill("marmalade");
    await page.waitForFunction(() => sessionStorage.getItem("agent-bus.workspaceState")?.includes("marmalade"));

    // carol signs in in another tab of this browser: this one starts again as carol (Codex #33418).
    const other = await context.newPage();
    await other.goto(`${hub.url}/auth`);
    const restarted = page.waitForEvent("load");
    await signIn(other, "carol");
    await restarted;
    await page.locator(".search-input").waitFor({ timeout: 10_000 });
    expect(await page.locator(".search-input").inputValue()).toBe("");
    expect(await page.locator(".search-results").getByText("jar is empty").count()).toBe(0);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 30_000);

browserTest("a bug's page a refresh could not load for a passing reason (503) stays kept: it says so with Try again, and the next refresh shows it", async () => {
  const seq = await fileBug("Flaky load bug\n\nIts first load after a refresh fails.");
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${web}`, width: 1400 });
  try {
    await railButton(page, "bugs").click({ timeout: 10_000 });
    await page.locator(".bug-title", { hasText: "Flaky load bug" }).click({ timeout: 10_000 });
    await page.getByRole("heading", { name: "Flaky load bug" }).waitFor({ timeout: 10_000 });

    await page.route(`**/api/conversations/*/threads/${seq}/messages`, (route) => route.fulfill({ status: 503, body: "" }), { times: 1 });
    await reload(page);
    await page.getByText(`Bug #${seq} could not be loaded`).waitFor({ timeout: 10_000 });
    expect(await page.getByRole("button", { name: "Try again" }).count()).toBe(1);
    await reload(page);
    await page.getByRole("heading", { name: "Flaky load bug" }).waitFor({ timeout: 10_000 });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 30_000);

browserTest("a file a refresh could not ask for again for a passing reason (503) stays open: Try again shows it, and so does the next refresh", async () => {
  const seq = await share(web, "flaky.md", "# Flaky file heading");
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${web}`, width: 1400 });
  const shown = page.locator(".pane-host:not([hidden])").getByText("Flaky file heading", { exact: true });
  try {
    await page.locator(`#message-scroll li[data-seq="${seq}"] .file-link`).click({ timeout: 10_000 });
    await shown.waitFor({ timeout: 10_000 });

    await page.route(`**/api/messages/${seq}`, (route) => route.fulfill({ status: 503, body: "" }), { times: 1 });
    await reload(page);
    await page.getByText("flaky.md could not be opened").waitFor({ timeout: 10_000 });
    expect((await shownTab(page)).label).toBe("File · flaky.md");
    await page.getByRole("button", { name: "Try again" }).click();
    await shown.waitFor({ timeout: 10_000 });
    await reload(page);
    await shown.waitFor({ timeout: 10_000 });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 30_000);

browserTest("a published page open in File comes back after a refresh though the conversation's pages are asked for again before the first answer", async () => {
  const fileId = await upload("recipe.md", "text/markdown", "# Recipe page heading");
  await post(hub, "/api/messages", "carol", { from: "carol", conversationId: web, text: "the recipe", fileIds: [fileId] });
  await post(hub, `/api/conversations/${web}/published`, "carol", { from: "carol", fileId, name: "Recipe" });
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${web}`, width: 1400 });
  const shown = page.locator(".pane-host:not([hidden])").getByText("Recipe page heading", { exact: true });
  // Each answer with the conversation's pages is held until let go; `asking` settles at the next request.
  const held: Array<() => void> = [];
  let asking = Promise.withResolvers<void>();
  try {
    await page.getByRole("button", { name: /^Workspace/ }).click({ timeout: 10_000 });
    await page.getByRole("menu").getByRole("menuitemcheckbox", { name: "Recipe" }).click();
    await shown.waitFor({ timeout: 10_000 });

    await page.route(`**/api/conversations/*/published`, async (route) => {
      if (route.request().method() === "GET") {
        const { promise, resolve } = Promise.withResolvers<void>();
        held.push(resolve);
        asking.resolve();
        await promise;
      }
      await route.continue();
    });
    await reload(page);
    await page.waitForFunction(() => document.getElementById("link-status")?.dataset.state === "live", null, { timeout: 10_000 });
    await page.locator(".pane-host:not([hidden])").getByText("Loading…").waitFor({ timeout: 10_000 });
    // Something else is published meanwhile (seen once a message sent after it shows); the Workspace menu then asks
    // for the pages again, and that answer comes last.
    const otherId = await upload("other.md", "text/markdown", "# Other page");
    await post(hub, "/api/messages", "carol", { from: "carol", conversationId: web, text: "another page", fileIds: [otherId] });
    await post(hub, `/api/conversations/${web}/published`, "carol", { from: "carol", fileId: otherId, name: "Other" });
    await post(hub, "/api/messages", "carol", { from: "carol", conversationId: web, text: "after publishing" });
    await page.locator("#message-scroll").getByText("after publishing").waitFor({ timeout: 10_000 });
    asking = Promise.withResolvers<void>();
    await page.getByRole("button", { name: /^Workspace/ }).click();
    await asking.promise;
    for (const go of held.splice(0, held.length - 1)) go();
    await shown.waitFor({ timeout: 10_000 });
    expect((await shownTab(page)).label).toBe("File · recipe.md");
    expect(errors).toEqual([]);
  } finally {
    for (const go of held) go();
    await context.close();
  }
}, 30_000);
