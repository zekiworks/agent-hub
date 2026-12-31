// POST /api/transcribe: the words of audio that is not a message, for the message box written while a person talks
// (Ümit #22660, #22665, #22666).
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { BusServerHandle } from "@agent-bus/server";
import { busFetch, startBus } from "./helpers";

let dataDir = "";
let bus: BusServerHandle | undefined;
let stt: Bun.Server<undefined>;
/** What the speech-to-text service was sent: the audio's size, the Hub's names, and which English model. */
let heard: Array<{ bytes: number; hotwords: string | null; english: string | null; language: string | null }> = [];

beforeEach(() => {
  heard = [];
  stt = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const audio = await req.arrayBuffer();
      const query = new URL(req.url).searchParams;
      heard.push({ bytes: audio.byteLength, hotwords: query.get("hotwords"), english: query.get("english"), language: query.get("language") });
      return Response.json({ text: `heard ${audio.byteLength} bytes`, language: "en", duration: 1.5 });
    },
  });
  dataDir = mkdtempSync(path.join(tmpdir(), "mb-transcribe-test-"));
  bus = startBus({ port: 0, dataDir, humans: ["carol", "bob"], sttUrl: `http://127.0.0.1:${stt.port}` });
});

afterEach(() => {
  bus?.stop();
  void stt.stop(true);
  rmSync(dataDir, { recursive: true, force: true });
});

test("a person's audio so far comes back as words; nothing is stored, agents and empty bodies are refused", async () => {
  const audio = new Uint8Array(4321);
  const res = await busFetch(bus!, "/api/transcribe", { method: "POST", body: audio }, "carol");
  expect(res.status).toBe(200);
  expect(((await res.json()) as { text: string }).text).toBe("heard 4321 bytes");
  // The Hub's names go along, as for a voice message, so "codex" is written as the agent's name; English goes to
  // LFM3-Audio-2B by default (Ümit #37743), which the service uses where it has an LFM3-Audio server.
  expect(heard).toEqual([{ bytes: 4321, hotwords: expect.stringContaining("Carol"), english: "liquid", language: null }]);
  // While she still talks, the faster English model writes the words so far, in the language already found.
  expect((await busFetch(bus!, "/api/transcribe?live=1&language=en", { method: "POST", body: audio }, "carol")).status).toBe(200);
  expect(heard[1]).toMatchObject({ english: "liquid", language: "en" });
  expect((await busFetch(bus!, "/api/transcribe", { method: "POST", body: audio })).status).toBe(403);
  expect((await busFetch(bus!, "/api/transcribe", { method: "POST", body: new Uint8Array(0) }, "carol")).status).toBe(400);
  expect(heard.length).toBe(2);
});

test("a person who picked Whisper for English in Settings gets Whisper, also for the words while talking", async () => {
  const set = await busFetch(bus!, "/api/settings", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ from: "carol", key: "englishSpeech", value: "whisper" }) }, "carol");
  expect(set.status).toBe(200);
  const audio = new Uint8Array(100);
  expect((await busFetch(bus!, "/api/transcribe", { method: "POST", body: audio }, "carol")).status).toBe(200);
  expect(heard[0]).toMatchObject({ english: null });
  expect((await busFetch(bus!, "/api/transcribe?live=1", { method: "POST", body: audio }, "carol")).status).toBe(200);
  expect(heard[1]).toMatchObject({ english: null });
  // Back to the default.
  await busFetch(bus!, "/api/settings", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ from: "carol", key: "englishSpeech", value: "liquid" }) }, "carol");
  expect((await busFetch(bus!, "/api/transcribe", { method: "POST", body: audio }, "carol")).status).toBe(200);
  expect(heard[2]).toMatchObject({ english: "liquid" });
});

// "Qwen" came out as "kuven" (Ümit #49791): Whisper is told the words a person often says, before the Hub's own names.
test("the words a person often says go first to speech-to-text, for them alone", async () => {
  const set = (value: unknown, as = "carol") =>
    busFetch(bus!, "/api/settings", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ from: as, key: "speechWords", value }) }, as);
  const mine = async (as = "carol") => ((await (await busFetch(bus!, "/api/speech-words", {}, as)).json()) as { speechWords: string[] }).speechWords;
  const said = async (as = "carol") => {
    expect((await busFetch(bus!, "/api/transcribe", { method: "POST", body: new Uint8Array(10) }, as)).status).toBe(200);
    return heard.at(-1)!.hotwords!;
  };
  const before = await said();
  expect(await mine()).toEqual([]);
  // As written in Settings: one line with commas.
  const saved = await set([" Qwen,  Backgammon , qwen,,\nLiquid  Ultra "]);
  expect(await saved.json()).toEqual({ speechWords: ["Qwen", "Backgammon", "Liquid Ultra"] });
  expect(await mine()).toEqual(["Qwen", "Backgammon", "Liquid Ultra"]);
  expect(await said()).toBe(`Qwen, Backgammon, Liquid Ultra, ${before}`);
  // Nobody else has them or sees them.
  expect(await mine("bob")).toEqual([]);
  expect(await said("bob")).not.toContain("Qwen");
  const state = await (await busFetch(bus!, "/api/state", {}, "bob")).text();
  expect(state).toContain("carol");
  expect(state).not.toContain("Backgammon");
  // Another setting leaves them; too long a list and one that is no list are refused, and change nothing.
  await busFetch(bus!, "/api/settings", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ from: "carol", key: "voiceLanguage", value: "tr" }) }, "carol");
  expect((await set(["x".repeat(301)])).status).toBe(400);
  // What fits into the field fits here, though it is shown with spaces after its commas.
  const tight = Array.from({ length: 100 }, (_, i) => String.fromCharCode(97 + (i % 26)) + Math.floor(i / 26)).join(",");
  expect([tight.length <= 300, (await set([tight])).status, (await mine()).length]).toEqual([true, 200, 100]);
  expect((await set(["Qwen", "Backgammon", "Liquid Ultra"])).status).toBe(200);
  expect((await set("Qwen")).status).toBe(400);
  expect((await mine()).length).toBe(3);
  expect(await (await set([""])).json()).toEqual({ speechWords: [] });
  expect(await said()).toBe(before);
});
