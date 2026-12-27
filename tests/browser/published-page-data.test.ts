// An opened page filled from JSON files published beside it (Can #45233): it hears what is in them when it has loaded and
// when one changes, and goes on as its reader has it; and it hears only what its own publisher published there.
import { afterAll, beforeAll, expect } from "bun:test";
import type { FrameLocator, Page } from "playwright-core";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { post, startHub, type TestHub } from "../support/hub";

let hub: TestHub;
beforeAll(() => {
  hub = startHub({ humans: ["carol", "dave"], published: { replaceEveryMs: 0 } });
});
afterAll(async () => {
  await closeBrowser();
  await hub.stop();
});

/** A page that writes down all it hears, and has a box its reader writes in. */
const results = (names: string[], more = ""): string => `<!doctype html><html><head><meta charset="utf-8">${more}
${names.map((name) => `<meta name="agent-hub-data" content="${name}">`).join("\n")}</head><body>
<input id="filter" aria-label="Filter"><p id="solved">nothing yet</p><ol id="heard"></ol>
<script>
  addEventListener("message", ({ source, data }) => {
    if (source !== parent) return;
    if (data.type === "agent-hub:save") parent.postMessage({ type: "agent-hub:state", state: filter.value }, "*");
    if (data.type === "agent-hub:restore") filter.value = data.state;
    if (data.type !== "agent-hub:data") return;
    if (!data.error) solved.textContent = data.data.solved + " solved";
    const line = document.createElement("li");
    line.textContent = data.name + ": " + (data.error || JSON.stringify(data.data) + (isNaN(Date.parse(data.updatedAt)) ? " no time" : ""));
    heard.append(line);
    parent.postMessage({ heard: [...heard.children].map((li) => li.textContent) }, "*");
  });
</script></body></html>`;

async function upload(from: string, name: string, body: string): Promise<string> {
  const type = name.endsWith(".html") ? "text/html" : "application/json";
  const res = await fetch(`${hub.url}/api/files?from=${from}&name=${encodeURIComponent(name)}`, { method: "POST", headers: { ...hub.as(from), "Content-Type": type }, body });
  return ((await res.json()) as { file: { id: string } }).file.id;
}
let rooms = 0;
async function room(): Promise<string> {
  const { conversation } = await post<{ conversation: { id: string } }>(hub, "/api/messages", "carol", { from: "carol", to: `#data-${++rooms}`, text: "The room" });
  await post(hub, `/api/conversations/${conversation.id}/members`, "carol", { from: "carol", ids: ["dave"] });
  return conversation.id;
}
async function share(id: string, name: string, body: string, from = "carol"): Promise<string> {
  const fileId = await upload(from, name, body);
  await post(hub, "/api/messages", from, { from, conversationId: id, text: name, fileIds: [fileId] });
  return fileId;
}
/** `from` shares and publishes a file under its own name: the version's number for the Hub. */
async function publish(id: string, name: string, body: string, from = "carol"): Promise<number> {
  const fileId = await share(id, name, body, from);
  return (await post<{ version: { id: number } }>(hub, `/api/conversations/${id}/published`, from, { from, fileId, name })).version.id;
}
async function update(version: number, name: string, body: string): Promise<void> {
  const fileId = await upload("carol", name, body);
  const res = await fetch(`${hub.url}/api/published/${version}/file`, { method: "PUT", headers: { "Content-Type": "application/json", ...hub.as("carol") }, body: JSON.stringify({ from: "carol", fileId }) });
  if (!res.ok) throw new Error(`update: ${res.status} ${await res.text()}`);
}

const frame = (page: Page, host = ".pane-host:not([hidden])"): FrameLocator => page.frameLocator(`#pane-body ${host} .doc-view:not(.doc-behind) iframe.doc-frame`);
const heard = (page: Page, host?: string): Promise<string[]> => frame(page, host).locator("#heard li").allTextContents();
/** Waits until the page has heard `count` times, and a moment for more than that. */
async function hears(page: Page, count: number): Promise<string[]> {
  await frame(page).locator("#heard li").nth(count - 1).waitFor({ state: "attached", timeout: 10_000 });
  await Bun.sleep(400);
  return heard(page);
}
async function open(id: string, name = "results.html"): Promise<Awaited<ReturnType<typeof openSite>>> {
  const site = await openSite(hub, { human: "carol", width: 1400, height: 900, hash: `#/c/${encodeURIComponent(id)}` });
  await site.page.locator(".file-link", { hasText: name }).last().click({ timeout: 10_000 });
  await frame(site.page).locator("#filter").waitFor({ timeout: 10_000 });
  return site;
}

