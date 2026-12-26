// Voice messages, as in WhatsApp: click 🎤 and the message box turns into a recording panel (🗑 delete, a red dot with
// the time, the moving waveform, ⏸ pause / ▶ resume); Send (or 🎤 again) sends it, Esc deletes it. Holding 🎤 and
// letting go also sends (letting go far from the button deletes). The recording goes up as an audio file; the bus's
// speech-to-text turns it into the message text, so agents (which cannot listen) read what was said. People see a
// player (attachments.ts).
import type { Conversation, DeliveryWhere, Message, TranscriptResponse } from "@agent-bus/protocol";
import { api, ApiError } from "./api";
import { chosenNow, destinationText, hideError, readOnlyHere, setReplyTo, showError, stagedCount, stagedFor, unstage, updateComposerState, type Chosen } from "./composer";
import { markPageClosed, reportVoice } from "./crashlog";
import { dom, homeScreenApp } from "./dom";
import { errorText, nameList } from "./format";
import { hooks } from "./hooks";
import { h } from "./html";
import { setIcon } from "./icons";
import { viewHash } from "./routing";
import { deliver, EXPIRED_TEXT, fileIdOf, placeConfirmedIn, placeNow, postToView, replayable, UNCONFIRMED_TEXT, Unconfirmed, uploadFile } from "./send";
import { spokenMentions } from "../src/spoken";
import { quiet, quietKnown, quietOpening, quietPress } from "./quiet";
import { conversationTitle, state, type Staged, type View } from "./state";
import { refetchMessage, replyExpected, replyPath } from "./threads";
import { whisperedIntoBox } from "./whispered";

/** A press shorter than this is a click: recording goes on until Send. Longer: hold to talk, let go to send. */
const MIN_RECORDING_MS = 600;
/** A level (RMS) this loud is someone speaking (speech sits around 0.02–0.2); a silent microphone stays far below. */
const SPEECH_RMS = 0.015;
/** Recordings stop (and send) by themselves after this much recorded time. */
const MAX_RECORDING_MS = 5 * 60_000;
/** Letting go farther than this outside the button deletes a held recording. */
const CANCEL_DISTANCE_PX = 60;
/** Recording formats in order of preference: Chrome/Firefox take webm/opus, Safari mp4/aac. */
export const MIME_TYPES = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg;codecs=opus"];
/** The waveform gets one bar per this many ms of recording, newest on the right. */
const WAVE_STEP_MS = 60;
const WAVE_BAR_PX = 3;
const WAVE_GAP_PX = 2;
/** iPhone Safari records from the native touch lifecycle; its pointer release can disappear behind the mic prompt. */
export const PHONE_TOUCH = window.matchMedia("(hover: none) and (pointer: coarse)");

/** The box the keyboard types into right now (the message box, a window's title or message box), if any. */
function typingFocus(): HTMLElement | undefined {
  const el = document.activeElement;
  if (el instanceof HTMLTextAreaElement || (el instanceof HTMLElement && el.isContentEditable)) return el;
  if (el instanceof HTMLInputElement && !["checkbox", "radio", "button", "submit", "range", "file", "color"].includes(el.type)) return el;
  return undefined;
}

/** The browser's microphone permission ("granted", "prompt", "denied"), where it tells. */
function microphonePermission(): Promise<string> {
  return navigator.permissions?.query({ name: "microphone" as PermissionName }).then((s) => s.state, () => "not readable") ?? Promise.resolve("no permissions API");
}

/**
 * On a phone, puts the keyboard down and waits for it before a microphone opens: with it up, an iPhone may never finish
 * opening the microphone (ce3266a). Whichever box has it, not only the one whose 🎤 was tapped (Neon R8: New thread's
 * first-message 🎤 tapped with the keyboard still up on its title box).
 * Not while the browser has yet to ask (permission "prompt"): Ümit's runs of refusals without a question (#23592,
 * #30152, #30275) each began with the keyboard put down before the first ask of the app's session, and iOS then refused
 * every 🎤 until the app restarted. Its question comes over the keyboard.
 */
export async function keyboardDown(): Promise<boolean> {
  const el = typingFocus();
  if (!el || !PHONE_TOUCH.matches) return false;
  if ((await microphonePermission()) === "prompt") return false;
  el.blur();
  await new Promise((resolve) => setTimeout(resolve, 350));
  return true;
}

/**
 * Whether the page still counts as acting on the person's tap (where the browser tells: Safari and Chrome have
 * navigator.userActivation); taken just before asking for the microphone.
 */
export function tapStillActive(): boolean | undefined {
  return (navigator as { userActivation?: { isActive: boolean } }).userActivation?.isActive;
}

/**
 * Whether the reload button below helped was never answered (#31833); Ümit's iPhone kept refusing (#32440, #33171).
 * The page now tells by itself: the button leaves a mark in this tab that the next page reads once at its start.
 */
const RELOADED_FOR_MIC_KEY = "agent-bus.reloadedForMicrophone";
const pageStart = Date.now();
/** When the reload button started this page (its click), else undefined; cleared once the outcome is reported. */
let reloadedForMic: number | undefined = Number(sessionStorage.getItem(RELOADED_FOR_MIC_KEY)) || undefined;
sessionStorage.removeItem(RELOADED_FOR_MIC_KEY);
/** Microphone openings in this page so far. */
const micTries = { worked: 0, refused: 0 };
/** How long the last refusal took, from the request: nobody reads a question and answers it in a few ms (Ümit #42753). */
let refusedAfterMs: number | undefined;
/** What started the message box's last recording, for the same report: she had touched nothing (Ümit #42757). */
let startedBy = "";

/** A microphone opened: counted; the first one in a page the reload button started says the reload helped. */
function microphoneOpened(): void {
  micTries.worked += 1;
  if (reloadedForMic === undefined) return;
  const after = Math.round((Date.now() - reloadedForMic) / 1000);
  reloadedForMic = undefined;
  reportVoice(`the microphone opened after the "Reload Agent Hub now" button (${after} s after the reload); refused before in this page: ${micTries.refused}.`);
}

/**
 * A refused microphone is reported with what the page knew, since its cause is not known yet (Ümit #23553, #23558: the
 * iPhone refused with the keyboard down too; Codex #23561): the error, whether the keyboard wait ran, whether the tap
 * still counted when the microphone was asked for, how long the answer took (at once: refused without a question; else
 * "Don't Allow" may have been tapped), the browser's permission state if it tells, how long the page had been open, how
 * its earlier tries went, and whether the reload button started it (then the reload did not help).
 */
export function reportRefusal(err: unknown, where: string, waited: boolean, active: boolean | undefined): void {
  const name = err instanceof DOMException ? err.name : "";
  if (name !== "NotAllowedError" && name !== "SecurityError") return;
  const standalone = homeScreenApp();
  const history =
    `page open ${Math.round((Date.now() - pageStart) / 1000)} s; earlier in this page: opened ${micTries.worked}, refused ${micTries.refused}; ` +
    `page started by the reload button ${reloadedForMic === undefined ? "no" : `yes, ${Math.round((Date.now() - reloadedForMic) / 1000)} s ago (the reload did not help)`}`;
  const answered = refusedAfterMs === undefined ? "after an unknown time" : `${refusedAfterMs} ms after the request`;
  refusedAfterMs = undefined;
  micTries.refused += 1;
  reloadedForMic = undefined;
  void microphonePermission()
    .then((state) =>
      reportVoice(
        `microphone refused in ${where}: ${name} (${err instanceof Error ? err.message : ""}); keyboard wait ran ${waited}; ` +
          `tap still active at the request ${active ?? "unknown"}; refused ${answered}; permission ${state}; Home Screen app ${standalone}; ${history}.`
      )
    );
}

/**
 * After a refusal without a question in a Home Screen app (permission still "prompt"), a button under the explanation
 * that reloads the page: iOS keeps refusing without asking until the page starts afresh, and a Home Screen app has no
 * reload of its own; before, the only way out was swiping the app away (Ümit #30298).
 */
export function offerReload(err: unknown, into: HTMLElement): void {
  const name = err instanceof DOMException ? err.name : "";
  if ((name !== "NotAllowedError" && name !== "SecurityError") || !homeScreenApp()) return;
  const said = into.textContent;
  void microphonePermission().then((permission) => {
    // Gone or replaced by something else meanwhile: nothing to add to.
    if ((permission !== "prompt" && !refusedThoughAllowed) || !into.isConnected || into.textContent !== said) return;
    const button = h("button", "link-btn mic-reload", "Reload Agent Hub now and tap 🎤 again");
    button.type = "button";
    button.addEventListener("click", () => {
      const lost = unsavedWork();
      if (lost.length > 0 && !confirm(`Reloading Agent Hub drops ${lost.join(" and ")}. Reload anyway? (Cancel to copy it first.)`)) return;
      markPageClosed();
      sessionStorage.setItem(RELOADED_FOR_MIC_KEY, String(Date.now()));
      location.reload();
    });
    into.append(" ", button);
  });
}

/**
 * What a reload would drop, in words for the person (codex #30301: New thread keeps its title, first message and files
 * only in memory, as do the other windows, a message being edited and the files waiting in a box). The message box's
 * text is kept (drafts.ts).
 */
function unsavedWork(): string[] {
  const lost: string[] = [];
  const fields = document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(
    "dialog[open] textarea, dialog[open] input[type=text], .msg-edit textarea"
  );
  if ([...fields].some((field) => field.value.trim() !== "")) lost.push("what you typed in the open window or edit");
  const files = stagedCount() + document.querySelectorAll("dialog[open] .new-thread-files > li").length;
  if (files > 0) lost.push(files === 1 ? "1 file waiting to be sent" : `${files} files waiting to be sent`);
  return lost;
}


