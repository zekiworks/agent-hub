// Whether speech works from end to end, tried by the installer before it is turned on (jack #46111, Ümit #46180): the
// server at the address says a made-up sentence, and the speech-to-text service the Hub will run, started as the Hub
// starts it, writes it down again with that same server. So its packages (and Whisper, where it is needed) are there
// before the Hub first starts it.
import { probe, type ProbeResult } from "./extension-probe";
import { findUv, sttCommand, sttEnv, sttSync, type ExtensionSetting } from "./extensions";

/** Whisper is 1.6 GB, once. */
const START_MS = 60 * 60_000;

export async function checkSpeech(setting: ExtensionSetting & { url: string }, say: (line: string) => void, uv = findUv()): Promise<ProbeResult> {
  if (!uv) {
    return { ok: false, reason: "this computer has no uv, the program that runs speech to text. Install it (https://docs.astral.sh/uv/getting-started/installation), then run this installer again" };
  }
  let sample = new ArrayBuffer(0);
  const voice = await probe("speech", setting.url, (sound) => (sample = sound));
  if (!voice.ok) return voice;
  say("Speech: that server can speak. Getting the speech-to-text service ready (the first time it gets about 550 MB; this can take a few minutes)…");
  const sync = Bun.spawn(sttSync(uv), { stdin: "ignore", stdout: "ignore", stderr: "pipe" });
  const said = await new Response(sync.stderr).text();
  if ((await sync.exited) !== 0) return { ok: false, reason: `uv could not install the speech-to-text service: ${lastLine(said)}` };

  const env = sttEnv(setting, freePort());
  if (!env.STT_ENGLISH_ONLY) say("Speech: starting it with Whisper for the other languages (1.6 GB, downloaded once; this can take several minutes)…");
  const vars: Record<string, string | undefined> = { ...process.env, AGENT_HUB_PARENT_PID: String(process.pid), ...env };
  for (const [name, value] of Object.entries(vars)) if (value === undefined) delete vars[name];
  const service = Bun.spawn(sttCommand(uv), { env: vars, stdin: "ignore", stdout: "ignore", stderr: "pipe" });
  const errors = new Response(service.stderr).text();
  const url = `http://127.0.0.1:${env.STT_PORT}`;
  try {
    for (const end = Date.now() + START_MS; !(await fetch(`${url}/health`).then((res) => res.ok, () => false)); await Bun.sleep(250)) {
      if (service.exitCode !== null || service.signalCode !== null) return { ok: false, reason: `the speech-to-text service did not start: ${lastLine(await errors)}` };
      if (Date.now() > end) return { ok: false, reason: "the speech-to-text service did not start within an hour" };
    }
    const res = await fetch(`${url}/transcribe?english=liquid&language=en`, { method: "POST", body: sample, signal: AbortSignal.timeout(90_000) });
    // Where Whisper runs too, it writes this when LFM3-Audio is slow: that is how the Hub will work there as well.
    const { text = "", error } = (await res.json()) as { text?: string; error?: string };
    if (!heard(text)) {
      return { ok: false, reason: `the server at ${setting.url} speaks, but does not write down what it hears${error ? `: ${error}` : text ? ` (it wrote "${text.slice(0, 80)}")` : ""}` };
    }
    return { ok: true };
  } catch (error) {
    return { ok: false, reason: `the speech-to-text service gave no answer: ${error instanceof Error ? error.message : String(error)}` };
  } finally {
    service.kill();
    await service.exited;
  }
}

/** The middle of SPOKEN, in order: single words of it may come up in anything (Codex #46230). */
const heard = (text: string): boolean => / checkout page works? /.test(` ${text.toLowerCase().replace(/[^a-z]+/g, " ")} `.replace(/ check out /g, " checkout "));

const lastLine = (text: string): string => text.trim().split("\n").at(-1)?.trim() || "it said nothing";

function freePort(): number {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = server.port as number;
  void server.stop(true);
  return port;
}
