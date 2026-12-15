// A checklist change made on a version someone changed meanwhile does not land on their change, and the website never
// replaces the list it shows with an older one that arrives late.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Route } from "playwright-core";
import { BusTool } from "../../packages/client/src/tool";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { connectAgent, post, startHub, type TestHub } from "../support/hub";

interface Item {
  id: string;
  text: string;
  done?: { by: string } | null;
}

let hub: TestHub;
let cwd: string;
const agents: { connection: { close(): void } }[] = [];

beforeAll(() => {
  hub = startHub({ humans: ["carol"] });
  cwd = mkdtempSync(path.join(tmpdir(), "checklist-stale-"));
});
afterAll(async () => {
  for (const a of agents) a.connection.close();
  await closeBrowser();
  await hub.stop();
  rmSync(cwd, { recursive: true, force: true });
});

/** Carol asks agent `name` for something; the agent keeps the steps as a checklist in that conversation. */
async function room(name: string) {
  const agent = await connectAgent(hub, name);
  agents.push(agent);
  const tool = new BusTool(agent.connection);
  const sent = await post(hub, "/api/messages", "carol", { from: "carol", to: `@${agent.id}`, text: "Please ship the launch" });
  const conversation: string = sent.message.conversationId;
  const api = `/api/conversations/${encodeURIComponent(conversation)}/checklist`;
  return {
    conversation,
    /** The list as the Hub has it now. */
    read: async (): Promise<{ version: number; items: Item[] }> => {
      const res = await fetch(`${hub.url}${api}`, { headers: hub.as("carol") });
      if (!res.ok) throw new Error(`checklist: ${res.status} ${await res.text()}`);
      return res.json();
    },
    /** Carol changes the list on the version she read. */
    carolEdits: (base: number, ops: unknown[]) => post(hub, `${api}/edit`, "carol", { from: "carol", base, ops }),
    /** The agent's own tool call on this conversation's checklist. */
    agentChecklist: (args: Record<string, unknown>) => tool.run({ op: "checklist", message_id: sent.message.seq, ...args } as never, cwd),
    /** Whether a request is the website loading this checklist (not a tick or an edit). */
    isLoad: (url: URL) => decodeURIComponent(url.pathname) === `/api/conversations/${conversation}/checklist`,
  };
}

async function openChecklist(conversation: string) {
  const site = await openSite(hub, { hash: `#/c/${encodeURIComponent(conversation)}` });
  // The conversation header's checklist button has no text; its id is the only stable handle.
  const button = site.page.locator("#checklist-btn:not([hidden])");
  await button.waitFor({ timeout: 10_000 });
  await button.click();
  return site;
}

test("an agent's tick on a version a person changed meanwhile does not land on the changed step_case090", async () => {
  const { read, carolEdits, agentChecklist } = await room("alpha");
  await agentChecklist({ base: 0, ops: [{ op: "add", text: "Deploy to staging" }] });
  const read1 = await read();
  const id = read1.items[0]!.id;
  // Carol rewords the agent's step; the agent, still on the version it read, ticks the step it knew.
  await carolEdits(read1.version, [{ op: "update", id, text: "Deploy to production" }]);
  // Awaited directly, not through expect().rejects: bun's .rejects runs a nested event loop that holds Playwright's events.
  const refused = await agentChecklist({ base: read1.version, tick: [id] }).then(() => false, () => true);
  expect(refused).toBe(true);

  const now = await read();
  expect(now.items.map((i) => [i.text, !!i.done])).toEqual([["Deploy to production", false]]);
}, 15_000);

browserTest("a tick on the list shown does not land on a step someone reworded meanwhile_case090", async () => {
  const { conversation, read, agentChecklist, isLoad } = await room("bravo");
  await agentChecklist({ base: 0, ops: [{ op: "add", text: "Deploy to staging" }] });
  const { page, context, errors } = await openChecklist(conversation);
  try {
    const staging = page.getByRole("checkbox", { name: "Deploy to staging" });
    await staging.waitFor({ timeout: 10_000 });

    // The page's reload of the list is slow: what carol sees is still the step before the agent reworded it.
    const held: Route[] = [];
    let holding = true;
    const reload = Promise.withResolvers<void>();
    await page.route(isLoad, (route) => {
      if (!holding || route.request().method() !== "GET") return route.continue();
      held.push(route);
      reload.resolve();
    });
    const shown = await read();
    await agentChecklist({ base: shown.version, ops: [{ op: "update", id: shown.items[0]!.id, text: "Deploy to production" }] });
    await reload.promise;

    const ticked = page.waitForResponse((r) => r.url().endsWith("/checklist/tick"), { timeout: 10_000 });
    await staging.click();
    await ticked;
    const now = await read();
    expect(now.items.map((i) => [i.text, !!i.done])).toEqual([["Deploy to production", false]]);

    // Once the list arrives, carol sees the reworded step, not ticked.
    holding = false;
    for (const route of held) await route.continue();
    const production = page.getByRole("checkbox", { name: "Deploy to production" });
    await production.waitFor({ timeout: 10_000 });
    expect(await production.isChecked()).toBe(false);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 30_000);

browserTest("an older list arriving after a newer one does not replace it on screen_case090", async () => {
  const { conversation, read, agentChecklist, isLoad } = await room("charlie");
  await agentChecklist({ base: 0, ops: [{ op: "add", text: "Write notes" }] });
  const { page, context, errors } = await openChecklist(conversation);
  try {
    await page.getByRole("checkbox", { name: "Write notes" }).waitFor({ timeout: 10_000 });

    // The page's next load of the list gets its answer from the Hub, which then reaches the page late.
    const late = Promise.withResolvers<void>();
    const answered = Promise.withResolvers<void>();
    let first = true;
    await page.route(isLoad, async (route) => {
      if (route.request().method() !== "GET" || !first) return route.continue();
      first = false;
      const response = await route.fetch();
      answered.resolve();
      await late.promise;
      await route.fulfill({ response });
    });
    await agentChecklist({ base: (await read()).version, ops: [{ op: "add", text: "Deploy" }] });
    await answered.promise;
    await agentChecklist({ base: (await read()).version, ops: [{ op: "add", text: "Tag the release" }] });
    const newest = page.getByRole("checkbox", { name: "Tag the release" });
    await newest.waitFor({ timeout: 10_000 });

    const delivered = page.waitForEvent("requestfinished", { predicate: (r) => isLoad(new URL(r.url())) && r.method() === "GET", timeout: 10_000 });
    late.resolve();
    await delivered;
    // Nothing signals that the page dropped the late answer, so give it a moment to parse and draw it if it would.
    await page.evaluate(() => new Promise((r) => setTimeout(r, 300)));
    expect(await newest.isVisible()).toBe(true);
    expect(await page.getByRole("checkbox", { name: "Deploy", exact: true }).isVisible()).toBe(true);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 30_000);