/** This browser's microphone (a MediaDeviceInfo deviceId; none: the browser's default; Can #13887). */
const MIC_KEY = "agent-bus.microphone";
/** Send a click-started recording by itself after a pause this long, once something was said; 0: off (Can #13890, #13892). */
const AUTO_SEND_KEY = "agent-bus.voiceAutoSendMs";
/**
 * 🎤 in the message box writes what is said into the box while it is said, to fix and send as text, instead of sending
 * a voice message (Ümit #22660, #22665, #22666: "like Claude"). A reply started from a banner stays a voice message.
 */
const INTO_BOX_KEY = "agent-bus.voiceIntoBox";
/** While writing into the box: the recorder hands over its audio this often, and the words are asked for this often. */
const LIVE_SLICE_MS = 500;
const LIVE_EVERY_MS = 1000;
/** At most this long for the last words; the box is locked meanwhile (Ümit #24424–#24429: a minute on a loaded Hub). */
export const LAST_WORDS_MS = 20_000;

export function chosenMicrophone(): string {
  return localStorage.getItem(MIC_KEY) ?? "";
}

export function setChosenMicrophone(deviceId: string): void {
  if (deviceId) localStorage.setItem(MIC_KEY, deviceId);
  else localStorage.removeItem(MIC_KEY);
}

export function autoSendMs(): number {
  const ms = Number(localStorage.getItem(AUTO_SEND_KEY));
  return Number.isFinite(ms) && ms > 0 ? ms : 0;
}

export function setAutoSendMs(ms: number): void {
  if (ms > 0) localStorage.setItem(AUTO_SEND_KEY, String(ms));
  else localStorage.removeItem(AUTO_SEND_KEY);
}

export function voiceIntoBox(): boolean {
  return localStorage.getItem(INTO_BOX_KEY) === "1";
}

export function setVoiceIntoBox(on: boolean): void {
  if (on) localStorage.setItem(INTO_BOX_KEY, "1");
  else localStorage.removeItem(INTO_BOX_KEY);
}

/** The microphones the browser offers (their names only once the page was allowed the microphone). */
export async function microphones(): Promise<MediaDeviceInfo[]> {
  if (!navigator.mediaDevices?.enumerateDevices) return [];
  return (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === "audioinput");
}

/**
 * The microphone stays open for a minute after a recording (Can #19314, #19326): the next one starts at once instead of
 * waiting for the browser (and a Bluetooth headset) to open it again. Nothing is recorded meanwhile: no recorder runs
 * on it until the next press. The browser's microphone dot shows for that minute; then it is closed.
 */
const KEEP_OPEN_MS = 60_000;
/**
 * Not on an iPhone or iPad (every browser there is Safari's engine; an iPad says "Macintosh" with touch points): after
 * it came in, Ümit's iPhone gave recordings with no sound now and then (#19582, #19583, #19593, #19594), where a freshly
 * opened microphone had worked for weeks. There each recording opens the microphone afresh, as before. Safari on a Mac
 * keeps it open like any desktop browser (Ümit #22015: with AirPods every recording there began with 1.6 s of silence).
 */
const KEEP_OPEN = !(/iPhone|iPad|iPod/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1));
/** Below this a recording holds no sound at all (an empty file's header is a few bytes; a second of speech, thousands). */
const EMPTY_RECORDING_BYTES = 1000;
let warm: { stream: MediaStream; wanted: string; timer: ReturnType<typeof setTimeout> } | undefined;

function closeWarm(): void {
  if (!warm) return;
  clearTimeout(warm.timer);
  for (const track of warm.stream.getTracks()) track.stop();
  warm = undefined;
}

function keepWarm(stream: MediaStream): void {
  if (!KEEP_OPEN || whispering.has(stream)) {
    for (const track of stream.getTracks()) track.stop();
    return;
  }
  if (warm && warm.stream !== stream) closeWarm();
  if (warm) clearTimeout(warm.timer);
  warm = { stream, wanted: chosenMicrophone(), timer: setTimeout(closeWarm, KEEP_OPEN_MS) };
}

window.addEventListener("pagehide", closeWarm);

/**
 * Every microphone stream this page opened (the message box, the boxes' dictation): an iPhone that still holds one
 * records silence into the next (Ümit #21643, #21654: 5-byte recordings while the orange microphone mark stayed on).
 * An empty recording reports how many others were still live, and stops them.
 */
const opened = new Set<MediaStream>();
/** The device refused though the page may use the microphone: another app has it, or an iPhone's whim (Ümit #44111). */
let refusedThoughAllowed = false;
const REFUSED_AGAIN_MS = 400;

/**
 * Every microphone and camera of this page is asked for here. It stood in for the browser's own getUserMedia before, which
 * an iPhone seems to have forgotten: a refusal there came with neither its time nor the earlier tries (Ümit #44111).
 * No longer `still` wanted, it is not asked for a second time.
 */
export async function openMedia(constraints: MediaStreamConstraints, still: () => boolean = () => true): Promise<MediaStream> {
  if (!constraints.audio) return navigator.mediaDevices.getUserMedia(constraints);
  const asked = performance.now();
  refusedThoughAllowed = false;
  const open = (): Promise<MediaStream> => navigator.mediaDevices.getUserMedia(constraints);
  const stream = await open()
    .catch(async (error: unknown) => {
      const allowed = error instanceof DOMException && error.name === "NotAllowedError" && (await microphonePermission()) === "granted";
      if (!allowed) throw error;
      // Asking again asks the person nothing.
      await new Promise((resolve) => setTimeout(resolve, REFUSED_AGAIN_MS));
      if (!still()) throw error;
      const second = await open().catch((again: unknown) => {
        refusedThoughAllowed = true;
        throw again;
      });
      reportVoice("the microphone, refused though it is allowed, opened at the second try.");
      return second;
    })
    .catch((error: unknown) => {
      refusedAfterMs = Math.round(performance.now() - asked);
      throw error;
    });
  opened.add(stream);
  microphoneOpened();
  return stream;
}

/**
 * A voice call has the microphone (calls.ts; Can #40083). A recording or dictation meanwhile is for the room before me, not
 * for the call (Ümit #43674): it takes a copy of the call's microphone, as a second one opened on an iPhone cuts the first
 * off, and the call hears nothing from the press on until it is over (quiet.ts).
 */
let call: { mic?: MediaStream } | undefined;
export const CALL_OPENS = "The call is still opening the microphone. Try again in a moment.";

export const inCall = (): boolean => call !== undefined;

/** A copy of the call's microphone for a recording. Undefined while the call has none yet. */
export function whisper(): MediaStream | undefined {
  const track = call?.mic?.getAudioTracks().find((t) => t.readyState === "live");
  if (!track) return undefined;
  const copy = track.clone();
  copy.enabled = true;
  const stream = new MediaStream([copy]);
  whispering.add(stream);
  return stream;
}
const whispering = new WeakSet<MediaStream>();

/** The chosen microphone for a call, with the browser's echo cancelling. Asked for at once, inside the tap. */
export async function openCallMicrophone(): Promise<MediaStream> {
  const mine: NonNullable<typeof call> = {};
  call = mine;
  closeWarm();
  const clean = { echoCancellation: true, noiseSuppression: true, autoGainControl: true };
  mine.mic = (await openChosen(() => call === mine, clean)).stream;
  return mine.mic;
}

export function releaseCallMicrophone(): void {
  call = undefined;
}

/** Live microphone streams other than `except`, stopped; how many there were. */
function stopStrayStreams(except: MediaStream): number {
  let stray = 0;
  for (const stream of opened) {
    const live = stream.getTracks().filter((track) => track.readyState === "live");
    // The call goes on.
    if (stream === call?.mic) continue;
    if (stream !== except && live.length > 0) {
      stray += 1;
      for (const track of live) track.stop();
    }
    if (stream !== except) opened.delete(stream);
  }
  return stray;
}

/**
 * The chosen microphone, else (none chosen, or it is not connected) the default; `fellBack` when the chosen one failed.
 * Refused, or no longer `still` wanted, no other one is asked for in its place (Codex #44226).
 */
export async function openChosen(still: () => boolean, how?: MediaTrackConstraints): Promise<{ stream: MediaStream; fellBack: boolean }> {
  const wanted = chosenMicrophone();
  if (wanted) {
    try {
      return { stream: await openMedia({ audio: { ...how, deviceId: { exact: wanted } } }, still), fellBack: false };
    } catch (err) {
      const gone = err instanceof DOMException && (err.name === "NotFoundError" || err.name === "OverconstrainedError");
      if (!gone || !still()) throw err;
    }
  }
  return { stream: await openMedia({ audio: how ?? true }, still), fellBack: wanted !== "" };
}

/** The microphone for the message box: the one kept open, else openChosen's. */
async function openMicrophone(still: () => boolean): Promise<{ stream: MediaStream; fellBack: boolean }> {
  const wanted = chosenMicrophone();
  // Still open from the last recording, the same microphone, live and not muted: taken as it is. iOS can mute a live
  // track (after playing sound, a call, Siri); recording from it gave empty files (Ümit #19582, #19583).
  if (warm && warm.wanted === wanted && warm.stream.getAudioTracks().every((t) => t.readyState === "live" && !t.muted)) {
    const stream = warm.stream;
    clearTimeout(warm.timer);
    warm = undefined;
    return { stream, fellBack: false };
  }
  closeWarm();
  return openChosen(still);
}

