// What the speech server is given to read aloud (Can #12932): the 🎤 of a voice message made it say "Tom" or "Pin".
import { expect, test } from "bun:test";
import { plain, repitch } from "../packages/server/src/speech";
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
