// A published page that asks for it keeps itself up to date while it is open (Can #44376: "I really want this to be
// automated"): replaced in place or published anew, it changes under its reader, who keeps the tab, the filter and the
// place they were at in it, and the focus wherever it was.
import { afterAll, beforeAll, expect } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FrameLocator, Page, WebSocketRoute } from "playwright-core";
import { startTaskExtension, type TaskExtension } from "../helpers";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { post, startHub, type TestHub } from "../support/hub";

let hub: TestHub;
let taskExt: TaskExtension;
beforeAll(async () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), "page-follows-"));
  taskExt = await startTaskExtension(dataDir);
  hub = startHub({ humans: ["carol", "dave"], dataDir, taskExtension: taskExt.url, published: { replaceEveryMs: 0 } });
});
afterAll(async () => {
  await closeBrowser();
  await hub.stop();
  await taskExt.stop();
});

const FOLLOW = '<meta name="agent-hub-follow" content="latest">';
/** What a page answers when asked where its reader is; `state` is what it keeps. */
const ANSWERS = 'tell(state());';

/** A page of results with two tabs, a filter and a list to scroll. It takes the focus whenever it can, as a page may. */
function results(edition: string, { head = FOLLOW, answer = ANSWERS, focus = "filter.focus();" }: { head?: string; answer?: string; focus?: string } = {}): string {
  return `<!doctype html><html><head><meta charset="utf-8">${head}<style>body{margin:0;font:14px sans-serif}.row{height:40px}</style></head><body>
<h1>Edition ${edition}</h1>
<p><button id="table-tab">Table</button> <button id="chart-tab">Chart</button> <input id="filter" aria-label="Filter"></p>
<p id="shown"></p>
<div id="rows">${Array.from({ length: 80 }, (_, i) => `<div class="row">bug ${i}</div>`).join("")}</div>
<script>
  let tab = "Table";
  const filter = document.getElementById("filter");
  const draw = () => { document.getElementById("shown").textContent = tab + " · " + filter.value; };
  const state = () => ({ tab, filter: filter.value, top: scrollY });
  const tell = (state) => parent.postMessage({ type: "agent-hub:state", state }, "*");
  for (const name of ["Table", "Chart"]) document.getElementById(name.toLowerCase() + "-tab").onclick = () => { tab = name; draw(); };
  filter.oninput = draw;
  addEventListener("message", ({ data }) => {
    if (data.type === "agent-hub:save") { ${answer} }
    if (data.type === "agent-hub:restore") { ({ tab } = data.state); filter.value = data.state.filter; draw(); ${focus} scrollTo(0, data.state.top); }
  });
  draw();
  filter.focus();
</script></body></html>`;
}

async function upload(body: string, name = "results.html", type = "text/html"): Promise<string> {
  const res = await fetch(`${hub.url}/api/files?from=carol&name=${encodeURIComponent(name)}`, { method: "POST", headers: { ...hub.as("carol"), "Content-Type": type }, body });
  if (!res.ok) throw new Error(`upload: HTTP ${res.status}`);
  return ((await res.json()) as { file: { id: string } }).file.id;
}

interface Published {
  id: number;
  seq: number;
  fileId: string;
}

let rooms = 0;
/** A room of its own for a test, with dave in it. */
async function room(): Promise<{ id: string; name: string }> {
  const name = `bench-${++rooms}`;
  const { conversation } = await post<{ conversation: { id: string } }>(hub, "/api/messages", "carol", { from: "carol", to: `#${name}`, text: `The room ${name}` });
  await post(hub, `/api/conversations/${conversation.id}/members`, "carol", { from: "carol", ids: ["dave"] });
  return { id: conversation.id, name };
}

/** carol shares `body` in `id` and publishes it: the next version of `name`. */
async function publish(id: string, body: string, name = "BugBench"): Promise<Published> {
  const fileId = await upload(body);
  const { message } = await post<{ message: { seq: number } }>(hub, "/api/messages", "carol", { from: "carol", conversationId: id, text: `${name}, new results`, fileIds: [fileId] });
  const { version } = await post<{ version: { id: number } }>(hub, `/api/conversations/${id}/published`, "carol", { from: "carol", fileId, name });
  return { id: version.id, seq: message.seq, fileId };
}

/** carol puts `body` in place of version `id`'s file. */
async function update(id: number, body: string): Promise<string> {
  const fileId = await upload(body);
  const res = await fetch(`${hub.url}/api/published/${id}/file`, { method: "PUT", headers: { "Content-Type": "application/json", ...hub.as("carol") }, body: JSON.stringify({ from: "carol", fileId }) });
  if (!res.ok) throw new Error(`update: ${res.status} ${await res.text()}`);
  return fileId;
}

const SEEN = ".doc-view:not(.doc-behind)";
/** The page as its reader sees it. */
const frame = (page: Page, where = "#pane-body .pane-host:not([hidden])"): FrameLocator => page.frameLocator(`${where} ${SEEN} iframe.doc-frame`);
const edition = (page: Page, name: string, where?: string): Promise<void> => frame(page, where).getByRole("heading", { name: `Edition ${name}`, exact: true }).waitFor({ timeout: 10_000 });
const note = (page: Page) => page.locator(`#pane-body .pane-host:not([hidden]) ${SEEN} .doc-follows`);