interface Recording {
  recorder: MediaRecorder;
  stream: MediaStream;
  /** A call in this browser hears me again (quiet.ts). */
  over: () => void;
  chunks: Blob[];
  startedAt: number;
  /** When it was paused, while paused. */
  pausedAt?: number;
  /** Paused time so far (not recorded). */
  pausedMs: number;
  audio: AudioContext;
  analyser: AnalyserNode;
  /** Loudness per WAVE_STEP_MS, 0–1. */
  levels: number[];
  lastLevelAt: number;
  frame: number;
  /** Where it goes: the conversation it was started in, even if another one is open by the time it is sent (codex-ui
   * #10593: it went to whatever was open at Send, after the asynchronous stop). */
  view: View;
  /** What it answers, a message or a checklist item, as chosen when it was started (codex-ui #10825, #11603): a reply
   * changed or cancelled meanwhile does not move it to another quote. */
  chosen: Chosen;
  /** The level meter has seen anything but exact silence (a shortcut: then the recording is not checked for silence). */
  heard: boolean;
  /** The level meter has seen speech-loud sound (SPEECH_RMS), not only a silent microphone's faint noise. */
  spoke: boolean;
  /** The microphone has sent something, or SIGNAL_WAIT_MS passed without it (or no meter): the timer shows from here. */
  live: boolean;
  /** It went live because the microphone sent something, not because the wait ran out (codex-ui #12868). */
  confirmed: boolean;
  /** How long the microphone took to send anything (ms after the press), once live. */
  waitedMs?: number;
  /** The microphone's name, as the browser gives it ("" when it gives none). */
  mic: string;
  /** Since when it has been quiet after speech (undefined while speaking, before any speech, or after a pause). */
  quietSince?: number;
  /** autoSendMs() when it started: 0 or the pause that sends it. */
  autoSend: number;
  /** When 🎤 was pressed, and whether the keyboard was up then: for the report of an empty recording (Ümit #21213). */
  pressedAt: number;
  keyboard: boolean;
  /** Written into the message box as it is said (voiceIntoBox), between the box's text before and after the cursor. */
  intoBox?: IntoBox;
  /** Of a voice message: records beside it for the words shown meanwhile (Ümit #44354). */
  preview?: MediaRecorder;
}

interface IntoBox extends SpokenSoFar {
  before: string;
  after: string;
}

interface SpokenSoFar {
  /** The words so far. */
  words: string;
  /** The language the first words were found in (asked again with each later piece). */
  language?: string;
}

/** "#room-a", "@@website", "logic, umit": where a recording started elsewhere will go. */
function viewLabel(view: View): string {
  if (view.kind === "draft") return view.project !== undefined ? `@@${view.project}` : nameList(view.to);
  const conv = state.conversations.get(view.id);
  return conv ? conversationTitle(conv) : "the conversation it started in";
}

/** Escape or 🎤 again while the microphone is still opening: the recording must not begin (codex-ui #10631). */
let startCancelled = false;

let recording: Recording | undefined;
/** The microphone is being opened (the permission prompt may be up). */
let opening = false;
/** When the microphone started opening (Date.now()), while `opening`. */
let openingAt = 0;
/** The 🎤 button is pressed right now. */
let held = false;
/** ➤ was pressed meanwhile: the box is sent as soon as they are in (Ümit #24425, #24426: "I push, push, push"). */
let sendWhenIn = false;

/** A recording is on, or the microphone is opening: the page must not reload now. */
export function recordingNow(): boolean {
  return recording !== undefined || opening || held || state.voiceFinishing;
}

/** Recorded time so far (pauses excluded). */
const recordedMs = (rec: Recording): number => (rec.pausedAt ?? Date.now()) - rec.startedAt - rec.pausedMs;

