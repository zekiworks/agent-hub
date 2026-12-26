// A conversation's own pages (Can #31568): an HTML, Markdown or text file published in a conversation is an item of
// its own in that conversation's Workspace menu, under its published name, and opens its latest version; other
// published files (a picture) are not.
import { afterAll, beforeAll, expect } from "bun:test";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { connectAgent, post, startHub, type TestHub } from "../support/hub";

let hub: TestHub;
let dm = "";

async function upload(name: string, type: string, body: string | Uint8Array<ArrayBuffer>): Promise<string> {
  const res = await fetch(`${hub.url}/api/files?from=carol&name=${encodeURIComponent(name)}`, {
    method: "POST",
    headers: { ...hub.as("carol"), "Content-Type": type },
    body,
  });
  if (!res.ok) throw new Error(`upload ${name}: HTTP ${res.status}`);
  return ((await res.json()) as { file: { id: string } }).file.id;
}

/** Shares `name` in the DM and publishes it as `published`. */
async function sharePublished(name: string, type: string, body: string | Uint8Array<ArrayBuffer>, published: string): Promise<void> {
  const fileId = await upload(name, type, body);
  await post(hub, "/api/messages", "carol", { from: "carol", conversationId: dm, text: `here is ${name}`, fileIds: [fileId] });
  await post(hub, `/api/conversations/${dm}/published`, "carol", { from: "carol", fileId, name: published });
}

beforeAll(async () => {
  hub = startHub({ humans: ["carol", "dave"] });
  const sent = await post<{ conversation: { id: string } }>(hub, "/api/messages", "carol", { from: "carol", to: "@dave", text: "results coming" });
  dm = sent.conversation.id;
  await sharePublished("results.html", "text/html", "<!doctype html><h1>Results page one</h1>", "Results");
  await sharePublished("results.html", "text/html", "<!doctype html><h1>Results page two</h1>", "Results");
  await sharePublished("notes.md", "text/markdown", "# Notes heading\n\nSome *notes*.", "Notes");
  await sharePublished("pixel.png", "image/png", new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), "Pixel");
});

afterAll(async () => {
  await closeBrowser();
  await hub.stop();
});

browserTest("published pages and notes have their own Workspace menu items, opening the latest version", async () => {
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${dm}`, width: 1400, height: 900 });
  try {
    const openMenu = async () => {
      await page.getByRole("button", { name: /^Workspace/ }).click({ timeout: 10_000 });
      return page.getByRole("menu");
    };

    let menu = await openMenu();
    await menu.getByRole("menuitemcheckbox", { name: "Results" }).waitFor({ timeout: 10_000 });
    expect(await menu.getByRole("menuitemcheckbox", { name: "Notes" }).count()).toBe(1);
    // A picture is published too, but it is not a page.
    expect(await menu.getByRole("menuitemcheckbox", { name: "Pixel" }).count()).toBe(0);

    // The page opens at its latest version.
    await menu.getByRole("menuitemcheckbox", { name: "Results" }).click();
    const frame = page.frameLocator("iframe[title='The attached page']");
    await frame.getByRole("heading", { name: "Results page two" }).waitFor({ timeout: 10_000 });

    // The notes open rendered: the heading as text, not its "#" source.
    menu = await openMenu();
    await menu.getByRole("menuitemcheckbox", { name: "Notes" }).click();
    await page.getByText("Notes heading", { exact: true }).waitFor({ timeout: 10_000 });
    expect(await page.getByText("# Notes heading").count()).toBe(0);

    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 30_000);

browserTest("↻ on an opened published page shows the version published since, and on notes says when they are the latest", async () => {
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${dm}`, width: 1400, height: 900 });
  try {
    await page.getByRole("button", { name: /^Workspace/ }).click({ timeout: 10_000 });
    await page.getByRole("menu").getByRole("menuitemcheckbox", { name: "Notes" }).click();
    await page.getByText("Notes heading", { exact: true }).waitFor({ timeout: 10_000 });
    const refresh = page.getByRole("button", { name: "Refresh: show the latest version" });
    await refresh.click();
    await page.getByRole("status").getByText("Latest version").waitFor({ timeout: 10_000 });

    // Someone publishes a new version of the notes while they are open; ↻ brings it.
    await sharePublished("notes.md", "text/markdown", "# Notes, second edition\n\nMore notes.", "Notes");
    await refresh.click();
    await page.getByText("Notes, second edition", { exact: true }).waitFor({ timeout: 10_000 });
    expect(await page.getByText("Notes heading", { exact: true }).count()).toBe(0);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 30_000);

