// A voice clip with no words in it comes back from the speech-to-text service with no text, not a subtitle credit
// such as "Altyazı M.K." that Whisper learned for silence, while a spoken clip still comes back as its words.
//
// Starts this checkout's packages/stt/server.py with the real Whisper model. Needs STT_PYTHON: a Python that has the
// service's dependencies (faster-whisper, PyAV) and the model in its Hugging Face cache, e.g.
// STT_PYTHON=~/code/agent-hub/packages/stt/.venv/bin/python. Without it the tests are skipped with a notice.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { join } from "node:path";

const python = process.env.STT_PYTHON ?? "";
if (!python) console.warn("STT_PYTHON is unset: skipping the speech-to-text tests");

let stt: Bun.Subprocess<"ignore", "ignore", "pipe"> | undefined;
let url = "";

beforeAll(async () => {
  if (!python) return;
  const listener = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const port = listener.port;
  listener.stop(true);
  const env: Record<string, string | undefined> = {
    ...process.env,
    STT_HOST: "127.0.0.1",
    STT_PORT: String(port),
    STT_THREADS: process.env.STT_THREADS ?? "8",
    HF_HUB_OFFLINE: process.env.HF_HUB_OFFLINE ?? "1",
  };
  // The service as it ships: its default model and languages, Whisper alone.
  delete env.STT_MODEL;
  delete env.STT_LANGUAGES;
  delete env.STT_LIQUID_URL;
  const child = Bun.spawn([python, "server.py"], {
    cwd: join(import.meta.dir, "..", "..", "packages", "stt"),
    env,
    stdout: "ignore",
    stderr: "pipe",
  });
  stt = child;
  // The service loads the model, says where it listens, then binds. Its stderr is read to the end: it writes a line
  // per transcription.
  let log = "";
  const announced = Promise.withResolvers<void>();
  void (async () => {
    const decoder = new TextDecoder();
    const reader = child.stderr.getReader();
    for (let read = await reader.read(); !read.done; read = await reader.read()) {
      log += decoder.decode(read.value, { stream: true });
      if (log.includes(`:${port}`)) announced.resolve();
    }
    announced.reject(new Error(`speech-to-text service exited:\n${log}`));
  })();
  await announced.promise;
  url = `http://127.0.0.1:${port}`;
  while (!(await fetch(`${url}/health`).then((res) => res.ok, () => false))) {
    if (child.exitCode !== null) throw new Error(`speech-to-text service exited:\n${log}`);
    await Bun.sleep(20); // the bind follows the log line by moments
  }
}, 180_000);

afterAll(async () => {
  stt?.kill();
  await stt?.exited;
});

async function transcribe(audio: Uint8Array<ArrayBuffer>): Promise<{ status: number; text: unknown }> {
  const res = await fetch(`${url}/transcribe`, { method: "POST", body: audio });
  return { status: res.status, text: ((await res.json()) as { text?: unknown }).text };
}

/**
 * Three seconds with no words, as 16 kHz mono 16-bit WAV: faint hiss (about -66 dBFS) and, from 0.5 s, a low hum
 * (a 120 Hz buzz swelling and fading over 0.6 s, about -26 dBFS). Plain arithmetic, so the same samples every run.
 */
function hissAndHum(): Uint8Array<ArrayBuffer> {
  const rate = 16000;
  const samples = new Float64Array(3 * rate);
  let seed = 17; // xorshift32
  for (let i = 0; i < samples.length; i++) {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    samples[i] = ((seed >>> 0) / 2 ** 32 - 0.5) * 0.0017;
  }
  // A pulse every 133 samples, smoothed twice.
  for (let i = 0, a = 0, b = 0; i < 9600; i++) {
    a += 0.15 * ((i % 133 === 0 ? 1 : 0) - a);
    b += 0.15 * (a - b);
    const swell = (4 * i * (9600 - i)) / (9600 * 9600);
    samples[8000 + i]! += 4.5 * b * swell * swell;
  }
  const wav = new DataView(new ArrayBuffer(44 + 2 * samples.length));
  const ascii = (at: number, text: string) => [...text].forEach((c, i) => wav.setUint8(at + i, c.charCodeAt(0)));
  ascii(0, "RIFF");
  wav.setUint32(4, 36 + 2 * samples.length, true);
  ascii(8, "WAVEfmt ");
  wav.setUint32(16, 16, true);
  wav.setUint16(20, 1, true); // PCM
  wav.setUint16(22, 1, true); // mono
  wav.setUint32(24, rate, true);
  wav.setUint32(28, 2 * rate, true);
  wav.setUint16(32, 2, true);
  wav.setUint16(34, 16, true);
  ascii(36, "data");
  wav.setUint32(40, 2 * samples.length, true);
  samples.forEach((v, i) => wav.setInt16(44 + 2 * i, Math.round(v * 32767), true));
  return new Uint8Array(wav.buffer);
}

test.skipIf(!python)("a voice clip with no words in it comes back with no text, not a stock phrase_case017", async () => {
  expect(await transcribe(hissAndHum())).toEqual({ status: 200, text: "" });
}, 120_000);

test.skipIf(!python)("a spoken voice clip still comes back as its words_case017", async () => {
  const { status, text } = await transcribe(Buffer.from(SPOKEN_CLIP.replace(/\s/g, ""), "base64"));
  expect(status).toBe(200);
  expect(String(text).toLowerCase().replace(/[^a-z ]/g, "")).toContain("please send the weekly report to the team before friday");
}, 120_000);

// "Please send the weekly report to the team before Friday." (3.5 s), synthesized by a text-to-speech model for this
// test, as the webm/opus a browser records.
const SPOKEN_CLIP = `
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
`;
