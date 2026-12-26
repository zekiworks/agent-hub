// POST /api/speech {text}: a message read aloud, as WAV, by a text-to-speech server (serve --tts-url): LFM3-Audio run by
// llama-server, whose /tts takes {input, voice, lang, response_format}. On bariton that is Hilde's speech server.
import { isAgentVoice, type AgentVoice } from "@agent-bus/protocol";
import { CORS_HEADERS, HttpError, readJsonObject } from "./http";
import { spokenNumbers, THIN } from "./spoken-numbers";

const PITCH = [0.9, 0.97, 1.04, 1.11];
/** How high `voice` sounds against the model's own of its kind. */
export const pitchOf = (voice: AgentVoice): number => PITCH[Number(voice.split("-")[1]) - 1]!;

/**
 * Longer text is cut here: the website reads one message at a time, and a reader waits for the whole file. Its numbers in
 * words may make it longer again: then it goes to the voice in parts of at most this length.
 */
export const MAX_SPEECH_CHARS = 4000;

/** Turkish when the text has Turkish letters, else English. */
export function language(text: string): "tr" | "en" {
  return /[çğışöüÇĞİŞÖÜ]/.test(text) ? "tr" : "en";
}

/**
 * What a listener should hear: no markdown signs, code, link addresses or emoji. The 🎤 in front of every voice
 * message's text was read as "Tom" (Can #12932: "Tom, please check…").
 */
export function plain(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, " (code) ")
    .replace(/https?:\/\/\S+/g, " (link) ")
    .replace(/@\{([^}]*)\}/g, "$1")
    .replace(/[\p{Extended_Pictographic}\p{Emoji_Modifier}\u{FE0F}\u{200D}]/gu, " ")
    // A message's number is said digit by digit, as a code is: #44256.
    .replace(/#(\d{3,})(?![\p{L}\p{N}])/gu, (_, n: string) => [...n].join(" "))
    // 12 500 with a thin or no-break space is one number (spoken-numbers.ts).
    .replace(/(?<=\d)[\u00a0\u2009\u202f](?=\d{3}(?!\d))/g, THIN)
    .replace(/[*_`#>|@]/g, " ")
    .replace(/[^\S\u202f]+/g, " ")
    .trim();
}

/** `voice`: the one to read in (absent: the model's female voice as it is). */
export async function postSpeech(req: Request, ttsUrl: string | undefined): Promise<Response> {
  if (!ttsUrl) throw new HttpError(503, "This Hub has no text-to-speech server (serve --tts-url)");
  const body = await readJsonObject(req);
  if (typeof body.text !== "string" || !body.text.trim()) throw new HttpError(400, "text must be a non-empty string");
  if (body.voice !== undefined && !isAgentVoice(body.voice)) throw new HttpError(400, "Unknown voice");
  const wav = await speech(plain(body.text).slice(0, MAX_SPEECH_CHARS), ttsUrl, body.voice);
  return new Response(wav, { headers: { ...CORS_HEADERS, "Content-Type": "audio/wav", "Cache-Control": "no-store" } });
}

/**
 * `text`, as `plain` leaves it, spoken: the text-to-speech server's answer, a WAV file, played at `voice`'s pitch. All that
 * is read aloud comes through here, so its numbers are put into words here, sentence by sentence.
 */
export async function speech(text: string, ttsUrl: string, voice?: AgentVoice): Promise<ArrayBuffer> {
  const lang = language(text);
  const sounds: ArrayBuffer[] = [];
  for (const part of partsOf(spokenNumbers(text, lang), MAX_SPEECH_CHARS)) sounds.push(await sound(part, lang, ttsUrl, voice));
  const wav = sounds.length === 1 ? sounds[0]! : joined(sounds);
  if (voice) repitch(wav, pitchOf(voice));
  return wav;
}

/** `text` in parts of at most `most` characters: whole sentences, a longer one between two words. Nothing is left out. */
export function partsOf(text: string, most: number): string[] {
  const parts: string[] = [];
  let rest = text;
  while (rest.length > most) {
    const head = rest.slice(0, most + 1);
    const sentence = Math.max(...[...head.matchAll(/[.!?…]\s/g)].map((m) => m.index + 1), 0);
    const at = sentence || head.lastIndexOf(" ");
    parts.push(rest.slice(0, at > 0 ? at : most));
    rest = rest.slice(at > 0 ? at : most).trimStart();
  }
  return [...parts, rest];
}

/** WAV files of one format as one: the first one's header, and the samples of all. */
export function joined(wavs: readonly ArrayBuffer[]): ArrayBuffer {
  const samples = wavs.map((wav) => {
    const view = new DataView(wav);
    for (let at = 12, size = 0; at + 8 <= wav.byteLength; at += 8 + size + (size % 2)) {
      size = view.getUint32(at + 4, true);
      // A server that streams the file does not know its size beforehand.
      if (view.getUint32(at) === 0x64617461) return new Uint8Array(wav, at + 8, Math.min(size, wav.byteLength - at - 8)); // "data"
    }
    throw new HttpError(502, "Text to speech gave no WAV file");
  });
  const header = samples[0]!.byteOffset;
  const length = samples.reduce((n, s) => n + s.length, 0);
  const out = new Uint8Array(header + length);
  out.set(new Uint8Array(wavs[0]!, 0, header));
  let at = header;
  for (const s of samples) {
    out.set(s, at);
    at += s.length;
  }
  const view = new DataView(out.buffer);
  view.setUint32(4, out.length - 8, true);
  view.setUint32(header - 4, length, true);
  return out.buffer;
}

async function sound(input: string, lang: "tr" | "en", ttsUrl: string, voice: AgentVoice | undefined): Promise<ArrayBuffer> {
  let res: Response;
  try {
    res = await fetch(`${ttsUrl.replace(/\/+$/, "")}/tts`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ input, voice: voice?.split("-")[0] ?? "female", lang, response_format: "wav" }),
    });
  } catch (error) {
    throw new HttpError(502, `Text-to-speech server unreachable: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!res.ok) throw new HttpError(502, `Text to speech failed: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
  return res.arrayBuffer();
}

/** Short phrases said again and again, by voice and server. */
const kept = new Map<string, Promise<ArrayBuffer>>();

/** `speech` of one of a few fixed phrases: made once, so it is there at once from then on. */
export function phrase(text: string, ttsUrl: string, voice: AgentVoice): Promise<ArrayBuffer> {
  const key = `${ttsUrl} ${voice} ${text}`;
  let sound = kept.get(key);
  if (!sound) {
    kept.set(key, (sound = speech(text, ttsUrl, voice)));
    sound.catch(() => kept.delete(key));
  }
  return sound;
}

/** Writes another sample rate into the file's header, so it plays that much faster and higher. */
export function repitch(wav: ArrayBuffer, pitch: number): void {
  const view = new DataView(wav);
  // A chunk of an odd size has a byte after it that is not counted.
  for (let at = 12, size = 0; at + 24 <= wav.byteLength; at += 8 + size + (size % 2)) {
    size = view.getUint32(at + 4, true);
    if (view.getUint32(at) !== 0x666d7420 || size < 16) continue; // "fmt "
    const rate = Math.round(view.getUint32(at + 12, true) * pitch);
    view.setUint32(at + 12, rate, true);
    view.setUint32(at + 16, rate * view.getUint16(at + 20, true), true);
    return;
  }
}
