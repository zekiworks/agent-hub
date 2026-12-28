// What was said in a room's call, on the page (Can #46628): one quiet line in the room, and in its thread close lines with
// a name only where the speaker changes; how the words come about stands once, at the thread's top. Older calls, whose
// lines were longer, look the same.
import { afterAll, beforeAll, expect } from "bun:test";
import { chromium, type Browser } from "playwright-core";
import { BusDatabase } from "../../packages/server/src/db";
import { browserTest, chromePath } from "../support/browser";
import { post, startHub, type TestHub } from "../support/hub";

const WRITTEN = "What is said is written down here by speech-to-text, so words can be wrong";
let hub: TestHub;
let chrome: Browser;
let room = "";
let root = 0;
beforeAll(async () => {
  hub = startHub({ humans: ["can", "umit"] });
  room = (await post(hub, "/api/messages", "umit", { from: "umit", to: "#team", text: "Good morning" })).message.conversationId;
  const db = new BusDatabase(`${hub.dataDir}/message-bus.sqlite`, ["can", "umit"]);
  const write = (text: string, replyToSeq?: number): number =>
    db.insertMessage({ conversationId: room, from: "system", fromKind: "agent", text: `call> ${text}`, files: [], createdAt: Date.now(), recipients: [], wake: [], systemSource: "call", ...(replyToSeq === undefined ? {} : { replyToSeq }) } as never).seq;
  root = write(`📞 can started a call in this room. ${WRITTEN}, and nobody typed them. Agents: answer what is asked of you by name; the rest is for reading.`);
  db.setThreadTitle(room, root, "Call, 28 Dec 2026, 09:58 UTC", "system");
  write("👂 @codex is listening, asked by can: at each pause it gets a turn with what was said. Answer by replying in this thread.", root);
  for (const said of ["🎙 can: The edges are bad.", "🎙 can: Note: white helps.", "🎙 umit: I will look.", "The call ended after 1 minute."]) write(said, root);
  if (chromePath) chrome = await chromium.launch({ executablePath: chromePath });
});
afterAll(async () => {
  await chrome?.close();
  await hub.stop();
});

for (const width of [1280, 360]) {
  browserTest(`a call is one line in the room and a light transcript in its thread, at ${width} px (Can #46628)`, async () => {
    const context = await chrome.newContext({ viewport: { width, height: 800 }, isMobile: width < 640, hasTouch: width < 640 });
    try {
      for (const threads of [true, false]) {
        await post(hub, "/api/settings", "can", { from: "can", key: "threads", value: threads });
        const page = await context.newPage();
        await page.addInitScript(([session]) => (localStorage.setItem("agent-bus.session", session!), localStorage.setItem("agent-bus.profile", "can")), [hub.session("can")]);
        const shown = () => page.locator("#message-list .msg-call .msg-text").allInnerTexts();
        const lines = ["👂 @codex is listening, asked by can.", "can The edges are bad.", "Note: white helps.", "umit I will look.", "The call ended after 1 minute."];
        await page.goto(`${hub.url}/#/c/${encodeURIComponent(room)}`);
        await page.locator("#message-list .msg-call").first().waitFor({ timeout: 10_000 });
        expect(await shown()).toEqual(["📞 can started a call in this room.", ...(threads ? [] : lines)]);
        expect(await page.locator("#message-list .msg-call :is(.msg-head, .msg-quote)").filter({ visible: true }).count()).toBe(0);
        if (threads) {
          await page.evaluate((hash) => void (location.hash = hash), `#/c/${encodeURIComponent(room)}/t/${root}`);
          await page.getByText("I will look.").waitFor({ timeout: 10_000 });
          expect(await shown()).toEqual([`📞 can started a call in this room. ${WRITTEN}.`, ...lines]);
        }
        await page.close();
      }
    } finally {
      await context.close();
    }
  }, 40_000);
}
