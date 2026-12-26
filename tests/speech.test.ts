// What the speech server is given to read aloud (Can #12932): the 🎤 of a voice message made it say "Tom" or "Pin".
import { expect, test } from "bun:test";
import { joined, MAX_SPEECH_CHARS, partsOf, plain, repitch, speech } from "../packages/server/src/speech";
import { toneWav } from "./support/tone";

test("emoji, markdown signs, code and links are not read aloud", () => {
  expect(plain("🎤 Please check the release notes before we tag version 2.")).toBe("Please check the release notes before we tag version 2.");
  expect(plain("👍🏽 **done** ✅ see https://example.com/x")).toBe("done see (link)");
  expect(plain("@maya the fix: ```ls -la``` ❤️")).toBe("maya the fix: (code)");
});

test("a voice's pitch is written into the format of a WAV file wherever that stands", () => {
  const plainWav = new Uint8Array(toneWav(0.1, 440, 24_000));
  // Another chunk before the format: of an even size, and of an odd one with the byte after it.
  for (const junk of [[], [4, 0, 0, 0, 1, 2, 3, 4], [3, 0, 0, 0, 1, 2, 3, 0]]) {
    const before = junk.length ? [..."JUNK"].map((c) => c.charCodeAt(0)).concat(junk) : [];
    const wav = Uint8Array.from([...plainWav.slice(0, 12), ...before, ...plainWav.slice(12)]).buffer;
    repitch(wav, 1.11);
    const format = new DataView(wav, 12 + before.length);
    expect([format.getUint32(12, true), format.getUint32(16, true)]).toEqual([26_640, 53_280]);
  }
});

test("a text that numbers in words make too long goes to the voice in parts, joined to one sound, with nothing left out", async () => {
  const asked: string[] = [];
  const tts = Bun.serve({
    port: 0,
    async fetch(req) {
      asked.push(((await req.json()) as { input: string }).input);
      return new Response(toneWav(0.1));
    },
  });
  try {
    const one = await speech("It is 628 plates.", `http://127.0.0.1:${tts.port}`, "female-1");
    expect(asked).toEqual(["It is six hundred twenty-eight plates."]);
    asked.length = 0;
    const wav = await speech("628 ".repeat(1000).trim(), `http://127.0.0.1:${tts.port}`, "female-1");
    expect(asked.length).toBe(7);
    for (const input of asked) expect(input.length).toBeLessThanOrEqual(MAX_SPEECH_CHARS);
    expect(asked.join(" ")).toBe("six hundred twenty-eight ".repeat(1000).trim());
    expect((wav.byteLength - 44) / (one.byteLength - 44)).toBe(7);
    expect(new DataView(wav).getUint32(40, true)).toBe(wav.byteLength - 44);
  } finally {
    tts.stop(true);
  }
  expect(partsOf("One is here. Two is there. Three.", 20)).toEqual(["One is here.", "Two is there. Three."]);
  expect(partsOf("a".repeat(25), 10)).toEqual(["a".repeat(10), "a".repeat(10), "a".repeat(5)]);
  expect(joined([toneWav(0.1), toneWav(0.2)]).byteLength).toBe(toneWav(0.3).byteLength);
});
