// Ümit #47869: in the New thread window, what was missing for one choice of "Where" stood in red under the next one.
import { afterAll, beforeAll, expect } from "bun:test";
import { browserTest, openSite } from "../support/browser";
import { post, startHub } from "../support/hub";

let hub: ReturnType<typeof startHub>;
let room: string;
beforeAll(async () => {
  hub = startHub({ humans: ["maya"] });
  await post(hub, "/api/settings", "maya", { from: "maya", key: "threads", value: true });
  room = (await post(hub, "/api/messages", "maya", { from: "maya", to: "#lunch", text: "Where shall we eat?" })).message.conversationId;
});
afterAll(() => hub.stop());

browserTest("New thread: what a sub-thread misses is said in full, goes with another choice, and the thread then starts", async () => {
  const { page, context, errors } = await openSite(hub, { human: "maya", phone: true, hash: `#/c/${room}` });
  try {
    await page.getByText("Where shall we eat?").first().waitFor({ timeout: 10_000 });
    await page.locator("#conv-menu-btn").tap();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("textbox", { name: /^Title/ }).fill("Prices");
    await dialog.getByRole("radio", { name: "Inside another thread (a sub-thread)" }).check();
    // None yet.
    await dialog.getByText("No titled threads here yet.").waitFor({ timeout: 5000 });
    await dialog.getByRole("button", { name: "Start sub-thread" }).tap();
    await dialog.getByText('There is no thread to pick here. Choose "A new thread" instead.').waitFor({ timeout: 5000 });
    const { message } = await post(hub, "/api/messages", "maya", { from: "maya", to: "#lunch", text: "The corner cafe?" });
    await post(hub, `/api/messages/${message.seq}/title`, "maya", { from: "maya", title: "Places" });
    const search = dialog.getByRole("searchbox", { name: "Search the threads" });
    const places = dialog.getByRole("radio", { name: /^Places/ });
    const missing = dialog.getByText("Which thread should it go into? Pick one from the list above.");
    // A search that finds none does not say the room has none, and takes the choice it hides along (Codex #47888).
    await search.fill("places");
    await places.tap({ timeout: 5000 });
    // Nor while its list is on its way.
    const { promise: answer, resolve: give } = Promise.withResolvers<void>();
    await page.route("**/threads?*", async (route) => {
      await answer;
      await route.continue();
    });
    await search.fill("xyz");
    await dialog.getByRole("button", { name: "Start sub-thread" }).tap();
    await missing.waitFor({ timeout: 5000 });
    await Bun.sleep(600);
    give();
    await dialog.getByText("No thread has all those words.").waitFor({ timeout: 5000 });
    await dialog.getByRole("button", { name: "Start sub-thread" }).tap();
    await missing.waitFor({ timeout: 5000 });
    await search.fill("");
    await places.waitFor({ timeout: 5000 });
    expect(await missing.count()).toBe(0);
    await dialog.getByRole("button", { name: "Start sub-thread" }).tap();
    await missing.waitFor({ timeout: 5000 });
    expect(await places.isVisible()).toBe(true);
    if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/new-thread.png` });
    await dialog.getByRole("radio", { name: "A new thread in #lunch" }).check();
    expect(await dialog.locator(".composer-error").innerText()).toBe("");
    await dialog.getByRole("button", { name: "Start thread" }).tap();
    await page.waitForFunction(() => /\/t\/\d+$/.test(location.hash), undefined, { timeout: 5000 });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 30_000);
