// Answer banners leave every control of the open room and its message box usable, and the speech-to-text service
// returns no text when Whisper "hears" a capitalised Turkish subtitle phrase or a letter-free run like "6.0.0.0.0…".
//
// The speech half runs this checkout's packages/stt/server.py with a stand-in Whisper that writes a transcript the
// test chooses, so the service's own filtering is what is observed. Needs STT_PYTHON: a Python with the service's
// dependencies (numpy, PyAV), e.g. STT_PYTHON=~/code/agent-hub/packages/stt/.venv/bin/python; without it those tests
// are skipped with a notice.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Page } from "playwright-core";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { post, startHub, type TestHub } from "../support/hub";

// ---- banners

let hub: TestHub;
beforeAll(() => {
  hub = startHub({ humans: ["carol", "maya"] });
});
afterAll(async () => {
  await closeBrowser();
  await hub.stop();
});

/** Centres of the controls a person can use on the page now, each with whether a tap there reaches that control. */
function controls(page: Page): Promise<{ name: string; reachable: boolean }[]> {
  return page.evaluate(() => {
    const out: { name: string; reachable: boolean }[] = [];
    const all = document.querySelectorAll<HTMLElement>("button, a[href], input, textarea, select, [role=button], [tabindex]");
    all.forEach((el, i) => {
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0 || r.bottom <= 0 || r.top >= innerHeight || r.right <= 0 || r.left >= innerWidth) return;
      if (!el.checkVisibility({ visibilityProperty: true, opacityProperty: true })) return;
      const x = Math.min(Math.max(r.left + r.width / 2, 0), innerWidth - 1);
      const y = Math.min(Math.max(r.top + r.height / 2, 0), innerHeight - 1);
      const hit = document.elementFromPoint(x, y);
      const label = (el.getAttribute("aria-label") || el.getAttribute("placeholder") || el.textContent || "").trim().slice(0, 30);
      // The same control keeps its name after the banners arrive, wherever they enter the page.
      el.dataset.testControl ??= String(i);
      out.push({ name: `${el.dataset.testControl}:${el.tagName.toLowerCase()} "${label}"`, reachable: !!hit && (hit === el || el.contains(hit)) });
    });
    return out;
  });
}

const LONG = "An answer with a few lines of text that a person wants to read before deciding to open it. ".repeat(3);

// A phone, a small laptop screen, and a desktop window.
for (const [width, height, phone] of [
  [390, 850, true],
  [1024, 600, false],
  [1280, 850, false],
] as const) {
  browserTest(`answer banners leave the room's controls and the message box usable at ${width}x${height}_case057`, async () => {
    const { page, context } = await openSite(hub, { width, height, phone, hash: "#/c/all" });
    try {
      await page.getByRole("textbox").first().waitFor({ timeout: 10_000 });
      await page.waitForLoadState("networkidle");
      const before = (await controls(page)).filter((c) => c.reachable).map((c) => c.name);
      expect(before.length).toBeGreaterThan(3);

      // Three long direct answers arrive while carol has the room open (the website may stack or merge them).
      const tag = `${width}x${height}`;
      for (let i = 1; i <= 3; i++) await post(hub, "/api/messages", "maya", { from: "maya", to: "@carol", text: `${tag} answer ${i}: ${LONG}` });
      await page.getByText(`${tag} answer 3:`).first().waitFor({ timeout: 10_000 });

      const after = new Map((await controls(page)).map((c) => [c.name, c.reachable]));
      const covered = before.filter((name) => after.get(name) === false);
      expect(covered).toEqual([]);
    } finally {
      await context.close();
    }
  }, 30_000);
}

// ---- speech to text

const python = process.env.STT_PYTHON ?? "";
if (!python) console.warn("STT_PYTHON is unset: skipping the speech-to-text tests");

const service = join(import.meta.dir, "..", "..", "packages", "stt");
let scratch = "";
let stt: ChildProcess | undefined;
let url = "";

// Whisper stand-in: whatever audio it is given, it "hears" the text in the file STANDIN_TRANSCRIPT names.
const STANDIN = `
import os
from types import SimpleNamespace

class WhisperModel:
    def __init__(self, *args, **kwargs):
        pass

    def detect_language(self, samples, **kwargs):
        return "tr", 1.0, [("tr", 1.0), ("en", 0.0)]

    def transcribe(self, samples, language=None, **kwargs):
        with open(os.environ["STANDIN_TRANSCRIPT"], encoding="utf-8") as f:
            text = f.read()
        info = SimpleNamespace(language=language or "tr", duration=len(samples) / 16000)
        return iter([SimpleNamespace(text=" " + text)]), info
`;

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolve(port));
    });
  });
}