const clock = (ms: number): string => {
  const s = Math.floor(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};

/** Click-started recording (not a hold): Send, or 🎤 again, sends it. */
function setLatched(on: boolean): void {
  state.voiceLatched = on;
  updateComposerState();
  dom.voiceHint.textContent = on ? "" : "let go to send";
}

function showStatus(text: string): void {
  dom.voiceBar.textContent = text;
  dom.voiceBar.hidden = false;
}

function hideStatus(): void {
  dom.voiceBar.hidden = true;
}

/** The recording panel takes the draft's place inside the box while recording; the microphone and Send stay (Can #11807). */
function showPanel(on: boolean): void {
  dom.voiceRec.hidden = !on;
  showSpoken("");
  dom.inputWrap.classList.toggle("recording", on);
  dom.voiceBtn.classList.toggle("recording", on);
}

/** The words of a voice message so far, under its waveform, the last ones in sight (Ümit #44354). */
function showSpoken(words: string): void {
  dom.voiceWords.textContent = words;
  dom.voiceWords.hidden = !words;
  dom.voiceWords.scrollTop = dom.voiceWords.scrollHeight;
}

function drawWave(rec: Recording): void {
  const canvas = dom.voiceWave;
  const ratio = window.devicePixelRatio || 1;
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  if (canvas.width !== Math.round(width * ratio)) canvas.width = Math.round(width * ratio);
  if (canvas.height !== Math.round(height * ratio)) canvas.height = Math.round(height * ratio);
  const g = canvas.getContext("2d");
  if (!g) return;
  g.setTransform(ratio, 0, 0, ratio, 0, 0);
  g.clearRect(0, 0, width, height);
  g.fillStyle = getComputedStyle(canvas).color;
  const step = WAVE_BAR_PX + WAVE_GAP_PX;
  const bars = Math.floor(width / step);
  const shown = rec.levels.slice(-bars);
  shown.forEach((level, i) => {
    const h = Math.max(2, level * height);
    const x = width - (shown.length - i) * step;
    g.fillRect(x, (height - h) / 2, WAVE_BAR_PX, h);
  });
}

function tick(rec: Recording): void {
  if (recording !== rec) return;
  const now = Date.now();
  if (!rec.pausedAt && now - rec.lastLevelAt >= WAVE_STEP_MS) {
    const data = new Uint8Array(rec.analyser.fftSize);
    rec.analyser.getByteTimeDomainData(data);
    let sum = 0;
    for (const v of data) sum += ((v - 128) / 128) ** 2;
    // Speech sits around 0.02–0.2 RMS; scale so normal speaking fills most of the height.
    const rms = Math.sqrt(sum / data.length);
    rec.levels.push(Math.min(1, rms * 5));
    if (sum > 0) rec.heard = true;
    if (rms >= SPEECH_RMS) {
      rec.spoke = true;
      rec.quietSince = undefined;
    } else if (rec.spoke && rec.quietSince === undefined) rec.quietSince = now;
    rec.lastLevelAt = now;
  }
  const elapsed = recordedMs(rec);
  if (elapsed >= MAX_RECORDING_MS) return void stop(false);
  // Sends itself after a pause, once something was said (Can #13890, #13892): only a click-started recording (a held
  // 🎤 sends on letting go), never while paused (⏸ is the way to think without sending).
  if (rec.autoSend > 0 && state.voiceLatched && !rec.pausedAt && rec.quietSince !== undefined && now - rec.quietSince >= rec.autoSend) {
    return void stop(false);
  }
  // Until the microphone sends anything, "Wait…" stands where the timer will run, and the dot is grey (the panel's
  // `waiting` class). Then the timer counts from the press: the recording holds everything since then, and Ümit spoke
  // at once and saw it start late, after "Speak now" (#13669). "Speak now" shows only when the microphone was slow to
  // start (a second or more, as AirPods are: Ümit #12649, 1.8 s of silence), for a second.
  // Only when sound came: after a wait that ran out it says so instead of promising (codex-ui #12868); without a level
  // meter (audio not running) nothing can be known, and the timer just runs.
  const silent = !rec.heard && rec.audio.state === "running";
  const slowStart = rec.confirmed && (rec.waitedMs ?? 0) >= 1000 && elapsed - (rec.waitedMs ?? 0) < 1200;
  const live = slowStart ? "Speak now" : clock(elapsed);
  // Which microphone, while it opens and for a moment after (a wrong one shows at once; Can #13887); then whether a
  // pause will send it.
  const named = rec.mic && (!rec.live || elapsed - (rec.waitedMs ?? 0) < 2000) ? ` · ${rec.mic}` : "";
  const pauseSends = rec.autoSend > 0 && state.voiceLatched && rec.spoke && !named ? (rec.intoBox ? " · a pause stops it" : " · a pause sends it") : "";
  const time = !rec.live ? `Wait…${named}` : silent ? `${clock(elapsed)} · no sound from the microphone yet` : `${live}${named}${pauseSends}`;
  // Opened another conversation meanwhile: the bar says where this one goes.
  dom.voiceTime.textContent = viewHash(state.view) === viewHash(rec.view) ? time : `${time} → ${viewLabel(rec.view)}`;
  drawWave(rec);
  rec.frame = requestAnimationFrame(() => tick(rec));
}

async function start(target?: { view: View; chosen: Chosen }, afresh = false): Promise<void> {
  if (recording || opening || state.sending || !state.me) return;
  // A second recording now would write into the box the first one's last words are still on their way to.
  if (state.voiceFinishing) return void showStatus("Writing out your last words… a moment, then 🎤 again.");
  if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
    showError("This browser cannot record audio here (it needs https and microphone access).");
    return;
  }
  // Where it goes is decided at the tap, not after the permission prompt or the microphone's start-up (codex-ui #10622).
  const view = target?.view ?? state.view;
  const chosen = target?.chosen ?? chosenNow(view);
  // Someone else's conversation, read only (the bar above the box says so): 🎤 records nothing there, as Send sends
  // nothing (#35351: in two agents' DM it posted, and the Hub started a group DM of them and her).
  if (readOnlyHere(view)) return;
  const whispered = whisper();
  if (inCall() && !whispered) return showError(CALL_OPENS);
  hideError();
  hideStatus();
  const openingOver = quietOpening();
  let over: (() => void) | undefined;
  const pressedAt = Date.now();
  const keyboard = typingFocus() !== undefined;
  opening = true;
  openingAt = pressedAt;
  startCancelled = false;
  const cancelled = (): boolean => startCancelled || openingAt !== pressedAt || recording !== undefined;
  // Said, not just gone: a flicker of "Opening the microphone…" with nothing after it told Can nothing (#19308).
  const sayCancelled = (): void => {
    showStatus("Not recorded: cancelled while the microphone was opening.");
    setTimeout(hideStatus, 4000);
  };
  // The permission prompt, or a slow microphone, can take a moment: say so at once (Ümit #10669).
  showStatus("Opening the microphone… (Esc or 🎤 again cancels)");
  // A microphone that never answers left "opening" set for good, so every later press did nothing at all (Can #19310):
  // after 10 s a new press starts afresh. This attempt is not given up, though: iOS's "Allow microphone?" prompt can
  // simply still be up (Ümit #23562, Codex #23563: she allowed it after 10 s and nothing recorded), so a microphone that
  // opens later still records, unless she cancelled or pressed 🎤 again meanwhile.
  const watchdog = setTimeout(() => {
    if (!opening || openingAt !== pressedAt) return;
    opening = false;
    showStatus("The microphone has not opened yet. If the iPhone asks, choose Allow; or tap 🎤 again to start afresh.");
  }, 10_000);
  let rec: Recording;
  let fellBack = false;
  try {
    let stream: MediaStream;
    let waited = false;
    let active: boolean | undefined;
    try {
      // With the keyboard up, Ümit's iPhone (iOS 18.7, Home Screen app) never finished opening the microphone though
      // iOS showed it on (#21364, then the app died: #21353), or recorded nothing (#21213): both screenshots had the
      // keyboard up. A phone's keyboard goes down first, and the microphone opens once it has gone.
      waited = await keyboardDown();
      await quietKnown();
      active = tapStillActive();
      if (whispered) stream = whispered;
      else ({ stream, fellBack } = await openMicrophone(() => !cancelled()));
      over = quiet("record");
    } catch (err) {
      if (cancelled()) return sayCancelled();
      hideStatus();
      reportRefusal(err, `the message box, started by ${startedBy}`, waited, active);
      showError(microphoneError(err));
      offerReload(err, dom.composerError);
      return;
    } finally {
      clearTimeout(watchdog);
    }
    hideStatus();
    // Cancelled, or another 🎤 press started afresh after the 10 s above: this late microphone is not used.
    if (cancelled()) {
      for (const track of stream.getTracks()) track.stop();
      return sayCancelled();
    }
    // The recorder starts the moment the stream is there; the level meter's audio starts beside it, not before it
    // (codex #19325: waiting for the meter added up to a second after "Opening the microphone…" cleared).
    const mimeType = MIME_TYPES.find((t) => MediaRecorder.isTypeSupported(t));
    const recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
    const audio = new AudioContext();
    const analyser = audio.createAnalyser();
    analyser.fftSize = 1024;
    // The microphone joins the meter only once its audio runs: in Safari a source made while the audio was still
    // suspended stayed silent, so Ümit's iPhone said "Wait…" and then "no sound from the microphone yet" over
    // recordings that had her voice (#19594, #19601, #19602).
    const meter = (): void => {
      try {
        if (audio.state !== "closed") audio.createMediaStreamSource(stream).connect(analyser);
      } catch {
        // Closed meanwhile (the recording ended first): nothing to measure.
      }
    };
    if (audio.state === "running") meter();
    else void audio.resume().then(meter, meter);
    rec = {
      recorder,
      stream,
      over,
      chunks: [],
      startedAt: Date.now(),
      pausedMs: 0,
      audio,
      analyser,
      levels: [],
      lastLevelAt: 0,
      frame: 0,
      view,
      chosen: whispered && hooks.callFrom(view) === "elsewhere" ? { ...chosen, whispered: true } : chosen,
      heard: false,
      spoke: false,
      live: false,
      confirmed: false,
      // Named only when one was chosen in Settings, to confirm that choice; the default needs no name (Ümit #16712).
      mic: chosenMicrophone() ? (stream.getAudioTracks()[0]?.label ?? "") : "",
      autoSend: autoSendMs(),
      pressedAt,
      keyboard,
      ...(!target && voiceIntoBox()
        ? {
            intoBox: {
              before: dom.input.value.slice(0, dom.input.selectionStart ?? dom.input.value.length),
              after: dom.input.value.slice(dom.input.selectionEnd ?? dom.input.value.length),
              words: "",
            },
          }
        : {}),
    };
    const r = rec;
    recorder.addEventListener("dataavailable", (event) => {
      if (event.data.size > 0) r.chunks.push(event.data);
    });
    // iOS ends the microphone by itself now and then (a call, Siri, the app in the background): the recorder stops
    // with it. Ended as if ➤ was pressed, so what was said is kept and the box does not stay locked.
    recorder.addEventListener("stop", () => {
      if (recording === r) void stop(false);
    });
    // Recording from the first moment, so no sound can be cut off; the silence before it costs nothing. Written into
    // the box, the audio comes in slices so the words so far can be asked for while she talks. One that is sent is
    // recorded in one piece: in slices it has no length, and players neither show nor seek it.
    recorder.start(rec.intoBox ? LIVE_SLICE_MS : undefined);
    recording = rec;
  } finally {
    opening = false;
    // Refused, cancelled or failed: the call hears again.
    if (whispered && recording?.stream !== whispered) for (const track of whispered.getTracks()) track.stop();
    if (over && recording?.over !== over) over();
    openingOver();
  }
  // The panel (with 🗑 to cancel) shows at once; its timer starts with the first sound.
  setPaused(rec, false);
  dom.voiceRec.classList.add("waiting");
  showPanel(true);
  if (rec.intoBox) {
    // The box stays in view with the panel, and only the microphone writes in it until she stops.
    dom.inputWrap.classList.add("into-box");
    dom.input.readOnly = true;
    const box = rec.intoBox;
    void writeLive(rec, rec.chunks, box, () => showInBox(box));
  } else if (state.speechToText) {
    // Of a voice message too: without them it looked as if nothing was heard (Ümit #44354).
    // From a small recording of its own beside it, which nobody else gets.
    const sofar: SpokenSoFar = { words: "" };
    const slices: Blob[] = [];
    try {
      const preview = new MediaRecorder(rec.stream, { mimeType: rec.recorder.mimeType, audioBitsPerSecond: 32_000 });
      preview.addEventListener("dataavailable", (event) => void (event.data.size > 0 && slices.push(event.data)));
      // Ended by itself, it takes nothing of the recording with it (Codex #44476).
      for (const end of ["stop", "error"]) preview.addEventListener(end, () => (rec.preview = undefined));
      preview.start(LIVE_SLICE_MS);
      rec.preview = preview;
      void writeLive(rec, slices, sofar, () => showSpoken(sofar.words));
    } catch {
      // A phone that records only once at a time: the recording itself goes on, without the words meanwhile.
    }
  }
  // Let go while the microphone was opening: that was a click, so keep recording until Send.
  setLatched(!held);
  if (fellBack) showStatus("The microphone chosen in Settings is not connected: recording with the browser's default.");
  tick(rec);
  const confirmed = await waitForSignal(rec);
  // A cancel (or a new recording) meanwhile: this one's panel state is no longer its to change (codex-ui #12868).
  if (recording !== rec) return;
  // A muted microphone never sends anything: iOS now and then hands the page a muted track, and the recording ran on
  // silent (Ümit #22673: 10 minutes with "muted true", then a 5-byte file). So does one that is not muted but whose
  // recording holds pure digital silence (Ümit #21654, #22651, #29778: the line under the timer stayed flat while she
  // talked). The meter alone cannot say that (#19594: it once read zero over recordings that had her voice), so the
  // recording itself is decoded, all of it, the recorder paused only for suspected silence (pausedAndSilent): silent,
  // nothing is lost by starting afresh. Either is opened afresh once, by itself; the same again, the person is told
  // what helps. Paused or stopped by her meanwhile, it is hers again.
  const track = rec.stream.getAudioTracks()[0];
  const silent = !confirmed && !track?.muted && (await pausedAndSilent(rec.recorder, rec.chunks, () => recording === rec && !rec.pausedAt));
  if (recording !== rec || rec.pausedAt) return;
  if (!confirmed && (track?.muted || silent)) {
    await stop(true);
    for (const t of rec.stream.getTracks()) t.stop();
    opened.delete(rec.stream);
    if (!afresh) return start(target, true);
    if (track?.muted) {
      reportVoice(`microphone muted twice in a row ("${track.label}"): told to reopen the app.`);
      // A phone or FaceTime call keeps the microphone for itself (Ümit #22787/#22788: her screenshot showed a call running).
      showError("The iPhone is not giving Agent Hub the microphone (it reports it muted). On a phone or FaceTime call, the call keeps it: try again after the call. Otherwise close Agent Hub fully (swipe it away in the app switcher), open it again, then tap 🎤.");
    } else {
      reportVoice(`the first seconds recorded were pure silence twice in a row ("${track?.label ?? "no track"}"): told to reopen the app.`);
      showError(SILENT_MICROPHONE);
    }
    return;
  }
  dom.voiceRec.classList.remove("waiting");
  rec.waitedMs = recordedMs(rec);
  rec.live = true;
  // In the call's own room everyone in it can read or hear it: no whisper there (Ümit #43718).
  if (whispered) showStatus(hooks.callFrom(view) === "elsewhere" ? "Only this room hears you, not the call." : "This goes into the room as a message. The call doesn't hear it now.");
  rec.confirmed = confirmed;
  // A slow start (AirPods' first second of silence): words said during "Wait…" are lost, so a short soft beep says
  // when it hears (Ümit #21962: "it says wait, then starts, and misses a few words").
  if (confirmed && rec.waitedMs >= 1000) readyBeep(rec.audio);
}

