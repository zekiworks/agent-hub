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
  bus = startBus({ port: 0, dataDir, humans: ["carol"], sttUrl: `http://127.0.0.1:${stt.port}` });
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
