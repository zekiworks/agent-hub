// Where a message goes, shown before Send (Ümit #35065: she answered in the wrong room and thread; Codex #35066): the
// message box and a banner's reply box name the room, the thread and the sub-thread, as the banner names where the
// answer came from; a reply goes only there (Codex #35131).
import { afterAll, beforeAll, expect } from "bun:test";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { connectAgent, post, startHub, type TestHub } from "../support/hub";

let hub: TestHub;
let room: string;
let bench: string;
let side: number;
let last: number;
let w4: number;
let w4Last: number;
let x5: number;
let dm: string;
let agentDm: string;
let agents: Array<{ id: string; connection: { close(): void } }> = [];

beforeAll(async () => {
  hub = startHub({ humans: ["carol", "maya", "dora"] });
  const first = await post(hub, "/api/messages", "maya", { from: "maya", to: "#decisions", text: "Weights for the decision models." });
  room = first.conversation.id;
  await post(hub, `/api/conversations/${room}/project`, "maya", { from: "maya", title: "decision models_new" });
  await post(hub, `/api/conversations/${room}/members`, "maya", { from: "maya", ids: ["carol", "dora"] });
  const root = await post(hub, "/api/messages", "maya", { from: "maya", conversationId: room, text: "The v3 plan." });
  await post(hub, `/api/messages/${root.message.seq}/title`, "maya", { from: "maya", title: "v3" });
  const agreed = await post(hub, "/api/messages", "carol", { from: "carol", replyToSeq: root.message.seq, text: "Agreed." });
  const branch = await post(hub, "/api/messages", "maya", { from: "maya", replyToSeq: agreed.message.seq, text: "Big models separately." });
  side = branch.message.seq;
  await post(hub, `/api/messages/${side}/title`, "maya", { from: "maya", title: "big models", sub: true });
  last = (await post(hub, "/api/messages", "maya", { from: "maya", replyToSeq: side, text: "Opus or Qwen?" })).message.seq;
  dm = (await post(hub, "/api/messages", "maya", { from: "maya", to: "@carol", text: "Hello." })).conversation.id;
  // A second room, and a thread "w4" in the first that moves there while carol answers in it.
  bench = (await post(hub, "/api/messages", "maya", { from: "maya", to: "#bench", text: "Bench upgrades here." })).conversation.id;
  await post(hub, `/api/conversations/${bench}/project`, "maya", { from: "maya", title: "Bench upgrades" });
  await post(hub, `/api/conversations/${bench}/members`, "maya", { from: "maya", ids: ["carol", "dora"] });
  w4 = (await post(hub, "/api/messages", "maya", { from: "maya", conversationId: room, text: "The w4 plan." })).message.seq;
  await post(hub, `/api/messages/${w4}/title`, "maya", { from: "maya", title: "w4" });
  w4Last = (await post(hub, "/api/messages", "carol", { from: "carol", replyToSeq: w4, text: "Looks right." })).message.seq;
  x5 = (await post(hub, "/api/messages", "maya", { from: "maya", conversationId: room, text: "The x5 plan." })).message.seq;
  await post(hub, `/api/messages/${x5}/title`, "maya", { from: "maya", title: "x5" });
  const x5Agreed = await post(hub, "/api/messages", "carol", { from: "carol", replyToSeq: x5, text: "Fine by me." });
  await post(hub, "/api/messages", "maya", { from: "maya", replyToSeq: x5Agreed.message.seq, text: "Which GPU for x5?" });
  // Two agents' DM, which carol may read: what she writes there goes to the group DM of the three (messages.ts).
  const [alpha, beta] = [await connectAgent(hub, "alpha"), await connectAgent(hub, "beta")];
  agents = [alpha, beta];
  agentDm = (await alpha.connection.write({ to: `@${beta.id}` }, "Status of the run?", { wake: [] })).conversation.id;
});
afterAll(async () => {
  for (const agent of agents) agent.connection.close();
  await closeBrowser();
  await hub.stop();
});

