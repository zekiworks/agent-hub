// An agent a person renamed shows by its new name in the Forward picker and in a group's member chips and Add list,
// where searching its new name finds it and picking it still reaches that agent.
import { afterAll, beforeAll, expect } from "bun:test";
import type { Page } from "playwright-core";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { connectAgent, post, startHub, type TestHub } from "../support/hub";

let hub: TestHub;
let dm: string;
let group: string;
const agents: { connection: { close(): void } }[] = [];

interface Conv {
  id: string;
  kind: string;
  members: string[];
}

async function conversations(): Promise<Conv[]> {
  const res = await fetch(`${hub.url}/api/state`, { headers: hub.as("maya") });
  const body: { conversations: Conv[] } = await res.json();
  return body.conversations;
}

/** The value `read` settles on: read again every 50 ms until it equals `want` or `ms` pass. The page and the Hub give no
 * event for "the list now shows it", so this polls. */
async function eventually<T>(read: () => Promise<T>, ms: number, want: T): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (Object.is(value, want) || Date.now() > end) return value;
    await Bun.sleep(50);
  }
}

const optionTexts = (page: Page): Promise<string[]> => page.getByRole("dialog").getByRole("option").allTextContents();

beforeAll(async () => {
  hub = startHub({ humans: ["maya"] });
  for (const name of ["ml-train", "scribe", "helper"]) agents.push(await connectAgent(hub, name));
  await post(hub, "/api/participants/ml-train/display-name", "maya", { value: "Trainer" });
  await post(hub, "/api/participants/scribe/display-name", "maya", { value: "Notes" });
  // A DM with the unrenamed agent (its title names nobody renamed) and a group with it and the renamed one.
  dm = (await post<{ conversation: { id: string } }>(hub, "/api/messages", "maya", { from: "maya", to: "@helper", text: "forward me" })).conversation.id;
  group = (await post<{ conversation: { id: string } }>(hub, "/api/messages", "maya", { from: "maya", to: "@{helper,ml-train}", text: "hello both" }))
    .conversation.id;
});
afterAll(async () => {
  for (const a of agents) a.connection.close();
  await closeBrowser();
  await hub.stop();
});

browserTest("Forward lists a renamed agent by its name and finds it by that name_case253", async () => {
  const { page, context } = await openSite(hub, { human: "maya", hash: `#/c/${encodeURIComponent(dm)}` });
  try {
    const action = page.locator('button[aria-label^="Forward message #"]').first();
    await action.waitFor({ state: "attached", timeout: 10_000 });
    await action.evaluate((b: HTMLElement) => b.click());
    await page.getByRole("dialog").getByRole("option").first().waitFor({ timeout: 10_000 });

    // Rows for the agents themselves (the group's row, "helper, Trainer", is a conversation, not the agent).
    const rows = await optionTexts(page);
    expect(rows.some((t) => t.includes("Trainer") && !t.includes("helper"))).toBe(true);
    expect(rows.some((t) => t.includes("Notes"))).toBe(true);
    expect(rows.filter((t) => t.includes("ml-train") && !t.includes("Trainer"))).toEqual([]);
    expect(rows.filter((t) => t.includes("scribe") && !t.includes("Notes"))).toEqual([]);

    await page.getByRole("dialog").getByRole("combobox").first().fill("trainer");
    expect(await eventually(async () => (await optionTexts(page)).filter((t) => t.includes("Trainer") && !t.includes("helper")).length, 5_000, 1)).toBe(1);

    // Picking it forwards to ml-train: the message lands in maya's DM with it.
    await page.getByRole("dialog").getByRole("option").filter({ hasText: "Trainer" }).filter({ hasNotText: "helper" }).click();
    await page.getByRole("dialog").getByRole("button", { name: /^Forward\b/ }).click();
    expect(await eventually(async () => (await conversations()).some((c) => c.kind === "dm" && c.members.includes("ml-train") && c.members.includes("maya")), 10_000, true)).toBe(true);
  } finally {
    await context.close();
  }
}, 30_000);

browserTest("group settings show a renamed agent by its name in member chips and the Add list_case253", async () => {
  const { page, context } = await openSite(hub, { human: "maya", hash: `#/c/${encodeURIComponent(group)}` });
  try {
    await page.locator("#conv-more-btn").click({ timeout: 10_000 });
    await page.getByRole("menuitem", { name: "People and agents, settings…" }).click({ timeout: 5000 });
    const dialog = page.getByRole("dialog");
    // The member chips: what follows the "Members (n)" heading.
    const heading = dialog.getByRole("heading", { name: /^Members/ });
    await heading.waitFor({ timeout: 10_000 });
    const chips = await heading.evaluate((h) => [...(h.nextElementSibling?.children ?? [])].map((c) => c.textContent ?? ""));
    expect(chips.some((t) => t.includes("Trainer"))).toBe(true);
    expect(chips.some((t) => t.includes("helper"))).toBe(true);
    expect(chips.filter((t) => t.includes("ml-train") && !t.includes("Trainer"))).toEqual([]);

    const search = dialog.getByRole("searchbox", { name: "Find a person or agent to add" }).or(dialog.getByRole("combobox", { name: "Find a person or agent to add" }));
    await search.click();
    expect(await eventually(async () => (await optionTexts(page)).some((t) => t.includes("Notes")), 5_000, true)).toBe(true);
    for (const q of ["notes", "scribe"]) {
      await search.fill(q);
      expect(await eventually(async () => (await optionTexts(page)).some((t) => t.includes("Notes")), 5_000, true)).toBe(true);
    }

    // Picking it and Add adds scribe to the group.
    await dialog.getByRole("option").filter({ hasText: "Notes" }).click();
    await dialog.getByRole("button", { name: /^Add\b/ }).click();
    expect(await eventually(async () => (await conversations()).some((c) => c.id === group && c.members.includes("scribe")), 10_000, true)).toBe(true);
  } finally {
    await context.close();
  }
}, 30_000);