/** A short, quiet tone through the page's audio: the cue to start speaking. */
function readyBeep(audio: AudioContext): void {
  if (audio.state !== "running") return;
  const tone = audio.createOscillator();
  const gain = audio.createGain();
  tone.frequency.value = 880;
  const at = audio.currentTime;
  gain.gain.setValueAtTime(0.0001, at);
  gain.gain.exponentialRampToValueAtTime(0.08, at + 0.02);
  gain.gain.exponentialRampToValueAtTime(0.0001, at + 0.15);
  tone.connect(gain).connect(audio.destination);
  tone.start(at);
  tone.stop(at + 0.16);
}

/** Bluetooth headsets (AirPods) deliver exact silence for a moment after a page opens their microphone (Ümit's clips,
 * 16 Nov: every one began with 0.6–0.7 s of zeros, and the short ones lost most of what she said). The recorder runs
 * from the start; the timer, the cue to speak, starts once the microphone sends anything at all, or after
 * SIGNAL_WAIT_MS regardless. */
const SIGNAL_WAIT_MS = 3000;

/** Whether the microphone sent anything within SIGNAL_WAIT_MS; false when the wait ran out or there is no meter. */
async function waitForSignal(rec: Recording): Promise<boolean> {
  const data = new Uint8Array(rec.analyser.fftSize);
  const until = Date.now() + SIGNAL_WAIT_MS;
  while (Date.now() < until && recording === rec) {
    // The meter's audio may still be starting (it is no longer awaited before recording); read once it runs.
    if (rec.audio.state === "running") {
      rec.analyser.getByteTimeDomainData(data);
      if (data.some((v) => v !== 128)) return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return false;
}

function setPaused(rec: Recording, paused: boolean): void {
  if (paused && !rec.pausedAt) {
    rec.recorder.pause();
    if (rec.preview?.state === "recording") rec.preview.pause();
    rec.pausedAt = Date.now();
  } else if (!paused && rec.pausedAt) {
    rec.recorder.resume();
    if (rec.preview?.state === "paused") rec.preview.resume();
    rec.pausedMs += Date.now() - rec.pausedAt;
    rec.pausedAt = undefined;
    rec.quietSince = undefined;
  }
  setIcon(dom.voicePause, paused ? "play" : "pause");
  dom.voicePause.title = paused ? "Go on recording" : "Pause";
  dom.voiceRec.classList.toggle("paused", paused);
}

/** Ends the recording; sends it unless `cancel` or it was too short to hold anything. */
async function stop(cancel: boolean): Promise<void> {
  const rec = recording;
  if (!rec) return;
  recording = undefined;
  // ➤ pressed to end a recording into the box: its words go out as soon as they are in (finishIntoBox).
  const sendAfter = sendWhenIn;
  sendWhenIn = false;
  cancelAnimationFrame(rec.frame);
  if (rec.preview && rec.preview.state !== "inactive") rec.preview.stop();
  const duration = recordedMs(rec);
  setLatched(false);
  showPanel(false);
  // The box stays read-only until the last words are in (finishIntoBox): ➤ meanwhile sent the words so far, then the
  // last words wrote them back and she sent them again (Ümit #22806: #22804 and #22805, 4 s apart).
  if (rec.intoBox) dom.inputWrap.classList.remove("into-box");
  // Stopped already when iOS ended the microphone (the listener in start): waiting for its "stop" again hung for good,
  // and with it the read-only box (Ümit #24424: "the keyboard doesn't appear", #24429).
  if (rec.recorder.state !== "inactive") {
    const stopped = new Promise<void>((resolve) => rec.recorder.addEventListener("stop", () => resolve(), { once: true }));
    rec.recorder.stop();
    await Promise.race([stopped, new Promise((resolve) => setTimeout(resolve, 3000))]);
  }
  rec.over();
  // Nothing came out of the recorder (a microphone that gave no sound: Ümit #19582, #19583 sent 5-byte files): say so,
  // send nothing, and open the microphone afresh next time.
  const bytes = rec.chunks.reduce((n, chunk) => n + chunk.size, 0);
  if (!cancel && duration >= MIN_RECORDING_MS && bytes < EMPTY_RECORDING_BYTES) {
    // Reported with what the page knew, since its cause is not known yet (Ümit #19582, #21213: iPhone, now and then).
    const track = rec.stream.getAudioTracks()[0];
    const stray = stopStrayStreams(rec.stream);
    reportVoice(
      `empty recording (${bytes} bytes in ${rec.chunks.length} pieces) after ${clock(duration)}; format ${rec.recorder.mimeType || "?"}; ` +
        `the microphone opened ${rec.startedAt - rec.pressedAt} ms after 🎤 and ${rec.confirmed ? `sent sound after ${rec.waitedMs ?? "?"} ms` : "sent no sound within 3 s"}; ` +
        `meter heard ${rec.heard}, speech ${rec.spoke}; track ${track ? `${track.readyState}, muted ${track.muted}, "${track.label}"` : "none"}; ` +
        `other microphone streams still open ${stray} (now stopped); ` +
        `keyboard up at 🎤 ${rec.keyboard}; files waiting ${stagedFor(viewHash(rec.view)).length}; meter audio ${rec.audio.state}.`
    );
    for (const track of rec.stream.getTracks()) track.stop();
    opened.delete(rec.stream);
    void rec.audio.close();
    if (rec.intoBox) {
      dom.input.readOnly = false;
      showInBox({ ...rec.intoBox, words: "" });
    }
    return showError("Nothing was recorded: the microphone gave no sound. Press 🎤 again; it opens afresh.");
  }
  keepWarm(rec.stream);
  void rec.audio.close();
  if (rec.intoBox) return finishIntoBox(rec, cancel || duration < MIN_RECORDING_MS, sendAfter);
  if (cancel) return;
  if (duration < MIN_RECORDING_MS) return showStatus("Too short: click 🎤, speak, then press Send.");
  const type = rec.recorder.mimeType || rec.chunks[0]?.type || "audio/webm";
  const ext = type.includes("mp4") ? "m4a" : type.includes("ogg") ? "ogg" : "webm";
  const stamp = new Date(rec.startedAt).toISOString().slice(0, 19).replace(/[-:]/g, "").replace("T", "-");
  const file = new File(rec.chunks, `voice-${stamp}.${ext}`, { type: type.split(";")[0] });
  // Silence is judged from the recording itself, not the level meter (Ümit #10810: the meter can read nothing while
  // the recorder hears her, e.g. Safari). Even then the recording is kept: she can send it anyway or discard it.
  if (!rec.heard && (await recordingIsSilent(file))) return offerSilent(file, duration, rec.view, rec.chosen);
  // The files waiting in the box it was recorded in go with it, now and on any retry (Codex #35228).
  await send(file, duration, rec.view, rec.chosen, stagedFor(viewHash(rec.view)));
}

/**
 * Asks for the words so far (`chunks`) every LIVE_EVERY_MS while `rec` records, one request at a time, keeps them in
 * `sofar` and shows them.
 */
async function writeLive(rec: Recording, chunks: Blob[], sofar: SpokenSoFar, show: () => void): Promise<void> {
  let asked = 0;
  let since = Date.now();
  while (recording === rec) {
    await new Promise((resolve) => setTimeout(resolve, Math.max(0, LIVE_EVERY_MS - (Date.now() - since))));
    since = Date.now();
    if (recording !== rec || rec.pausedAt || chunks.length === asked) continue;
    asked = chunks.length;
    const said = await liveWords(new Blob(chunks, { type: rec.recorder.mimeType || "audio/webm" }), 30_000, true, sofar.language);
    // Stopped meanwhile: the last words come from the whole recording, not from this slice.
    if (recording !== rec || said === undefined) continue;
    sofar.words = said.words;
    // Found from a few words, not one: a single short word can be heard as the wrong language.
    if (said.words.split(/\s+/).length >= 3) sofar.language ??= said.language;
    show();
  }
}

/**
 * The words of `audio` (with "codex," turned into @codex as in a voice message) and their language, or undefined if
 * none came in time. `live`: while still talking, from the Hub's faster English model; the last words from her own
 * choice in Settings. `language`: found by an earlier answer, so this one does not look for it again.
 */
async function liveWords(audio: Blob, timeoutMs: number, live: boolean, language?: string): Promise<{ words: string; language: string } | undefined> {
  const said = await spokenWords(audio, timeoutMs, live, language);
  return said && { words: said.words ? spokenMentions(said.words, spokenNames()) : "", language: said.language };
}

/**
 * The words of `audio` as said (POST /api/transcribe) and their language, or undefined if none came in time; for the
 * message box and the other boxes written while a person talks (dictate.ts).
 */
export async function spokenWords(audio: Blob, timeoutMs: number, live: boolean, language?: string): Promise<{ words: string; language: string } | undefined> {
  const query = new URLSearchParams(live ? { live: "1" } : {});
  if (language) query.set("language", language);
  try {
    const res = await api<TranscriptResponse>(`/api/transcribe?${query}`, { method: "POST", body: audio, signal: AbortSignal.timeout(timeoutMs) });
    return { words: res.text.trim(), language: res.language };
  } catch {
    return undefined;
  }
}

function spokenNames(): Parameters<typeof spokenMentions>[1] {
  return state.participants.map((p) => ({ id: p.id, displayName: p.settings?.displayName, person: p.kind === "human" }));
}

/** The box as it was around the cursor, with `box.words` where she pressed 🎤; the cursor after them. */
function showInBox(box: IntoBox): void {
  const head = box.words && box.before && !/\s$/.test(box.before) ? `${box.before} ${box.words}` : `${box.before}${box.words}`;
  dom.input.value = head + box.after;
  dom.input.setSelectionRange(head.length, head.length);
  dom.input.dispatchEvent(new Event("input", { bubbles: true }));
}

/**
 * Stopped: the whole recording's words go in the box to fix and send; nothing is sent, unless ➤ ended the recording
 * (`sendAfter`) or was pressed while they were being written out. Cancelled: the box as it was.
 */
async function finishIntoBox(rec: Recording, cancel: boolean, sendAfter = false): Promise<void> {
  const box = rec.intoBox;
  if (!box) return;
  if (cancel) {
    dom.input.readOnly = false;
    return showInBox({ ...box, words: "" });
  }
  state.voiceFinishing = true;
  updateComposerState();
  sendWhenIn = sendAfter;
  showStatus(sendAfter ? "Writing out your last words… ➤ sends them as soon as they are in." : "Writing out your last words…");
  // Bounded: on a loaded Hub the last words took a minute and the box stayed locked all that time (Ümit #24424–#24429);
  // the words so far stay in the box if they do not come.
  const said = await liveWords(new Blob(rec.chunks, { type: rec.recorder.mimeType || "audio/webm" }), LAST_WORDS_MS, false, box.language);
  const words = said?.words;
  const sendNow = sendWhenIn;
  state.voiceFinishing = false;
  sendWhenIn = false;
  hideStatus();
  if (words !== undefined) box.words = words;
  dom.input.readOnly = false;
  showInBox(box);
  if (rec.chosen.whispered && box.words) whisperedIntoBox(placeNow(), box.words);
  // On a phone the box is left unfocused: focused from code it gets no keyboard, and a tap then brought none (Ümit #24465).
  if (PHONE_TOUCH.matches) dom.input.blur();
  else dom.input.focus();
  if (words === undefined) {
    showError(
      box.words
        ? "The last words could not be written out (this Hub's speech-to-text did not answer in time): check the end, then ➤."
        : "Nothing could be written out: this Hub's speech-to-text did not answer. Type it, or say it again."
    );
  } else if (sendNow) dom.composer.requestSubmit(dom.sendBtn);
  else if (words === "") showStatus("No speech was recognized.");
}

/**
 * True only when the recording decodes and no sample rises above −120 dBFS (Opus decodes digital silence to values
 * around 1e-34, not exact zeros); one that does not decode here counts as sound.
 */
async function recordingIsSilent(file: File): Promise<boolean> {
  try {
    const audio = await new OfflineAudioContext(1, 1, 16000).decodeAudioData(await file.arrayBuffer());
    for (let c = 0; c < audio.numberOfChannels; c++) if (audio.getChannelData(c).some((v) => Math.abs(v) > 1e-6)) return false;
    return true;
  } catch {
    return false;
  }
}

/** What she is told when the microphone gave pure silence twice in a row (the message box and the boxes' 🎤 alike). */
export const SILENT_MICROPHONE =
  "The microphone sends no sound at all, twice in a row: the iPhone is holding it back. Close Agent Hub fully (swipe it away in the app switcher), open it again, then tap 🎤.";

/** Whether `chunks` (a recording's slices, from its start) decode to pure silence; nothing decodable is not. */
export async function chunksAreSilent(chunks: Blob[], type: string): Promise<boolean> {
  return chunks.length > 0 && recordingIsSilent(new File(chunks, "recorded-so-far", { type }));
}

/**
 * Whether everything `recorder` recorded so far is pure silence, without costing a word said meanwhile.
 * First the slices already handed over are decoded while it records on: any sound there (or nothing decodable), and
 * it is not silence, with no pause at all (Codex #29788: a pause during speech lost the words inside it). Only
 * suspected silence is checked again, paused, after it hands over the rest, so nothing can come in after the decoded
 * part (Codex #29785). The rest not handed over within a second is unverified: it records on, nothing dropped.
 * Not silent, it resumes when `mayResume` says nobody else paused or stopped it meanwhile; silent, it stays paused for
 * the caller to drop.
 */
export async function pausedAndSilent(recorder: MediaRecorder, chunks: Blob[], mayResume: () => boolean): Promise<boolean> {
  const type = recorder.mimeType || "audio/webm";
  // The message box records without slices: nothing is handed over before the flush below (its meter asked for this).
  if (chunks.length > 0 && !(await chunksAreSilent([...chunks], type))) return false;
  if (recorder.state !== "recording") return false;
  recorder.pause();
  const resume = (): false => {
    // Read again after the waits: stopped meanwhile, there is nothing to resume.
    if ((recorder.state as RecordingState) === "paused" && mayResume()) recorder.resume();
    return false;
  };
  const handed = new Promise<boolean>((resolve) => recorder.addEventListener("dataavailable", () => resolve(true), { once: true }));
  recorder.requestData();
  if (!(await Promise.race([handed, new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 1000))]))) return resume();
  // A slice the recorder's own timer handed over just before can come first; the requested one follows at once.
  await new Promise((resolve) => setTimeout(resolve, 50));
  if (!(await chunksAreSilent(chunks, type))) return resume();
  return true;
}