browserTest("in a sub-thread on a phone, the message box names its room, thread and sub-thread beside Send", async () => {
  const { page, context, errors } = await openSite(hub, { human: "carol", phone: true, hash: `#/c/${room}/t/${side}` });
  try {
    await page.evaluate(() => localStorage.setItem("agent-bus.threads", "1"));
    await page.reload();
    await page.getByText("Opus or Qwen?", { exact: true }).first().waitFor({ timeout: 10_000 });
    await page.waitForFunction(() => document.querySelector("#composer-dest")?.textContent?.includes("big models"), null, { timeout: 5_000 }).catch(() => {});
    // One line between 📎 and 🎤, Send still on the 390 px screen.
    const shown = await page.evaluate(() => {
      const box = (id: string) => document.getElementById(id)?.getBoundingClientRect();
      const dest = box("composer-dest");
      const voice = box("voice-btn");
      const send = box("send-btn");
      return {
        text: document.getElementById("composer-dest")?.textContent ?? null,
        oneLine: !!dest && dest.height < 24,
        beforeVoice: !!dest && !!voice && dest.right <= voice.left,
        sendOnScreen: !!send && send.right <= window.innerWidth,
      };
    });
    expect(shown).toEqual({ text: "To: #decision models_new › v3 › big models", oneLine: true, beforeVoice: true, sendOnScreen: true });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 30_000);

browserTest("an answer's banner and its reply box name the room, thread and sub-thread it is in", async () => {
  const { page, context, errors } = await openSite(hub, { human: "carol", width: 1280, height: 800, hash: `#/c/${dm}` });
  try {
    await page.getByText("Hello.", { exact: true }).first().waitFor({ timeout: 10_000 });
    // Its live socket is up once the page settles: a message posted before would come with no banner.
    await page.waitForLoadState("networkidle");
    const asked = await post(hub, "/api/messages", "maya", { from: "maya", replyToSeq: last, text: "@carol which one?" });
    const banner = page.locator(".answer-toast").filter({ hasText: "which one?" });
    await banner.waitFor({ timeout: 10_000 });
    await banner.getByTitle(/^Reply to @maya here/).click();
    await banner.locator(".answer-toast-input").waitFor({ timeout: 5_000 });
    expect({
      where: await banner.locator(".answer-toast-where").textContent(),
      dest: await banner.evaluate((el) => el.querySelector(".answer-toast-dest")?.textContent ?? null),
    }).toEqual({
      where: "↩ @maya in #decision models_new › v3 › big models",
      dest: `To: #decision models_new › v3 › big models · re #${asked.message.seq} @maya`,
    });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 30_000);

browserTest("a banner reply to a message whose thread moved meanwhile is not sent; its box names where it is now and sends there next", async () => {
  const { page, context, errors } = await openSite(hub, { human: "carol", width: 1280, height: 800, hash: `#/c/${dm}` });
  try {
    await page.getByText("Hello.", { exact: true }).first().waitFor({ timeout: 10_000 });
    // Its live socket is up once the page settles: a message posted before would come with no banner.
    await page.waitForLoadState("networkidle");
    const asked = await post(hub, "/api/messages", "maya", { from: "maya", replyToSeq: w4Last, text: "@carol ship w4?" });
    const banner = page.locator(".answer-toast").filter({ hasText: "ship w4?" });
    await banner.waitFor({ timeout: 10_000 });
    await banner.getByTitle(/^Reply to @maya here/).click();
    const input = banner.locator(".answer-toast-input");
    await input.fill("Yes, ship it.");
    const dest = () => banner.evaluate((el) => el.querySelector(".answer-toast-dest")?.textContent ?? null);
    expect(await dest()).toBe(`To: #decision models_new › w4 · re #${asked.message.seq} @maya`);
    // The thread goes to #bench while she writes: Enter sends nothing, her text stays, the box names #bench.
    await post(hub, `/api/messages/${w4}/move-thread`, "maya", { from: "maya", toConversationId: bench });
    await input.press("Enter");
    const note = banner.locator(".answer-toast-note").filter({ hasText: "Not sent" });
    await note.waitFor({ timeout: 5_000 });
    await page.waitForFunction(() => document.querySelector(".answer-toast-dest")?.textContent?.startsWith("To: #Bench upgrades"), null, { timeout: 5_000 }).catch(() => {});
    expect({ note: await note.textContent(), text: await input.inputValue(), dest: await dest() }).toEqual({
      note: `Not sent: #${asked.message.seq} moved to another conversation since you began this reply. Nothing was sent. Your text is still here.`,
      text: "Yes, ship it.",
      dest: `To: #Bench upgrades › w4 · re #${asked.message.seq} @maya`,
    });
    // Send again: it goes there, and the banner says where the Hub put it.
    await input.press("Enter");
    const sent = page.locator(".answer-toast-note").filter({ hasText: "Sent to" });
    await sent.waitFor({ timeout: 5_000 });
    expect(await sent.textContent()).toBe("Sent to #Bench upgrades › w4 ✓");
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 30_000);

browserTest("in a DM between others the message box names the group DM her message starts, not the DM", async () => {
  const { page, context, errors } = await openSite(hub, { human: "carol", width: 1280, height: 800, hash: `#/c/${agentDm}` });
  try {
    await page.getByText("Status of the run?", { exact: true }).first().waitFor({ timeout: 10_000 });
    await page.waitForFunction(() => document.getElementById("composer-dest")?.textContent?.startsWith("To: new group DM"), null, { timeout: 5_000 }).catch(() => {});
    expect(await page.evaluate(() => document.getElementById("composer-dest")?.textContent ?? null)).toMatch(/^To: new group DM with (alpha, beta|beta, alpha)$/);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 30_000);

// dora, with threads off (the phone test above turned them on for carol): the thread's messages are in the room.
browserTest("a reply from the message box whose message moved to another room meanwhile is not sent; the text stays and the box says where it went", async () => {
  const { page, context, errors } = await openSite(hub, { human: "dora", width: 1280, height: 800, hash: `#/c/${room}` });
  try {
    const message = page.locator("li").filter({ hasText: "Which GPU for x5?" }).first();
    await message.waitFor({ timeout: 10_000 });
    await message.hover();
    await message.getByTitle(/^Reply to (this|the whole) message/).click();
    const dest = () => page.evaluate(() => document.getElementById("composer-dest")?.textContent ?? null);
    const asked = (await dest()) ?? "";
    expect(asked).toMatch(/^To: #decision models_new › x5 · re #\d+ @maya$/);
    const seq = asked.match(/#(\d+)/)?.[1];
    await page.locator("#composer-input").fill("The A100.");
    await post(hub, `/api/messages/${x5}/move-thread`, "maya", { from: "maya", toConversationId: bench });
    await page.locator("#composer-input").press("Enter");
    const error = page.locator("#composer-error");
    await page.waitForFunction(() => document.getElementById("composer-error")?.textContent?.includes("is now in"), null, { timeout: 5_000 }).catch(() => {});
    expect({ error: await error.textContent(), text: await page.locator("#composer-input").inputValue(), dest: await dest() }).toEqual({
      error: `#${seq} moved to another conversation since you began this reply. Nothing was sent. #${seq} is now in #Bench upgrades › x5; your text is still here.`,
      text: "The A100.",
      dest: "To: #decision models_new",
    });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 30_000);
