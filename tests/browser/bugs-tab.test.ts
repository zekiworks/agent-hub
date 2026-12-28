// The Workspace's Bugs tab (Can #31580): a person files a bug from the form, works it on its page, and changes several
// at once from the list, on the real website against a Hub with the real task extension.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { BugsResponse, Message, PostMessageResponse } from "@agent-bus/protocol";
import type { Locator, Page } from "playwright-core";
import { startTaskExtension, type TaskExtension } from "../helpers";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { connectAgent, post, startHub, type TestHub } from "../support/hub";

let dataDir: string;
let taskExt: TaskExtension;
let hub: TestHub;
let close: () => void;
let web: string;
let alpha: Awaited<ReturnType<typeof connectAgent>>;
let titleModel: ReturnType<typeof Bun.serve>;
/** New bug's Room drop-down (Ümit #33372): the chosen place, those offered, a choice. */
const placePicker = (scope: Page | Locator) => {
  const list = scope.getByLabel("Room", { exact: true });
  return {
    list,
    value: () => list.inputValue(),
    offered: () => list.evaluate((box) => [...(box as HTMLSelectElement).options].map((o) => o.value)),
    names: () => list.evaluate((box) => [...(box as HTMLSelectElement).options].map((o) => o.textContent ?? "")),
    choose: (id: string) => list.selectOption(id).then(() => undefined),
  };
};
/** What the Hub sent the title model (Can #32051). */
const titleAsked: Array<{ kind: string; text: string; conversation: { id: string } }> = [];

const bugs = async (query = ""): Promise<Message[]> =>
  ((await (await fetch(`${hub.url}/api/bugs?${query}`, { headers: hub.as("carol") })).json()) as BugsResponse).messages;

beforeAll(async () => {
  dataDir = mkdtempSync(path.join(tmpdir(), "bugs-tab-"));
  taskExt = await startTaskExtension(dataDir);
  // A stand-in for the title model (`--ext title=URL,box=title`, the complete extension on LFM): the description's
  // first line, nothing for one starting "UNTITLED", and a long quoted sentence for one starting "LONG".
  titleModel = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const body = (await req.json()) as (typeof titleAsked)[number];
      titleAsked.push(body);
      if (body.text.startsWith("UNTITLED")) return new Response("model down", { status: 500 });
      if (body.text.startsWith("MARKED")) return Response.json({ title: "- **Title: Banner has no close button.**" });
      if (body.text.startsWith("LONG")) return Response.json({ title: `"The search box drops every accented letter from names before it looks them up in the list."` });
      // The first line, past the context a message's ⋯ puts first (#n, > quote; Can #32109).
      const lines = body.text.split("\n").filter((line) => line.trim() && !/^(#\d+|>)/.test(line));
      return Response.json({ title: lines[0] ?? body.text.split("\n")[0] });
    },
  });
  hub = startHub({ humans: ["carol"], dataDir, taskExtension: taskExt.url, boxes: { title: { url: `http://127.0.0.1:${titleModel.port}`, role: "title" } } });
  alpha = await connectAgent(hub, "alpha");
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
  titleModel?.stop(true);
  rmSync(dataDir, { recursive: true, force: true });
});