/** A silent recording: say so, keep it, and offer to send it anyway or discard it. */
function offerSilent(file: File, duration: number, view: View, chosen: Chosen): void {
  const again = h("button", "link-btn", "Send anyway");
  again.type = "button";
  const drop = h("button", "link-btn", "Discard");
  drop.type = "button";
  dom.voiceBar.replaceChildren(
    "The recording is silent (nothing reached the microphone). If you use AirPods or another headset, check it is the selected microphone. ",
    again,
    " · ",
    drop
  );
  dom.voiceBar.hidden = false;
  again.addEventListener("click", () => {
    hideStatus();
    void send(file, duration, view, chosen, stagedFor(viewHash(view)));
  });
  drop.addEventListener("click", hideStatus);
}

/**
 * Sending failed: the recording is not lost; say why in plain words and offer it again (Ümit #12058), with the files
 * it was sent with the first time (Codex #35228), not what that box holds by then.
 */
function offerResend(file: File, duration: number, view: View, chosen: Chosen, attached: readonly Staged[], why: string): void {
  const again = h("button", "link-btn", "Send it again");
  again.type = "button";
  const drop = h("button", "link-btn", "Discard");
  drop.type = "button";
  dom.voiceBar.replaceChildren(`Your voice message (${clock(duration)}) was not sent: ${why} The recording is kept until you choose. `, again, " · ", drop);
  dom.voiceBar.hidden = false;
  again.addEventListener("click", () => {
    hideStatus();
    void send(file, duration, view, chosen, attached);
  });
  drop.addEventListener("click", hideStatus);
}

/**
 * Every try of its post went unanswered (Codex #38254): it may have arrived. Retry replays that very post, with its key,
 * so it is posted only if it did not; once the Hub no longer knows the key she is told to look first, and Send it again
 * is a new message.
 */
function offerUnconfirmed(file: File, duration: number, view: View, chosen: Chosen, attached: readonly Staged[], unsent: Unconfirmed, said: string | undefined): void {
  const fresh = replayable(unsent);
  const again = h("button", "link-btn", fresh ? "Retry" : "Send it again");
  again.type = "button";
  const drop = h("button", "link-btn", "Discard");
  drop.type = "button";
  dom.voiceBar.replaceChildren(`Your voice message (${clock(duration)}): ${fresh ? UNCONFIRMED_TEXT : EXPIRED_TEXT} `, again, " · ", drop);
  dom.voiceBar.hidden = false;
  again.addEventListener("click", () => {
    // Its window ended while offered (a tab frozen in the background): never replayed.
    if (fresh && !replayable(unsent)) return offerUnconfirmed(file, duration, view, chosen, attached, unsent, said);
    hideStatus();
    void send(file, duration, view, chosen, attached, fresh ? { unsent, said } : undefined);
  });
  drop.addEventListener("click", hideStatus);
}

/**
 * Not sent because the message it answers moved meanwhile (409, Codex #35197): the recording is kept, and goes only once
 * she confirms the place that message is in now. "Send it again" would aim at the old place, refused every time. Moved
 * to another conversation, it goes as the recording alone (Codex #35228): the files staged with it stay in the box
 * it was recorded in, and that conversation's own box keeps what it holds.
 */
function offerMoved(
  file: File,
  duration: number,
  view: View,
  chosen: Chosen,
  attached: readonly Staged[],
  now: { message: Message; conversation: Conversation; where?: DeliveryWhere },
  why: string
): void {
  const place = destinationText(now.conversation, replyPath(now.conversation.id, now.message, now.where));
  const sameRoom = view.kind === "conversation" && view.id === now.conversation.id;
  const waiting = attached.length === 1 ? "The file waiting with it stays" : `The ${attached.length} files waiting with it stay`;
  const left = !sameRoom && attached.length > 0 ? ` ${waiting} in the message box of ${viewLabel(view)}.` : "";
  const there = h("button", "link-btn", `Send it to ${place}`);
  there.type = "button";
  const drop = h("button", "link-btn", "Discard");
  drop.type = "button";
  dom.voiceBar.replaceChildren(
    `Your voice message (${clock(duration)}) was not sent: ${why} #${now.message.seq} is now in ${place}. The recording is kept until you choose.${left} `,
    there,
    " · ",
    drop
  );
  dom.voiceBar.hidden = false;
  there.addEventListener("click", () => {
    hideStatus();
    const reply = { ...chosen, reply: now.message };
    if (sameRoom) void send(file, duration, view, reply, attached);
    else void send(file, duration, { kind: "conversation", id: now.conversation.id }, reply, []);
  });
  drop.addEventListener("click", hideStatus);
}

