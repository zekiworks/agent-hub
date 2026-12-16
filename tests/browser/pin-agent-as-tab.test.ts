// An agent is pinned as a room is (Can #32310): ⋯ on its row in the list → "Pin as tab" puts my DM with it among the
// tabs above the conversation, moves it first among the agents with 📌, and "Unpin tab" takes it back out.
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

browserTest("an agent's ⋯ pins it as a tab, first among the agents with 📌, and unpins it", async () => {
  const { page, context, errors } = await openSite(hub, { width: 1280 });
  try {
    const agents = page.locator("#agent-list");
    await agents.getByText("beta", { exact: true }).waitFor({ timeout: 10_000 });
    const names = () => agents.locator(".agent-item .side-item-title").allTextContents();
    expect((await names()).slice(0, 3)).toEqual(["alpha", "beta", "gamma"]);
    // Gamma has no DM with carol: no ⋯ on its row.
    expect(await agents.getByRole("button", { name: "Pin gamma as a tab" }).count()).toBe(0);

    await agents.getByRole("button", { name: "Pin beta as a tab" }).click();
    await page.getByRole("button", { name: "Pin as tab" }).click();
    // A tab above the conversation, kept on the Hub; beta first among the agents, with 📌.
    await page.locator(`#tab-row .tab[data-id="${betaDm}"]`).waitFor({ timeout: 10_000 });
    await page.waitForFunction(() => document.querySelector("#agent-list .agent-item .side-item-title")?.textContent === "beta", undefined, { timeout: 10_000 });
    expect(await agents.locator(".agent-row").first().locator(".icon-pin").count()).toBe(1);
    const state = (await (await fetch(`${hub.url}/api/state`, { headers: hub.as("carol") })).json()) as { conversations: Array<{ id: string; pinnedBy?: string[] }> };
    expect(state.conversations.find((c) => c.id === betaDm)?.pinnedBy).toContain("carol");

    await agents.getByRole("button", { name: "Pin beta as a tab" }).click();
    await page.getByRole("button", { name: "Unpin tab" }).click();
    await page.locator(`#tab-row .tab[data-id="${betaDm}"]`).waitFor({ state: "detached", timeout: 10_000 });
    await page.waitForFunction(() => document.querySelector("#agent-list .agent-item .side-item-title")?.textContent === "alpha", undefined, { timeout: 10_000 });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);