/** One second of silence as a 16 kHz mono WAV: the audio the stand-in "hears" the chosen text in. */
function silence(): Buffer<ArrayBuffer> {
  const samples = 16000;
  const wav = Buffer.alloc(44 + samples * 2);
  wav.write("RIFF", 0);
  wav.writeUInt32LE(36 + samples * 2, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(16000, 24);
  wav.writeUInt32LE(32000, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(samples * 2, 40);
  return wav;
}

beforeAll(async () => {
  if (!python) return;
  scratch = mkdtempSync(join(tmpdir(), "stt-standin-"));
  mkdirSync(join(scratch, "faster_whisper"));
  writeFileSync(join(scratch, "faster_whisper", "__init__.py"), STANDIN);
  writeFileSync(join(scratch, "faster_whisper", "vad.py"), "def get_speech_timestamps(samples): return [{}]\n");
  writeFileSync(join(scratch, "transcript.txt"), "");
  const port = await freePort();
  stt = spawn(python, ["server.py"], {
    cwd: service,
    env: {
      ...process.env,
      PYTHONPATH: scratch,
      PYTHONDONTWRITEBYTECODE: "1",
      STANDIN_TRANSCRIPT: join(scratch, "transcript.txt"),
      STT_HOST: "127.0.0.1",
      STT_PORT: String(port),
      STT_LIQUID_URL: "",
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  // The service says where it listens, then binds.
  let log = "";
  const listening = Promise.withResolvers<void>();
  stt.stderr!.on("data", (chunk: Buffer) => {
    log += chunk.toString();
    if (log.includes(`:${port}`)) listening.resolve();
  });
  stt.once("exit", (code) => listening.reject(new Error(`speech-to-text service exited (${code}):\n${log}`)));
  await listening.promise;
  url = `http://127.0.0.1:${port}`;
  for (let tries = 0; ; tries++) {
    try {
      if ((await fetch(`${url}/health`)).ok) break;
    } catch (error) {
      if (tries > 100) throw error;
      await Bun.sleep(50); // the bind follows the log line by moments
    }
  }
}, 30_000);

afterAll(async () => {
  if (stt && stt.exitCode === null) {
    const exited = new Promise((resolve) => stt!.once("exit", resolve));
    stt.kill("SIGTERM");
    await exited;
  }
  if (scratch) rmSync(scratch, { recursive: true, force: true });
});

/** The text the service returns for a voice message Whisper hears as `heard`, asked the way the bus asks. */
async function transcribeHeard(heard: string): Promise<string> {
  writeFileSync(join(scratch, "transcript.txt"), heard);
  const res = await fetch(`${url}/transcribe?hotwords=carol&hotwords=maya`, { method: "POST", body: silence() });
  expect(res.status).toBe(200);
  const body: unknown = await res.json();
  return body && typeof body === "object" && "text" in body && typeof body.text === "string" ? body.text : "";
}

test.skipIf(!python)("a capitalised Turkish subtitle phrase heard in a voice message comes back as no text_case057", async () => {
  expect(await transcribeHeard("İzlediğiniz için teşekkür ederim.")).toBe("");
  expect(await transcribeHeard("İZLEDİĞİNİZ İÇİN TEŞEKKÜR EDERİM!")).toBe("");
}, 20_000);

test.skipIf(!python)("a letter-free repeated run heard in a voice message comes back as no text_case057", async () => {
  expect(await transcribeHeard("6.0.0.0.0.0.0.0.0.0.0.0.0")).toBe("");
  expect(await transcribeHeard("6-0-0-0-0-0-0-0-0-0-0")).toBe("");
}, 20_000);

// A word said three times is speech; four or more is a fair reading of the report's "repetitive non-speech", so not checked.
test.skipIf(!python)("spoken words, numbers and a word said a few times still come back_case057", async () => {
  for (const said of ["Bir dakika lütfen.", "2026", "Evet evet evet."]) expect(await transcribeHeard(said)).toBe(said);
}, 20_000);
