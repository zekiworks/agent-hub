// On a phone whose browser has no suitable voice, ▶ on a message still reads it aloud, given a Hub whose host can
// make speech.
// Give the Hub HTTP and command-line speech fixtures. Only the two messages yield sound, of different lengths.
// Listen at the phone, not at the synthesizer: the Hub can precompute or cache audio, or use another voice.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { closeBrowser, openSite } from "../support/browser";
import type { TestHub } from "../support/hub";

const SHORT = "İyi günler!";
const LONG = "Merhaba Carol, toplantı yarın saat üçte mi?";
const phrases = ["İyi günler", "toplantı yarın saat üçte mi"];

function tone(seconds: number): Uint8Array<ArrayBuffer> {
  const rate = 16000;
  const bytes = seconds * rate * 2;
  const buf = new ArrayBuffer(44 + bytes);
  const v = new DataView(buf);
  const ascii = (at: number, s: string) => [...s].forEach((c, i) => v.setUint8(at + i, c.charCodeAt(0)));
  ascii(0, "RIFF");
  v.setUint32(4, 36 + bytes, true);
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
  v.setUint32(40, bytes, true);
  const samples = new Int16Array(buf, 44);
  for (let i = 0; i < samples.length; i++) samples[i] = Math.round(8000 * Math.sin((2 * Math.PI * 440 * i) / rate));
  return new Uint8Array(buf);
}

const scratch = mkdtempSync(path.join(tmpdir(), "read-aloud-"));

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
    await post(hub, "/api/messages", "uma", { from: "uma", to: "@carol", text: ${JSON.stringify(SHORT)} });
    const sent = await post(hub, "/api/messages", "uma", { from: "uma", to: "@carol", text: ${JSON.stringify(LONG)} });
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
  const sounds = [tone(0.8), tone(1.8)];
  sounds.forEach((wav, i) => writeFileSync(path.join(scratch, `${i}.wav`), wav));
  // espeak-ng: the text comes as arguments or, with --stdin, on stdin; the sound goes to -w FILE or to stdout.
  const espeak = path.join(scratch, "espeak-ng");
  writeFileSync(
    espeak,
    `#!/bin/sh
out=""; prev=""; stdin=""
for a in "$@"; do [ "$prev" = "-w" ] && out="$a"; [ "$a" = "--stdin" ] && stdin=1; prev="$a"; done
text="$*"
[ -n "$stdin" ] && text="$(cat)"
case "$text" in
${phrases.map((phrase, i) => `  *'${phrase}'*) wav='${scratch}/${i}.wav' ;;`).join("\n")}
  *) exit 1 ;;
esac
if [ -n "$out" ]; then cp "$wav" "$out"; else cat "$wav"; fi
`,
  );
  chmodSync(espeak, 0o755);
  speechServer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      // The speech service's route and field names are not part of the phone's contract.
      const url = new URL(req.url);
      let text = await req.text();
      const type = req.headers.get("content-type") ?? "";
      if (type.includes("application/json") && text) text = JSON.stringify(JSON.parse(text));
      if (type.includes("application/x-www-form-urlencoded")) text = [...new URLSearchParams(text).values()].join("\n");
      const input = [text, ...url.searchParams.values(), decodeURIComponent(url.pathname)].join("\n");
      const wav = sounds[phrases.findIndex((phrase) => input.includes(phrase))];
      if (!wav) return new Response("Unknown speech input", { status: 400 });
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

/** Sample actual output: a play() call, silent unlock clip or muted player isn't a reading. */
const LISTEN = `
  const meters = [];
  const connect = AudioNode.prototype.connect;
  function listen(source, output, player) {
    const meter = source.context.createAnalyser();
    connect.call(source, meter, output);
    meters.push({ meter, player, samples: new Float32Array(meter.fftSize) });
  }
  AudioNode.prototype.connect = function (target, ...args) {
    const result = connect.call(this, target, ...args);
    if (target === this.context.destination) listen(this, args[0] ?? 0);
    return result;
  };
  let capture;
  function playing() {
    if (!this.captureStream) return;
    const stream = this.captureStream();
    if (!stream.getAudioTracks().length) return;
    capture ??= new AudioContext();
    capture.resume();
    listen(capture.createMediaStreamSource(stream), 0, this);
  }
  const play = HTMLMediaElement.prototype.play;
  HTMLMediaElement.prototype.play = function () {
    this.addEventListener("playing", playing, { once: true });
    return play.call(this);
  };
  function audible({ meter, player, samples }) {
    if (player && (player.muted || !player.volume || player.paused)) return false;
    if (meter.context.state !== "running") return false;
    meter.getFloatTimeDomainData(samples);
    return samples.some(sample => Math.abs(sample) > 0.001);
  }
  function sample(now) {
    const heard = window.__heard;
    if (heard && meters.some(audible)) {
      if (heard.last) heard.ms += Math.min(100, now - heard.last);
      heard.last = now;
    }
    requestAnimationFrame(sample);
  }
  requestAnimationFrame(sample);`;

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
  test(`a phone with ${phone} reads a Turkish message aloud from ▶_case023`, async () => {
    const { page, context, errors } = await openSite(hub, { phone: true, hash: `#/c/${conversationId}` });
    await context.addInitScript(LISTEN + script);
    await page.reload();

    try {
      // Select each row independently. The longer question should be heard for longer than the greeting;
      // a fixed sound, wrong row or stale recording must not suffice. No particular voice speed is required.
      let greetingMs = 0;
      for (const phrase of phrases) {
        const message = page.getByText(phrase).first();
        await message.tap({ timeout: 10_000 });
        const row = message.locator("xpath=ancestor::li[1]");
        const more = row.locator("button", { hasText: /^⋯$/ }).first();
        if (await more.isVisible()) await more.tap({ timeout: 5_000 });
        const speak = row.getByTitle(/^Read it aloud/).or(row.getByRole("button", { name: "▶", exact: true })).first();
        expect(await speak.isVisible()).toBe(true);
        await page.evaluate(() => Reflect.set(window, "__heard", { ms: 0, last: 0 }));
        await speak.tap({ timeout: 5_000 });

        const heard = await page.waitForFunction((shortMs) => {
          const { ms, last } = Reflect.get(window, "__heard");
          return shortMs ? ms > Math.max(500, shortMs + 200) : ms > 250 && performance.now() - last > 500;
        }, greetingMs, { timeout: 8_000 }).then(() => true, () => false);
        const ms = await page.evaluate(() => Reflect.get(window, "__heard").ms);
        expect({ phrase, ms, heard }).toEqual({ phrase, ms, heard: true });
        greetingMs = ms;
      }
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  }, 30_000);
}
