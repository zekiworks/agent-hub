// Only unread hides the rooms with nothing new, but not one whose message waits for my
// answer in my Inbox, read or not (Ümit #49527); once that is off the Inbox, the room goes too.
import { afterAll, expect } from "bun:test";
import { writeFileSync } from "node:fs";
import path from "node:path";
import type { WebSocketRoute } from "playwright-core";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { connectAgent, post, startHub } from "../support/hub";

const box = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch: (req) => (new URL(req.url).pathname === "/needs" ? Response.json({ verdicts: { d1: { needs: true, p: 0.9 } } }) : new Response("no", { status: 404 })),
});
const hub = startHub({ humans: ["maya"], boxes: { needsbox: { url: `http://127.0.0.1:${box.port}`, role: "needs" } } });
writeFileSync(path.join(hub.dataDir, "attention-people.txt"), "maya\n");
let agent: Awaited<ReturnType<typeof connectAgent>> | undefined;
afterAll(async () => {
  agent?.connection.close();
  await closeBrowser();
  await hub.stop();
  box.stop(true);
});

browserTest("Only unread keeps a room whose message waits for my answer, and hides it once that is dealt with", async () => {
  agent = await connectAgent(hub, "alpha");
  const rooms: string[] = [];
  for (const name of ["quiet", "asked"]) {
    const { message } = await post(hub, "/api/messages", "maya", { from: "maya", to: `#${name}`, text: "welcome" });
    rooms.push(message.conversationId);
    await post(hub, `/api/conversations/${message.conversationId}/members`, "maya", { from: "maya", ids: [agent.id] });
  }
  await post(hub, "/api/messages", "maya", { from: "maya", to: "#start", text: "here" });
  await agent.connection.write({ to: "#asked" }, "@maya shall I tag the release now?", { wake: [] });
  const { page, context, errors } = await openSite(hub, { human: "maya", width: 1280, height: 800 });
  try {
    const list = page.locator("#room-list");
    const room = (name: string) => list.locator(".side-item", { hasText: name });
    // Read: both rooms opened, then another one.
    for (const name of ["asked", "quiet", "start"]) {
      await room(name).click({ timeout: 10_000 });
      await page.locator("#conv-title", { hasText: name }).waitFor({ timeout: 5000 });
      await Bun.sleep(600);
    }
    await page.locator('.ws-tool[aria-label^="Your inbox, 1 open"]').waitFor({ timeout: 10_000 });
    await page.getByRole("button", { name: "Tools", exact: true }).click();
    await page.getByRole("menuitemcheckbox", { name: /Only unread/ }).click();
    await room("quiet").waitFor({ state: "detached", timeout: 5000 });
    expect(await room("asked").count()).toBe(1);
    if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/envelope.png` });
    // Kept over a reload, which knows the Inbox only a moment later.
    const links: WebSocketRoute[] = [];
    let cut = false;
    await page.routeWebSocket(/\/ws\/viewer/, (ws) => {
      if (cut) return void ws.close();
      ws.connectToServer();
      links.push(ws);
    });
    await page.reload();
    await room("asked").waitFor({ timeout: 10_000 });
    expect(await room("quiet").count()).toBe(0);
    // Answered on another device while this page has no connection: gone once it is back (Codex #49550).
    cut = true;
    await links.at(-1)!.close();
    await post(hub, "/api/messages", "maya", { from: "maya", to: "#asked", text: "Yes, please." });
    await Bun.sleep(700);
    expect(await room("asked").count()).toBe(1);
    cut = false;
    await room("asked").waitFor({ state: "detached", timeout: 20_000 });
    // Asked again, read, and answered with the page there.
    await agent.connection.write({ to: "#asked" }, "@maya and publish it too?", { wake: [] });
    await room("asked").click({ timeout: 10_000 });
    await page.locator("#conv-title", { hasText: "asked" }).waitFor({ timeout: 5000 });
    await page.locator('.ws-tool[aria-label^="Your inbox, 1 open"]').waitFor({ timeout: 10_000 });
    await room("start").waitFor({ state: "detached", timeout: 5000 });
    await page.evaluate(() => void (location.hash = "#/c/all"));
    await Bun.sleep(800);
    expect(await room("asked").count()).toBe(1);
    await post(hub, "/api/messages", "maya", { from: "maya", to: "#asked", text: "Yes, that too." });
    await room("asked").waitFor({ state: "detached", timeout: 5000 });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 40_000);

browserTest("Only unread keeps a room with a task for myself, on a Hub without tasks or models too (Codex #49550)", async () => {
  const plain = startHub({ humans: ["maya"] });
  const { message } = await post(plain, "/api/messages", "maya", { from: "maya", to: "#garden", text: "Water the plants on Friday" });
  await post(plain, "/api/messages", "maya", { from: "maya", to: "#start", text: "here" });
  const { page, context, errors } = await openSite(plain, { human: "maya", hash: "#/c/all", width: 1280, height: 800 });
  try {
    const room = (name: string) => page.locator("#room-list .side-item", { hasText: name });
    const own = (state: "open" | "done" | "none") => post(plain, "/api/own-tasks", "maya", { from: "maya", seq: message.seq, state });
    await room("garden").waitFor({ timeout: 10_000 });
    await page.getByRole("button", { name: "Tools", exact: true }).click();
    await page.getByRole("menuitemcheckbox", { name: /Only unread/ }).click();
    await room("garden").waitFor({ state: "detached", timeout: 5000 });
    await own("open");
    await room("garden").waitFor({ timeout: 5000 });
    expect(await room("start").count()).toBe(0);
    await page.reload();
    await room("garden").waitFor({ timeout: 10_000 });
    await own("done");
    await room("garden").waitFor({ state: "detached", timeout: 5000 });
    // Done between the page's state and its connection, where no change is told.
    await own("open");
    await room("garden").waitFor({ timeout: 5000 });
    await page.routeWebSocket(/\/ws\/viewer/, async (ws) => {
      await Bun.sleep(1500);
      await own("done");
      ws.connectToServer();
    });
    await page.reload();
    await room("start").waitFor({ state: "detached", timeout: 10_000 });
    await Bun.sleep(3000);
    expect(await room("garden").count()).toBe(0);
    await own("open");
    await room("garden").waitFor({ timeout: 5000 });
    await own("none");
    await room("garden").waitFor({ state: "detached", timeout: 5000 });
    expect(errors.filter((e) => !e.includes("503"))).toEqual([]);
  } finally {
    await context.close();
    await plain.stop();
  }
}, 40_000);
