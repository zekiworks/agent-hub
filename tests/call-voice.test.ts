// An agent's answer as it is read in a room's call (Ümit #40622): named, short, at the call's rate, one after another,
// giving way to people, and known when it comes back through someone's microphone.
import { expect, test } from "bun:test";
import { CALL_FRAME } from "../packages/server/src/call-audio";
import { CallVoice, piecesOf, samplesOf, spokenAnswer } from "../packages/server/src/call-voice";
import { toneWav } from "./support/tone";

/** Reads until `voice` has nothing more: how many frames. */
function readAll(voice: CallVoice): number {
  const out = new Float32Array(CALL_FRAME);
  let frames = 0;
  while (voice.read(out, true)) frames++;
  return frames;
}

test("an answer begins with its agent's name, without markdown, and a long one ends at a sentence, in its language", () => {
  expect(spokenAnswer("message-bus", "**Yes**, it is `live`.")).toBe("message bus: Yes , it is live .");
  expect(spokenAnswer("codex", "")).toBe("");
  const long = spokenAnswer("codex", `First sentence. ${"And more words here. ".repeat(40)}`);
  expect(long.length).toBeLessThan(350);
  expect(long).toEndWith("And more words here. The rest is in the thread.");
  expect(spokenAnswer("codex", "Şimdi bakıyorum. ".repeat(40))).toEndWith("Şimdi bakıyorum. Devamı yazıda.");
});

test("an answer is heard from its first sentence on, while the next is still made; the only agent says no name", async () => {
  expect(spokenAnswer(undefined, "It is live.")).toBe("It is live.");
  expect(piecesOf("Yes. The build is green and it is live. The version is 1.4 now.")).toEqual(["Yes. The build is green and it is live.", "The version is 1.4 now."]);
  const asked: string[] = [];
  let second = (): void => {};
  const voice = new CallVoice(async (text) => {
    asked.push(text);
    if (asked.length === 2) await new Promise<void>((resolve) => (second = resolve));
    return toneWav(1);
  }, () => {});
  voice.answer("codex", undefined, "The build is green and it is live. The version is one point four now.");
  await Bun.sleep(20);
  const out = new Float32Array(CALL_FRAME);
  const loud = (): boolean => out.some((v) => Math.abs(v) > 0.05);
  expect([voice.read(out, true), loud()]).toEqual([true, true]);
  for (let i = 0; i < 52; i++) voice.read(out, true);
  // Between the two it is still the agent's turn, and quiet.
  expect([voice.read(out, true), loud(), voice.speaking]).toEqual([true, false, "codex"]);
  expect(voice.echoOf("the build is green and it is live", Date.now() - 500, Date.now())).toBe("codex");
  expect(voice.echoOf("the version is one point four", Date.now() - 500, Date.now())).toBeUndefined();
  second();
  await Bun.sleep(20);
  expect(Math.abs(readAll(voice) - 50)).toBeLessThan(3);
  expect(voice.speaking).toBeUndefined();
  // Given way in the middle: the rest is not even made.
  voice.answer("codex", undefined, "The build is green and it is live. The version is one point four now. And there is a third sentence here.");
  await Bun.sleep(1);
  voice.giveWay();
  expect(asked.length).toBeLessThanOrEqual(5);
});

test("a moment is asked for only until the answer is there or someone speaks, after what waits, and by nobody once it is over", async () => {
  const said: (string | undefined)[] = [];
  const voice: CallVoice = new CallVoice(async () => toneWav(0.2), () => void said.push(voice.speaking));
  voice.answer("zeki", undefined, "The build is green.");
  voice.moment("codex", "is it live?");
  await Bun.sleep(10);
  readAll(voice);
  expect(said).toEqual(["zeki", undefined, "codex", undefined]);
  said.length = 0;
  voice.moment("codex", "is it live?");
  voice.giveWay();
  voice.moment("codex", "is it live?");
  voice.answer("codex", undefined, "It is live.");
  await Bun.sleep(10);
  readAll(voice);
  expect(said).toEqual(["codex", undefined]);
  voice.stop();
  voice.moment("codex", "is it live?");
  await Bun.sleep(10);
  expect(readAll(voice)).toBe(0);
});

test("a server's WAV comes out at the call's rate, also when it did not know its size", () => {
  expect(Math.abs(samplesOf(toneWav(1)).length - 16_000)).toBeLessThan(40);
  expect(Math.abs(samplesOf(toneWav(1, 440, 24_000, 0xffffffff)).length - 16_000)).toBeLessThan(40);
  expect(samplesOf(toneWav(0.5, 440, 16_000)).length).toBe(8000);
  expect(() => samplesOf(new TextEncoder().encode("<html>not sound at all</html>").buffer as ArrayBuffer)).toThrow();
});

