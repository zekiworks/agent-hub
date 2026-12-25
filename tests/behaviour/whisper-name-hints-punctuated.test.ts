// When a voice message is written out through the Hub and its bundled speech-to-text service, Whisper gets the Hub's
// names as a punctuated list (not a bare run of lowercase words, which made it drop capitals and punctuation).
import { afterEach, expect, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { connectAgent, startHub, type TestHub } from "../support/hub";

const SERVER_PY = path.join(import.meta.dir, "../../packages/stt/server.py");

let hub: TestHub | undefined;
let stt: ChildProcess | undefined;
let scratch: string | undefined;
const closers: (() => void)[] = [];

afterEach(async () => {
  for (const close of closers.splice(0)) close();
  await hub?.stop();
  hub = undefined;
  stt?.kill("SIGKILL");
  stt = undefined;
  if (scratch) rmSync(scratch, { recursive: true, force: true });
  scratch = undefined;
});

// Stand-ins for the audio decoder, numpy and the Whisper model, so the real service runs without a model: the model
// records the `hotwords` it is given and "hears" one plain sentence.
const STANDINS: Record<string, string> = {
  "av.py": `
class AudioResampler:
    def __init__(self, **kw): pass
    def resample(self, frame): return [] if frame is None else [frame]
class _Frame:
    def to_ndarray(self):
        import numpy
        return numpy.ndarray([0] * 16000)
class _Streams:
    audio = [object()]
class _Container:
    streams = _Streams()
    def __enter__(self): return self
    def __exit__(self, *a): return False
    def decode(self, audio=0): yield _Frame()
def open(f): return _Container()
`,
  "numpy.py": `
class ndarray(list):
    def reshape(self, *a): return self
    def astype(self, t): return self
    def __truediv__(self, x): return self
float32 = float
def concatenate(chunks): return ndarray([v for c in chunks for v in c])
`,
  "faster_whisper/vad.py": `
import os
def get_speech_timestamps(samples): return [] if os.path.exists(os.environ["HOTWORDS_LOG"] + ".quiet") else [{"start": 0, "end": 16000}]
`,
  "faster_whisper/__init__.py": `
import json, os
class _Seg:
    text = "Hello there."
class _Info:
    duration = 1.0
    language = "en"
class WhisperModel:
    def __init__(self, *a, **kw): pass
    def detect_language(self, samples, **kw): return None, None, [("en", 1.0)]
    def transcribe(self, samples, **kw):
        with open(os.environ["HOTWORDS_LOG"], "a") as f:
            f.write(json.dumps(kw.get("hotwords")) + "\\n")
        return [_Seg()], _Info()
`,
};

function freePort(): Promise<number> {
  const { promise, resolve, reject } = Promise.withResolvers<number>();
  const server = createServer();
  server.once("error", reject);
  server.listen(0, "127.0.0.1", () => {
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    server.close(() => resolve(port));
  });
  return promise;
}

async function waitHealthy(url: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    try {
      if ((await fetch(`${url}/health`)).ok) return;
    } catch {}
    if (Date.now() > deadline) throw new Error("speech-to-text service did not start");
    // A starting Python process gives no other signal that its socket is open.
    await Bun.sleep(50);
  }
}

test("Whisper is given the Hub's names as a punctuated list, not bare words_case207", async () => {
  scratch = mkdtempSync(path.join(tmpdir(), "stt-hints-"));
  const standins = path.join(scratch, "standins");
  mkdirSync(path.join(standins, "faster_whisper"), { recursive: true });
  for (const [name, source] of Object.entries(STANDINS)) writeFileSync(path.join(standins, name), source);
  const log = path.join(scratch, "hotwords.jsonl");
  const port = await freePort();
  stt = spawn("python3", [SERVER_PY], {
    env: { ...process.env, PYTHONPATH: standins, STT_HOST: "127.0.0.1", STT_PORT: String(port), STT_LIQUID_URL: "", HOTWORDS_LOG: log },
    stdio: "ignore",
  });
  const sttUrl = `http://127.0.0.1:${port}`;
  await waitHealthy(sttUrl);

  hub = startHub({ humans: ["umit"], sttUrl });
  for (const name of ["message-bus", "compactor"]) {
    const { connection } = await connectAgent(hub, name);
    closers.push(() => connection.close());
  }

  // umit records a voice message and asks for its words, as the website does.
  const upload = await fetch(`${hub.url}/api/files?from=umit&name=voice.webm`, {
    method: "POST",
    headers: { "Content-Type": "audio/webm", ...hub.as("umit") },
    body: new Uint8Array(2048).fill(7),
  });
  expect(upload.status).toBe(200);
  const uploaded: { file: { id: string } } = await upload.json();
  const res = await fetch(`${hub.url}/api/files/${encodeURIComponent(uploaded.file.id)}/transcript`, { method: "POST", headers: hub.as("umit") });
  expect(res.status).toBe(200);
  const transcript: { text: string } = await res.json();
  expect(transcript.text).toBe("Hello there.");

  expect(existsSync(log)).toBe(true);
  const given: (string | null)[] = readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  const hint = given[0] ?? "";
  expect(hint).toContain("message-bus");
  expect(hint).toContain("compactor");
  // Names separated by commas (or semicolons) and the list closed by an end mark, like written text.
  expect(hint).toMatch(/(message-bus|compactor|umit)\s*[,;]\s*\S/i);
  expect(hint.trim()).toMatch(/[.!?]$/);

  // A recording with no voice in it is given to no model: LFM3-Audio wrote a sentence for silence (Ümit #42207).
  writeFileSync(`${log}.quiet`, "");
  const quiet = await fetch(`${sttUrl}/transcribe?language=en&english=liquid`, { method: "POST", body: new Uint8Array(2048).fill(7) });
  expect(await quiet.json()).toMatchObject({ text: "" });
  expect(readFileSync(log, "utf8").trim().split("\n").length).toBe(given.length);
}, 20_000);