/**
 * The recording's text from the bus, asked up to three times: an iPhone cancels a request while the page is in the
 * background, which showed as "no connection" though the bus was fine (Ümit #12058). Undefined: no text could be made.
 */
export async function transcribe(fileId: string): Promise<string | undefined> {
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      // Each try gives up after a minute: on a busy Hub computer one hung for good, the page sat on "Turning speech
      // into text…" and the recording was never sent (Ümit #21637: six uploads at 12:14–12:27 with no message).
      return (await api<TranscriptResponse>(`/api/files/${encodeURIComponent(fileId)}/transcript`, { method: "POST", signal: AbortSignal.timeout(TRANSCRIBE_TIMEOUT_MS) })).text;
    } catch {
      if (attempt < 3) await new Promise((resolve) => setTimeout(resolve, 2000));
    }
  }
  return undefined;
}
const TRANSCRIBE_TIMEOUT_MS = 60_000;

/** Why the microphone did not open, and what to do, in the person's terms rather than the browser's (Ümit #12058). */
export function microphoneError(err: unknown): string {
  const name = err instanceof DOMException ? err.name : "";
  if (name === "NotAllowedError" && refusedThoughAllowed) {
    return "Nothing was recorded: your device refused the microphone, though Agent Hub may use it. Another app may be holding it (a call, a video, a recording): close that, then tap the microphone again.";
  }
  if (name === "NotAllowedError" || name === "SecurityError") {
    // A Home Screen app has no address bar, so "aA" and the site settings next to the address do not exist there
    // (Ümit #20390).
    if (homeScreenApp()) {
      return "Nothing was recorded: the microphone is not allowed for this app. Close Agent Hub (swipe it away in the app switcher), open it again, tap the microphone and choose Allow. If it does not ask: iPhone Settings → Apps → Safari → Microphone → Ask, then try again.";
    }
    return "Nothing was recorded: the microphone is not allowed for this site. On the iPhone: aA (left of the address) → Website Settings → Microphone → Allow; elsewhere, the lock or site settings next to the address. Then tap the microphone again.";
  }
  if (name === "NotFoundError" || name === "OverconstrainedError") {
    return "Nothing was recorded: this device has no microphone the page can use. If you use AirPods or a headset, check it is connected, then tap the microphone again.";
  }
  if (name === "NotReadableError" || name === "AbortError") {
    return "Nothing was recorded: the microphone is busy or would not start. Another app may be using it (a call, a video, another tab recording). Close that, then tap the microphone again.";
  }
  return `Nothing was recorded: the microphone did not open (${errorText(err)}). Tap the microphone again; if it keeps failing, reload the page.`;
}

/**
 * Sends the recording to `view` as `chosen` says, with `attached`: the files waiting in its box when it was first sent
 * (Ümit #14611: a screenshot stayed behind after the voice message went), the same ones again on a retry (Codex
 * #35228: another box's files never go with it). Sent, they leave their box. With `replay`, the post that could not
 * be confirmed goes again as it was, with its key (Codex #38254).
 */
async function send(
  file: File,
  duration: number,
  view: View,
  chosen: Chosen,
  attached: readonly Staged[],
  replay?: { unsent: Unconfirmed; said: string | undefined }
): Promise<void> {
  // Only the microphone waits for this one: the box and Send stay usable while it uploads and is written out
  // (Ümit #21639, #21640: "the message box gets frozen" during a slow transcription).
  dom.voiceBtn.disabled = true;
  let said = replay?.said;
  try {
    showStatus(`Sending the voice message (${clock(duration)})…`);
    if (replay) await deliver(view, replay.unsent.request, chosen, replay.unsent.since);
    else {
      const ref = await uploadFile(file);
      const others: string[] = [];
      for (const extra of attached) others.push(await fileIdOf(extra));
      showStatus("Turning speech into text…");
      said = await transcribe(ref.id);
      // "mention codex" said in it becomes @codex, so it wakes and notifies like a typed mention (Can #19278).
      const text = said === undefined ? "🎤 (voice message: the recording only; its text could not be made)" : said ? `🎤 ${spokenMentions(said, spokenNames())}` : "🎤 (voice message: no speech recognized)";
      // Asked first when its first line names a room or thread said elsewhere as a rule (Ümit #35075), as typed ones
      // are; Cancel keeps the recording, to send again or discard.
      if (!(await placeConfirmedIn(view, text, chosen))) {
        offerResend(file, duration, view, chosen, attached, "you chose not to send it here.");
        return;
      }
      await postToView(view, text, [ref.id, ...others], chosen);
    }
    unstage(attached);
    // A voice reply to a message answers it: its banner goes and its conversation counts as read, as for a typed reply
    // in the banner (toast.ts; Ümit #19819: in the demos Maya answers banners by voice).
    if (chosen.reply && view.kind === "conversation") {
      document.dispatchEvent(new CustomEvent("agent-hub:voice-reply-sent", { detail: { conversationId: view.id, message: chosen.reply } }));
    }
    if (said === undefined) {
      // Said in the person's terms, not as a connection error: the message did go out (Ümit #12058).
      hideStatus();
      showError("Your voice message was sent, but without its text: turning speech into text failed three times (the page was in the background, or the connection dropped). Agents get the recording, which few of them can play: if it matters, say it again or type it.");
      return;
    }
    if (viewHash(state.view) !== viewHash(view)) {
      // Said once, then gone: it stayed under the box and later read as news about the next message (Ümit #14599).
      // A reply from a banner was not recorded "there": it names whom it answered, and goes sooner (busy-day review V1).
      const note = chosen.reply
        ? `Voice reply sent to @${chosen.reply.from} in ${viewLabel(view)}.`
        : `Voice message sent to ${viewLabel(view)}, where it was recorded.`;
      showStatus(note);
      setTimeout(() => {
        if (dom.voiceBar.textContent === note) hideStatus();
      }, chosen.reply ? 4000 : 8000);
    } else hideStatus();
  } catch (err) {
    if (err instanceof Unconfirmed) return offerUnconfirmed(file, duration, view, chosen, attached, err, said);
    // "Nothing was lost: try again" is not true of a recording; the offer below says what is kept.
    const why = errorText(err).replace(/ Nothing was lost: try again in a moment\.$/, "").replace(/\.$/, "");
    const now = err instanceof ApiError && err.status === 409 && chosen.reply ? await refetchMessage(chosen.reply.seq).catch(() => undefined) : undefined;
    // Refused because the message it answers moved (not for another 409: someone in the DM left the bus).
    const was = chosen.reply && replyExpected(chosen.reply.conversationId, chosen.reply);
    const is = now && replyExpected(now.conversation.id, now.message, now.where);
    if (now && was && is && (was.expectedConversationId !== is.expectedConversationId || was.expectedThreadRoot !== is.expectedThreadRoot)) {
      offerMoved(file, duration, view, chosen, attached, now, `${why}.`);
    } else offerResend(file, duration, view, chosen, attached, `${why}.`);
  } finally {
    dom.voiceBtn.disabled = false;
    updateComposerState();
  }
}

/** Suppresses the synthetic click after a touch/pointer press; click remains the universal tap/keyboard fallback. */
let lastVoicePressAt = Number.NEGATIVE_INFINITY;

function beginVoicePress(by: string): void {
  lastVoicePressAt = performance.now();
  // 🎤 again during a click-started recording sends it.
  if (recording && state.voiceLatched) return void stop(false);
  // 🎤 again while the microphone is still starting cancels it.
  if (opening) {
    startCancelled = true;
    hideStatus();
    return;
  }
  held = true;
  startedBy = by;
  void start();
}

function releaseVoicePress(clientX: number, clientY: number): void {
  lastVoicePressAt = performance.now();
  held = false;
  if (!recording || state.voiceLatched) return;
  // A short press was a click: keep recording until Send. So is a hold let go before anyone spoke: sending it sent
  // silence ("no speech recognized"; Ümit #13017, #13023, with a headset that starts slowly).
  if (recordedMs(recording) < MIN_RECORDING_MS) return setLatched(true);
  if (!recording.spoke) {
    setLatched(true);
    return showStatus("Still recording: nothing was heard yet. Speak, then press ➤ (🗑 drops it).");
  }
  const box = dom.voiceBtn.getBoundingClientRect();
  const away =
    clientX < box.left - CANCEL_DISTANCE_PX ||
    clientX > box.right + CANCEL_DISTANCE_PX ||
    clientY < box.top - CANCEL_DISTANCE_PX ||
    clientY > box.bottom + CANCEL_DISTANCE_PX;
  void stop(away);
  if (away) showStatus("Recording discarded: your finger let go away from 🎤. Tap 🎤 once, then ➤, to send without holding.");
}

dom.voiceBtn.addEventListener("pointerdown", (event) => {
  if (PHONE_TOUCH.matches || event.button !== 0) return;
  event.preventDefault();
  try {
    dom.voiceBtn.setPointerCapture(event.pointerId);
  } catch {
    // the window listener below still hears the release
  }
  beginVoicePress("a mouse press");
});

