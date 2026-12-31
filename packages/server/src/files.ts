// File upload (POST /api/files, streamed to `<dataDir>/files/<id>`) and download (GET /api/files/:id).
import { existsSync, renameSync, rmSync } from "node:fs";
import path from "node:path";
import type { FileRef, SpeechLanguagesResponse, TranscriptResponse } from "@agent-bus/protocol";
import type { BusContext } from "./context";
import { mayRead, type Reader } from "./conversations";
import { CORS_HEADERS, HttpError, nonEmptyParam } from "./http";

export const MAX_FILE_BYTES = 200 * 1024 * 1024;

export async function postFile(ctx: BusContext, req: Request, url: URL): Promise<{ file: FileRef }> {
  const { hub } = ctx;
  const from = nonEmptyParam(url, "from");
  const uploader = from ? hub.knownParticipant(from.toLowerCase()) : undefined;
  if (!uploader) throw new HttpError(400, `Unknown participant "${from ?? ""}". Known ids: ${hub.knownIds().join(", ")}`);
  ctx.checkWriter(req, uploader);
  const name = nonEmptyParam(url, "name");
  if (!name) throw new HttpError(400, "name query parameter is required");
  const declared = Number(req.headers.get("content-length") ?? "0");
  if (declared > MAX_FILE_BYTES) throw new HttpError(413, "File is larger than 200 MB");
  if (!req.body) throw new HttpError(400, "Body is empty");

  const id = `f_${crypto.randomUUID().replaceAll("-", "")}`;
  const finalPath = path.join(ctx.filesDir, id);
  const tempPath = `${finalPath}.part`;
  const hasher = new Bun.CryptoHasher("sha256");
  const writer = Bun.file(tempPath).writer();
  let size = 0;
  const reader = req.body.getReader();
  try {
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
      size += chunk.value.byteLength;
      if (size > MAX_FILE_BYTES) throw new HttpError(413, "File is larger than 200 MB");
      hasher.update(chunk.value);
      writer.write(chunk.value);
    }
    await writer.end();
  } catch (error) {
    await writer.end();
    rmSync(tempPath, { force: true });
    throw error;
  }
  renameSync(tempPath, finalPath);
  const file: FileRef = {
    id,
    name: path.basename(name),
    size,
    mimeType: req.headers.get("content-type") || "application/octet-stream",
    sha256: hasher.digest("hex"),
  };
  // By its id now: a renamed agent may still upload under its old one, and sends the file as the new.
  ctx.db.insertFile(file, uploader.id);
  return { file };
}

/**
 * Whether `reader` may have file `fileId`: its uploader, or a reader of a conversation whose messages show it, attached
 * or forwarded there. A private room's files are its members' (Can #29469); before, any signed-in reader who had the
 * link got the file.
 */
export function mayReadFile(ctx: BusContext, fileId: string, reader: Reader): boolean {
  const { conversations, uploadedBy } = ctx.db.fileReaders(fileId);
  if (uploadedBy !== undefined && uploadedBy === reader.id) return true;
  return conversations.some((id) => {
    const conversation = ctx.db.getConversation(id);
    return conversation !== null && mayRead(ctx, conversation, reader);
  });
}

/**
 * The most bytes one answer to a video's still reader carries (Can #26475: nothing heavy before Play): 1 MiB, the head
 * of most videos or the frames around one point in it. The browser's player asks for the rest of the file in each
 * request (`bytes=N-`) and, served from the Hub's disk, gets many MB before the page has drawn its frame and dropped it
 * (a whole 64 MiB file, at times); cut to a part, it asks again, from where the part ended, only for what it still needs.
 */
const STILL_PART = 1024 * 1024;

/**
 * GET /api/files/:id for `reader`; a file they may not have is as unknown as a missing one (404). `still`, the Range
 * of a still reader's request (`?still`, Can #34459): answered with one part of at most STILL_PART bytes from where it
 * starts (from the start without one); several ranges or another form are refused (416).
 */
