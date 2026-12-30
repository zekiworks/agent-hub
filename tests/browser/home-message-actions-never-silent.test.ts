// Home message actions work in the current website. An older host must act or explain the failure.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import path from "node:path";
import type { FrameLocator, Page } from "playwright-core";
import { closeBrowser, openSite } from "../support/browser";
import { connectAgent, post, startHub, type TestHub } from "../support/hub";

const HOME_SERVER = path.join(import.meta.dir, "../../packages/status-ext/src/server.ts");

const TARGET_TEXT = "orange kettle descaling plan";
let hub: TestHub;
let home: Bun.Subprocess;
let agent: { connection: { close(): void } };
let dm = "";
let seq: number;

beforeAll(async () => {
  // Use the extension's actual HTML, styles and script, including any UI for feedback outside the update list.
  const reservation = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const url = `http://127.0.0.1:${reservation.port}`;
  hub = startHub({ humans: ["maya"], extensions: { status: url }, agentTabs: { status: "Home" } });
  const token = crypto.randomUUID();
  hub.approveAgent(token);
  const tokenFile = path.join(hub.dataDir, "status-token");
  writeFileSync(tokenFile, token);
  const env = {
    ...process.env, STATUS_PORT: String(reservation.port), BUS_URL: hub.url,
    AGENT_HUB_DATA_DIR: hub.dataDir, AGENT_HUB_TOKEN_FILE: tokenFile,
  };
  reservation.stop();
  home = Bun.spawn([process.execPath, HOME_SERVER], { env, stderr: "inherit" });
  const deadline = Date.now() + 5_000;
  while (!(await fetch(`${url}/health`).then((r) => r.ok, () => false))) {
    if (home.exitCode !== null || Date.now() > deadline) throw new Error("Status extension did not start");
    // The real subprocess starts its HTTP listener after bundling; the test clock cannot drive it.
    await Bun.sleep(50);
  }
  agent = await connectAgent(hub, "alpha");
  // The message Home refers to, in the DM with alpha but scrolled out of sight by later ones, so showing it is visible.
  const target = await post<{ message: { seq: number; conversationId: string } }>(hub, "/api/messages", "maya", { from: "maya", to: "@alpha", text: TARGET_TEXT });
  seq = target.message.seq;
  dm = target.message.conversationId;
  for (let i = 1; i <= 40; i++) await post(hub, "/api/messages", "maya", { from: "maya", to: "@alpha", text: `later note ${i}` });
});

afterAll(async () => {
  agent?.connection.close();
  await closeBrowser();
  home?.kill();
  await home?.exited;
  await hub?.stop();
});

// Only the stored update is synthetic. The sandboxed frame fetches it through the same origin as the real page.
async function serveUpdate(page: Page): Promise<void> {
  const update = { seq: 1000, at: Date.now(), text: `Worked on #${seq} today.`, files: [] };
  await page.route("**/ext/status/*/updates.json*", (route) => route.fulfill({
    headers: { "Access-Control-Allow-Origin": "*" },
    json: { agent: "alpha", updates: [update], asked: null, every: 3_600_000 },
  }));
}

// The old Hub embedded the same sandboxed frame and sent only the viewer identity. It neither advertised
// message actions nor handled them. Navigations and new tabs still go to the real signed-in Hub.
async function openLegacyHome(page: Page): Promise<FrameLocator> {
  // Its address holds a key the website signs: taken from the frame the website itself opens.
  await openHome(page);
  const src = await page.locator("iframe.agent-page").getAttribute("src");
  await page.route(`${hub.url}/`, (route) => route.fulfill({
    contentType: "text/html",
    body: `<!doctype html><iframe title="Home" width="600" height="700" class="agent-page"
      sandbox="allow-scripts allow-popups allow-popups-to-escape-sandbox" src="${src}"
      onload="this.contentWindow.postMessage({type:'agent-bus:viewer',id:'maya'}, '*')"></iframe>`,
  }), { times: 1 });
  await page.reload();
  const frame = page.frameLocator("iframe.agent-page");
  await frame.getByText(`#${seq}`, { exact: true }).waitFor({ state: "visible", timeout: 5_000 });
  return frame;
}