browserTest("↻ on a page starts it afresh, so its scripts run again", async () => {
  const counter = "<!doctype html><p id=n></p><script>document.getElementById('n').textContent = 'run ' + Math.random();</script>";
  await sharePublished("counter.html", "text/html", counter, "Counter");
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${dm}`, width: 1400, height: 900 });
  try {
    await page.getByRole("button", { name: /^Workspace/ }).click({ timeout: 10_000 });
    await page.getByRole("menu").getByRole("menuitemcheckbox", { name: "Counter" }).click();
    const run = page.frameLocator("iframe[title='The attached page']").locator("#n");
    await run.getByText(/^run /).waitFor({ timeout: 10_000 });
    const first = await run.textContent();
    await page.getByRole("button", { name: "Refresh: show the latest version" }).click();
    await page.getByRole("status").getByText("Latest version").waitFor({ timeout: 10_000 });
    // The page ran again: a different number, from a fresh run of its script.
    await page.frameLocator("iframe[title='The attached page']").locator(`#n:not(:text-is("${first}"))`).waitFor({ timeout: 10_000 });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 30_000);

browserTest("the File tab is named after the file it shows, not the conversation on the left", async () => {
  // Can #32915: a file from another room read "File · @message-bus", the DM open on the left.
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${dm}`, width: 1400, height: 900 });
  try {
    await page.getByRole("button", { name: /^Workspace/ }).click({ timeout: 10_000 });
    await page.getByRole("menu").getByRole("menuitemcheckbox", { name: "Notes" }).click();
    const tab = page.locator(".pane-tabs .tab-open", { hasText: /^File/ });
    await tab.waitFor({ timeout: 10_000 });
    expect(await tab.innerText()).toBe("File · notes.md");
    // Pinned, it comes along: with another conversation on the left it still says which file.
    await page.locator(".pane-tabs .tab.active .tab-pin").click();
    await page.goto(`${hub.url}/#/c/all`);
    await page.locator(".pane-tabs .tab-open", { hasText: /^File/ }).waitFor({ timeout: 10_000 });
    expect(await page.locator(".pane-tabs .tab-open", { hasText: /^File/ }).innerText()).toBe("File · notes.md");
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 30_000);

browserTest("a phone has the conversation's pages in ⋯ itself, all in reach on a short screen (Ümit #42772)", async () => {
  await sharePublished("scores.html", "text/html", "<h1>Scores on the phone</h1>", "Phone scores");
  for (let n = 1; n <= 9; n++) await sharePublished(`note-${n}.md`, "text/markdown", `# Note ${n}`, `Note ${n}`);
  const { page, context, errors } = await openSite(hub, { human: "carol", phone: true, width: 390, height: 640, hash: `#/c/${dm}` });
  try {
    // The list of pages comes after the menu is open.
    await page.route("**/api/conversations/*/published", async (route) => {
      await Bun.sleep(1500);
      await route.continue();
    });
    await page.reload();
    await page.locator("#conv-more-btn").tap({ timeout: 10_000 });
    const pages = page.getByRole("menuitem", { name: /^(Phone scores|Note \d)$/ });
    await pages.first().waitFor({ timeout: 10_000 });
    expect(await pages.count()).toBe(10);
    const labels = await page.locator(".name-menu .entry-menu-item").allTextContents();
    expect(labels.indexOf("Phone scores")).toBeGreaterThan(labels.indexOf("Workspace"));
    if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/pages-menu.png` });
    // The last item of the menu can be scrolled to.
    const last = page.locator(".name-menu .entry-menu-item").last();
    await last.scrollIntoViewIfNeeded();
    expect(await last.evaluate((el) => el.getBoundingClientRect().bottom <= innerHeight)).toBe(true);
    await page.getByRole("menuitem", { name: "Phone scores" }).tap();
    await page.frameLocator("iframe[title='The attached page']").getByRole("heading", { name: "Scores on the phone" }).waitFor({ timeout: 10_000 });
    // The page has the whole width, no two of its buttons look alike, and its ✕ says that it closes the file (Ümit #42913).
    expect((await page.locator("iframe[title='The attached page']").boundingBox())!.width).toBeGreaterThan(330);
    expect(await page.locator("#ws-rail").isVisible()).toBe(false);
    const looks = await page.locator(".doc-tools .msg-action-btn").evaluateAll((all) => all.filter((b) => (b as HTMLElement).offsetParent !== null).map((b) => b.innerHTML));
    expect(new Set(looks).size).toBe(looks.length);
    if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/page-phone.png` });
    await page.getByRole("button", { name: "Close the file" }).getByText("Close file").tap();
    await page.locator("#ws-rail").waitFor({ timeout: 5_000 });
    await page.getByRole("button", { name: "Hide the Workspace" }).tap();

    // The Workspace's own menu stands under ⋯, not in the corner behind an iPhone's clock.
    await page.locator("#conv-more-btn").tap();
    await page.getByRole("menuitem", { name: "Workspace", exact: true }).tap();
    const menu = page.locator(".ws-menu");
    await menu.getByText("Phone scores").waitFor({ timeout: 5_000 });
    const [box, more] = [(await menu.boundingBox())!, (await page.locator("#conv-more-btn").boundingBox())!];
    expect(box.y).toBeGreaterThanOrEqual(more.y + more.height);
    expect(box.y + box.height).toBeLessThanOrEqual(640);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 40_000);

browserTest("a room's many agents are one Live line that unfolds, its pages have a heading, and the open page the ✓ instead of a \"File\" (Ümit #43453)", async () => {
  const agents = await Promise.all(["ada", "ben", "cleo", "dan", "a-very-long-agent-name"].map((name) => connectAgent(hub, name)));
  const room = (await post<{ conversation: { id: string } }>(hub, "/api/messages", "carol", { from: "carol", to: "#bench", text: "the bench" })).conversation.id;
  await post(hub, `/api/conversations/${room}/members`, "carol", { from: "carol", ids: agents.map((a) => a.id) });
  const fileId = await upload("scores.html", "text/html", "<h1>Bench scores</h1>");
  await post(hub, "/api/messages", "carol", { from: "carol", conversationId: room, text: "scores", fileIds: [fileId] });
  await post(hub, `/api/conversations/${room}/published`, "carol", { from: "carol", fileId, name: "Bench results" });
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${room}`, width: 1400, height: 900 });
  try {
    const menu = page.locator(".ws-menu");
    const seen = async () => (await menu.locator(":scope > *").evaluateAll((all) => all.filter((e) => (e as HTMLElement).offsetParent !== null || getComputedStyle(e).display !== "none").map((e) => e.textContent!)));
    await page.getByRole("button", { name: /^Workspace/ }).click({ timeout: 10_000 });
    await menu.getByText("Bench results").waitFor({ timeout: 10_000 });
    let now = await seen();
    expect(now.slice(-3)).toEqual(["Live · 5 agents ▸", "Pages published here", "Bench results"]);
    expect(now).not.toContain("@ada");
    if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/wsmenu-1.png` });

    await menu.getByRole("menuitem", { name: /^Live/ }).click();
    now = await seen();
    expect(now.slice(now.indexOf("Live · 5 agents ▾") + 1, -2).sort()).toEqual(agents.map((a) => `@${a.id}`).sort());
    // The longest name in one line, in sight.
    const long = menu.getByRole("menuitemcheckbox", { name: /long-agent-name/ });
    const [box, line, short] = [(await menu.boundingBox())!, (await long.boundingBox())!, (await menu.getByRole("menuitemcheckbox", { name: "@ada" }).boundingBox())!];
    expect([box.x + box.width <= 1400, line.height]).toEqual([true, short.height]);
    if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/wsmenu-2.png` });
    // Drawn again, as when another page is published, it stays as the reader has it; opened afresh it is folded.
    await post(hub, `/api/conversations/${room}/published`, "carol", { from: "carol", fileId, name: "Bench results, again" });
    await menu.getByText("Bench results, again").waitFor({ timeout: 5_000 });
    expect(await seen()).toContain("@ada");
    await page.keyboard.press("Escape");
    await page.locator("#conv-title, .conv-bar").first().click({ position: { x: 5, y: 5 } });
    await menu.waitFor({ state: "detached", timeout: 5_000 });
    await page.getByRole("button", { name: /^Workspace/ }).click();
    await menu.waitFor({ timeout: 5_000 });
    expect(await seen()).not.toContain("@ada");

    await menu.getByRole("menuitemcheckbox", { name: "Bench results", exact: true }).click();
    await page.frameLocator("iframe[title='The attached page']").getByRole("heading", { name: "Bench scores" }).waitFor({ timeout: 10_000 });
    await page.getByRole("button", { name: /^Workspace/ }).click();
    now = await seen();
    expect(now).toContain("Bench results✓");
    expect(now.filter((label) => /^File( |$|·)/.test(label))).toEqual([]);
    if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/wsmenu-3.png` });
    // Chosen again, it closes.
    await menu.getByRole("menuitemcheckbox", { name: /^Bench results\s*✓/ }).click();
    await page.locator("iframe[title='The attached page']").waitFor({ state: "hidden", timeout: 5_000 });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
    for (const agent of agents) agent.connection.close();
  }
}, 40_000);