export function getFile(ctx: BusContext, fileId: string, reader: Reader, still?: { range: string | null }): Response {
  if (!mayReadFile(ctx, fileId, reader)) throw new HttpError(404, `Unknown file "${fileId}"`);
  const file = ctx.db.getFile(fileId);
  const blobPath = path.join(ctx.filesDir, fileId);
  if (!file || !existsSync(blobPath)) throw new HttpError(404, `Unknown file "${fileId}"`);
  const headers = {
    ...CORS_HEADERS,
    "Content-Type": file.mimeType,
    "Content-Length": String(file.size),
    "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(file.name)}`,
    // Uploaded files never run as the bus's website (an HTML or SVG upload opened in a tab would otherwise act
    // with the viewer's session): no MIME sniffing, and a sandbox without scripts or same-origin access.
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "sandbox; default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'",
  };
  if (!still) return new Response(Bun.file(blobPath), { headers });
  const part = stillPart(still.range, file.size);
  if (!part) return new Response("One range of bytes only", { status: 416, headers: { ...CORS_HEADERS, "Content-Range": `bytes */${file.size}` } });
  return new Response(Bun.file(blobPath).slice(part.start, part.end + 1), {
    status: 206,
    headers: { ...headers, "Content-Length": String(part.end - part.start + 1), "Content-Range": `bytes ${part.start}-${part.end}/${file.size}`, "Accept-Ranges": "bytes" },
  });
}

/** The part of a file of `size` bytes a still reader gets for its Range header; null when not one range in the file. */
function stillPart(range: string | null, size: number): { start: number; end: number } | null {
  const asked = /^bytes=(\d+)-(\d*)$/.exec(range?.trim() ?? "bytes=0-");
  if (!asked) return null;
  const start = Number(asked[1]);
  const end = Math.min(asked[2] ? Number(asked[2]) : Infinity, start + STILL_PART - 1, size - 1);
  return Number.isSafeInteger(start) && end >= start ? { start, end } : null;
}

/**
 * POST /api/files/:id/transcript: the text of an uploaded voice message, from the speech-to-text service at `sttUrl`
 * (packages/stt). 503 when the bus has none, 502 when it fails or cannot decode the audio.
 */
export async function transcribeFile(
  ctx: BusContext,
  fileId: string,
  sttUrl: string | undefined,
  /** Who asks: only a reader of the file gets its words; a person's englishSpeech setting picks who writes English. */
  reader: Reader
): Promise<TranscriptResponse> {
  if (!sttUrl) throw new HttpError(503, "This Hub has no speech-to-text service (serve --stt-url)");
  if (!mayReadFile(ctx, fileId, reader)) throw new HttpError(404, `Unknown file "${fileId}"`);
  const asker = reader.kind === "human" ? reader.id : undefined;
  const file = ctx.db.getFile(fileId);
  const blobPath = path.join(ctx.filesDir, fileId);
  if (!file || !existsSync(blobPath)) throw new HttpError(404, `Unknown file "${fileId}"`);
  if (!file.mimeType.startsWith("audio/")) throw new HttpError(400, `${file.name} is not audio (${file.mimeType})`);
  return speechToText(ctx, Bun.file(blobPath), sttUrl, asker);
}

/** A spoken box being written while the person talks is at most this long (5 minutes of Opus is far less). */
const MAX_LIVE_AUDIO_BYTES = 20 * 1024 * 1024;

/**
 * POST /api/transcribe[?live=1][&language=en] (body: the audio so far): the words of a recording that is not a message,
 * for the message box written while a person talks (Ümit #22660, #22665, #22666: "like Claude"). Nothing is stored.
 * `live`: words while still talking (LFM3-Audio wrote 15 s in 1.3 s where Whisper took 3.5–6 s on the busy Hub
 * computer, 3 Dec), from the same English model as the words after she stops: LFM3-Audio-2B unless she picked Whisper.
 * `language`: as the first answer found it, so later ones skip finding it again (1.6 of a 1.85 s answer, 3 Dec).
 */
