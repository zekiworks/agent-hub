// The speech-to-text service keeps a transcript that is only spoken numbers, codes or versions, and still treats
// Whisper's stock silence phrases and letter-free noise loops ("6.0.0.0.0…") as no speech.
import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import path from "node:path";

const STT_DIR = path.join(import.meta.dir, "../../packages/stt");

// Imports the real service entry point with stand-ins for the audio decoder, numpy and the Whisper model (no model is
// loaded), and asks its transcript filter about each text.
const PROBE = `
import json, sys
from types import ModuleType
sys.path.insert(0, sys.argv[1])
for name in ("av", "numpy", "faster_whisper", "faster_whisper.vad"):
    sys.modules[name] = ModuleType(name)
sys.modules["numpy"].ndarray = list
sys.modules["faster_whisper"].WhisperModel = lambda *a, **kw: object()
sys.modules["faster_whisper.vad"].get_speech_timestamps = lambda samples: [{}]
import server
print(json.dumps([server.no_speech(t) for t in json.loads(sys.argv[2])]))
`;

function noSpeech(texts: string[]): boolean[] {
  const run = spawnSync("python3", ["-c", PROBE, STT_DIR, JSON.stringify(texts)], { encoding: "utf8", timeout: 20_000 });
  if (run.status !== 0) throw new Error(`probe failed: ${run.stderr}`);
  const verdicts: boolean[] = JSON.parse(run.stdout.trim().split("\n").at(-1) ?? "[]");
  return verdicts;
}

function judged(texts: string[]): Record<string, boolean | undefined> {
  const verdicts = noSpeech(texts);
  return Object.fromEntries(texts.map((t, i) => [t, verdicts[i]]));
}

test("spoken numbers, codes and versions are kept as speech_case058", () => {
  const spoken = [
    "100 000 123",
    "0532 123 45 67",
    "0532-123-4567",
    "1, 2, 3, 4",
    "2026",
    "3.14159",
    "4.7.1",
    "1 1 0 2 2 0 3 3 0 4 4 0",
    "Evet",
    "Okay, I am testing it.",
  ];
  expect(judged(spoken)).toEqual(Object.fromEntries(spoken.map((t) => [t, false])));
});

test("stock silence phrases and letter-free noise loops are still no speech_case058", () => {
  const noise = [
    "Thanks for watching!",
    "İzlediğiniz için teşekkür ederim.",
    "6.0.0.0.0.0.0.0",
    "6.0.0.0.0.0.0.0.0.0.0.0",
    "6.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0",
    "- - - - - - - -",
  ];
  expect(judged(noise)).toEqual(Object.fromEntries(noise.map((t) => [t, true])));
});