/** Where `what` of the page is, in the window. */
async function spot(page: Page, what: string, where?: string): Promise<[number, number]> {
  const { x, y, width, height } = (await frame(page, where).locator(what).boundingBox())!;
  return [x + width / 2, y + height / 2];
}

/**
 * Moves the pointer to `at` and presses, once. In steps, as a hand does: Chrome tells of a move only as it draws, and a
 * press sent in the same instant as the first one is on its way by then.
 */
async function press(page: Page, at: [number, number]): Promise<void> {
  await page.mouse.move(...at, { steps: 5 });
  await page.mouse.click(...at);
}

/** The reader presses the page's filter, empty so far, and writes in it. */
async function filter(page: Page, text: string, where?: string): Promise<void> {
  // Its script has run, and it has been where it is for half a second: before that Chrome drops presses on a frame.
  await frame(page, where).locator("#shown", { hasText: "·" }).waitFor({ timeout: 5000 });
  await Bun.sleep(700);
  await press(page, await spot(page, "#filter", where));
  await page.keyboard.type(text);
  await frame(page, where).locator("#shown", { hasText: text }).waitFor({ timeout: 5000 });
}

async function fromMenu(page: Page, name = "BugBench"): Promise<void> {
  await page.getByRole("button", { name: /^Workspace/ }).click({ timeout: 10_000 });
  await page.getByRole("menu").getByRole("menuitemcheckbox", { name, exact: true }).click({ timeout: 10_000 });
}

/** Something else said in the room reaches the page: what was sent before it has too. */
async function caughtUp(page: Page, id: string): Promise<void> {
  const text = `Said ${Math.random()}`;
  await post(hub, "/api/messages", "dave", { from: "dave", conversationId: id, text });
  await page.waitForFunction((said) => document.body.textContent!.includes(said), text, { timeout: 10_000 });
}

/** Counts, on every frame drawn, whether a page is there to be read, and which element has the focus. */
async function watch(page: Page): Promise<() => Promise<{ empty: number; loading: number; focus: string[] }>> {
  await page.evaluate((seen) => {
    const saw = { empty: 0, loading: 0, focus: [] as string[] };
    Object.assign(window, { saw });
    const look = (): void => {
      const views = [...document.querySelectorAll<HTMLElement>(`#pane-body ${seen}`)].filter((v) => v.checkVisibility());
      if (views.length !== 1 || !views[0]!.querySelector("iframe.doc-frame")) saw.empty++;
      if (views.some((v) => v.textContent!.includes("Loading…"))) saw.loading++;
      const focus = document.activeElement?.id || document.activeElement?.tagName || "";
      if (saw.focus.at(-1) !== focus) saw.focus.push(focus);
      requestAnimationFrame(look);
    };
    look();
  }, SEEN);
  return () => page.evaluate(() => (window as unknown as { saw: { empty: number; loading: number; focus: string[] } }).saw);
}