/** Home opened in the Workspace the way a person opens it, once it shows alpha's update; returns its frame. */
async function openHome(page: Page): Promise<FrameLocator> {
  await page.getByRole("button", { name: /Workspace/ }).click({ timeout: 10_000 });
  // Older websites list the Workspace's pages in a menu; newer ones show them as tabs.
  const item = page.getByRole("menuitem", { name: "Home", exact: true });
  const tab = page.getByText("Home", { exact: true });
  await item.or(tab).first().waitFor({ state: "visible", timeout: 10_000 });
  await ((await item.isVisible()) ? item : tab.first()).click({ timeout: 5_000 });
  const frame = page.frameLocator(`iframe[src*="/ext/status"]`).last();
  await frame.getByText(/^#\d+$/).waitFor({ state: "visible", timeout: 10_000 });
  return frame;
}

// A new failure explanation is feedback even when the host cannot offer recovery.
const advice = /\b(?:reload|refresh|re-?open|retry|try again|update (?:the |your )?(?:hub|agent hub|page|tab)|(?:choose|click|use) reply)\b|(?:^|[.!?:;]\s*|\bplease\s+)open (?:the |this )?(?:message|link|hub|agent hub)\b/i;
const failure = /\b(?:too old|outdated|out of date|stale|incompatible|unsupported|unavailable|not (?:available|supported|found|possible)|fail(?:ed|ure)?|error|unable|cannot|can['’]t|couldn['’]t|could not|didn['’]t work|went wrong)\b/i;
const explains = (text: string) => advice.test(text) || failure.test(text);

async function guidance(frame: FrameLocator): Promise<string[]> {
  const text = await frame.locator("body").innerText();
  const lines = text.split("\n").map((line) => line.trim()).filter(explains);
  const destination = `${hub.url}/#/m/${seq}`;
  const links = await frame.getByRole("link").evaluateAll((nodes, url) =>
    nodes.filter((a) => a instanceof HTMLAnchorElement && a.href === url).map((a) => a.textContent), destination);
  return [...lines, ...links.map((text) => `link: ${text}`)];
}

function watchFeedback(page: Page, frame: FrameLocator) {
  const dialogs: string[] = [];
  page.on("dialog", async (dialog) => {
    if (explains(dialog.message())) dialogs.push(dialog.message());
    await dialog.accept();
  });
  return async () => [...dialogs, ...await guidance(frame)];
}

/** Whether the message with `text` is on screen in the website, not scrolled away, covered or not loaded at all. */
async function onScreen(page: Page, text: string): Promise<boolean> {
  return page.evaluate((wanted) => {
    if (!document.body) return false; // A newly opened tab may still be loading.
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (node.textContent?.trim() !== wanted) continue;
      const el = node.parentElement!;
      const r = el.getBoundingClientRect();
      const hit = document.elementFromPoint(r.left + Math.min(r.width / 2, 20), r.top + r.height / 2);
      if (hit && (el.contains(hit) || hit.contains(el))) return true;
    }
    return false;
  }, text);
}

const replyReady = (page: Page) => page.getByText(new RegExp(`Replying to.*${TARGET_TEXT}`)).first().isVisible();

test("Home message link and ↩ act in the website without stale advice_case157", async () => {
  const { page, context } = await openSite(hub, { human: "maya", hash: `#/c/${encodeURIComponent(dm)}` });
  try {
    await serveUpdate(page);
    const frame = await openHome(page);
    const feedback = watchFeedback(page, frame);
    const before = await feedback();
    expect(await onScreen(page, TARGET_TEXT)).toBe(false);
    await frame.getByText(`#${seq}`, { exact: true }).click({ timeout: 5_000 });
    const deadline = Date.now() + 3_000;
    while (!(await onScreen(page, TARGET_TEXT)) && Date.now() < deadline) await page.waitForTimeout(100);
    expect(await onScreen(page, TARGET_TEXT)).toBe(true);
    expect(await replyReady(page)).toBe(false);
    await frame.getByRole("button", { name: /reply/i }).click({ timeout: 5_000 });
    await page.getByText(new RegExp(`Replying to.*${TARGET_TEXT}`)).first().waitFor({ state: "visible", timeout: 3_000 });
    const until = Date.now() + 2_000;
    while (Date.now() < until) {
      expect((await feedback()).filter((line) => !before.includes(line))).toEqual([]);
      await page.waitForTimeout(100);
    }
  } finally {
    await context.close();
  }
}, 30_000);

for (const action of ["link", "↩"] as const) {
  test(`Home message ${action} on an older website works or gives feedback_case157`, async () => {
    const { page, context } = await openSite(hub, { human: "maya", hash: `#/c/${encodeURIComponent(dm)}` });
    try {
      await serveUpdate(page);
      const frame = await openLegacyHome(page);
      const feedback = watchFeedback(page, frame);
      const before = await feedback();
      if (action === "link") await frame.getByText(`#${seq}`, { exact: true }).click({ timeout: 5_000 });
      else await frame.getByRole("button", { name: /reply/i }).click({ timeout: 5_000 });
      const deadline = Date.now() + 5_000;
      let outcome = "silent";
      while (Date.now() < deadline) {
        for (const tab of context.pages()) {
          if (action === "link" ? await onScreen(tab, TARGET_TEXT) : await replyReady(tab)) outcome = "acted";
        }
        if (outcome === "acted") break;
        if (await frame.owner().isVisible() && (await feedback()).some((line) => !before.includes(line))) {
          outcome = "gave feedback";
          break;
        }
        await page.waitForTimeout(100);
      }
      expect(outcome).not.toBe("silent");
    } finally {
      await context.close();
    }
  }, 30_000);
}
