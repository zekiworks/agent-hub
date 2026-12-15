// On a phone whose browser has no suitable voice, ▶ on a message still reads it aloud, given a Hub whose host can
// make speech.
// The Hub's host has text-to-speech engines in their usual forms: an HTTP speech server at `ttsUrl` (LFM3-Audio's
// POST /tts and the OpenAI-style POST /v1/audio/speech) and the `espeak-ng` program on its PATH. Both are stand-ins
// that answer with a one-second tone and note the text they were given. The Hub runs in its own process, so the
// stand-in program is on its PATH from the start.
import { afterAll, beforeAll, expect } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import type { TestHub } from "../support/hub";

const TEXT = "Merhaba Carol, toplantı yarın saat üçte mi?";

/** One second of a 440 Hz tone, as a WAV file. */
function tone(): Uint8Array<ArrayBuffer> {
  const rate = 16000;
  const buf = new ArrayBuffer(44 + rate * 2);
  const v = new DataView(buf);
  const ascii = (at: number, s: string) => [...s].forEach((c, i) => v.setUint8(at + i, c.charCodeAt(0)));
  ascii(0, "RIFF");
  v.setUint32(4, 36 + rate * 2, true);
  ascii(8, "WAVE");
  ascii(12, "fmt ");
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, 1, true);
  v.setUint32(24, rate, true);
  v.setUint32(28, rate * 2, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  ascii(36, "data");
  v.setUint32(40, rate * 2, true);
  const samples = new Int16Array(buf, 44);
  for (let i = 0; i < rate; i++) samples[i] = Math.round(8000 * Math.sin((2 * Math.PI * 440 * i) / rate));
  return new Uint8Array(buf);
}

const scratch = mkdtempSync(path.join(tmpdir(), "read-aloud-"));
const wavPath = path.join(scratch, "tone.wav");
const espeakLog = path.join(scratch, "espeak.log");
/** Everything the speech engines were asked to say. */
const httpAsked: string[] = [];
const asked = () => [...httpAsked, readFileSync(espeakLog, "utf8")].join("\n");

let speechServer: Bun.Server<undefined>;
let hubProcess: Bun.Subprocess<"pipe", "pipe", "inherit">;
let hub: TestHub;
let conversationId = "";

/** The Hub in a child process with the stand-in espeak-ng first on its PATH; resolves with its address and carol's session. */
async function startHubProcess(ttsUrl: string): Promise<{ url: string; session: string | null; conversationId: string }> {
  const support = path.join(import.meta.dir, "../support/hub.ts");
  const code = `
    import { rmSync } from "node:fs";
    const { startHub, post } = await import(${JSON.stringify(support)});
    const hub = startHub({ humans: ["carol", "uma"], ttsUrl: ${JSON.stringify(ttsUrl)} });
    const sent = await post(hub, "/api/messages", "uma", { from: "uma", to: "@carol", text: ${JSON.stringify(TEXT)} });
    const conversationId = sent.conversation?.id ?? sent.message?.conversationId ?? sent.conversationId;
    console.log(JSON.stringify({ url: hub.url, session: hub.session("carol") ?? null, conversationId }));
    for await (const _ of Bun.stdin.stream()) {}
    await hub.stop();
    rmSync(hub.dataDir, { recursive: true, force: true });
    process.exit(0);
  `;
  hubProcess = Bun.spawn(["bun", "-e", code], {
    cwd: path.join(import.meta.dir, "../.."),
    env: { ...process.env, PATH: `${scratch}:${process.env.PATH}` },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "inherit",
  });
  const reader = hubProcess.stdout.getReader();
  let out = "";
  while (!out.includes("\n")) {
    const { value, done } = await reader.read();
    if (done) throw new Error(`the Hub process ended before it started: ${out}`);
    out += new TextDecoder().decode(value);
  }
  // Whatever it prints later is read and dropped, so a full pipe never stops it.
  void (async () => {
    while (!(await reader.read()).done);
  })();
  return JSON.parse(out.slice(0, out.indexOf("\n")));
}

beforeAll(async () => {
  const wav = tone();
  writeFileSync(wavPath, wav);
  writeFileSync(espeakLog, "");
  // espeak-ng: the text comes as arguments or, with --stdin, on stdin; the sound goes to -w FILE or to stdout.
  const espeak = path.join(scratch, "espeak-ng");
  writeFileSync(
    espeak,
    `#!/bin/sh
out=""; prev=""; stdin=""
for a in "$@"; do [ "$prev" = "-w" ] && out="$a"; [ "$a" = "--stdin" ] && stdin=1; prev="$a"; done
echo "$*" >> '${espeakLog}'
[ -n "$stdin" ] && cat >> '${espeakLog}'
if [ -n "$out" ]; then cp '${wavPath}' "$out"; else cat '${wavPath}'; fi
`,
  );
  chmodSync(espeak, 0o755);
  speechServer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const { pathname } = new URL(req.url);
      if (req.method !== "POST" || (pathname !== "/tts" && pathname !== "/v1/audio/speech")) return new Response("not found", { status: 404 });
      httpAsked.push(await req.text());
      return new Response(wav, { headers: { "Content-Type": "audio/wav" } });
    },
  });
  const started = await startHubProcess(`http://127.0.0.1:${speechServer.port}`);
  conversationId = started.conversationId;
  hub = {
    url: started.url,
    dataDir: "",
    session: () => started.session ?? undefined,
    as: (): Record<string, string> => (started.session ? { Authorization: `Bearer ${started.session}` } : {}),
    approveAgent() {},
    stop: async () => {},
  };
}, 30_000);

