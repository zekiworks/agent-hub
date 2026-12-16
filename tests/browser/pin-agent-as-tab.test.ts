// An agent is pinned as a room is (Can #32310): the pin on its row in the list (Can #32325: the icon, no ⋯) puts my DM
// with it among the tabs above the conversation and moves it first among the agents; pressed again, it unpins.
import { afterAll, beforeAll, expect } from "bun:test";
import type { PostMessageResponse } from "@agent-bus/protocol";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { connectAgent, post, startHub, type TestHub } from "../support/hub";

let hub: TestHub;
const close: Array<() => void> = [];
let betaDm: string;

beforeAll(async () => {
  hub = startHub({ humans: ["carol"] });
  for (const name of ["alpha", "beta", "gamma"]) {
    const agent = await connectAgent(hub, name);
    close.push(() => agent.connection.close());
  }
  // Carol has written to alpha and beta; gamma she has never written to, so there is no DM to pin yet.
  await post<PostMessageResponse>(hub, "/api/messages", "carol", { from: "carol", to: "@alpha", text: "hello", wake: [] });
  betaDm = (await post<PostMessageResponse>(hub, "/api/messages", "carol", { from: "carol", to: "@beta", text: "hello", wake: [] })).conversation.id;
});

afterAll(async () => {
  for (const c of close) c();
  await closeBrowser();
  await hub.stop();
});

browserTest("an agent's pin pins it as a tab, first among the agents, and unpins it", async () => {
  const { page, context, errors } = await openSite(hub, { width: 1280 });
  try {
    const agents = page.locator("#agent-list");
    await agents.getByText("beta", { exact: true }).waitFor({ timeout: 10_000 });
    const names = () => agents.locator(".agent-item .side-item-title").allTextContents();
    expect((await names()).slice(0, 3)).toEqual(["alpha", "beta", "gamma"]);
    // Gamma has no DM with carol: no pin on its row. No ⋯ on any agent.
    expect(await agents.getByRole("button", { name: "Pin gamma as a tab" }).count()).toBe(0);
    expect(await agents.locator(".entry-btn").count()).toBe(0);

    await agents.getByRole("button", { name: "Pin beta as a tab" }).click();
    // A tab above the conversation, kept on the Hub; beta first among the agents, its pin pressed and filled.
    await page.locator(`#tab-row .tab[data-id="${betaDm}"]`).waitFor({ timeout: 10_000 });
    await page.waitForFunction(() => document.querySelector("#agent-list .agent-item .side-item-title")?.textContent === "beta", undefined, { timeout: 10_000 });
    // Each kind of icon in its own column, whether a row has a pin or not (Can #32326).
    const columns = await agents.evaluate((list) => {
      const lefts = (selector: string) => [...new Set([...list.querySelectorAll(selector)].map((e) => Math.round(e.getBoundingClientRect().left)))];
      return { filters: lefts(".agent-filter"), pins: lefts(".agent-pin") };
    });
    expect(columns.filters.length).toBe(1);
    expect(columns.pins.length).toBe(1);
    const pin = agents.getByRole("button", { name: "Unpin beta's tab" });
    expect(await pin.getAttribute("aria-pressed")).toBe("true");
    expect(await pin.locator("svg.icon-pin.icon-filled").count()).toBe(1);
    const state = (await (await fetch(`${hub.url}/api/state`, { headers: hub.as("carol") })).json()) as { conversations: Array<{ id: string; pinnedBy?: string[] }> };
    expect(state.conversations.find((c) => c.id === betaDm)?.pinnedBy).toContain("carol");

    await pin.click();
    await page.locator(`#tab-row .tab[data-id="${betaDm}"]`).waitFor({ state: "detached", timeout: 10_000 });
    await page.waitForFunction(() => document.querySelector("#agent-list .agent-item .side-item-title")?.textContent === "alpha", undefined, { timeout: 10_000 });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);