browserTest("a person files a bug from the Bugs tab, comments on it and closes it as won't fix", async () => {
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${web}`, width: 1400 });
  try {
    await openBugs(page);
    await page.getByText("No bugs here.").waitFor({ timeout: 10_000 });

    await page.getByRole("button", { name: "+ New bug" }).click();
    // The form starts in the project on the left, with its owner as the assignee.
    expect(await placePicker(page).value()).toBe(web);
    expect(await page.getByLabel("Assignee", { exact: true }).inputValue()).toBe("alpha");
    await page.getByLabel("Description", { exact: true }).fill("Login fails on Safari\n\nOpen /login in Safari 18 and press Enter.");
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
    await page.getByRole("button", { name: "Send comment" }).click();
    await page.getByRole("list", { name: "Comments" }).getByText("Seen on iOS too.").waitFor({ timeout: 10_000 });

    // A priority changed on the page is saved at once, and the page says so (Ümit #32528).
    await page.getByLabel("Priority", { exact: true }).selectOption("P0");
    await page.getByText("✓ Saved: priority P0 · Urgent").waitFor({ timeout: 10_000 });
    // Send comment pressed to "save" it, with nothing written, says it is saved already (Ümit #32558).
    await page.getByRole("button", { name: "Send comment" }).click();
    await page.getByText("Nothing written yet. Status, priority and assignee are already saved.").waitFor({ timeout: 10_000 });
    expect((await bugs(`conversation=${web}`))[0]?.task?.bug?.priority).toBe("P0");

    // Won't fix… opens its chooser only when pressed (Ümit #32554).
    expect(await page.getByLabel("Why it won't be fixed").isVisible()).toBe(false);
    await page.getByRole("button", { name: "Won't fix…" }).click();
    await page.getByLabel("Why it won't be fixed").selectOption("obsolete");
    await page.getByRole("button", { name: "Close as won't fix" }).click();
    await page.getByText("Won't fix (obsolete)").first().waitFor({ timeout: 10_000 });
    expect((await bugs(`conversation=${web}&status=closed`)).map((m) => m.task?.bug?.resolution)).toEqual(["obsolete"]);

    // The form remembers where and to whom the last bug went.
    await page.getByRole("button", { name: "← Bugs" }).click();
    await page.getByRole("dialog", { name: "Bugs" }).getByRole("button", { name: "+ New bug" }).click();
    expect(await placePicker(page).value()).toBe(web);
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
    await openBugs(page);
    await page.locator(".bug-title", { hasText: "Bulk two" }).waitFor({ timeout: 10_000 });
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
  // A phone starts on the list of conversations, Bugs in the rail beside it.
  const { page, context, errors } = await openSite(hub, { phone: true });
  try {
    await openBugs(page);
    const title = page.getByRole("button", { name: /A rather long bug title/ });
    await title.waitFor({ timeout: 10_000 });
    const wide = () => page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
    expect(await wide()).toBe(false);
    // Finger-sized, and apart (Ümit #32436: ← Bugs and + New bug were too small and squeezed together).
    const box = async (selector: string) => (await page.locator(selector).filter({ visible: true }).first().boundingBox())!;
    expect((await box(".bugs .group-head .bug-new")).height).toBeGreaterThanOrEqual(44);
    await title.click();
    await page.getByRole("heading", { name: /A rather long bug title/ }).waitFor({ timeout: 10_000 });
    expect(await wide()).toBe(false);
    const back = await box(".bug-nav .link-btn:first-child");
    const next = await box(".bug-nav .link-btn:nth-child(2)");
    expect(Math.min(back.height, next.height)).toBeGreaterThanOrEqual(44);
    expect(next.x - (back.x + back.width)).toBeGreaterThanOrEqual(24);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("on a phone a bug's window starts at the same place, long page or short, and its page has the window's width", async () => {
  const filed = async (title: string, text: string): Promise<number> =>
    (await post<PostMessageResponse>(hub, "/api/messages", "carol", { from: "carol", conversationId: web, text, task: { type: "bug", title } })).message.seq;
  const short = await filed("Short page", "One line.");
  const long = await filed("Long page", Array.from({ length: 40 }, (_, i) => `Step ${i + 1} of how to see it.`).join("\n\n"));
  const { page, context, errors } = await openSite(hub, { phone: true, hash: `#/c/${web}` });
  try {
    const dialog = page.getByRole("dialog", { name: "Bugs" });
    const open = async (seq: number, title: string) => {
      const message = page.locator(`.msg[data-seq="${seq}"]`);
      await message.scrollIntoViewIfNeeded({ timeout: 10_000 });
      await message.click();
      await page.getByRole("button", { name: `More buttons for message #${seq}` }).click();
      await message.getByRole("button", { name: `Open bug #${seq}'s page` }).click();
      await dialog.getByRole("heading", { name: title }).waitFor({ timeout: 10_000 });
      return (await dialog.boundingBox())!;
    };
    // Ümit #32718: centred, a long page's window rose over the room's name while a short one's sat below it; and the
    // ✕, floated, kept a bug's page 56 px short of the window's right edge all the way down.
    const shortBox = await open(short, "Short page");
    const text = (await dialog.locator(".bug-text").first().boundingBox())!;
    expect(shortBox.x + shortBox.width - (text.x + text.width)).toBeLessThanOrEqual(30);
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "detached" });
    const longBox = await open(long, "Long page");
    expect(longBox.height).toBeGreaterThanOrEqual(shortBox.height);
    expect(longBox.y).toBe(shortBox.y);
    // The list's + New bug clear of the ✕ above it.
    await dialog.getByRole("button", { name: "← Bugs" }).click();
    const add = (await dialog.locator(".group-head .bug-new").boundingBox())!;
    const x = (await dialog.getByRole("button", { name: "Close" }).boundingBox())!;
    expect(add.x + add.width <= x.x || add.y >= x.y + x.height).toBe(true);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("the form starts in the room on the left, even under an archived project, and offers every room in one list", async () => {
  // #agenthub under @@hub, which went quiet and was archived; #demos, a room under no project (Can #31852).
  const made = async (to: string): Promise<string> => (await post<PostMessageResponse>(hub, "/api/messages", "carol", { from: "carol", to, text: "start" })).conversation.id;
  const hubProject = await made("@@hub");
  const agentHub = await made("@@agenthub");
  const demos = await made("@@demos");
  for (const room of [agentHub, demos]) await post(hub, `/api/conversations/${room}/room`, "carol", { from: "carol", room: true });
  await post(hub, `/api/conversations/${agentHub}/parent`, "carol", { from: "carol", parent: hubProject });
  await post(hub, `/api/conversations/${hubProject}/archive`, "carol", { from: "carol", archived: true });

  const { page, context, errors } = await openSite(hub, { hash: `#/c/${agentHub}`, width: 1400 });
  try {
    await openBugs(page);
    await page.getByRole("button", { name: "+ New bug" }).click();
    const where = placePicker(page);
    expect(await where.value()).toBe(agentHub);
    // One list (Ümit #32525) of the active places only, by name and nothing else (Ümit #33348): the archived project is
    // not in it, its room is, and no place carries "(no room)" or a project's heading.
    const offered = await where.offered();
    expect(offered).toEqual(expect.arrayContaining([agentHub, demos]));
    expect(offered).not.toContain(hubProject);
    const names = await where.names();
    expect(names).toEqual([...names].sort((a, b) => a.replace(/^[#@]+/, "").localeCompare(b.replace(/^[#@]+/, ""), undefined, { sensitivity: "base" })));
    expect(names.some((n) => n.includes("(no room)"))).toBe(false);
    await where.choose(demos);
    expect(await where.value()).toBe(demos);

    // Back in #agenthub, a bug filed there lands in it.
    await where.choose(agentHub);
    await page.getByLabel("Description", { exact: true }).fill("Room names land in the Project field");
    await page.getByRole("button", { name: "Create" }).click();
    await page.getByRole("heading", { name: "Room names land in the Project field" }).waitFor({ timeout: 10_000 });
    expect((await bugs(`conversation=${agentHub}`)).map((m) => m.threadTitle)).toEqual(["Room names land in the Project field"]);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);


browserTest("Room is a drop-down of every active place by name, with no search over it, even when long", async () => {
  // Ümit #33372: a drop-down of the rooms in alphabetical order that closes once one is chosen; no search box.
  const made = async (to: string): Promise<string> => (await post<PostMessageResponse>(hub, "/api/messages", "carol", { from: "carol", to, text: "start" })).conversation.id;
  for (let i = 1; i <= 9; i++) await made(`@@team-${i}`);
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${web}`, width: 1400 });
  try {
    await openBugs(page);
    await page.getByRole("button", { name: "+ New bug" }).click();
    const where = placePicker(page);
    expect(await where.list.evaluate((box) => box.tagName)).toBe("SELECT");
    expect(await where.value()).toBe(web);
    expect((await where.offered()).length).toBeGreaterThan(9);
    expect(await page.locator(".bug-form input[type=search]").count()).toBe(0);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("the form sets a place up as the last bug filed there: its assignee, or none, and its priority", async () => {
  // Can #33012: each new bug in a room had to be set up again. A project of its own, owned by alpha.
  const memo = (await post<PostMessageResponse>(hub, "/api/messages", "carol", { from: "carol", to: "@@memo", text: "start" })).conversation.id;
  await alpha.connection.write({ to: "@@memo" }, "here", { wake: [] });
  await post(hub, `/api/conversations/${memo}/owner`, "carol", { from: "carol", owner: alpha.id });
  const other = (await post<PostMessageResponse>(hub, "/api/messages", "carol", { from: "carol", to: "@@elsewhere", text: "start" })).conversation.id;
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${memo}`, width: 1400 });
  try {
    await openBugs(page);
    await page.getByRole("button", { name: "+ New bug" }).click();
    const where = placePicker(page);
    const assignee = page.getByLabel("Assignee", { exact: true });
    const priority = page.getByLabel("Priority", { exact: true });
    // First time in @@memo: its owner, and P2.
    expect(await assignee.inputValue()).toBe(alpha.id);
    await assignee.fill("");
    await assignee.press("Tab");
    await priority.selectOption("P1");
    await page.getByLabel("Title", { exact: true }).fill("Remembered setup");
    await page.getByRole("button", { name: "Create" }).click();
    await page.getByRole("heading", { name: "Remembered setup" }).waitFor({ timeout: 10_000 });

    // The next bug: @@memo comes back unassigned and at P1, also after a visit to another place.
    await page.getByRole("dialog", { name: "Bugs" }).getByRole("button", { name: "+ New bug" }).click();
    await where.list.waitFor({ timeout: 10_000 });
    expect(await where.value()).toBe(memo);
    expect(await assignee.inputValue()).toBe("");
    expect(await priority.inputValue()).toBe("P1");
    await where.choose(other);
    await where.choose(memo);
    expect(await assignee.inputValue()).toBe("");
    expect(await priority.inputValue()).toBe("P1");
    // Kept on the Hub: the same after a reload, which keeps Bugs open in the Workspace (Can #34667).
    await page.reload();
    await page.getByRole("button", { name: "+ New bug" }).click();
    await where.list.waitFor({ timeout: 10_000 });
    expect(await assignee.inputValue()).toBe("");
    expect(await priority.inputValue()).toBe("P1");
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("a screenshot pasted into a new bug, and a file picked for a comment, go with them", async () => {
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${web}`, width: 1400 });
  try {
    await openBugs(page);
    await page.getByRole("button", { name: "+ New bug" }).click();
    const description = page.getByLabel("Description", { exact: true });
    await description.fill("Header overlaps the menu");
    // A screenshot on the clipboard, pasted into the description (Can #31855).
    await description.evaluate((box) => {
      const png = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="), (c) => c.charCodeAt(0));
      const data = new DataTransfer();
      data.items.add(new File([png], "image.png", { type: "image/png" }));
      box.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
    });
    await page.getByRole("img", { name: /^pasted-.*\.png$/ }).waitFor({ timeout: 10_000 });
    expect(await description.inputValue()).toBe("Header overlaps the menu");
    await page.getByRole("button", { name: "Create" }).click();
    await page.getByRole("heading", { name: "Header overlaps the menu" }).waitFor({ timeout: 10_000 });
    const [filed] = (await bugs(`conversation=${web}&q=overlaps`)) as Message[];
    expect(filed?.files.map((f) => [f.mimeType, f.name.startsWith("pasted-")])).toEqual([["image/png", true]]);
    // On its page, the picture shows under the description.
    await page.locator(".bug-text").getByRole("img").first().waitFor({ timeout: 10_000 });

    // 📎 on a comment picks a file; the comment carries it.
    const chooser = page.waitForEvent("filechooser");
    await page.locator(".bug-reply").getByRole("button", { name: "Attach files" }).click();
    await (await chooser).setFiles({ name: "trace.txt", mimeType: "text/plain", buffer: Buffer.from("stack trace\n") });
    await page.getByLabel("Comment on this bug").fill("Trace attached.");
    await page.getByRole("button", { name: "Send comment", exact: true }).click();
    await page.getByRole("list", { name: "Comments" }).getByText("Trace attached.").waitFor({ timeout: 10_000 });
    const thread = (await (await fetch(`${hub.url}/api/conversations/${web}/threads/${filed!.seq}/messages`, { headers: hub.as("carol") })).json()) as { messages: Message[] };
    expect(thread.messages.find((m) => m.text === "Trace attached.")?.files.map((f) => f.name)).toEqual(["trace.txt"]);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

/** Bugs, from where it shows while the Workspace is closed (the list's row) or open (its toolbar). */
async function openBugs(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Bugs", exact: true }).locator("visible=true").first().click({ timeout: 10_000 });
}

browserTest("the Workspace's toolbar opens Inbox, Bookmarks, Search and Bugs, each lit while it shows; the top bar has neither ✉ nor ☆", async () => {
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${web}`, width: 1400 });
  try {
    await page.getByRole("button", { name: /^Your inbox/ }).locator("visible=true").first().click({ timeout: 10_000 });
    const toolbar = page.getByRole("toolbar", { name: "Workspace rail" });
    await toolbar.waitFor({ timeout: 10_000 });
    const topBar = page.locator("header");
    expect(await topBar.getByRole("button", { name: /^Your inbox|^Your bookmarks/ }).count()).toBe(0);
    for (const [name, sign] of [
      ["Your bookmarks", "bookmark"],
      ["Search", "Search"],
      ["Bugs", "+ New bug"],
    ] as const) {
      const button = toolbar.getByRole("button", { name, exact: true });
      await button.click();
      expect(await button.getAttribute("aria-pressed")).toBe("true");
      await page.locator("#pane-body").getByText(sign, { exact: false }).locator("visible=true").first().waitFor({ timeout: 10_000 });
    }
    // Bugs went from the conversation's Workspace menu to the toolbar.
    await page.getByRole("button", { name: /^Workspace/ }).click();
    expect(await page.getByRole("menuitemcheckbox", { name: "Bugs" }).count()).toBe(0);
    await page.keyboard.press("Escape");
    // Pressed again, a lit button gives the Workspace back to what it showed before.
    await toolbar.getByRole("button", { name: "Bugs", exact: true }).click();
    expect(await toolbar.getByRole("button", { name: "Search", exact: true }).getAttribute("aria-pressed")).toBe("true");
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("the bug form: @ list of members, priorities that say what they mean, mics, a title typed or written from the description, and + New bug from the bug filed", async () => {
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${web}`, width: 1400 });
  try {
    await openBugs(page);
    await page.getByText("+ New bug").click({ timeout: 10_000 });
    // In a window over the room, as the room's settings (Ümit #32186).
    await page.getByRole("dialog", { name: "Bugs" }).getByRole("heading", { name: "New bug" }).waitFor({ timeout: 10_000 });
    const form = page.locator(".bug-form");
    // Members to pick by @name (Ümit #32186), and priorities with their meaning (Ümit #32189).
    const assignee = page.getByLabel("Assignee", { exact: true });
    // Typed (completed from the members) or picked from its drop-down (Can #34365, Ümit #35332).
    await assignee.click();
    expect(await page.locator("[role=listbox]:visible [role=option]").allTextContents()).toEqual(["nobody", "alpha", "carol"]);
    await assignee.fill("carol");
    await assignee.press("Tab");
    expect(await page.getByLabel("Priority", { exact: true }).locator("option").allTextContents()).toEqual(["P0 · Urgent", "P1 · High", "P2 · Normal", "P3 · Low"]);
    // Assignee and Collaborators on one line, Verifier and Sign-offs on the next (Can #38410), then Priority; nothing
    // folded under "More", and no instructions for one bug (Can #33331).
    const top = async (label: string) => (await page.getByLabel(label, { exact: true }).boundingBox())!.y;
    const tops = await Promise.all(["Assignee", "Collaborators", "Verifier", "Sign-offs", "Priority"].map(top));
    expect([tops[1], tops[3]]).toEqual([tops[0], tops[2]]);
    expect(tops[0]! < tops[2]! && tops[2]! < tops[4]!).toBe(true);
    expect(await form.locator("details").count()).toBe(0);
    expect(await form.getByLabel("Instructions for agents", { exact: true }).count()).toBe(0);
    // A mic in the title and in the description (Ümit #32186).
    expect(await form.locator(".dictate-wrap:has(.bug-title-input) .dictate-btn").count()).toBe(1);
    expect(await form.locator(".dictate-wrap:has(textarea[aria-label='Description']) .dictate-btn").count()).toBe(1);

    // The title is open to type in; ↻ without a description says what it needs, under the title.
    const title = page.getByLabel("Title", { exact: true });
    const generate = page.getByRole("button", { name: "Write a title from the description" });
    expect(await title.isEditable()).toBe(true);
    await generate.click();
    await form.getByText("Write the description first, then ↻.").waitFor({ timeout: 10_000 });

    await page.getByLabel("Description", { exact: true }).fill("Search ignores accents\n\nTyping 'Umit' finds nobody named Ümit.");
    await generate.click();
    await page.waitForFunction(() => (document.querySelector(".bug-title-input") as HTMLTextAreaElement | null)?.value === "Search ignores accents", undefined, { timeout: 10_000 });
    expect(titleAsked.at(-1)).toMatchObject({ kind: "title", conversation: { id: web }, text: "Search ignores accents\n\nTyping 'Umit' finds nobody named Ümit." });
    // The person may still change it.
    await title.fill("Search ignores accents in names");
    await page.getByRole("button", { name: "Create" }).click();
    await page.getByRole("heading", { name: "Search ignores accents in names" }).waitFor({ timeout: 10_000 });
    const [filed] = await bugs(`conversation=${web}&q=accents`);
    expect(filed?.task?.assignees.map((a) => a.id)).toEqual(["carol"]);

    // Straight on to the next bug from this one's page (Ümit #32191). The model has nothing this time: the reason under
    // the title, and nothing filed until one is typed.
    await page.getByRole("dialog", { name: "Bugs" }).getByRole("button", { name: "+ New bug" }).click();
    await page.getByLabel("Description", { exact: true }).fill("UNTITLED: the logo blinks on reload");
    await page.getByRole("button", { name: "Create" }).click();
    await form.getByText(/^No title came: .*Type one\.$/).waitFor({ timeout: 10_000 });
    expect(await page.evaluate(() => document.activeElement?.getAttribute("aria-label"))).toBe("Title");
    expect((await bugs(`conversation=${web}&q=logo`)).length).toBe(0);
    await title.fill("Logo blinks on reload");
    await page.getByRole("button", { name: "Create" }).click();
    await page.getByRole("heading", { name: "Logo blinks on reload" }).waitFor({ timeout: 10_000 });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

test("a model's long title comes back on one line, cut at a word, without its quotes", async () => {
  const res = await fetch(`${hub.url}/api/titles`, {
    method: "POST",
    headers: { ...hub.as("carol"), "Content-Type": "application/json" },
    body: JSON.stringify({ from: "carol", conversationId: web, for: "bug", text: "LONG: accents" }),
  });
  expect(res.status).toBe(200);
  const { title } = (await res.json()) as { title: string };
  expect(title).toBe("The search box drops every accented letter from names before it looks them up…");
  expect(title.length).toBeLessThanOrEqual(80);
});

browserTest("a bug message's ⋯ opens its page in a dialog, working as in the Workspace, beside another bug open there", async () => {
  const filed = async (text: string) =>
    (await post<PostMessageResponse>(hub, "/api/messages", "carol", { from: "carol", conversationId: web, text, task: { type: "bug" } })).message.seq;
  const tabBug = await filed("Dialog test: menu overlaps the logo");
  const dialogBug = await filed("Dialog test: tooltips flicker");
  const plain = (await post<PostMessageResponse>(hub, "/api/messages", "carol", { from: "carol", conversationId: web, text: "Not a bug, just a note" })).message.seq;
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${web}`, width: 1400 });
  try {
    // The Workspace shows one bug...
    await openBugs(page);
    await page.locator(".bug-title", { hasText: "Dialog test: menu overlaps the logo" }).click({ timeout: 10_000 });
    const tab = page.locator("#pane-body");
    await tab.getByRole("heading", { name: "Dialog test: menu overlaps the logo" }).waitFor({ timeout: 10_000 });
    // ...and a plain message's ⋯ offers a new bug, not a page.
    await page.locator(`.msg[data-seq="${plain}"]`).hover();
    await page.getByRole("button", { name: `More buttons for message #${plain}` }).click();
    await page.locator(`.msg[data-seq="${plain}"]`).getByRole("button", { name: "File a bug about this message" }).waitFor({ timeout: 10_000 });
    await page.getByRole("button", { name: `More buttons for message #${plain}` }).click();
    // The other bug's ⋯ → Bug opens its page over the conversation (Can #32103).
    await page.locator(`.msg[data-seq="${dialogBug}"]`).hover();
    await page.getByRole("button", { name: `More buttons for message #${dialogBug}` }).click();
    await page.locator(`.msg[data-seq="${dialogBug}"]`).getByRole("button", { name: `Open bug #${dialogBug}'s page` }).click();
    const dialog = page.getByRole("dialog", { name: "Bugs" });
    await dialog.getByRole("heading", { name: "Dialog test: tooltips flicker" }).waitFor({ timeout: 10_000 });
    // It works there: a comment, then Fixed, each shown as the Hub has it.
    await dialog.getByLabel("Comment on this bug").fill("Seen in Firefox as well.");
    await dialog.getByRole("button", { name: "Send comment" }).click();
    await dialog.getByRole("list", { name: "Comments" }).getByText("Seen in Firefox as well.").waitFor({ timeout: 10_000 });
    await dialog.getByRole("button", { name: "Fixed", exact: true }).click();
    await dialog.locator(".bug-status.bug-fixed").waitFor({ timeout: 10_000 });
    expect((await bugs(`conversation=${web}&status=fixed&q=tooltips`)).map((m) => m.seq)).toEqual([dialogBug]);
    // The Workspace still shows its own bug, open.
    expect(await tab.getByRole("heading", { name: "Dialog test: menu overlaps the logo" }).isVisible()).toBe(true);
    expect(await tab.locator(".bug-status.bug-open").count()).toBe(1);
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "detached", timeout: 10_000 });
    expect(tabBug).toBeGreaterThan(0);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("a bug filed from a message's ⋯ starts with its number and the words selected in it, and is filed from the dialog", async () => {
  const note = (await post<PostMessageResponse>(hub, "/api/messages", "carol", { from: "carol", conversationId: web, text: "Saving a draft twice loses the second copy." })).message.seq;
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${web}`, width: 1400 });
  try {
    const message = page.locator(`.msg[data-seq="${note}"]`);
    await message.getByText("Saving a draft twice").waitFor({ timeout: 10_000 });
    // "loses the second copy" selected in it, as a person drags over words.
    await message.evaluate((li) => {
      const text = li.querySelector(".msg-text");
      const walker = document.createTreeWalker(text!, NodeFilter.SHOW_TEXT);
      const node = walker.nextNode()!;
      const at = node.textContent!.indexOf("loses the second copy");
      const range = document.createRange();
      range.setStart(node, at);
      range.setEnd(node, at + "loses the second copy".length);
      getSelection()!.removeAllRanges();
      getSelection()!.addRange(range);
    });
    await message.hover();
    await page.getByRole("button", { name: `More buttons for message #${note}` }).click();
    await message.getByRole("button", { name: "File a bug about this message" }).click();
    const dialog = page.getByRole("dialog", { name: "Bugs" });
    const description = dialog.getByLabel("Description", { exact: true });
    await description.waitFor({ timeout: 10_000 });
    expect(await description.inputValue()).toBe(`#${note}\n\n> loses the second copy\n\n`);
    // Filed in the room on the left, from the dialog, which then shows it.
    await description.pressSequentially("Seen on the phone.");
    await dialog.getByRole("button", { name: "Create" }).click();
    // Its title from the model, past the context lines; the Hub drops the final period.
    await dialog.getByRole("heading", { name: "Seen on the phone", exact: true }).waitFor({ timeout: 10_000 });
    // It says it was filed (Can #32715: the window turned to the bug's page as if the form had opened again), then
    // the line goes.
    await dialog.getByText("✓ Created", { exact: false }).waitFor({ timeout: 2_000 });
    await dialog.getByText("✓ Created", { exact: false }).waitFor({ state: "detached", timeout: 10_000 });
    const [filed] = (await bugs(`conversation=${web}&q=phone`)).filter((m) => m.text.startsWith(`#${note}`));
    expect(filed?.text).toBe(`#${note}\n\n> loses the second copy\n\nSeen on the phone.`);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

test("a model's title comes back without the list mark, bold or \"Title:\" small models put around it", async () => {
  const res = await fetch(`${hub.url}/api/titles`, {
    method: "POST",
    headers: { ...hub.as("carol"), "Content-Type": "application/json" },
    body: JSON.stringify({ from: "carol", conversationId: web, for: "bug", text: "MARKED: no x on the banner" }),
  });
  expect(((await res.json()) as { title: string }).title).toBe("Banner has no close button");
});

browserTest("the bug list reads like Threads…: one search that follows the typing, and rows of title over a grey line", async () => {
  const filed = async (text: string) =>
    (await post<PostMessageResponse>(hub, "/api/messages", "carol", { from: "carol", conversationId: web, text, task: { type: "bug", priority: "P0" } })).message.seq;
  await filed("List test: the close button is missing on banners");
  const closed = await filed("List test: the banner flickers when it appears");
  // Open and not about banners: one row is left only once the list has followed the typing.
  await filed("Export to CSV is slow");
  await post(hub, `/api/tasks/${closed}/fixed`, "carol", { from: "carol" });
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${web}`, width: 1400 });
  try {
    await openBugs(page);
    // Typed, not submitted: the list follows (Ümit #32254: find an earlier bug without knowing its title).
    const search = page.getByLabel("Search the bugs: their titles and descriptions");
    await search.evaluate((box) => ((box as HTMLElement).dataset.kept = "1"));
    await search.pressSequentially("banners");
    const rows = page.locator(".bug-list .bug-title");
    await page.waitForFunction(() => document.querySelectorAll(".bug-list .bug-title").length === 1, undefined, { timeout: 10_000 });
    // The box typed in is the same one, still focused: drawing it anew closed an iPhone's keyboard (Ümit #32434).
    expect(await page.evaluate(() => (document.activeElement as HTMLElement | null)?.dataset.kept)).toBe("1");
    expect(await rows.allTextContents()).toEqual(["List test: the close button is missing on banners"]);
    // The grey line says what the priority means.
    expect(await page.locator(".bug-list .threads-meta").first().textContent()).toContain("P0 Urgent · Open");
    // Whom it is assigned to, in a chip, then who filed it (Ümit #36360, #36400). Nobody has this one: "unassigned", in
    // grey, untinted.
    const first = page.locator(".bug-list .threads-meta").first();
    expect(await first.textContent()).toContain(" · unassigned · by @carol · ");
    expect(await first.locator(".bug-row-assignee").evaluate((el) => getComputedStyle(el).backgroundColor)).toBe("rgba(0, 0, 0, 0)");
    // One given to alpha: "@alpha" in a tinted chip that says what it is.
    await post(hub, "/api/messages", "carol", { from: "carol", conversationId: web, text: "Chip check: the footer link is dead", task: { type: "bug", priority: "P0", assignees: [alpha.id] } });
    await search.fill("footer link is dead");
    const given = page.locator(".bug-list .bug-row", { hasText: "the footer link is dead" }).locator(".threads-meta");
    await given.waitFor({ timeout: 10_000 });
    expect(await given.textContent()).toContain(" · @alpha · by @carol · ");
    const chip = given.locator(".bug-row-assignee");
    expect([await chip.textContent(), await chip.getAttribute("title")]).toEqual(["@alpha", "Assigned to @alpha"]);
    expect(await chip.evaluate((el) => getComputedStyle(el).backgroundColor)).not.toBe("rgba(0, 0, 0, 0)");
    // Closed ones too, with any status.
    await page.getByLabel("Search the bugs: their titles and descriptions").fill("List test");
    await page.getByLabel("Filter by status").selectOption("all");
    await page.waitForFunction(() => document.querySelectorAll(".bug-list .bug-title").length === 2, undefined, { timeout: 10_000 });
    expect((await rows.allTextContents()).sort()).toEqual(["List test: the banner flickers when it appears", "List test: the close button is missing on banners"]);
    await page.getByLabel("Filter by status").selectOption("open");
    await page.getByLabel("Search the bugs: their titles and descriptions").fill("");
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("a bug filed with a title and no description: its page says so rather than repeating the title", async () => {
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${web}`, width: 1400 });
  try {
    await openBugs(page);
    await page.getByText("+ New bug").click({ timeout: 10_000 });
    const dialog = page.getByRole("dialog", { name: "Bugs" });
    // Neither: nothing filed, and the form says what it needs.
    await dialog.getByRole("button", { name: "Create" }).click();
    await dialog.getByText("Give the bug a title, or describe it and ↻.").waitFor({ timeout: 10_000 });
    // The title alone is enough (Can #32317).
    await dialog.getByLabel("Title", { exact: true }).fill("Tab row hides the room name @all");
    await dialog.getByLabel("Assignee", { exact: true }).fill("");
    await dialog.getByLabel("Title", { exact: true }).click();
    await dialog.getByRole("button", { name: "Create" }).click();
    await dialog.getByRole("heading", { name: "Tab row hides the room name @all" }).waitFor({ timeout: 10_000 });
    await dialog.locator(".bug-text").getByText("No description.").waitFor({ timeout: 10_000 });
    // A plain line, not a framed box that reads as an empty text field (Ümit #32645).
    expect(await dialog.locator(".bug-text", { hasText: "No description." }).evaluate((box) => getComputedStyle(box).borderTopStyle)).toBe("none");
    expect(await dialog.getByRole("button", { name: "Add a description" }).count()).toBe(1);
    const [filed] = await bugs(`conversation=${web}&q=Tab row hides`);
    expect(filed?.text).toBe("Tab row hides the room name @all");
    expect(filed?.threadTitle).toBe("Tab row hides the room name @all");
    // Whom a title names is not asked anything (Codex #46866).
    expect(filed?.wake).toEqual([]);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("what is being typed on a bug's page or in the New bug form survives the pane being drawn again", async () => {
  const filed = async (text: string) =>
    (await post<PostMessageResponse>(hub, "/api/messages", "carol", { from: "carol", conversationId: web, text, task: { type: "bug" } })).message.seq;
  const seq = await filed("Keep test: the page redraws under the typing");
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${web}`, width: 1400 });
  try {
    await openBugs(page);
    await page.locator(".bug-title", { hasText: "Keep test: the page redraws" }).click();
    const comment = page.getByLabel("Comment on this bug");
    await comment.click();
    await comment.pressSequentially("Half a sentence");
    await comment.evaluate((box) => ((box as HTMLElement).dataset.kept = "1"));
    // Someone answers in the bug's thread (Ümit #32444, #32446: it erased what she was typing): the page shows it…
    await post(hub, "/api/messages", "carol", { from: "carol", replyToSeq: seq, text: "Seen it too." });
    await page.locator(".bug-comments .msg-text", { hasText: "Seen it too." }).waitFor({ timeout: 10_000 });
    // …and the box typed in is the same one, with its text and the focus: an iPhone's keyboard stays open.
    expect(await comment.inputValue()).toBe("Half a sentence");
    expect(await page.evaluate(() => (document.activeElement as HTMLElement | null)?.dataset.kept)).toBe("1");
    // Sent, the box is empty again.
    await page.getByRole("button", { name: "Send comment", exact: true }).click();
    await page.locator(".bug-comments .msg-text", { hasText: "Half a sentence" }).waitFor({ timeout: 10_000 });
    expect(await comment.inputValue()).toBe("");
    // The New bug form over the list: a bug filed meanwhile redraws the list under it, never the form.
    await page.getByRole("button", { name: "← Bugs" }).click();
    await page.locator(".bugs .group-head .bug-new").click();
    const description = page.getByRole("dialog", { name: "Bugs" }).getByLabel("Description", { exact: true });
    await description.fill("Typed before another bug came");
    await filed("Keep test: filed meanwhile");
    await page.locator("#pane-body .bug-title", { hasText: "Keep test: filed meanwhile" }).waitFor({ timeout: 10_000 });
    expect(await description.inputValue()).toBe("Typed before another bug came");
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("a project archived for being idle is offered only while open on the left, and then takes a bug", async () => {
  // Ümit #32684: all her projects had gone idle, so none could take a bug. The Hub archives a quiet project as idle
  // (archived = 2), and a person's message brings it back. Ümit #33348: the list holds the active places only.
  const made = await post<PostMessageResponse>(hub, "/api/messages", "carol", { from: "carol", to: "@@quietproject", text: "start" });
  const quiet = made.conversation.id;
  const { Database } = await import("bun:sqlite");
  const db = new Database(path.join(dataDir, "message-bus.sqlite"));
  db.query("UPDATE conversations SET archived = 2 WHERE id = ?1").run(quiet);
  db.close();

  const elsewhere = await openSite(hub, { hash: `#/c/${web}`, width: 1400 });
  try {
    await openBugs(elsewhere.page);
    await elsewhere.page.getByRole("button", { name: "+ New bug" }).click();
    const offered = await placePicker(elsewhere.page.getByRole("dialog", { name: "Bugs" })).offered();
    expect(offered).toContain(web);
    expect(offered).not.toContain(quiet);
  } finally {
    await elsewhere.context.close();
  }
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${quiet}`, width: 1400 });
  try {
    await openBugs(page);
    await page.getByRole("button", { name: "+ New bug" }).click();
    expect(await placePicker(page.getByRole("dialog", { name: "Bugs" })).value()).toBe(quiet);
    await page.getByRole("dialog", { name: "Bugs" }).getByLabel("Description", { exact: true }).fill("Filed in a quiet project, no room");
    await page.getByRole("dialog", { name: "Bugs" }).getByRole("button", { name: "Create" }).click();
    await page.getByRole("heading", { name: "Filed in a quiet project, no room" }).waitFor({ timeout: 10_000 });
    expect((await bugs(`conversation=${quiet}`)).map((m) => m.conversationId)).toEqual([quiet]);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("Enter sends a comment on a bug's page once, as in the message box; Shift+Enter, an input method's Enter and a phone's Return make no comment", async () => {
  const seq = (await post<PostMessageResponse>(hub, "/api/messages", "carol", { from: "carol", conversationId: web, text: "Enter test: comments go with Enter", task: { type: "bug" } })).message.seq;
  /** The bug's comments, as the Hub has them. */
  const comments = async (): Promise<string[]> =>
    ((await (await fetch(`${hub.url}/api/conversations/${web}/threads/${seq}/messages`, { headers: hub.as("carol") })).json()) as { messages: Message[] }).messages
      .filter((m) => m.seq !== seq && !m.deletedAt)
      .map((m) => m.text);
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${web}`, width: 1400 });
  try {
    // The Hub holds the comment until let go: a second Enter while it is on its way must not post it again.
    const posted: string[] = [];
    const { promise: held, resolve: letGo } = Promise.withResolvers<void>();
    await context.route(`${hub.url}/api/messages`, async (route) => {
      if (route.request().method() === "POST") {
        posted.push((route.request().postDataJSON() as { text: string }).text);
        await held;
      }
      await route.continue();
    });
    await openBugs(page);
    await page.locator(".bug-title", { hasText: "Enter test: comments go with Enter" }).click();
    const box = page.getByLabel("Comment on this bug");
    const send = page.getByRole("button", { name: "Send comment", exact: true });
    await box.click();
    // Can #34910: he answered bug #34378 here, and Enter only made a new line.
    await box.pressSequentially("Seen it");
    await page.keyboard.press("Shift+Enter");
    await box.pressSequentially("on Firefox too");
    expect(await box.inputValue()).toBe("Seen it\non Firefox too");
    // An input method's Enter chooses its word (codex-ui #11646): while composing, and Safari's after it (keyCode 229).
    // Sending would have disabled Send comment until the held comment is let go.
    for (const init of [{ isComposing: true }, { keyCode: 229 }]) {
      await box.evaluate((el, more) => el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true, cancelable: true, ...more })), init);
      expect(await send.isDisabled()).toBe(false);
    }
    await page.keyboard.press("Enter");
    expect(await send.isDisabled()).toBe(true);
    await page.keyboard.press("Enter");
    letGo();
    await page.locator(".bug-comments .msg-text", { hasText: "on Firefox too" }).waitFor({ timeout: 10_000 });
    expect(posted).toEqual(["Seen it\non Firefox too"]);
    expect(await comments()).toEqual(["Seen it\non Firefox too"]);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }

  // On a phone, Return on the keyboard makes a new line and Send comment sends, as in the message box (Ümit #13045).
  const phone = await openSite(hub, { phone: true });
  try {
    await openBugs(phone.page);
    await phone.page.locator(".bug-title", { hasText: "Enter test: comments go with Enter" }).click();
    const box = phone.page.getByLabel("Comment on this bug");
    await box.tap();
    await box.pressSequentially("Half written");
    // Sent, Return's new line would not be in the box.
    await phone.page.keyboard.press("Enter");
    expect(await box.inputValue()).toBe("Half written\n");
    expect(await comments()).toEqual(["Seen it\non Firefox too"]);
    expect(phone.errors).toEqual([]);
  } finally {
    await phone.context.close();
  }
}, 60_000);
