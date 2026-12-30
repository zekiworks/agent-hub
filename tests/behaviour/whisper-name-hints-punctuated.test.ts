// The Hub's name hints help Whisper spell names without costing the voice message its capitals and punctuation.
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
// notes each time it is asked, and picks up spellings and writing style from the hints it is given, as Whisper does.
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
  "faster_whisper/__init__.py": String.raw`
import json, os, re
from types import SimpleNamespace
class _Info:
    duration = 1.0
    language = "en"
class WhisperModel:
    def __init__(self, *a, **kw): pass
    def detect_language(self, samples, **kw): return None, None, [("en", 1.0)]
    def transcribe(self, samples, *, hotwords=None, initial_prompt=None, prefix=None, **kw):
        with open(os.environ["HOTWORDS_LOG"], "a") as f: f.write(json.dumps(hotwords) + "\n")
        # faster-whisper ignores hotwords when a prefix is supplied.
        context = " ".join(part for part in (prefix or hotwords, initial_prompt) if part)
        words = re.findall(r"[\w-]+", context.casefold())
        bus = "message-bus" if "message-bus" in words else "message buzz"
        agent = "compactor" if "compactor" in words else "compact her"
        text = f"Yes, ask {bus} and {agent}. Can they ship on Friday?"
        # Bare word hints made Whisper imitate unpunctuated lowercase text.
        # A hyphen inside a name isn't prose punctuation.
        if context.strip() and not re.search(r"[,;:!?…]|\.(?!\w)", context):
            text = re.sub(r"[,?.]", "", text.lower())
        return [SimpleNamespace(text=text)], _Info()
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

test("Hub voice transcripts keep names, capitals and punctuation with Whisper hints_case207", async () => {
  scratch = mkdtempSync(path.join(tmpdir(), "stt-hints-"));
  const standins = path.join(scratch, "standins");
  mkdirSync(path.join(standins, "faster_whisper"), { recursive: true });
  for (const [name, source] of Object.entries(STANDINS)) writeFileSync(path.join(standins, name), source);
  const log = path.join(scratch, "hotwords.jsonl");
  const port = await freePort();
  stt = spawn("python3", [SERVER_PY], {
    env: { ...process.env, PYTHONPATH: standins, STT_HOST: "127.0.0.1", STT_PORT: String(port), STT_LIQUID_URL: "", STT_LANGUAGES: "en", HOTWORDS_LOG: log },
    stdio: "ignore",
  });
  const sttUrl = `http://127.0.0.1:${port}`;
  await waitHealthy(sttUrl);

  hub = startHub({ humans: ["umit"], sttUrl });
  // English is all that is spoken here, not all Whisper can write: Settings keeps its choices (Codex #42374).
  expect(await (await fetch(`${hub.url}/api/speech-languages`, { headers: hub.as("umit") })).json()).toEqual({ languages: [] });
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
  expect(transcript.text).toBe("Yes, ask message-bus and compactor. Can they ship on Friday?");

  expect(existsSync(log)).toBe(true);
  const given: (string | null)[] = readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line));

  // A recording with no voice in it is given to no model: LFM3-Audio wrote a sentence for silence (Ümit #42207).
  writeFileSync(`${log}.quiet`, "");
  const quiet = await fetch(`${sttUrl}/transcribe?language=en&english=liquid`, { method: "POST", body: new Uint8Array(2048).fill(7) });
  expect(await quiet.json()).toMatchObject({ text: "" });
  expect(readFileSync(log, "utf8").trim().split("\n").length).toBe(given.length);
}, 20_000);

test("for a Hub of English speakers the service runs without Whisper: LFM3-Audio writes, another language is refused, and its server being away is said (Ümit #42260)", async () => {
  scratch = mkdtempSync(path.join(tmpdir(), "stt-english-"));
  const standins = path.join(scratch, "standins");
  mkdirSync(path.join(standins, "faster_whisper"), { recursive: true });
  for (const [name, source] of Object.entries(STANDINS)) writeFileSync(path.join(standins, name), source);
  // Loading Whisper at all would end the service.
  writeFileSync(path.join(standins, "faster_whisper/__init__.py"), "class WhisperModel:\n    def __init__(self, *a, **kw): raise SystemExit('Whisper loaded')\n");
  // The service writes a WAV file for LFM3-Audio, which needs more of numpy than decoding does.
  writeFileSync(
    path.join(standins, "numpy.py"),
    `${STANDINS["numpy.py"]}
def clip(samples, low, high): return _Scaled()
class _Scaled:
    def __mul__(self, x): return self
    def astype(self, t): return self
    def tobytes(self): return bytes(32000)
`
  );
  let heard = "We ship on Friday.";
  const liquid = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => Response.json({ choices: [{ message: { content: heard } }] }) });
  const port = await freePort();
  stt = spawn("python3", [SERVER_PY], {
    env: { ...process.env, PYTHONPATH: standins, STT_HOST: "127.0.0.1", STT_PORT: String(port), STT_LIQUID_URL: `http://127.0.0.1:${liquid.port}`, STT_ENGLISH_ONLY: "1", HOTWORDS_LOG: path.join(scratch, "log") },
    stdio: "ignore",
  });
  const sttUrl = `http://127.0.0.1:${port}`;
  await waitHealthy(sttUrl);
  hub = startHub({ humans: ["umit"], sttUrl });
  const ask = (path: string, init?: RequestInit) => fetch(`${hub!.url}${path}`, { ...init, headers: { "Content-Type": "application/json", ...hub!.as("umit") } });
  const words = async () => {
    const res = await ask("/api/transcribe", { method: "POST", body: new Uint8Array(2048).fill(7) });
    return [res.status, await res.json()] as [number, { text?: string; error?: string }];
  };
  expect(await (await ask("/api/speech-languages")).json()).toEqual({ languages: ["en"] });
  expect(await words()).toMatchObject([200, { text: "We ship on Friday.", language: "en" }]);
  // Punctuation alone is nothing said (Codex #42608).
  heard = ". .";
  expect(await words()).toMatchObject([200, { text: "" }]);
  await ask("/api/settings", { method: "POST", body: JSON.stringify({ from: "umit", key: "voiceLanguage", value: "tr" }) });
  const [status, { error }] = await words();
  expect(status).toBe(502);
  expect(error).toContain("writes English only");
  await ask("/api/settings", { method: "POST", body: JSON.stringify({ from: "umit", key: "voiceLanguage", value: "en" }) });
  await liquid.stop(true);
  expect((await words())[1].error).toContain("LFM3-Audio server does not answer");
}, 20_000);