browserTest("updated in place twice and published anew, the open page changes by itself; its reader keeps tab, filter and place, and goes on writing a message", async () => {
  const { id } = await room();
  const first = await publish(id, results("one"));
  const { page, context, errors } = await openSite(hub, { human: "dave", hash: `#/c/${id}`, width: 1400, height: 900 });
  try {
    await fromMenu(page);
    await edition(page, "one");
    expect(await note(page).innerText()).toMatch(/^Updates by itself · \d+[:.]\d\d/);
    expect(await note(page).getAttribute("title")).toStartWith("BugBench v1, ");
    const reads = frame(page);
    await reads.locator("#shown", { hasText: "·" }).waitFor({ timeout: 5000 });
    await Bun.sleep(700);
    await press(page, await spot(page, "#chart-tab"));
    await filter(page, "crash");
    await reads.locator("body").evaluate(() => scrollTo(0, 700));
    await page.locator("#composer-input").click();
    await page.keyboard.type("I was wri");
    const seen = await watch(page);

    await update(first.id, results("two"));
    await edition(page, "two");
    await page.keyboard.type("ting this, ");
    await reads.getByText("Chart · crash").waitFor({ timeout: 5000 });
    expect(await reads.locator("body").evaluate(() => scrollY)).toBe(700);
    await update(first.id, results("three"));
    await edition(page, "three");
    await page.keyboard.type("all along");
    expect([await reads.locator("#shown").innerText(), await reads.locator("body").evaluate(() => scrollY)]).toEqual(["Chart · crash", 700]);

    // A new version, with its message: the page, its name in the head and the menu follow.
    await publish(id, results("four"));
    await edition(page, "four");
    expect(await reads.locator("#shown").innerText()).toBe("Chart · crash");
    expect(await note(page).getAttribute("title")).toStartWith("BugBench v2, ");
    expect(await page.locator("#composer-input").inputValue()).toBe("I was writing this, all along");
    // The page took the focus each time, and had to give it back at once.
    const { focus, ...shown } = await seen();
    expect(shown).toEqual({ empty: 0, loading: 0 });
    expect(focus.filter((where) => where !== "IFRAME").every((where) => where === "composer-input")).toBe(true);
    expect(focus.at(-1)).toBe("composer-input");
    expect(await page.locator("#pane-body iframe.doc-frame").count()).toBe(1);
    if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/follow-file.png` });

    // It is as strictly boxed in as the first one.
    const sandbox = await page.locator("#pane-body iframe.doc-frame").evaluate((f) => [f.getAttribute("sandbox"), f.getAttribute("referrerpolicy")]);
    expect(sandbox).toEqual(["allow-scripts", "no-referrer"]);
    // The menu's item is the open page, whose newest version it is.
    await page.getByRole("button", { name: /^Workspace/ }).click();
    expect(await page.getByRole("menu").getByRole("menuitemcheckbox", { name: "BugBench" }).getAttribute("aria-checked")).toBe("true");
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("someone writing in the page's own filter goes on writing there when it changes", async () => {
  const { id } = await room();
  const first = await publish(id, results("one"));
  const { page, context, errors } = await openSite(hub, { human: "dave", hash: `#/c/${id}`, width: 1400, height: 900 });
  try {
    await fromMenu(page);
    await edition(page, "one");
    await filter(page, "cra");
    await update(first.id, results("two"));
    await edition(page, "two");
    await page.keyboard.type("sh");
    await frame(page).getByText("Table · crash").waitFor({ timeout: 5000 });
    // Someone at the head's buttons stays there too.
    await page.locator("#pane-body").getByRole("button", { name: "Refresh: show the latest version" }).focus();
    await update(first.id, results("three"));
    await edition(page, "three");
    expect(await page.evaluate(() => document.activeElement?.getAttribute("aria-label"))).toBe("Refresh: show the latest version");
    // So does the page's source, being read, with ⋯ unfolded.
    const more = page.locator("#pane-body").getByRole("button", { name: "More buttons for the file" });
    await more.click();
    await page.locator("#pane-body").getByRole("button", { name: "Show the page's source text" }).click();
    await more.click();
    await update(first.id, results("four"));
    await page.locator(`#pane-body ${SEEN} pre.doc-text`, { hasText: "Edition four" }).waitFor({ timeout: 10_000 });
    expect(await page.locator(`#pane-body ${SEEN} iframe.doc-frame`).isVisible()).toBe(false);
    await page.locator("#pane-body").getByRole("button", { name: "Show the page again" }).click();
    await edition(page, "four");
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 40_000);

/** A page that takes the focus `ms` after it heard where its reader was. */
const late = (edition: string, ms: number): string => results(edition, { focus: `setTimeout(() => { filter.focus(); document.title = "took it"; }, ${ms});` });
const tookIt = async (page: Page): Promise<void> => {
  for (let tries = 0; tries < 100 && !(await Promise.all(page.frames().map((f) => f.title().catch(() => "")))).includes("took it"); tries++) await Bun.sleep(50);
  expect(await Promise.all(page.frames().map((f) => f.title()))).toContain("took it");
  // It is given back a moment later.
  await Bun.sleep(100);
};

browserTest("a page that takes the focus late, 250 ms or 3 s after it changed, gives it back with the selection: message box, New bug, Search", async () => {
  const { id } = await room();
  const first = await publish(id, results("one"));
  const { page, context, errors } = await openSite(hub, { human: "dave", hash: `#/c/${id}`, width: 1400, height: 900 });
  try {
    await fromMenu(page);
    await edition(page, "one");
    const box = page.locator("#composer-input");
    await box.click();
    await page.keyboard.type("writing");
    // With the pointer lying over the page all along: the new one comes under it.
    await page.mouse.move(...(await spot(page, "#rows .row:nth-child(5)")), { steps: 3 });
    await page.keyboard.type(" ");
    await update(first.id, late("two", 250));
    await edition(page, "two");
    await tookIt(page);
    await page.keyboard.type("here");
    expect([await box.inputValue(), await frame(page).getByLabel("Filter").inputValue()]).toEqual(["writing here", ""]);

    await update(first.id, late("three", 3000));
    await edition(page, "three");
    for (let i = 0; i < 4; i++) await page.keyboard.press("Shift+ArrowLeft");
    await tookIt(page);
    expect(await box.evaluate((b) => [(b as HTMLTextAreaElement).selectionStart, (b as HTMLTextAreaElement).selectionEnd])).toEqual([8, 12]);
    await page.keyboard.type("there");
    expect([await box.inputValue(), await frame(page).getByLabel("Filter").inputValue()]).toEqual(["writing there", ""]);

    // The form over the page.
    await update(first.id, late("four", 1500));
    await edition(page, "four");
    await page.locator("#conv-more-btn").click();
    await page.getByRole("menuitem", { name: /^New bug/ }).click();
    const title = page.locator("dialog[open] input[type=text], dialog[open] textarea").first();
    await title.click();
    await page.keyboard.type("It cra");
    await tookIt(page);
    await page.keyboard.type("shes");
    expect(await title.inputValue()).toBe("It crashes");
    await page.keyboard.press("Escape");
    await page.locator("dialog[open]").waitFor({ state: "detached", timeout: 5000 });

    // Search stands in the page's place.
    await update(first.id, late("five", 1500));
    await edition(page, "five");
    await page.locator("#ws-rail").getByRole("button", { name: /search/i }).click();
    const search = page.locator("#pane-body input[type=search]").first();
    await search.click();
    await page.keyboard.type("cra");
    await tookIt(page);
    await page.keyboard.type("sh");
    expect(await search.inputValue()).toBe("crash");
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("once the reader moved into the changed page, by a press, Tab or Shift+Tab, it may have the focus and keep it", async () => {
  const { id } = await room();
  const first = await publish(id, results("one"));
  const { page, context, errors } = await openSite(hub, { human: "dave", hash: `#/c/${id}`, width: 1400, height: 900 });
  const moves: Record<string, () => Promise<void>> = {
    press: async () => press(page, await spot(page, "#filter")),
    Tab: async () => {
      await page.locator("#pane-body").getByRole("button", { name: "Close the file" }).focus();
      await page.keyboard.press("Tab");
    },
    "Shift+Tab": async () => {
      await page.locator("#ws-rail button:visible").first().focus();
      await page.keyboard.press("Shift+Tab");
    },
  };
  try {
    await fromMenu(page);
    await edition(page, "one");
    let written = "";
    for (const [name, move] of Object.entries(moves)) {
      await page.locator("#composer-input").click();
      await page.keyboard.type(".");
      await update(first.id, late(`by ${name}`, 2500));
      await edition(page, `by ${name}`);
      await page.keyboard.type(".");
      await move();
      await Bun.sleep(400);
      expect([name, await page.evaluate(() => document.activeElement?.tagName)]).toEqual([name, "IFRAME"]);
      await tookIt(page);
      // Tab selects what is in a box.
      await page.keyboard.press("End");
      await page.keyboard.type(name);
      written += name;
      expect(await frame(page).getByLabel("Filter").inputValue()).toBe(written);
      // Going on there, the reader has the next one's filter too, however late that takes it.
      await update(first.id, late(`after ${name}`, 250));
      await edition(page, `after ${name}`);
      await tookIt(page);
      await page.keyboard.type("! ");
      written += "! ";
      expect(await frame(page).getByLabel("Filter").inputValue()).toBe(written);
    }
    expect(await page.locator("#composer-input").inputValue()).toBe("......");
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("one press on the page's filter is enough right after writing a message, and one key in the message box to be back there", async () => {
  const { id } = await room();
  const first = await publish(id, results("start", { focus: "" }));
  const { page, context, errors } = await openSite(hub, { human: "dave", hash: `#/c/${id}`, width: 1400, height: 900 });
  try {
    await fromMenu(page);
    await edition(page, "start");
    const box = page.locator("#composer-input");
    const written = async () => [await box.inputValue(), await frame(page).getByLabel("Filter").inputValue()];
    let [inBox, inPage] = ["", ""];
    // Pressed so long after the last key (codex #44572).
    for (const wait of [0, 230, 700]) {
      await box.click();
      await page.keyboard.type("before ");
      await update(first.id, results(`wait ${wait}`, { focus: "" }));
      await edition(page, `wait ${wait}`);
      // Chrome drops presses on a frame that was somewhere else within the last half second.
      await Bun.sleep(600);
      const at = await spot(page, "#filter");
      await page.keyboard.type("after ");
      await Bun.sleep(wait);
      await press(page, at);
      await page.keyboard.press("End");
      await page.keyboard.type("83 ");
      inBox += "before after ";
      inPage += "83 ";
      expect([wait, ...(await written())]).toEqual([wait, inBox, inPage]);
    }

    // Over the page and back to writing, the pointer resting there: what it takes after that it gives back.
    await box.click();
    await update(first.id, late("back", 2500));
    await edition(page, "back");
    await page.keyboard.type("one ");
    await page.mouse.move(...(await spot(page, "#rows .row:nth-child(5)")), { steps: 3 });
    await page.keyboard.type("two ");
    await tookIt(page);
    await page.keyboard.type("three ");
    inBox += "one two three ";
    expect(await written()).toEqual([inBox, inPage]);

    // The pointer only crossed the page.
    await update(first.id, late("crossed", 2500));
    await edition(page, "crossed");
    await page.mouse.move(...(await spot(page, "#rows .row:nth-child(4)")), { steps: 3 });
    await page.mouse.move(700, 300, { steps: 3 });
    await tookIt(page);
    await page.keyboard.type("four ");
    inBox += "four ";
    expect(await written()).toEqual([inBox, inPage]);

    // A press with a pointer that did not move since the last key: the page has the focus, its button is not pressed.
    await update(first.id, results("still", { focus: "" }));
    await edition(page, "still");
    await Bun.sleep(600);
    await page.mouse.move(...(await spot(page, "#chart-tab")), { steps: 3 });
    await page.keyboard.type("five ");
    inBox += "five ";
    await page.mouse.down();
    await page.mouse.up();
    await Bun.sleep(100);
    expect(await page.evaluate(() => document.activeElement?.tagName)).toBe("IFRAME");
    expect(await frame(page).locator("#shown").innerText()).toStartWith("Table ·");
    await page.mouse.down();
    await page.mouse.up();
    await frame(page).locator("#shown", { hasText: "Chart ·" }).waitFor({ timeout: 5000 });
    expect(await written()).toEqual([inBox, inPage]);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("the wheel scrolls the changed page under the message being written, its text can be selected, and the cover is as large as it", async () => {
  const { id } = await room();
  const first = await publish(id, results("one", { focus: "" }));
  const { page, context, errors } = await openSite(hub, { human: "dave", hash: `#/c/${id}`, width: 1400, height: 900 });
  try {
    await fromMenu(page);
    await edition(page, "one");
    await page.locator("#composer-input").click();
    const size = () => page.locator("#pane-body .doc-body").evaluate((body) => [body.scrollHeight, body.clientHeight]);
    const before = await size();
    await update(first.id, results("two", { focus: "" }));
    await edition(page, "two");
    await page.keyboard.type("writing");
    expect(await size()).toEqual(before);
    const [cover, under] = await Promise.all([page.locator(".doc-cover").boundingBox(), page.locator(`#pane-body ${SEEN} iframe.doc-frame`).boundingBox()]);
    expect(cover).toEqual(under);
    await Bun.sleep(600);
    const [x, y] = await spot(page, "#rows .row:nth-child(5)");
    await page.mouse.move(x, y);
    for (let i = 0; i < 3; i++) await page.mouse.wheel(0, 100);
    const body = frame(page).locator("body");
    await body.evaluate(() => new Promise<void>((done) => { const look = () => (scrollY >= 300 ? done() : setTimeout(look, 20)); look(); }));
    // Still the message box's, till the page is pressed.
    await page.keyboard.type(" on");
    expect(await page.locator("#composer-input").inputValue()).toBe("writing on");
    // On its line of text, the upper part of the row.
    const { x: left, y: top } = (await frame(page).locator("#rows .row:nth-child(12)").boundingBox())!;
    const row = top + 8;
    await page.mouse.move(left + 1, row, { steps: 5 });
    await page.mouse.down();
    await page.mouse.move(left + 200, row, { steps: 4 });
    await page.mouse.up();
    expect(await body.evaluate(() => getSelection()!.toString().trim())).toBe("bug 11");

    // The page's source has no cover, nor has a page when nothing is written.
    await page.locator("#composer-input").click();
    await update(first.id, results("three", { focus: "" }));
    await edition(page, "three");
    const more = page.locator("#pane-body").getByRole("button", { name: "More buttons for the file" });
    await more.click();
    await page.locator("#pane-body").getByRole("button", { name: "Show the page's source text" }).click();
    expect(await page.locator(".doc-cover").isVisible()).toBe(false);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("a page that takes the focus every 100 ms is hidden after ten times, until the reader wants it", async () => {
  const { id } = await room();
  const first = await publish(id, results("one"));
  const { page, context, errors } = await openSite(hub, { human: "dave", hash: `#/c/${id}`, width: 1400, height: 900 });
  try {
    await fromMenu(page);
    await edition(page, "one");
    await page.locator("#composer-input").click();
    await page.keyboard.type("Before. ");
    await update(first.id, results("two", { focus: "setInterval(() => filter.focus(), 100);" }));
    const show = page.getByRole("button", { name: "Show it" });
    await show.waitFor({ timeout: 10_000 });
    const words = "Every key of this stays in the message box. ".repeat(3);
    await page.keyboard.type(words, { delay: 15 });
    expect(await page.locator("#composer-input").inputValue()).toBe(`Before. ${words}`);
    if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/follow-hidden.png` });
    await show.click();
    await edition(page, "two");
    await frame(page).locator("#filter:focus").waitFor({ timeout: 5000 });
    await page.keyboard.type("crash");
    await frame(page).locator("#shown", { hasText: "crash" }).waitFor({ timeout: 5000 });
    // The next one is shown as any other, the reader being in the page.
    await update(first.id, results("three"));
    await edition(page, "three");
    await frame(page).locator("#shown", { hasText: "crash" }).waitFor({ timeout: 5000 });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("a page out of sight changes when it is shown, pinned and in another room as well; meanwhile it asks for nothing and comes to no front", async () => {
  const { id } = await room();
  const other = await room();
  const first = await publish(id, results("one"));
  const { page, context, errors } = await openSite(hub, { human: "dave", hash: `#/c/${id}`, width: 1400, height: 900 });
  try {
    await fromMenu(page);
    await edition(page, "one");
    await page.locator(".pane-tabs .tab.active .tab-pin").click();
    await page.evaluate((hash) => (location.hash = hash), `#/c/${other.id}`);
    await page.locator("#conv-title", { hasText: other.name }).waitFor({ timeout: 5000 });

    // In sight in another room, it changes there.
    await edition(page, "one");
    await update(first.id, results("two"));
    await edition(page, "two");

    // Behind another tab.
    await filter(page, "kept");
    await page.locator("#ws-rail").getByRole("button", { name: /inbox/i }).click();
    await page.locator(".pane-tabs .tab.active", { hasText: /inbox/i }).waitFor({ timeout: 5000 });
    const asked: string[] = [];
    page.on("request", (request) => {
      if (/\/published$|\/api\/files\//.test(new URL(request.url()).pathname)) asked.push(new URL(request.url()).pathname);
    });
    await update(first.id, results("three"));
    const newest = await update(first.id, results("four"));
    await caughtUp(page, other.id);
    expect(asked).toEqual([]);
    expect(await page.locator(".pane-tabs .tab.active").innerText()).toMatch(/inbox/i);
    await page.locator(".pane-tabs .tab-open", { hasText: "File" }).click();
    await edition(page, "four");
    await frame(page).getByText("Table · kept").waitFor({ timeout: 5000 });
    // Of the two published meanwhile only the last was fetched, once.
    expect(asked).toEqual([`/api/conversations/${id}/published`, `/api/files/${newest}`]);

    // With the Workspace hidden it stays hidden.
    await page.locator("#pane-close").click();
    await update(first.id, results("five"));
    await caughtUp(page, other.id);
    expect(await page.locator("#pane").isVisible()).toBe(false);
    await page.getByRole("button", { name: /^Your inbox/ }).first().click();
    await page.locator(".pane-tabs .tab-open", { hasText: "File" }).click();
    await edition(page, "five");
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("on a phone, what was published while its connection was gone comes when it is back", async () => {
  const { id } = await room();
  const first = await publish(id, results("one"));
  const { page, context, errors } = await openSite(hub, { human: "dave", hash: `#/c/${id}`, phone: true });
  try {
    // The page's socket through a relay that loses what the Hub sends, then drops the connection, as a phone's does.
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
    await page.locator("#conv-more-btn").tap({ timeout: 10_000 });
    await page.getByRole("menuitem", { name: "BugBench" }).tap({ timeout: 10_000 });
    await edition(page, "one");
    // It took the focus as it was opened; the reader is not in it.
    await frame(page).locator("#shown", { hasText: "·" }).waitFor({ timeout: 5000 });
    await page.evaluate(() => (document.activeElement as HTMLElement).blur());
    losing = true;
    await update(first.id, results("two", { focus: "" }));
    losing = false;
    await sockets.at(-1)!.close();
    await edition(page, "two");
    if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/follow-phone.png` });
    // Nothing of ours is written in: no cover, so the first tap goes to the page itself.
    expect(await page.evaluate(() => document.activeElement?.tagName)).toBe("BODY");
    expect(await page.locator(".doc-cover").evaluate((cover) => getComputedStyle(cover).pointerEvents)).toBe("none");
    await frame(page).locator("body").evaluate(() => addEventListener("pointerdown", (e) => (document.title = `tapped ${(e.target as Element).id}`)));
    await Bun.sleep(600);
    await page.touchscreen.tap(...(await spot(page, "#filter")));
    await Bun.sleep(300);
    expect([await frame(page).locator("body").evaluate(() => document.title), await page.evaluate(() => document.activeElement?.tagName)]).toEqual(["tapped filter", "IFRAME"]);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 40_000);

browserTest("opened from its message the newest version follows its name; an older one stays, and so does a page that does not ask", async () => {
  const { id } = await room();
  const plain = "<!doctype html><html><head><title>agent-hub-follow</title></head><body><meta name='agent-hub-follow' content='latest'><h1>Edition plain</h1><!-- " + FOLLOW + " --></body></html>";
  const asks = await publish(id, plain, "Plain");
  const one = await publish(id, results("one"));
  const two = await publish(id, results("two"));
  const { page, context, errors } = await openSite(hub, { human: "dave", hash: `#/c/${id}`, width: 1400, height: 900 });
  try {
    const card = (seq: number) => page.locator(`.msg[data-seq="${seq}"] .file-link`);
    await card(two.seq).click({ timeout: 10_000 });
    await edition(page, "two");
    await note(page).waitFor({ timeout: 5000 });
    const three = await publish(id, results("three"));
    await edition(page, "three");
    await update(three.id, results("three b"));
    await edition(page, "three b");
    // Answered from its head, the message that brought it is the one answered.
    await page.locator("#pane-body").getByRole("button", { name: /^Reply to results\.html/ }).click();
    expect(await page.locator("#reply-bar").innerText()).toContain("Replying to a file of carol: 📎 results.html");
    // It comes back as the newest after a refresh, though its message has another file.
    await page.reload();
    await edition(page, "three b");

    // An older version, and the file its message was posted with, are opened on purpose.
    for (const [seq, name] of [[one.seq, "one"], [three.seq, "three"]] as const) {
      await card(seq).click({ timeout: 10_000 });
      await edition(page, name);
      await update(three.id, results(`later than ${name}`));
      await caughtUp(page, id);
      await edition(page, name);
      expect(await note(page).count()).toBe(0);
    }
    // One whose head does not ask: only ↻ brings the new one.
    await fromMenu(page, "Plain");
    await edition(page, "plain");
    await update(asks.id, plain.replace("Edition plain", "Edition plain two"));
    await caughtUp(page, id);
    await edition(page, "plain");
    expect(await note(page).count()).toBe(0);
    await page.locator("#pane-body").getByRole("button", { name: "Refresh: show the latest version" }).click();
    await edition(page, "plain two");
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("the new file decides whether it goes on; one that did not come leaves the page as it is until the next", async () => {
  const { id } = await room();
  const first = await publish(id, results("one"));
  const { page, context, errors } = await openSite(hub, { human: "dave", hash: `#/c/${id}`, width: 1400, height: 900 });
  try {
    await fromMenu(page);
    await edition(page, "one");
    const seen = await watch(page);
    let failed = 0;
    await page.route("**/api/files/*", (route) => (failed++, route.fulfill({ status: 503, body: "no" })));
    await update(first.id, results("two"));
    for (let tries = 0; tries < 200 && failed === 0; tries++) await Bun.sleep(20);
    await caughtUp(page, id);
    await edition(page, "one");
    expect(failed).toBe(1);
    await page.unroute("**/api/files/*");
    await update(first.id, results("three"));
    await edition(page, "three");

    // Three at once: the last one stays, and nothing of the others is left.
    await Promise.all([1, 2].map((n) => publish(id, results(`quick ${n}`))));
    await publish(id, results("last"));
    await edition(page, "last");
    await caughtUp(page, id);
    await edition(page, "last");
    expect(await page.locator("#pane-body .doc-view").count()).toBe(1);

    await publish(id, results("final", { head: "" }));
    await edition(page, "final");
    expect(await note(page).count()).toBe(0);
    await publish(id, results("after the final"));
    await caughtUp(page, id);
    await edition(page, "final");
    expect(await seen()).toMatchObject({ empty: 0, loading: 0 });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("a page that answers late, too much, no JSON, or from another frame is replaced without its state, in time", async () => {
  const { id } = await room();
  // Each page's reader wrote "mine"; what comes back would show "theirs".
  const theirs = '{ tab: "Chart", filter: "theirs", top: 0 }';
  const answers = {
    late: `setTimeout(() => tell(${theirs}), 600);`,
    "too much": `tell({ ...${theirs}, more: "ü".repeat(40_000) });`,
    "no JSON": `const round = ${theirs}; round.round = round; tell(round); tell(undefined);`,
    "another frame": `const inner = document.createElement("iframe"); inner.srcdoc = "<script>top.postMessage({ type: 'agent-hub:state', state: ${theirs.replaceAll('"', "'")} }, '*')<" + "/script>"; document.body.append(inner);`,
    "another word": `parent.postMessage({ type: "agent-hub:other", state: ${theirs} }, "*"); parent.postMessage(null, "*");`,
  };
  const first = await publish(id, results("start", { answer: Object.values(answers)[0]! }));
  const { page, context, errors } = await openSite(hub, { human: "dave", hash: `#/c/${id}`, width: 1400, height: 900 });
  try {
    await fromMenu(page);
    await edition(page, "start");
    const names = Object.keys(answers);
    for (const [at, name] of names.entries()) {
      await filter(page, "mine");
      const next = names[at + 1];
      await update(first.id, results(`after ${name}`, next ? { answer: answers[next as keyof typeof answers] } : {}));
      await edition(page, `after ${name}`);
      // Whatever still came of the old page changes nothing.
      await caughtUp(page, id);
      await Bun.sleep(700);
      expect([name, await frame(page).locator("#shown").innerText()]).toEqual([name, "Table ·"]);
    }
    // The last one answers as it should: just under 64 KB is kept.
    await update(first.id, results("big", { answer: 'tell({ ...state(), more: "x".repeat(65_000) });' }));
    await edition(page, "big");
    await filter(page, "mine");
    await update(first.id, results("end"));
    await edition(page, "end");
    await frame(page).getByText("Table · mine").waitFor({ timeout: 5000 });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("Published says when a version was updated and shows the new file, a comment being written staying; Files and the menu are left alone", async () => {
  const { id } = await room();
  const first = await publish(id, results("one"));
  const { page, context, errors } = await openSite(hub, { human: "dave", hash: `#/c/${id}`, width: 1400, height: 1000 });
  try {
    await page.locator("#conv-more-btn").click({ timeout: 10_000 });
    await page.getByRole("menuitem", { name: "Files ▸" }).click();
    await page.getByRole("menuitem", { name: "All files" }).click();
    const files = page.locator(".shared-shell");
    await files.locator(".shared-published", { hasText: "BugBench v1" }).waitFor({ timeout: 5000 });
    await files.getByRole("button", { name: "Published", exact: true }).click();
    const card = ".published-host .pub-latest";
    await edition(page, "one", card);
    expect(await page.locator(".pub-version-meta").innerText()).not.toContain("updated");
    await filter(page, "crash", card);
    const box = page.locator(".pub-version textarea");
    await box.fill("Still wri");
    await update(first.id, results("two"));
    await edition(page, "two", card);
    expect(await page.locator(".pub-version-meta").innerText()).toMatch(/updated \d+[:.]\d\d/);
    await frame(page, card).getByText("Table · crash").waitFor({ timeout: 5000 });
    await box.press("End");
    await page.keyboard.type("ting");
    await update(first.id, results("three"));
    await edition(page, "three", card);
    expect(await box.inputValue()).toBe("Still writing");
    if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/follow-published.png` });

    // All files: the list its reader goes through, and the open menu, are not drawn again for an update.
    await files.getByRole("button", { name: "All files", exact: true }).click();
    const list = page.locator(".shared-list");
    await list.focus();
    await page.getByRole("button", { name: /^Workspace/ }).click();
    await page.locator(".ws-menu").evaluate((menu) => Object.assign(menu, { same: true }));
    await list.evaluate((element) => Object.assign(element, { same: true }));
    await update(first.id, results("four"));
    await caughtUp(page, id);
    expect(await page.locator(".ws-menu").evaluate((menu) => "same" in menu)).toBe(true);
    // The menu opened before the update leads to the file as it is now.
    await page.getByRole("menu").getByRole("menuitemcheckbox", { name: "BugBench" }).click();
    await edition(page, "four");
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("a recording replaced in place stays while a comment on it is written, and Published shows the new one after", async () => {
  const { id } = await room();
  const wav = (name: string) => upload(`not really ${name}`, name, "audio/wav");
  const fileId = await wav("take-1.wav");
  await post(hub, "/api/messages", "carol", { from: "carol", conversationId: id, text: "The take", fileIds: [fileId] });
  const { version } = await post<{ version: { id: number } }>(hub, `/api/conversations/${id}/published`, "carol", { from: "carol", fileId, name: "Take" });
  const put = async (name: string): Promise<void> => {
    const res = await fetch(`${hub.url}/api/published/${version.id}/file`, { method: "PUT", headers: { "Content-Type": "application/json", ...hub.as("carol") }, body: JSON.stringify({ from: "carol", fileId: await wav(name) }) });
    expect(res.status).toBe(200);
  };
  const { page, context, errors } = await openSite(hub, { human: "dave", hash: `#/c/${id}`, width: 1400, height: 1000 });
  try {
    await page.locator("#conv-more-btn").click({ timeout: 10_000 });
    await page.getByRole("menuitem", { name: "Files ▸" }).click();
    await page.getByRole("menuitem", { name: "All files" }).click();
    await page.locator(".shared-shell").getByRole("button", { name: "Published", exact: true }).click();
    const name = page.locator(".published-host .doc-title .file-name");
    await name.filter({ hasText: "take-1.wav" }).waitFor({ timeout: 5000 });
    const box = page.locator(".pub-version textarea");
    await box.fill("At this moment");
    await put("take-2.wav");
    await page.locator(".pub-version-meta", { hasText: "updated" }).waitFor({ timeout: 5000 });
    expect([await name.textContent(), await box.inputValue()]).toEqual(["take-1.wav", "At this moment"]);
    await box.fill("");
    await put("take-3.wav");
    await name.filter({ hasText: "take-3.wav" }).waitFor({ timeout: 5000 });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 40_000);

browserTest("the link copied from the page opens it as it is now, and pasted alone it attaches that file, which then outlives the page's next", async () => {
  const { id } = await room();
  const first = await publish(id, results("one"));
  const { page, context, errors } = await openSite(hub, { human: "dave", hash: `#/c/${id}`, width: 1400, height: 900 });
  try {
    await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: hub.url });
    await fromMenu(page);
    await edition(page, "one");
    await page.locator("#pane-body").getByRole("button", { name: "Copy link to results.html" }).click();
    await page.getByRole("status").filter({ hasText: "Link copied" }).waitFor({ timeout: 5000 });
    const link = await page.evaluate(() => navigator.clipboard.readText());
    expect(link).toBe(`${hub.url}/#/m/${first.seq}?file=${first.fileId}&published=${first.id}`);

    const second = await update(first.id, results("two"));
    await update(first.id, results("three"));
    // Also with the marks another app encoded, and signed in elsewhere.
    for (const address of [link, link.replace("#/m/", "%23/m/").replace("?file=", "%3Ffile%3D").replace("&published=", "%26published%3D")]) {
      const opened = await openSite(hub, { human: "carol", hash: `#/c/${id}`, width: 1400, height: 900 });
      try {
        await opened.page.goto(address);
        await edition(opened.page, "three");
        await note(opened.page).waitFor({ timeout: 5000 });
        expect(opened.errors).toEqual([]);
      } finally {
        await opened.context.close();
      }
    }

    await page.locator("#composer-input").click();
    await page.keyboard.press("ControlOrMeta+v");
    await page.locator("#staged-files .file-name", { hasText: "results.html" }).waitFor({ timeout: 5000 });
    expect(await page.locator("#composer-input").inputValue()).toBe("");
    await update(first.id, results("four"));
    await page.keyboard.type("As it was");
    await page.keyboard.press("Enter");
    await page.locator(".msg", { hasText: "As it was" }).waitFor({ timeout: 5000 });
    const { messages } = (await (await fetch(`${hub.url}/api/conversations/${id}/messages`, { headers: hub.as("carol") })).json()) as { messages: Array<{ text: string; files: Array<{ id: string }> }> };
    const sent = messages.find((m) => m.text === "As it was")!.files[0]!.id;
    expect(await (await fetch(`${hub.url}/api/files/${sent}`, { headers: hub.as("carol") })).text()).toContain("Edition three");
    expect(sent).not.toBe(second);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);
