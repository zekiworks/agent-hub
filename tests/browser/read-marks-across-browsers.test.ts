// A person's browsers agree on what is unread (Can #32710: the phone showed far more unread than the desktop, each
// browser keeping its own read markers): reading on one clears the count on the other at once, and after a reload.
import { afterAll, beforeAll, expect } from "bun:test";
import type { PostMessageResponse } from "@agent-bus/protocol";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { post, startHub, type TestHub } from "../support/hub";

let hub: TestHub;
let web: string;
let design: string;
beforeAll(async () => {
  hub = startHub({ humans: ["maya", "ben"] });
  const room = async (to: string) => (await post<PostMessageResponse>(hub, "/api/messages", "maya", { from: "maya", to, text: "start", wake: [] })).conversation.id;
  web = await room("#web");
  design = await room("#design");
  for (const id of [web, design]) await post(hub, `/api/conversations/${id}/members`, "maya", { from: "maya", ids: ["ben"] });
});
afterAll(async () => {
  await closeBrowser();
  await hub.stop();
});

browserTest("what I read in one browser is read in my other browser too, at once and after a reload", async () => {
  const desktop = await openSite(hub, { human: "maya", hash: "#/c/all" });
  const phone = await openSite(hub, { human: "maya", hash: "#/c/all" });
  try {
    for (const page of [desktop.page, phone.page]) await page.locator(".conv-item", { hasText: "#web" }).waitFor({ timeout: 10_000 });
    for (let i = 1; i <= 3; i++) await post(hub, "/api/messages", "ben", { from: "ben", conversationId: web, text: `news ${i}`, wake: [] });
    const badge = (page: typeof desktop.page, room: string) => page.locator(".conv-item", { hasText: room }).locator(".badge");
    for (const page of [desktop.page, phone.page]) await badge(page, "#web").filter({ hasText: "3" }).waitFor({ timeout: 10_000 });

    // Read on the desktop: the phone's count goes.
    await desktop.page.locator(".conv-item", { hasText: "#web" }).click();
    await desktop.page.getByText("news 3").waitFor({ timeout: 10_000 });
    await badge(phone.page, "#web").waitFor({ state: "detached", timeout: 10_000 });

    // Reloaded, the phone counts from the Hub's marks: #web stays read, while what came since in #design is unread.
    await post(hub, "/api/messages", "ben", { from: "ben", conversationId: design, text: "a sketch", wake: [] });
    await phone.page.reload();
    await badge(phone.page, "#design").filter({ hasText: "1" }).waitFor({ timeout: 10_000 });
    expect(await badge(phone.page, "#web").count()).toBe(0);
    expect([...desktop.errors, ...phone.errors]).toEqual([]);
  } finally {
    await desktop.context.close();
    await phone.context.close();
  }
}, 60_000);
