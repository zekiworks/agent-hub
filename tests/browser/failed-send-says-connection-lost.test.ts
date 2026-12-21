// A message that cannot reach the Hub (the Hub is down or the network dropped the request) tells the person that the
// connection failed, in words, instead of the browser's bare "Failed to fetch" / "Load failed" / "NetworkError…", and
// keeps what they typed; a send the Hub itself refuses still shows the Hub's explanation. The website tries a send
// again for about 10 s before it says so (Ümit #38190).
import { afterAll, beforeAll, expect } from "bun:test";
import type { Page } from "playwright-core";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { startHub, type TestHub } from "../support/hub";

const TEXT = "deploy is done";
// What a person can tell from the message once the browser's own wording is taken out of it.
const NAMES_THE_CONNECTION = /offline|connect|network|reach|unreachable|hub|bus/i;

let hub: TestHub;
beforeAll(() => {
  hub = startHub({ humans: ["carol", "maya"] });
});
afterAll(async () => {
  await closeBrowser();
  await hub.stop();
});

const messageBox = (page: Page) => page.getByRole("textbox", { name: /^Message/ });

/** Carol's tab in the everyone conversation, loaded and idle. */
async function openConversation(on: TestHub): Promise<Page> {
  const { page } = await openSite(on, { hash: "#/c/all" });
  await messageBox(page).waitFor();
  await page.waitForLoadState("networkidle");
  return page;
}

/** In the page: the texts of the visible alerts other than `old`, or null when there are none. */
function newAlerts(old: string[]): string[] | null {
  const texts = [...document.querySelectorAll<HTMLElement>('[role="alert"]')]
    .filter((el) => el.checkVisibility())
    .map((el) => el.innerText.trim())
    .filter((t) => t && !old.includes(t));
  return texts.length ? texts : null;
}

/** Types TEXT, clicks Send and returns the alert that appears because of it. */
async function sendAndReadError(page: Page): Promise<string> {
  const before = (await page.evaluate(newAlerts, [])) ?? [];
  await messageBox(page).fill(TEXT);
  await page.getByRole("button", { name: "Send", exact: true }).click();
  const shown = await page.waitForFunction(newAlerts, before, { timeout: 20_000 });
  return ((await shown.jsonValue()) as string[])[0]!;
}

/** The error a person reads says the connection failed, beyond repeating the browser's raw wording. */
function expectNamesTheConnection(shown: string, raw: string): void {
  expect(shown.replace(/^TypeError:\s*/, "").trim()).not.toBe(raw);
  expect(shown.split(raw).join(" ")).toMatch(NAMES_THE_CONNECTION);
}

browserTest("sending while the Hub is down says the connection failed and keeps the text_case054", async () => {
  const down = startHub({ humans: ["carol"] });
  let stopped = false;
  try {
    const page = await openConversation(down);
    await down.stop(); // the Hub restarting, or the laptop's Wi-Fi gone
    stopped = true;
    expectNamesTheConnection(await sendAndReadError(page), "Failed to fetch");
    expect(await messageBox(page).inputValue()).toBe(TEXT);
    await page.context().close();
  } finally {
    if (!stopped) await down.stop();
  }
}, 30_000);

browserTest("sending over a dropped connection says the connection failed and keeps the text_case054", async () => {
  const page = await openConversation(hub);
  await page.route((url) => url.pathname === "/api/messages", (route) =>
    route.request().method() === "POST" ? route.abort("connectionreset") : route.continue(),
  );
  expectNamesTheConnection(await sendAndReadError(page), "Failed to fetch");
  expect(await messageBox(page).inputValue()).toBe(TEXT);
  await page.context().close();
}, 30_000);

// Safari and Firefox word the same failure differently; their fetch is stood in for by one that fails the same way.
for (const raw of ["Load failed", "NetworkError when attempting to fetch resource."]) {
  browserTest(`a send that fails with "${raw}" says the connection failed_case054`, async () => {
    const page = await openConversation(hub);
    await page.evaluate((message) => {
      const real = window.fetch;
      window.fetch = ((input, init) => {
        const url = new URL(input instanceof Request ? input.url : String(input), location.href);
        const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
        if (method === "POST" && url.pathname === "/api/messages") return Promise.reject(new TypeError(message));
        return real(input, init);
      }) as typeof window.fetch;
    }, raw);
    expectNamesTheConnection(await sendAndReadError(page), raw);
    expect(await messageBox(page).inputValue()).toBe(TEXT);
    await page.context().close();
  }, 30_000);
}

browserTest("a send the Hub refuses shows the Hub's own explanation_case054", async () => {
  const page = await openConversation(hub);
  // The send goes to a conversation that does not exist, so the Hub answers with an error of its own.
  await page.route((url) => url.pathname === "/api/messages", (route) => {
    const request = route.request();
    if (request.method() !== "POST") return route.continue();
    return route.continue({ postData: JSON.stringify({ ...request.postDataJSON(), conversationId: "nope-does-not-exist" }) });
  });
  const answer = page.waitForResponse((r) => new URL(r.url()).pathname === "/api/messages" && r.request().method() === "POST");
  const shown = await sendAndReadError(page);
  const response = await answer;
  expect(response.ok()).toBe(false);
  const { error } = (await response.json()) as { error: string };
  expect(error).toBeTruthy();
  expect(shown).toContain(error);
  expect(await messageBox(page).inputValue()).toBe(TEXT);
  await page.context().close();
}, 30_000);
