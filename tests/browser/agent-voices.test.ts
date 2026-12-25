// Each agent is read aloud in a voice of its own, which people choose from its menu after hearing it (Ümit #42770).
import { afterAll, beforeAll, expect } from "bun:test";
import { AGENT_VOICES, agentVoice, type PostMessageResponse } from "@agent-bus/protocol";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { connectAgent, post, startHub, type TestHub } from "../support/hub";

const RATE = 24_000;
/** What the speech server was asked to say, and in which voice. */
const asked: { input: string; voice: string }[] = [];
const tts = Bun.serve({
  port: 0,
  async fetch(req) {
    asked.push((await req.json()) as { input: string; voice: string });
    const wav = new DataView(new ArrayBuffer(44 + RATE));
    const text = (at: number, s: string) => [...s].forEach((c, i) => wav.setUint8(at + i, c.charCodeAt(0)));
    text(0, "RIFF");
    wav.setUint32(4, 36 + RATE, true);
    text(8, "WAVEfmt ");
    wav.setUint32(16, 16, true);
    wav.setUint16(20, 1, true);
    wav.setUint16(22, 1, true);
    wav.setUint32(24, RATE, true);
    wav.setUint32(28, RATE * 2, true);
    wav.setUint16(32, 2, true);
    wav.setUint16(34, 16, true);
    text(36, "data");
    wav.setUint32(40, RATE, true);
    return new Response(wav.buffer);
  },
});
let hub: TestHub;
beforeAll(() => {
  hub = startHub({ humans: ["maya"], ttsUrl: `http://127.0.0.1:${tts.port}` });
});
afterAll(async () => {
  await closeBrowser();
  await hub.stop();
  tts.stop(true);
});

browserTest("an agent's voice is heard and chosen in its menu, and its messages are read in it", async () => {
  const { id, connection } = await connectAgent(hub, "scribe");
  const dm = (await post<PostMessageResponse>(hub, "/api/messages", "maya", { from: "maya", to: `@${id}`, text: "are you there?" })).message.conversationId;
  await connection.write({ to: "@maya" }, "Yes, I am here and reading the logs.", { wake: [] });
  const { page, context, errors } = await openSite(hub, { human: "maya", phone: true, hash: `#/c/${dm}` });
  try {
    const rates: number[] = [];
    await page.route("**/api/speech", async (route) => {
      const response = await route.fetch();
      const body = await response.body();
      rates.push(body.readUInt32LE(24));
      await route.fulfill({ response, body });
    });
    await page.getByText("reading the logs").waitFor({ timeout: 10_000 });
    await page.locator("#conv-more-btn").tap();
    await page.getByRole("menuitem", { name: "Voice…" }).tap();
    const dialog = page.getByRole("dialog");
    const select = dialog.getByRole("combobox");
    // Until someone chooses, the voice that follows from its name.
    expect(await select.inputValue()).toBe(agentVoice(id));
    await select.selectOption({ label: "Male 1 (lowest)" });
    await dialog.getByRole("button", { name: "Listen" }).tap();
    await page.waitForFunction(() => document.querySelector<HTMLButtonElement>("dialog[open] .dialog-actions .btn:nth-child(2)")?.disabled === false);
    expect(asked.at(-1)?.voice).toBe("male");
    if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/voice.png` });
    await select.selectOption({ label: "Male 4 (highest)" });
    await dialog.getByRole("button", { name: "Save" }).tap();
    await dialog.waitFor({ state: "detached", timeout: 5_000 });

    await page.reload();
    const said = page.locator(".msg", { hasText: "reading the logs" });
    await said.waitFor({ timeout: 10_000 });
    asked.length = rates.length = 0;
    await said.locator(".msg-speak-btn").first().evaluate((button) => (button as HTMLElement).click());
    for (let i = 0; i < 100 && rates.length === 0; i++) await Bun.sleep(50);
    expect(asked[0]).toMatchObject({ voice: "male", input: "Yes, I am here and reading the logs." });
    expect(rates[0]).toBe(Math.round(RATE * 1.11));
    expect(errors).toEqual([]);
  } finally {
    connection.close();
    await context.close();
  }
}, 40_000);

browserTest("only a person sets a voice, and only one there is; agents without one do not all sound alike", async () => {
  const { id, connection } = await connectAgent(hub, "narrator");
  const set = (headers: HeadersInit, value: string) =>
    fetch(`${hub.url}/api/participants/${id}/voice`, { method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify({ value }) });
  expect((await set(hub.as("maya"), "robot")).status).toBe(400);
  expect((await set({}, "male-1")).ok).toBe(false);
  expect((await set(hub.as("maya"), "male-1")).status).toBe(200);
  connection.close();
  const names = ["codex", "logic", "zeki", "jack", "compactor", "toolbench", "grading", "harken"];
  expect(new Set(names.map((name) => agentVoice(name))).size).toBeGreaterThan(3);
  expect(names.every((name) => AGENT_VOICES.includes(agentVoice(name)))).toBe(true);
}, 20_000);
