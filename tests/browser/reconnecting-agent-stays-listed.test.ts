// An agent that drops its connection for a moment stays in the sidebar's agent list (offline agents hidden, the
// default) instead of its row vanishing and the rows below jumping up.
import { afterAll, beforeAll, expect } from "bun:test";
import type { Page } from "playwright-core";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { connectAgent, post, startHub, type TestHub } from "../support/hub";

const NAMES = ["alpha", "bravo", "charlie", "delta"];
let hub: TestHub;
const agents = new Map<string, { connection: { close(): void } }>();
beforeAll(async () => {
  hub = startHub({ humans: ["carol"] });
  for (const name of NAMES) {
    agents.set(name, await connectAgent(hub, name));
    // Agents someone has talked to, as working agents are (the Hub forgets an agent nobody ever wrote to).
    await post(hub, "/api/messages", "carol", { from: "carol", to: `@${name}`, text: "hello" });
  }
});
afterAll(async () => {
  for (const a of agents.values()) a.connection.close();
  await closeBrowser();
  await hub.stop();
});

/** The test agents' names as the page shows them, top to bottom, plus the "n/m online" count. */
function shown(names: string[]): { names: string[]; online: number } {
  const seen: string[] = [];
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const t = (n.textContent ?? "").trim();
    if (names.includes(t) && n.parentElement!.offsetParent !== null && !seen.includes(t)) seen.push(t);
  }
  const count = document.body.innerText.match(/(\d+)\/\d+ online/);
  return { names: seen, online: count ? Number(count[1]) : -1 };
}

/** Waits until `ok` holds for what the page shows, then returns that. */
async function waitShown(page: Page, ok: string): Promise<{ names: string[]; online: number }> {
  const handle = await page.waitForFunction(
    ([fn, names, cond]) => {
      const s = new Function(`return (${fn})`)()(names);
      return new Function("s", `return ${cond}`)(s) ? s : false;
    },
    [shown.toString(), NAMES, ok] as const,
    { timeout: 10_000 },
  );
  return (await handle.jsonValue()) as { names: string[]; online: number };
}

browserTest("a reconnecting agent keeps its row in the agent list_case010", async () => {
  const { page, context, errors } = await openSite(hub, { width: 1280, height: 800 });
  const before = await waitShown(page, "s.names.length === 4");
  expect(before.names).toEqual(NAMES);

  // bravo's connection drops; wait until the page counts one agent fewer online.
  agents.get("bravo")!.connection.close();
  const during = await waitShown(page, `s.online === ${before.online - 1}`);
  expect(during.names).toContain("bravo");
  expect(during.names).toHaveLength(4);

  agents.set("bravo", await connectAgent(hub, "bravo"));
  const after = await waitShown(page, `s.online === ${before.online} && s.names.length === 4`);
  expect(after.names).toEqual(NAMES);
  expect(errors).toEqual([]);
  await context.close();
}, 30_000);
