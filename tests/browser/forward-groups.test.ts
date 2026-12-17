// The forward list says what it offers (Ümit #32729: it opened on rooms, and she could not tell that people and agents
// were offered too): Rooms, People and Agents, each under its heading; the arrows and Enter skip the headings.
import { afterAll, beforeAll, expect } from "bun:test";
import type { PostMessageResponse } from "@agent-bus/protocol";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { connectAgent, post, startHub, type TestHub } from "../support/hub";

let hub: TestHub;
let note: number;
let web: string;
let agent: Awaited<ReturnType<typeof connectAgent>>;
beforeAll(async () => {
  hub = startHub({ humans: ["maya", "can"] });
  agent = await connectAgent(hub, "builder");
  await post(hub, "/api/messages", "maya", { from: "maya", to: "#design", text: "the design room" });
  const posted = await post<PostMessageResponse>(hub, "/api/messages", "maya", { from: "maya", to: "#web", text: "worth passing on" });
  note = posted.message.seq;
  web = posted.conversation.id;
});
afterAll(async () => {
  agent.connection.close();
  await closeBrowser();
  await hub.stop();
});

browserTest("the forward list has Rooms, People and Agents under headings, and the keys skip the headings", async () => {
  const { page, context, errors } = await openSite(hub, { human: "maya", hash: `#/c/${web}` });
  try {
    const button = page.locator(`button[aria-label="Forward message #${note}"]`);
    await button.waitFor({ state: "attached", timeout: 10_000 });
    await button.evaluate((b) => (b as HTMLElement).click());
    const dialog = page.getByRole("dialog");
    const list = dialog.locator(".forward-choices");
    await list.locator(".forward-choice").first().waitFor({ timeout: 5_000 });
    // Each heading, then what is under it: the message's own room leads the rooms.
    const rows = await list.evaluate((ul) =>
      [...ul.children].map((li) => (li.classList.contains("forward-group") ? `# ${li.textContent}` : (li.querySelector(".forward-label")?.textContent ?? "")))
    );
    const at = (heading: string) => rows.indexOf(`# ${heading}`);
    expect(at("Rooms")).toBe(0);
    expect(at("People")).toBeGreaterThan(at("Rooms"));
    expect(at("Agents")).toBeGreaterThan(at("People"));
    expect(rows.slice(at("People") + 1, at("Agents"))).toEqual(["@can"]);
    expect(rows.slice(at("Agents") + 1).some((label) => label.includes(agent.id))).toBe(true);
    expect(rows.slice(1, at("People"))).toEqual(expect.arrayContaining(["#design"]));
    // A typed name keeps its heading; Enter picks the highlighted person, not the heading above it.
    const search = page.getByRole("combobox", { name: "Forward to" });
    await search.fill("can");
    await list.locator(".forward-group").filter({ hasText: "Rooms" }).waitFor({ state: "detached", timeout: 5_000 });
    expect(await list.evaluate((ul) => [...ul.children].map((li) => li.textContent))).toEqual(["People", "@canhuman"]);
    await search.press("Enter");
    await dialog.locator(".member-chip", { hasText: "@can" }).waitFor({ timeout: 5_000 });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);