browserTest("a page is filled from the JSON published beside it, and again when that is replaced or published anew, without starting again", async () => {
  const id = await room();
  const scores = await publish(id, "scores.json", '{"solved":1}');
  await publish(id, "models.json", '["a"]');
  await publish(id, "results.html", results(["scores.json", "Models.json", "scores.json", "later.json"]));
  const { page, context, errors } = await open(id);
  try {
    expect((await hears(page, 3)).sort()).toEqual(['Models.json: ["a"]', "later.json: later.json is not published in this conversation.", 'scores.json: {"solved":1}']);
    await frame(page).locator("#filter").fill("mine");
    await update(scores, "scores.json", '{"solved":2}');
    await frame(page).getByText("2 solved").waitFor({ timeout: 10_000 });
    await publish(id, "scores.json", '{"solved":3}');
    await frame(page).getByText("3 solved").waitFor({ timeout: 10_000 });
    await publish(id, "later.json", '{"solved":4}');
    // Only what changed is said again; the page has not started again.
    expect((await hears(page, 6)).slice(3)).toEqual(['scores.json: {"solved":2}', 'scores.json: {"solved":3}', 'later.json: {"solved":4}']);
    expect(await frame(page).locator("#filter").inputValue()).toBe("mine");
    // What is no JSON is said, and the page may keep what it has.
    await publish(id, "scores.json", "{solved");
    expect((await hears(page, 7)).at(-1)).toBe("scores.json: scores.json is not JSON.");
    expect(await frame(page).locator("#solved").textContent()).toBe("4 solved");
    // Started again with ↻, it hears all of it again. It says so itself: Playwright now and then loses a frame that loads again.
    await page.evaluate(() => addEventListener("message", ({ data }) => data?.heard && Object.assign(window, { heard: data.heard })));
    const more = page.locator("#pane-body .doc-view .doc-more > button");
    if (await more.isVisible()) await more.click();
    await page.locator('#pane-body .doc-view [data-label="Refresh"]').click({ timeout: 5000 });
    await page.waitForFunction(() => (window as unknown as { heard?: string[] }).heard?.length === 3, undefined, { timeout: 10_000 });
    await Bun.sleep(400);
    expect((await page.evaluate(() => (window as unknown as { heard: string[] }).heard)).sort()).toEqual(['Models.json: ["a"]', 'later.json: {"solved":4}', "scores.json: scores.json is not JSON."]);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("a page hears nothing that its own publisher did not publish, and nothing at all while it is not published itself", async () => {
  const id = await room();
  await publish(id, "secret.json", '{"solved":7}', "dave");
  // carol's page asks for dave's file; and one that is only shared, by dave himself.
  await publish(id, "results.html", results(["secret.json"]));
  await share(id, "loose.html", results(["secret.json"]), "dave");
  const { page, context } = await open(id);
  try {
    expect(await hears(page, 1)).toEqual(["secret.json: secret.json was published by @dave, who did not publish this page."]);
    await page.locator(".file-link", { hasText: "loose.html" }).last().click();
    await frame(page).getByText("This page gets no data").waitFor({ timeout: 10_000 });
    expect(await hears(page, 1)).toEqual(["secret.json: This page gets no data: it is not published in this conversation."]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("a page taken out of what is published hears no more, not after starting again either; one whose file was replaced goes on", async () => {
  const id = await room();
  const scores = await publish(id, "scores.json", '{"solved":1}');
  const itself = await publish(id, "results.html", results(["scores.json"]));
  const { page, context, errors } = await open(id);
  try {
    await frame(page).getByText("1 solved").waitFor({ timeout: 10_000 });
    await update(itself, "results.html", results(["scores.json"], "<title>new</title>"));
    await update(scores, "scores.json", '{"solved":2}');
    await frame(page).getByText("2 solved").waitFor({ timeout: 10_000 });
    expect(await heard(page)).toEqual(['scores.json: {"solved":1}', 'scores.json: {"solved":2}']);

    const gone = "scores.json: This page gets no data: it is not published in this conversation.";
    const res = await fetch(`${hub.url}/api/conversations/${encodeURIComponent(id)}/published/${itself}`, { method: "DELETE", headers: { "Content-Type": "application/json", ...hub.as("carol") }, body: JSON.stringify({ from: "carol" }) });
    expect(res.ok).toBe(true);
    await update(scores, "scores.json", '{"solved":3}');
    expect((await hears(page, 3)).slice(2)).toEqual([gone]);
    // Drawn again somewhere else, it starts again.
    await page.evaluate(() => {
      addEventListener("message", ({ data }) => data?.heard && Object.assign(window, { heard: data.heard }));
      const frame = document.querySelector<HTMLIFrameElement>("#pane-body iframe.doc-frame")!;
      frame.srcdoc += " ";
    });
    await page.waitForFunction(() => (window as unknown as { heard?: string[] }).heard?.length, undefined, { timeout: 10_000 });
    await Bun.sleep(400);
    expect(await page.evaluate(() => (window as unknown as { heard: string[] }).heard)).toEqual([gone]);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("what comes only after the page is out of sight and no longer published is not handed over", async () => {
  const id = await room();
  const scores = await publish(id, "scores.json", '{"solved":1}');
  const itself = await publish(id, "results.html", results(["scores.json"]));
  const { page, context } = await open(id);
  try {
    await frame(page).getByText("1 solved").waitFor({ timeout: 10_000 });
    const late = Promise.withResolvers<void>();
    const asked = Promise.withResolvers<void>();
    await page.route(/\/api\/files\/f_/, async (route) => {
      asked.resolve();
      await late.promise;
      await route.continue();
    });
    await update(scores, "scores.json", '{"solved":2}');
    await asked.promise;
    await page.locator('#ws-rail [data-ext="search"]').click();
    await page.locator(".search-input").waitFor({ timeout: 5000 });
    await fetch(`${hub.url}/api/conversations/${encodeURIComponent(id)}/published/${itself}`, { method: "DELETE", headers: { "Content-Type": "application/json", ...hub.as("carol") }, body: JSON.stringify({ from: "carol" }) });
    await Bun.sleep(500);
    late.resolve();
    await Bun.sleep(700);
    expect(await heard(page, "")).toEqual(['scores.json: {"solved":1}']);
    await page.locator("#pane-tabs, .pane-tabs").getByText("results.html").first().click({ timeout: 5000 });
    expect((await hears(page, 2)).slice(1)).toEqual(["scores.json: This page gets no data: it is not published in this conversation."]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("out of sight a page's data is not fetched, and is there when it is shown; a page that follows its own newest version has it at once", async () => {
  const id = await room();
  const scores = await publish(id, "scores.json", '{"solved":1}');
  const follow = '<meta name="agent-hub-follow" content="latest">';
  const itself = await publish(id, "results.html", results(["scores.json"], follow));
  const { page, context, errors } = await open(id);
  try {
    await frame(page).getByText("1 solved").waitFor({ timeout: 10_000 });
    let fetched = 0;
    page.on("request", (request) => void (/\/api\/files\/f_/.test(request.url()) && fetched++));
    await page.locator('#ws-rail [data-ext="search"]').click();
    await page.locator(".search-input").waitFor({ timeout: 5000 });
    for (const solved of [2, 3, 4]) await update(scores, "scores.json", `{"solved":${solved}}`);
    await Bun.sleep(1200);
    expect(fetched).toBe(0);
    await page.locator("#pane-tabs, .pane-tabs").getByText("results.html").first().click({ timeout: 5000 });
    await frame(page).getByText("4 solved").waitFor({ timeout: 10_000 });
    expect(fetched).toBe(1);

    await frame(page).locator("#filter").fill("mine");
    await update(itself, "results.html", results(["scores.json"], `${follow}<title>new</title>`));
    await page.waitForFunction(() => document.querySelectorAll(".doc-view:not(.doc-behind) iframe.doc-frame").length === 1 && document.querySelector<HTMLIFrameElement>(".doc-view iframe.doc-frame")!.srcdoc.includes("<title>new</title>"), undefined, { timeout: 10_000 });
    expect(await heard(page)).toEqual(['scores.json: {"solved":4}']);
    expect(await frame(page).locator("#filter").inputValue()).toBe("mine");
    // The page's new file was fetched, its data not again.
    expect(fetched).toBe(2);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);