export async function transcribeAudio(ctx: BusContext, req: Request, url: URL, sttUrl: string | undefined, asker: string): Promise<TranscriptResponse> {
  if (Number(req.headers.get("content-length") ?? "0") > MAX_LIVE_AUDIO_BYTES) throw new HttpError(413, "Recording is too long to write out live");
  const audio = await req.arrayBuffer();
  if (audio.byteLength === 0) throw new HttpError(400, "Body is empty");
  if (audio.byteLength > MAX_LIVE_AUDIO_BYTES) throw new HttpError(413, "Recording is too long to write out live");
  const language = url.searchParams.get("language") ?? "";
  return speechToText(ctx, audio, sttUrl, asker, /^[a-z]{2}$/.test(language) ? language : undefined);
}

/** GET /api/speech-languages: the only languages the service can write; [] when it does not limit them. */
export async function speechLanguages(sttUrl: string | undefined): Promise<SpeechLanguagesResponse> {
  if (!sttUrl) return { languages: [] };
  const health = await fetch(`${sttUrl.replace(/\/+$/, "")}/health`, { signal: AbortSignal.timeout(3000) })
    .then((res) => res.json() as Promise<{ languages?: unknown }>)
    .catch(() => undefined);
  return { languages: Array.isArray(health?.languages) ? health.languages.filter((l): l is string => typeof l === "string") : [] };
}

/** The words of `audio` from the speech-to-text service. */
export async function speechToText(
  ctx: BusContext,
  audio: Blob | ArrayBuffer,
  sttUrl: string | undefined,
  asker?: string,
  language?: string,
  /**
   * Said to other people: `asker`'s voice language is what they speak to agents in, not what they talk in. `before`: the
   * language they spoke last there.
   */
  toPeople?: { before: string | undefined }
): Promise<TranscriptResponse> {
  if (!sttUrl) throw new HttpError(503, "This Hub has no speech-to-text service (serve --stt-url)");
  let res: Response;
  try {
    // The Hub's own names (agents, people), so speech-to-text writes "message-bus" and "compactor", not look-alike words.
    // As a punctuated list: a bare lowercase word list made Whisper drop all capitals and punctuation ("thanks leo yes
    // ship it on friday"); "docs, leo, maya." keeps them in English and Turkish (launch demo, 26 Nov). People's names
    // go capitalised: as lowercase ids Whisper copied "leo" in lowercase mid-sentence (three-projects demo, 30 Nov).
    const names = `${ctx.hub.knownIds().map((id) => (ctx.hub.isHuman(id) ? id.charAt(0).toUpperCase() + id.slice(1) : id)).join(", ")}.`;
    const settings = asker ? ctx.db.getParticipant(asker)?.settings : undefined;
    // First the words this person often says (Ümit #49791): last, or among many, they help less.
    const query = new URLSearchParams({ hotwords: [...(settings?.speechWords ?? []), names].join(", ") });
    // English goes to LFM3-Audio-2B unless the person picked Whisper, for the words while talking too (Ümit #37743: LFM
    // models are the defaults, Whisper a person's choice; Codex #37745); the service uses it only when it has an
    // LFM3-Audio server (its STT_LIQUID_URL), else Whisper writes it.
    if (settings?.englishSpeech !== "whisper") query.set("english", "liquid");
    // The person's own voice language, if set (codex-ui #10803); else (or "auto") the one already found in this
    // recording; else the service's rule.
    const chosen = toPeople ? undefined : settings?.voiceLanguage && settings.voiceLanguage !== "auto" ? settings.voiceLanguage : (language ?? settings?.voiceLanguage);
    if (chosen) query.set("language", chosen);
    if (toPeople?.before) query.set("before", toPeople.before);
    res = await fetch(`${sttUrl.replace(/\/+$/, "")}/transcribe?${query}`, { method: "POST", body: audio });
  } catch (error) {
    throw new HttpError(502, `Speech-to-text service unreachable: ${error instanceof Error ? error.message : String(error)}`);
  }
  const body = (await res.json().catch(() => ({}))) as Partial<TranscriptResponse> & { error?: string };
  if (!res.ok || typeof body.text !== "string") throw new HttpError(502, `Speech to text failed: ${body.error ?? `HTTP ${res.status}`}`);
  return { text: body.text, language: body.language ?? "", duration: body.duration ?? 0, ...(body.engine ? { engine: body.engine } : {}) };
}