afterAll(async () => {
  await closeBrowser();
  hubProcess?.stdin.end();
  await hubProcess?.exited;
  speechServer?.stop(true);
  rmSync(scratch, { recursive: true, force: true });
});

/** Notes every sound the page starts, with its length in seconds, whichever way it plays it. */
const LISTEN = `
  window.__heard = [];
  const play = HTMLMediaElement.prototype.play;
  HTMLMediaElement.prototype.play = function () {
    this.addEventListener("playing", () => window.__heard.push(this.duration), { once: true });
    return play.call(this);
  };
  if (window.AudioBufferSourceNode) {
    const start = AudioBufferSourceNode.prototype.start;
    AudioBufferSourceNode.prototype.start = function (...args) {
      window.__heard.push(this.buffer ? this.buffer.duration : 0);
      return start.apply(this, args);
    };
  }`;

/** The phones' browsers: none of them can say Turkish itself. */
const PHONES: Record<string, string> = {
  "no speech synthesis at all": `
    try { delete window.speechSynthesis; } catch {}
    try { delete Window.prototype.speechSynthesis; } catch {}`,
  "no voices installed": `
    speechSynthesis.getVoices = () => [];
    speechSynthesis.speak = (u) => setTimeout(() => u.dispatchEvent(Object.assign(new Event("error"), { error: "synthesis-failed" })), 50);`,
  // Only an English voice: Turkish asked for without a voice fails as Chrome does; read with the English voice it
  // "ends" without a sound, which is no reading of a Turkish message.
  "only an English voice": `
    class Utterance extends EventTarget {
      constructor(text) { super(); this.text = text; this.lang = ""; this.voice = null; this.onend = null; this.onerror = null; }
      dispatchEvent(e) { const r = super.dispatchEvent(e); const h = this["on" + e.type]; if (h) h.call(this, e); return r; }
    }
    window.SpeechSynthesisUtterance = Utterance;
    const english = { lang: "en-US", name: "Samantha", default: true, localService: true, voiceURI: "Samantha" };
    speechSynthesis.getVoices = () => [english];
    speechSynthesis.speak = (u) => {
      const ok = !!u.voice || !String(u.lang).startsWith("tr");
      setTimeout(() => u.dispatchEvent(ok ? new Event("end") : Object.assign(new Event("error"), { error: "language-unavailable" })), 50);
    };`,
};

for (const [phone, script] of Object.entries(PHONES)) {
  browserTest(`a phone with ${phone} reads a Turkish message aloud from ▶_case023`, async () => {
    const before = asked();
    const { page, context, errors } = await openSite(hub, { phone: true, hash: `#/c/${conversationId}` });
    await context.addInitScript(LISTEN + script);
    await page.reload();

    // The message, tapped as on a phone; its "Read it aloud" button, under ⋯ where the row folds it away.
    const message = page.getByText("toplantı yarın saat üçte mi").first();
    await message.waitFor({ timeout: 10_000 });
    await message.tap();
    const speak = page.getByTitle(/^Read it aloud/).first();
    expect(await speak.waitFor({ state: "attached", timeout: 3_000 }).then(() => true, () => false)).toBe(true);
    const more = message.locator("xpath=ancestor::li[1]").locator("button", { hasText: /^⋯$/ }).first();
    if (await more.isVisible()) await more.tap({ timeout: 5_000 });
    await speak.tap({ timeout: 5_000 });

    // The message is heard: the page plays the sound the Hub made of its text.
    const heard = await page
      .waitForFunction(() => (Reflect.get(window, "__heard") as number[]).some((seconds) => seconds > 0.5), undefined, { timeout: 8_000 })
      .then(() => true, () => false);
    expect({ heard, error: heard ? "" : await page.evaluate(() => document.body.innerText.match(/.*aloud.*/i)?.[0] ?? "") }).toEqual({ heard: true, error: "" });
    expect(asked().slice(before.length)).toContain("toplantı yarın saat üçte mi");
    expect(errors).toEqual([]);
    await context.close();
  }, 30_000);
}