dom.voiceBtn.addEventListener("pointerup", (event) => {
  if (PHONE_TOUCH.matches) return;
  releaseVoicePress(event.clientX, event.clientY);
});

// Hold ⌘/Ctrl+Space or Option/Alt+Space to talk, let go to send, as holding 🎤 (Can #19302); a short press starts a
// recording that Send, or the keys again, sends. A Mac usually keeps ⌘Space (Spotlight) and Ctrl+Space (switching the
// keyboard language) for itself, so the page never sees them (Can #19304); Option+Space reaches it.
let keyHeld = false;
const talkKeys = (event: KeyboardEvent): boolean =>
  event.code === "Space" && !event.shiftKey && [event.ctrlKey, event.metaKey, event.altKey].filter(Boolean).length === 1;
document.addEventListener("keydown", (event) => {
  if (!talkKeys(event)) return;
  event.preventDefault();
  // Only the browser's own repeat counts as still held: a lost key-up (the system took it) must not swallow every
  // later press (Can #19310: a long hold did nothing at all).
  if (event.repeat) return;
  keyHeld = true;
  // Pressing the keys again while the microphone opens does not cancel it, as 🎤 again does: a quick second press
  // (or a key the system sends twice) cancelled every start (Can #19308). It says it is still opening.
  if (opening) return showStatus("Still opening the microphone… (Esc cancels)");
  beginVoicePress("the talk keys");
});
document.addEventListener("keyup", (event) => {
  if (!keyHeld || (event.code !== "Space" && event.key !== "Control" && event.key !== "Meta" && event.key !== "Alt")) return;
  keyHeld = false;
  const box = dom.voiceBtn.getBoundingClientRect();
  releaseVoicePress(box.left + box.width / 2, box.top + box.height / 2);
});
window.addEventListener("blur", () => {
  if (!keyHeld) return;
  keyHeld = false;
  const box = dom.voiceBtn.getBoundingClientRect();
  releaseVoicePress(box.left + box.width / 2, box.top + box.height / 2);
});

// Native touch events are the dependable user gesture on iPhone Safari, especially when its microphone permission
// sheet takes pointer capture away from the page (Ümit #16238, #16239). A touch no longer starts at once: a finger that
// slides off (a swipe or a brush on the way to ➤ or the keyboard) starts nothing (Ümit #22725, #22728: "it starts by
// accident, I don't want it to start"). A tap starts on lifting the finger; a finger held still starts the hold, but not
// while the phone has yet to ask for the microphone, as an iPhone does each time the app starts: its question ends a hold
// anyway, and a finger resting on 🎤 while reading brought the question, or its refusal, out of nowhere (Ümit #42757).
const HOLD_START_MS = 250;
const TOUCH_SLOP_PX = 12;
let touchAt: { x: number; y: number; timer: ReturnType<typeof setTimeout> } | undefined;
dom.voiceBtn.addEventListener(
  "touchstart",
  (event) => {
    if (!PHONE_TOUCH.matches) return;
    event.preventDefault();
    const touch = event.touches[0];
    // While recording (or opening), a touch acts at once as before: 🎤 again sends, or cancels the opening.
    if (recording || opening) return beginVoicePress("a touch");
    quietPress();
    if (touchAt) clearTimeout(touchAt.timer);
    // Has the phone still to ask? Known well before the hold would begin.
    let asks = micTries.worked === 0;
    if (asks) void microphonePermission().then((permission) => (asks = permission !== "granted"));
    touchAt = {
      x: touch?.clientX ?? 0,
      y: touch?.clientY ?? 0,
      timer: setTimeout(() => {
        touchAt = undefined;
        if (asks) {
          const hint = "Tap 🎤 to record: holding it works once the microphone is allowed.";
          showStatus(hint);
          setTimeout(() => dom.voiceBar.textContent === hint && hideStatus(), 4000);
          return;
        }
        beginVoicePress("a finger held on it");
      }, HOLD_START_MS),
    };
  },
  { passive: false }
);
dom.voiceBtn.addEventListener(
  "touchmove",
  (event) => {
    const touch = event.touches[0];
    if (!touchAt || !touch) return;
    if (Math.hypot(touch.clientX - touchAt.x, touch.clientY - touchAt.y) > TOUCH_SLOP_PX) {
      clearTimeout(touchAt.timer);
      touchAt = undefined;
    }
  },
  { passive: true }
);
dom.voiceBtn.addEventListener(
  "touchend",
  (event) => {
    if (!PHONE_TOUCH.matches) return;
    event.preventDefault();
    lastVoicePressAt = performance.now();
    if (touchAt) {
      // A tap: lifted before the hold began, without sliding off. It records until ➤.
      clearTimeout(touchAt.timer);
      touchAt = undefined;
      beginVoicePress("a tap");
      held = false;
      return;
    }
    const touch = event.changedTouches[0];
    releaseVoicePress(touch?.clientX ?? 0, touch?.clientY ?? 0);
  },
  { passive: false }
);
dom.voiceBtn.addEventListener("touchcancel", () => {
  if (!touchAt) return;
  clearTimeout(touchAt.timer);
  touchAt = undefined;
});
// Safari can synthesize only a click for a quick tap after browser chrome, the keyboard, or an accessibility gesture
// consumed the pointer/touch sequence. Keep click as a fallback without starting twice after a normal touch (#16271).
dom.voiceBtn.addEventListener("click", () => {
  if (performance.now() - lastVoicePressAt < 700) return;
  held = false;
  beginVoicePress("a click with no touch before it");
  held = false;
});


// The phone took the touch away (a permission prompt, the microphone's dialog in a Home Screen app, a swipe): the
// recording goes on as if 🎤 had been tapped, so ➤ sends it and 🗑 drops it. Throwing it away lost what she said
// ("it stops", Ümit #14009, #14010).
dom.voiceBtn.addEventListener("pointercancel", () => {
  held = false;
  if (!recording || state.voiceLatched) return;
  setLatched(true);
  showStatus("Still recording: tap ➤ to send it (🗑 drops it).");
});
// A release the button never heard (the touch went to a dialog in between): the same, so ➤ is never left grey with the
// finger already off 🎤 (Ümit #14009).
for (const type of ["pointerup", "touchend"] as const) {
  window.addEventListener(type, (event) => {
    // A finger's own end on 🎤 comes right after its pointerup: letting go sends, it does not go on recording (Codex #43800).
    if (type === "pointerup" && PHONE_TOUCH.matches && dom.voiceBtn.contains(event.target as Node)) return;
    if (!held) return;
    held = false;
    if (recording && !state.voiceLatched) setLatched(true);
  });
}
dom.voiceBtn.addEventListener("contextmenu", (event) => event.preventDefault());

dom.voiceDelete.addEventListener("click", () => void stop(true));
dom.voicePause.addEventListener("click", () => {
  if (recording) setPaused(recording, !recording.pausedAt);
});
setIcon(dom.voiceBtn, "mic");
setIcon(dom.voiceDelete, "trash");
setIcon(dom.voicePause, "pause");


/**
 * 🎤 on a notification (Ümit #12766): a voice message to that notification's conversation, as a reply to its message,
 * from wherever you are. It records in the message box's panel ("0:04 → #room"), started by a click: Send sends it,
 * 🗑 or Esc drops it.
 */
/**
 * Records a voice reply to `reply`; with `part`, the reply quotes only that (e.g. one of its files, Ümit #20839). With
 * "Writes my words into the box" on and the reply in the conversation on screen, it is a typed reply written while she
 * talks instead, as 🎤 in the box does, so she sees her words and their corrections (Ümit #28041). A banner's reply to
 * another conversation stays a voice message.
 */
export function startVoiceReply(view: View, reply: Message, part?: string): void {
  if (recording || opening) return;
  held = false;
  startedBy = "a message's 🎤";
  if (voiceIntoBox() && view.kind === "conversation" && state.view.kind === "conversation" && view.id === state.view.id) {
    setReplyTo(reply, part);
    void start();
    return;
  }
  void start({ view, chosen: { reply, item: undefined, ...(part ? { part } : {}) } });
}
// Send during a recording sends the recording (capture: before send.ts sends the typed text). While the microphone is
// still opening there is no recording yet: Send then sent the waiting screenshot alone, and the voice message after it
// went alone too (Ümit #21201, #21204, #21215). It waits instead, and says so. While the last words of a recording into
// the box are written out, Send did nothing at all (Ümit #24425: "I push, push, push"): it now sends them once they are in.
dom.composer.addEventListener(
  "submit",
  (event) => {
    if (!recording && !opening && !state.voiceFinishing) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    // ➤ during a recording into the box ends it and sends its words once they are written out: pressing ➤ again
    // after "Writing out your last words…" was needed before (Ümit #25808).
    if (recording) {
      if (recording.intoBox) sendWhenIn = true;
      return void stop(false);
    }
    if (state.voiceFinishing) {
      sendWhenIn = true;
      return showStatus("Writing out your last words… ➤ sends them as soon as they are in.");
    }
    showStatus("The microphone is still opening: nothing was sent. Speak once the timer runs, then press ➤.");
    reportVoice(`➤ pressed while the microphone was still opening, ${Date.now() - openingAt} ms after 🎤.`);
  },
  { capture: true }
);

document.addEventListener("keydown", (event) => {
  if (event.key !== "Escape") return;
  if (recording) {
    event.preventDefault();
    void stop(true);
  } else if (opening) {
    // Still starting (permission prompt, or waiting for the microphone): cancelled before it began (codex-ui #10631).
    event.preventDefault();
    startCancelled = true;
    hideStatus();
  }
});
