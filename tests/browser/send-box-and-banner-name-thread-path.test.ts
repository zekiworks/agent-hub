// Where a message goes (Ümit #35065: she answered in the wrong room and thread; Codex #35066): the banner names the
// room, the thread and the sub-thread the answer came from, and a reply goes only there (Codex #35131). Neither the
// message box nor a banner's reply box shows a "To: room › thread" line (Ümit #35351, #35371); a refusal names the new
// place in a warning that stays until the reply is sent (Codex #35379).
import { Database } from "bun:sqlite";
import { afterAll, beforeAll, expect } from "bun:test";
import path from "node:path";
import { setRole } from "../../packages/server/src/auth";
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
let x5Ask: number;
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
  x5Ask = (await post(hub, "/api/messages", "maya", { from: "maya", replyToSeq: x5Agreed.message.seq, text: "Which GPU for x5?" })).message.seq;
  // carol's habit: "gpu room" lines go to the room itself, so one into a thread of #bench asks first (Ümit #35075).
  for (const n of ["one", "two"]) await post(hub, "/api/messages", "carol", { from: "carol", conversationId: room, text: `gpu room\n${n}` });
  // Two agents' DM, which carol may read as a universal reader but not write in: there the Hub would start a group DM of the three (messages.ts).
  const [alpha, beta] = [await connectAgent(hub, "alpha"), await connectAgent(hub, "beta")];
  agents = [alpha, beta];
  const db = new Database(path.join(hub.dataDir, "message-bus.sqlite"));
  setRole(db, "carol", "universal_reader", true);
  db.close();
  agentDm = (await alpha.connection.write({ to: `@${beta.id}` }, "Status of the run?", { wake: [] })).conversation.id;
});
afterAll(async () => {
  for (const agent of agents) agent.connection.close();
  await closeBrowser();
  await hub.stop();
});

