// The Live tab's State line for a coding tool that never reports busy or idle (1.2.2 new-user pass): Qwen Code and
// Grok Build said "no status reported (session started before status reporting; restart it to see more)", but their
// MCP bridge reports none at all, so a restart shows no more. They say so; another tool keeps the restart advice.
import { afterAll, beforeAll, expect } from "bun:test";
import { BusConnection } from "../../packages/client/src/connection";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { startHub, type TestHub } from "../support/hub";

let hub: TestHub;
const token = `no-status-${crypto.randomUUID()}`;
const agents: BusConnection[] = [];

beforeAll(() => {
  hub = startHub({ humans: ["carol"] });
  hub.approveAgent(token);
});
afterAll(async () => {
  for (const agent of agents) agent.close();
  await closeBrowser();
  await hub.stop();
});

/** An agent of `harness` online as `name` that reports no status, as the Qwen and Grok bridge never does. */
function join(name: string, harness: string): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  const connection = new BusConnection({ url: hub.url, host: "h", harness, name, token, onDeliver: async () => {}, onJoined: () => resolve() } as never);
  agents.push(connection);
  connection.connect();
  return promise;
}

/** The State line of `name`'s Live tab, as carol sees it. */
async function stateLine(name: string): Promise<string> {
  const { page, context, errors } = await openSite(hub, { hash: `#/to/${name}` });
  try {
    await page.getByText("Workspace").first().click({ timeout: 10_000 });
    await page.getByText("Live", { exact: true }).last().click();
    const state = page.locator(".live-info dt", { hasText: "State" }).locator("xpath=following-sibling::dd[1]");
    await state.waitFor({ timeout: 10_000 });
    expect(errors).toEqual([]);
    return (await state.textContent()) ?? "";
  } finally {
    await context.close();
  }
}

browserTest("Qwen Code and Grok Build agents' Live says the tool does not report busy or idle, without advising a restart", async () => {
  await join("qwenbox", "qwen");
  await join("grokbox", "grok");
  expect(await stateLine("qwenbox")).toBe("online · Qwen Code does not report busy or idle");
  expect(await stateLine("grokbox")).toBe("online · Grok Build does not report busy or idle");
}, 60_000);

browserTest("another tool's agent that reported no status yet keeps the advice to restart its session", async () => {
  await join("oldsession", "omp");
  expect(await stateLine("oldsession")).toBe("online · no status reported (session started before status reporting; restart it to see more)");
}, 60_000);