test("answers are read one after another once nobody speaks; one gives way to a person; a failed one is skipped", async () => {
  const said: (string | undefined)[] = [];
  const voice: CallVoice = new CallVoice(async (text) => (text.includes("broken") ? Promise.reject(new Error("no voice")) : toneWav(1)), () => void said.push(voice.speaking));
  const out = new Float32Array(CALL_FRAME);
  voice.answer("codex", "codex", "The build is green.");
  voice.answer("zeki", "zeki", "This one is broken.");
  voice.answer("jack", "jack", "I agree with that.");
  await Bun.sleep(20);
  expect(voice.read(out, false)).toBe(false);
  expect(voice.read(out, true)).toBe(true);
  expect(voice.speaking).toBe("codex");
  // Begun, it goes on through the pause's end; only someone who really speaks stops it.
  expect(voice.read(out, false)).toBe(true);
  voice.giveWay();
  expect(voice.read(out, false)).toBe(false);
  // Not even its first sentence was heard: it begins once more, but not before everyone has paused.
  expect(voice.read(out, true, false)).toBe(true);
  expect(voice.speaking).toBe("jack");
  while (voice.speaking) voice.read(out, true, false);
  expect(voice.read(out, true, false)).toBe(false);
  expect(voice.read(out, true)).toBe(true);
  expect(voice.speaking).toBe("codex");
  voice.giveWay();
  expect(readAll(voice)).toBe(0);
  expect(said).toEqual(["codex", undefined, "jack", undefined, "codex", undefined]);
});

test("one that gave way after its first sentence, or whose agent has written anew, does not begin again (call #47721)", async () => {
  const said: string[] = [];
  const voice: CallVoice = new CallVoice(async (text) => (said.push(text), toneWav(1)), () => {});
  const out = new Float32Array(CALL_FRAME);
  voice.answer("codex", undefined, "The build is green and it is live. The version is one point four now.");
  await Bun.sleep(20);
  for (let i = 0; i < 60; i++) voice.read(out, true);
  voice.giveWay();
  expect(readAll(voice)).toBe(0);
  voice.answer("codex", undefined, "The build is green.");
  await Bun.sleep(20);
  voice.read(out, true);
  voice.giveWay();
  // Once: only the newer one.
  voice.answer("codex", undefined, "No, it is red.");
  await Bun.sleep(20);
  expect(Math.abs(readAll(voice) - 50)).toBeLessThan(3);
  // The newer one was there before it gave way (Codex #47840).
  const both = new CallVoice(async () => toneWav(1), () => {});
  both.answer("codex", undefined, "The build is green.");
  await Bun.sleep(20);
  both.read(out, true);
  both.answer("codex", undefined, "Correction: it is red.");
  await Bun.sleep(20);
  both.giveWay();
  expect(Math.abs(readAll(both) - 50)).toBeLessThan(3);
  // One long sentence of which 3.2 s were heard (antigravity-benchmark #47839).
  const long = new CallVoice(async () => toneWav(5), () => {});
  long.answer("codex", undefined, "The build is green and it is live since this morning, on both Hubs.");
  await Bun.sleep(20);
  for (let i = 0; i < 160; i++) long.read(out, true);
  long.giveWay();
  expect(readAll(long)).toBe(0);
});

test("only an unbroken phrase of what was played may be an answer's echo; anything else is a person's", async () => {
  /** What `words`, heard while it was read, are taken for, after `share` of `answer` was played. */
  const heard = async (answer: string, words: string, share = 1, later = 0): Promise<string | undefined> => {
    const voice = new CallVoice(async () => toneWav(1), () => {});
    voice.answer("codex", "codex", answer);
    await Bun.sleep(5);
    const out = new Float32Array(CALL_FRAME);
    for (let i = 0; i < 50 * share && voice.read(out, true); i++);
    if (share < 1) voice.giveWay();
    const now = Date.now() + later;
    return voice.echoOf(words, now, now + 1500);
  };
  expect(await heard("The login test fails since eleven o'clock.", "the login test fails since eleven")).toBe("codex");
  expect(await heard("Deploy the new version now.", "Do NOT deploy the new version now")).toBeUndefined();
  expect(await heard("Do NOT deploy the new version now.", "Do deploy the new version now")).toBeUndefined();
  expect(await heard("It takes 50 requests a second.", "it takes 15 requests a second")).toBeUndefined();
  expect(await heard("Ready to go.", "Go go go")).toBeUndefined();
  expect(await heard("The version new is now live.", "now the new version")).toBeUndefined();
  expect(await heard("Yes, do it.", "do it")).toBeUndefined();
  // Short forms are written in full, or the other way round; what one of them denies stays denied.
  expect(await heard("One moment, I'm checking.", "One moment, I am checking.")).toBe("codex");
  expect(await heard("It is live and we cannot stop it.", "it’s live and we can't stop it")).toBe("codex");
  // Two words, though three in full.
  expect(await heard("It is live.", "It's live.")).toBeUndefined();
  expect(await heard("It is live.", "It's live ’")).toBeUndefined();
  // Codex #47840.
  expect(await heard("Zeki, I won't.", "Zeki, I will.")).toBeUndefined();
  expect(await heard("Zeki, I am not ready.", "Zeki, I am.")).toBeUndefined();
  expect(await heard("Zeki, I am not ready.", "Zeki, I am.", 0.4)).toBeUndefined();
  expect(await heard("Dış kaplama hazır.", "Diş kaplama hazır.")).toBeUndefined();
  expect(await heard("Zeki, I am never sure.", "Zeki, I'm sure.")).toBeUndefined();
  expect(await heard("We don't deploy it now.", "we do deploy it now")).toBeUndefined();
  // Never played, as someone spoke first; or long after it.
  expect(await heard("I looked at the log. Shall I restart the server now?", "restart the server now", 0.02)).toBeUndefined();
  expect(await heard("The login test fails since eleven.", "the login test fails", 1, 5000)).toBeUndefined();
});