browserTest("in a sub-thread on a phone, the message box shows no To: line, only 📎, 🎤 and Send", async () => {
  const { page, context, errors } = await openSite(hub, { human: "carol", phone: true, hash: `#/c/${room}/t/${side}` });
  try {
    await page.evaluate(() => localStorage.setItem("agent-bus.threads", "1"));
    await page.reload();
    await page.getByText("Opus or Qwen?", { exact: true }).first().waitFor({ timeout: 10_000 });
    // Ümit #35351: the "To: room › thread" line under the text went; the thread's crumb above still says where she is.
    const shown = await page.evaluate(() => {
      const tools = document.querySelector(".composer-tools");
      const send = document.getElementById("send-btn")?.getBoundingClientRect();
      return { to: !!tools?.textContent?.includes("To:"), dest: !!document.querySelector("#composer-dest, .send-dest"), sendOnScreen: !!send && send.right <= window.innerWidth };
    });
    expect(shown).toEqual({ to: false, dest: false, sendOnScreen: true });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 30_000);

browserTest("an answer's banner names the room, thread and sub-thread it is in; its reply box shows no To: line", async () => {
  const { page, context, errors } = await openSite(hub, { human: "carol", width: 1280, height: 800, hash: `#/c/${dm}` });
  try {
    await page.getByText("Hello.", { exact: true }).first().waitFor({ timeout: 10_000 });
    // Its live socket is up once the page settles: a message posted before would come with no banner.
    await page.waitForLoadState("networkidle");
    await post(hub, "/api/messages", "maya", { from: "maya", replyToSeq: last, text: "@carol which one?" });
    const banner = page.locator(".answer-toast").filter({ hasText: "which one?" });
    await banner.waitFor({ timeout: 10_000 });
    await banner.getByTitle(/^Reply to @maya here/).click();
    await banner.locator(".answer-toast-input").waitFor({ timeout: 5_000 });
    expect({
      where: await banner.locator(".answer-toast-where").textContent(),
      dest: await banner.locator(".answer-toast-dest").count(),
      to: (await banner.textContent())?.includes("To:"),
    }).toEqual({
      where: "↩ @maya in #decision models_new › v3 › big models",
      dest: 0,
      to: false,
    });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 30_000);

browserTest("a banner reply to a message whose thread moved meanwhile is not sent; Send stays locked until the new place is known, a warning names it through Cancel at the wrong-room question, and Send posts it there once", async () => {
  const { page, context, errors } = await openSite(hub, { human: "carol", width: 1280, height: 800, hash: `#/c/${dm}` });
  try {
    await page.getByText("Hello.", { exact: true }).first().waitFor({ timeout: 10_000 });
    // Its live socket is up once the page settles: a message posted before would come with no banner.
    await page.waitForLoadState("networkidle");
    const asked = (await post(hub, "/api/messages", "maya", { from: "maya", replyToSeq: w4Last, text: "@carol ship w4?" })).message.seq;
    // The wrong-room question (Ümit #35075) answered OK, Cancel, OK; and what the page posts.
    const answers = [true, false, true];
    const questions: string[] = [];
    page.on("dialog", (dialog) => {
      questions.push(dialog.message());
      void (answers.shift() ? dialog.accept() : dialog.dismiss());
    });
    const posts: string[] = [];
    page.on("request", (r) => {
      if (r.method() === "POST" && new URL(r.url()).pathname === "/api/messages") posts.push(r.postData() ?? "");
    });
    // Where the message is now, held until released (Codex #35379: Send unlocked before the Hub said where).
    const { promise: fetched, resolve: fetching } = Promise.withResolvers<void>();
    const { promise: released, resolve: release } = Promise.withResolvers<void>();
    await context.route((url) => url.pathname === `/api/messages/${asked}`, async (route) => {
      if (route.request().method() !== "GET") return route.continue();
      fetching();
      await released;
      await route.continue();
    });
    const banner = page.locator(".answer-toast").filter({ hasText: "ship w4?" });
    await banner.waitFor({ timeout: 10_000 });
    await banner.getByTitle(/^Reply to @maya here/).click();
    const input = banner.locator(".answer-toast-input");
    await input.fill("gpu room\nYes, ship it.");
    expect(await banner.locator(".answer-toast-dest").count()).toBe(0);
    // Every text its note shows, in order.
    await banner.locator(".answer-toast-note:not(.answer-toast-moved)").evaluate((note) => {
      const seen: string[] = ((window as unknown as { noteSeen: string[] }).noteSeen = []);
      new MutationObserver(() => {
        if (note.textContent) seen.push(note.textContent);
      }).observe(note, { childList: true, characterData: true, subtree: true });
    });
    const noteSeen = () => page.evaluate(() => (window as unknown as { noteSeen: string[] }).noteSeen);
    // The thread goes to #bench while she writes: Enter sends nothing, and until the Hub says where it is, the box
    // stays locked and says nothing more.
    await post(hub, `/api/messages/${w4}/move-thread`, "maya", { from: "maya", toConversationId: bench });
    await input.press("Enter");
    await fetched;
    await page.waitForTimeout(300);
    expect({
      send: await banner.locator(".answer-toast-send").isDisabled(),
      readOnly: await input.evaluate((box: HTMLTextAreaElement) => box.readOnly),
      notes: await noteSeen(),
    }).toEqual({ send: true, readOnly: true, notes: ["Sending…"] });
    release();
    const moved = banner.locator(".answer-toast-moved");
    const warning = `#${asked} moved to #Bench upgrades › w4 while you were writing; Send posts your reply there.`;
    await moved.filter({ hasText: "Bench upgrades" }).waitFor({ timeout: 5_000 });
    expect({ moved: await moved.textContent(), notes: await noteSeen(), text: await input.inputValue(), dest: await banner.locator(".answer-toast-dest").count() }).toEqual({
      moved: warning,
      notes: ["Sending…", `Not sent: #${asked} moved to another conversation since you began this reply. Nothing was sent. Your text is still here.`],
      text: "gpu room\nYes, ship it.",
      dest: 0,
    });
    // Send again; Cancel at the question: nothing goes, and the warning still names #bench.
    await input.press("Enter");
    for (let i = 0; i < 100 && questions.length < 2; i++) await page.waitForTimeout(50);
    // A moment for anything Cancel might still have sent.
    await page.waitForTimeout(300);
    expect(questions).toHaveLength(2);
    expect({ moved: await moved.textContent(), visible: await moved.isVisible(), posts: posts.length }).toEqual({ moved: warning, visible: true, posts: 1 });
    // Once more, OK: it goes there, once, and the banner says where the Hub put it.
    await input.press("Enter");
    const sent = page.locator(".answer-toast-note").filter({ hasText: "Sent to" });
    await sent.waitFor({ timeout: 5_000 });
    expect(await sent.textContent()).toBe("Sent to #Bench upgrades › w4 ✓");
    const there = (await (await fetch(`${hub.url}/api/conversations/${bench}/threads/${w4}/messages`, { headers: hub.as("carol") })).json()) as { messages: Array<{ text: string }> };
    expect({ posts: posts.length, there: there.messages.filter((m) => m.text === "gpu room\nYes, ship it.").length }).toEqual({ posts: 2, there: 1 });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 30_000);

browserTest("holding 🎤 in two agents' DM she only reads records and posts nothing, as Send sends nothing there", async () => {
  const { page, context, errors } = await openSite(hub, { human: "carol", width: 1280, height: 800, hash: `#/c/${agentDm}` });
  try {
    // A microphone with a steady tone, so a hold would record sound.
    await context.addInitScript(() => {
      const mic = async () => {
        const ac = new AudioContext();
        await ac.resume().catch(() => {});
        const dest = ac.createMediaStreamDestination();
        const osc = ac.createOscillator();
        const level = ac.createGain();
        level.gain.value = 0.5;
        osc.connect(level).connect(dest);
        osc.start();
        return dest.stream;
      };
      if (!navigator.mediaDevices) Object.defineProperty(navigator, "mediaDevices", { value: {}, configurable: true });
      (navigator.mediaDevices as { getUserMedia: unknown }).getUserMedia = mic;
    });
    await context.route((url) => /^\/api\/files\/[^/]+\/transcript$/.test(url.pathname), (route) =>
      route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ text: "the run is fine" }) }),
    );
    const posts: string[] = [];
    page.on("request", (r) => {
      if (r.method() === "POST" && ["/api/messages", "/api/files"].includes(new URL(r.url()).pathname)) posts.push(new URL(r.url()).pathname);
    });
    await page.reload();
    await page.getByText("Status of the run?", { exact: true }).first().waitFor({ timeout: 10_000 });
    // The bar above the box says she only reads here (#35351: no To: line names the group DM a message would start).
    expect(await page.locator("#nobody-bar").textContent()).toBe("You can read this because you have the universal_reader role. Only its members write here.");
    const box = (await page.getByTitle(/^Voice message/).boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.waitForTimeout(1_500);
    await page.mouse.up();
    await page.waitForTimeout(2_000);
    expect({ posts, recording: await page.locator("#voice-rec").isVisible() }).toEqual({ posts: [], recording: false });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 30_000);

// dora, with threads off (the phone test above turned them on for carol): the thread's messages are in the room.
browserTest("a reply from the message box whose message moved to another room meanwhile is not sent; the text stays and the error says where it went", async () => {
  const { page, context, errors } = await openSite(hub, { human: "dora", width: 1280, height: 800, hash: `#/c/${room}` });
  try {
    const message = page.locator("li").filter({ hasText: "Which GPU for x5?" }).first();
    await message.waitFor({ timeout: 10_000 });
    await message.hover();
    await message.getByTitle(/^Reply to (this|the whole) message/).click();
    const seq = x5Ask;
    await page.locator("#composer-input").fill("The A100.");
    await post(hub, `/api/messages/${x5}/move-thread`, "maya", { from: "maya", toConversationId: bench });
    await page.locator("#composer-input").press("Enter");
    const error = page.locator("#composer-error");
    await page.waitForFunction(() => document.getElementById("composer-error")?.textContent?.includes("is now in"), null, { timeout: 5_000 }).catch(() => {});
    expect({ error: await error.textContent(), text: await page.locator("#composer-input").inputValue(), to: (await page.locator(".composer").textContent())?.includes("To:") }).toEqual({
      error: `#${seq} moved to another conversation since you began this reply. Nothing was sent. #${seq} is now in #Bench upgrades › x5; your text is still here.`,
      text: "The A100.",
      to: false,
    });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 30_000);
