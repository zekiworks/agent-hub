// Replying (↩) to a checklist item several times keeps the typed draft and quotes the item only once in what is sent.
import { afterAll, beforeAll, expect } from "bun:test";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { post, startHub, type TestHub } from "../support/hub";

let hub: TestHub;
let errands: string;
const conversationOf = (r: { conversation?: { id: string }; message?: { conversationId: string }; conversationId?: string }): string =>
  (r.conversation?.id ?? r.message?.conversationId ?? r.conversationId)!;

async function messages(): Promise<{ text: string; from: string }[]> {
  const res = await fetch(`${hub.url}/api/conversations/${encodeURIComponent(errands)}/messages`, { headers: hub.as("maya") });
  return ((await res.json()) as { messages: { text: string; from: string }[] }).messages;
}

const count = (text: string, part: string) => text.split(part).length - 1;

beforeAll(async () => {
  hub = startHub({ humans: ["maya"] });
  errands = conversationOf(await post(hub, "/api/messages", "maya", { from: "maya", to: "@@errands", text: "Shopping today" }));
  const res = await fetch(`${hub.url}/api/conversations/${encodeURIComponent(errands)}/checklist`, {
    method: "PUT",
    headers: { "Content-Type": "application/json", ...hub.as("maya") },
    body: JSON.stringify({ from: "maya", text: "# Errands\n- [ ] Buy oat milk\n- [ ] Call the plumber\n" }),
  });
  if (!res.ok) throw new Error(`checklist: ${res.status} ${await res.text()}`);
});
afterAll(async () => {
  await closeBrowser();
  await hub.stop();
});

browserTest("replying to a checklist item three times keeps the draft and quotes the item once_case069", async () => {
  const { page, context, errors } = await openSite(hub, { human: "maya", hash: `#/c/${encodeURIComponent(errands)}` });
  // The conversation header's checklist button has no text; its id is the only stable handle.
  const listButton = page.locator("#checklist-btn:not([hidden])");
  await listButton.waitFor();
  await listButton.click();
  // The ↩ on the checklist's "Buy oat milk" item (messages have their own reply buttons too).
  const firstItemReply = page.getByRole("listitem").filter({ hasText: "Buy oat milk" }).getByRole("button", { name: "↩" });
  await firstItemReply.waitFor();

  const box = page.getByRole("textbox", { name: "Message" });
  await box.click();
  await page.keyboard.type("my draft");
  for (let i = 0; i < 3; i++) await firstItemReply.click();

  const before = (await messages()).length;
  // The website posts the message; wait for that request to finish, then read back what the Hub stored.
  const posted = page.waitForResponse((r) => r.request().method() === "POST" && new URL(r.url()).pathname === "/api/messages");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await posted;
  const all = await messages();
  expect(all.length).toBeGreaterThan(before);
  const sent = all.at(-1)!;
  expect(sent.from).toBe("maya");
  expect(count(sent.text, "my draft")).toBe(1);
  expect(count(sent.text, "Buy oat milk")).toBe(1);
  expect(errors).toEqual([]);
  await context.close();
}, 30_000);
