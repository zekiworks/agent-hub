import type { FileRef } from "@agent-bus/protocol";
import { h } from "./html";
import { setIcon } from "./icons";
import { uploadFile } from "./send";
import { reportVoice } from "./crashlog";
import { quiet, quietKnown, quietOpening, quietPress } from "./quiet";
import { chosenMicrophone, keyboardDown, CALL_OPENS, LAST_WORDS_MS, MIME_TYPES, microphoneError, inCall, offerReload, pausedAndSilent, PHONE_TOUCH, reportRefusal, SILENT_MICROPHONE, spokenWords, tapStillActive, transcribe, whisper, openMedia } from "./voice";

/** While talking: the recorder hands over its audio this often, and the words so far are asked for this often. */
const LIVE_SLICE_MS = 500;
const LIVE_EVERY_MS = 1000;
/** How long a box's recording runs before its first seconds are checked for pure silence (as the message box's). */
const FIRST_SECONDS_MS = 3000;
/**
 * The longest a box's recording runs, as the message box's (voice.ts): then it stops and writes itself in. Without it a
 * recording left running grew past 11 minutes, and its live words, asked every few seconds for the whole of it, held
 * the shared speech-to-text so others' voice messages timed out (Ümit #23546, 4 Dec).
 */
const MAX_RECORDING_MS = 5 * 60_000;

/**
 * A microphone in every box a person writes in, besides the message box's own (Ümit #19957: the New thread window had
 * none). Tap, speak, tap again: the words appear where the cursor is while she talks (Ümit #22697: the title and first
 * message of New thread, as the message box does since c5faa91), to read and change before saving. Nothing is sent by
 * it; the recording is not kept as a message.
 */
export function dictated<T extends HTMLInputElement | HTMLTextAreaElement>(
  field: T,
  /** Given, the recording is kept: told once uploaded, so a box that becomes a message can send it as a voice message. */
  kept?: (ref: FileRef) => void
): HTMLElement {
  const wrap = h("span", "dictate-wrap");
  if (field.parentNode) field.replaceWith(wrap);
  const button = h("button", "dictate-btn");
  button.type = "button";
  const note = h("span", "dictate-note");
  note.setAttribute("role", "status");
  // While recording, a bar under the box as in the message box (Ümit #21675): the red dot and how long so far, ⏸/▶ to
  // pause, 🗑 to throw it away, and ✓ to finish writing into the box without sending. Tapping 🎤 again also finishes.
  // The form's own Send or Post button can stop and submit once the final words arrive.
  const bar = h("span", "dictate-bar");
  bar.hidden = true;
  const dot = h("span", "dictate-dot", "●");
  const time = h("span", "dictate-time", "0:00");
  const pause = h("button", "dictate-ctl");
  pause.type = "button";
  const trash = h("button", "dictate-ctl");
  trash.type = "button";
  setIcon(trash, "trash");
  trash.title = "Delete the recording";
  trash.setAttribute("aria-label", trash.title);
  const done = h("button", "dictate-ctl dictate-done");
  done.type = "button";
  setIcon(done, "check");
  done.title = "Finish dictating without sending";
  done.setAttribute("aria-label", done.title);
  bar.append(dot, time, pause, trash, done);
  wrap.append(field, button, bar, note);
  let ticking: ReturnType<typeof setInterval> | undefined;
  let spokenMs = 0;
  let since = 0;
  const showTime = (): void => {
    if (away()) return leave();
    const ms = spokenMs + (recorder?.state === "recording" ? Date.now() - since : 0);
    const s = Math.floor(ms / 1000);
    time.textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
    if (ms >= MAX_RECORDING_MS && recorder?.state === "recording") recorder.stop();
  };
  const setPause = (paused: boolean): void => {
    setIcon(pause, paused ? "play" : "pause");
    pause.title = paused ? "Go on recording" : "Pause the recording";
    pause.setAttribute("aria-label", pause.title);
    dot.classList.toggle("paused", paused);
  };
  const showBar = (on: boolean): void => {
    bar.hidden = !on;
    if (ticking) clearInterval(ticking);
    ticking = undefined;
    if (on) {
      spokenMs = 0;
      since = Date.now();
      setPause(false);
      showTime();
      ticking = setInterval(showTime, 250);
    }
  };

  let recorder: MediaRecorder | undefined;
  /** What was said is not written in: thrown away with 🗑, or its box is gone. */
  let dropped = false;
  /** Its box left the page, or is out of sight (its window or the Workspace closed, another room's page shown). */
  const away = (): boolean => !wrap.isConnected || wrap.offsetParent === null;
  /**
   * Nothing listens where nobody sees it (Codex #39581: leaving a bug's page left the microphone on, still written out).
   * A box only out of sight keeps what was said; one that is gone, or whose window closed, drops it.
   */
  const leave = (): void => {
    if (!recorder || recorder.state === "inactive") return;
    dropped = !wrap.isConnected || !!wrap.closest("dialog:not([open])");
    note.textContent = "";
    recorder.stop();
  };
  let stream: MediaStream | undefined;
  /** A call in this browser hears me again (quiet.ts). */
  let over: (() => void) | undefined;
  /** Her words while she talks, written into the box between its text before and after the cursor. */
  let live: { before: string; after: string; words: string; language?: string } | undefined;
  /** The last words are being written out: the box stays read-only until they are in. */
  let writing = false;
  /** Its window's Send was pressed while she talked or the last words were on their way: it goes once they are in. */
  let submitWhenIn = false;
  let form: HTMLFormElement | null = null;
  // The box was editable again before its last words came: Send went with the words so far, then the last words wrote
  // them back and she sent them again (Ümit #24432/#24433, #24454: "it disappears and it comes back"). Send now waits.
  const holdSubmit = (event: Event): void => {
    if (!recorder && !writing) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    submitWhenIn = true;
    wrap.dataset.sending = "1"; // what goes with the words, such as the message answered, is settled (bugs.ts)
    note.textContent = "Writing out your last words… it goes as soon as they are in.";
    if (recorder && recorder.state !== "inactive") recorder.stop();
  };
  /** The box is hers again; true when Send was pressed meanwhile. */
  const unlock = (): boolean => {
    field.readOnly = false;
    writing = false;
    form?.removeEventListener("submit", holdSubmit, { capture: true });
    form = null;
    const go = submitWhenIn;
    submitWhenIn = false;
    delete wrap.dataset.sending;
    return go;
  };
  const idle = (): void => {
    setIcon(button, "mic");
    button.classList.remove("recording", "writing");
    button.disabled = false;
    button.title = "Talk instead of typing: tap, speak, then tap again";
    button.setAttribute("aria-label", button.title);
  };
  const stopTracks = (): void => {
    stream?.getTracks().forEach((track) => track.stop());
    stream = undefined;
    over?.();
    over = undefined;
  };
  idle();

  const open = async (): Promise<MediaStream> => {
    const wanted = chosenMicrophone();
    if (wanted) {
      try {
        return await openMedia({ audio: { deviceId: { exact: wanted } } }, () => !away());
      } catch {
        // The chosen microphone is gone: the browser's default below.
      }
    }
    return openMedia({ audio: true }, () => !away());
  };

  /** The microphone is being opened: a second tap must not open another one. */
  let opening = false;
  const start = async (afresh = false): Promise<void> => {
    // In a call only this box hears it (Ümit #43674).
    const whispered = whisper();
    if (inCall() && !whispered) {
      note.textContent = CALL_OPENS;
      return;
    }
    const opened = quietOpening();
    note.textContent = "Opening the microphone…";
    dropped = false;
    opening = true;
    let waited = false;
    let active: boolean | undefined;
    try {
      // As in the message box (ce3266a): with the phone's keyboard up, an iPhone may never finish opening the
      // microphone (Ümit #21364, #21624 in the New thread window), so the keyboard goes down first, from whichever box.
      waited = await keyboardDown();
      await quietKnown();
      active = tapStillActive();
      stream = whispered ?? (await open());
      over = quiet("record");
    } catch (error) {
      for (const track of whispered?.getTracks() ?? []) track.stop();
      if (away()) return void (note.textContent = "");
      reportRefusal(error, "a box's 🎤", waited, active);
      note.textContent = microphoneError(error);
      offerReload(error, note);
      return;
    } finally {
      opening = false;
      opened();
    }
    // Allowed only once she had left: closed again, nothing recorded.
    if (away()) {
      note.textContent = "";
      stopTracks();
      return;
    }
    const mimeType = MIME_TYPES.find((type) => MediaRecorder.isTypeSupported(type));
    const chunks: Blob[] = [];
    let rec: MediaRecorder;
    try {
      rec = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
      rec.start(LIVE_SLICE_MS);
    } catch (error) {
      // The browser refuses to record: its microphone is not kept open for nothing.
      stopTracks();
      note.textContent = microphoneError(error);
      return;
    }
    recorder = rec;
    rec.addEventListener("dataavailable", (event) => {
      if (event.data.size > 0) chunks.push(event.data);
    });
    rec.addEventListener("stop", () => void write(new Blob(chunks, { type: rec.mimeType || "audio/webm" })));
    // Where her words go: between the box's text before and after the cursor; only the microphone writes there now.
    const at = field.selectionStart ?? field.value.length;
    live = { before: field.value.slice(0, at), after: field.value.slice(field.selectionEnd ?? at), words: "" };
    field.readOnly = true;
    submitWhenIn = false;
    form = field.closest("form");
    form?.addEventListener("submit", holdSubmit, { capture: true });
    void writeLive(rec, chunks);
    void checkFirstSeconds(rec, chunks, afresh);
    button.classList.add("recording");
    button.title = "Stop, and write what you said into the box";
    button.setAttribute("aria-label", button.title);
    note.textContent = "";
    showBar(true);
  };

  /**
   * After the first seconds: when all that was recorded decodes to pure silence (the iPhone handing over a microphone
   * that gives nothing, Ümit #29779 in the New thread window), the recording is dropped (nothing was in it) and the
   * microphone opened afresh once; the same again, she is told what helps. Speech already recorded ends the check with
   * no pause; only suspected silence pauses the recorder, so words starting meanwhile are not dropped with it
   * (pausedAndSilent, Codex #29785, #29788). Sound, or nothing decodable, and
   * it goes on; paused (⏸) or stopped by her meanwhile, it is left to her.
   */
  const checkFirstSeconds = async (rec: MediaRecorder, chunks: Blob[], afresh: boolean): Promise<void> => {
    await new Promise((resolve) => setTimeout(resolve, FIRST_SECONDS_MS));
    if (recorder !== rec) return;
    const untouched = (): boolean => recorder === rec && !dot.classList.contains("paused");
    if (!(await pausedAndSilent(rec, chunks, untouched))) return;
    if (!untouched() || rec.state === "inactive") return;
    dropped = true;
    rec.addEventListener(
      "stop",
      () => {
        if (!afresh) {
          void start(true);
          return;
        }
        reportVoice(`a box's 🎤: the first seconds recorded were pure silence twice in a row: told to reopen the app.`);
        note.textContent = SILENT_MICROPHONE;
      },
      { once: true }
    );
    rec.stop();
  };

  /** Asks for the words so far about every second while `rec` records, one request at a time. */
  const writeLive = async (rec: MediaRecorder, chunks: Blob[]): Promise<void> => {
    let asked = 0;
    let since = Date.now();
    while (recorder === rec && rec.state !== "inactive") {
      await new Promise((resolve) => setTimeout(resolve, Math.max(0, LIVE_EVERY_MS - (Date.now() - since))));
      since = Date.now();
      if (recorder !== rec || rec.state !== "recording" || chunks.length === asked) continue;
      asked = chunks.length;
      const said = await spokenWords(new Blob(chunks, { type: rec.mimeType || "audio/webm" }), 30_000, true, live?.language);
      // Stopped meanwhile (the state is read again after the wait): the last words come from the whole recording
      // (write), not from this piece.
      if (recorder !== rec || (rec.state as RecordingState) === "inactive" || !said || !live) continue;
      live.words = said.words;
      // Found from a few words, not one: a single short word can be heard as the wrong language.
      if (said.words.split(/\s+/).length >= 3) live.language ??= said.language;
      show();
    }
  };

  /** The box as it was around the cursor, with the words so far where she tapped 🎤; the cursor after them. */
  const show = (): void => {
    if (!live) return;
    const head = live.words && live.before && !/\s$/.test(live.before) ? `${live.before} ${live.words}` : `${live.before}${live.words}`;
    field.value = head + live.after;
    field.setSelectionRange(head.length, head.length);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  };

  const write = async (blob: Blob): Promise<void> => {
    showBar(false);
    stopTracks();
    recorder = undefined;
    writing = true;
    /** Back to the box as it was: no words from this recording. */
    const undo = (): void => {
      if (live) live.words = "";
      show();
      live = undefined;
    };
    if (dropped || !wrap.isConnected) {
      unlock();
      undo();
      idle();
      return;
    }
    if (blob.size < 1000) {
      unlock();
      undo();
      idle();
      note.textContent = "Nothing was recorded: the microphone gave no sound.";
      return;
    }
    button.classList.remove("recording");
    button.classList.add("writing");
    button.disabled = true;
    note.textContent = "Writing out your last words…";
    let said: string | undefined;
    try {
      if (kept) {
        // Kept as the voice message the box becomes: uploaded, and written out from the stored file.
        const ext = blob.type.includes("mp4") ? "m4a" : blob.type.includes("ogg") ? "ogg" : "webm";
        const stamp = new Date().toISOString().slice(0, 19).replace(/[-:]/g, "").replace("T", "-");
        const ref = await uploadFile(new File([blob], `voice-${stamp}.${ext}`, { type: blob.type }));
        kept(ref);
        said = (await transcribe(ref.id))?.trim();
      } else said = (await spokenWords(blob, LAST_WORDS_MS, false, live?.language))?.words;
    } catch {
      said = undefined;
    }
    idle();
    const sending = form;
    const submit = unlock();
    if (said === undefined) {
      // The words so far stay; only the end may be missing. Not sent: she checks it first.
      note.textContent = live?.words
        ? "The last words could not be written out (this Hub's speech-to-text did not answer): check the end."
        : "Could not write it out: this Hub's speech-to-text did not answer. Type it instead.";
      live = undefined;
      return;
    }
    if (said === "") {
      undo();
      note.textContent = "No speech was recognized.";
      return;
    }
    note.textContent = "";
    if (live) live.words = said;
    show();
    live = undefined;
    // On a phone the box is left unfocused: focused from code it gets no keyboard, and a tap then brought none (Ümit #24465).
    if (PHONE_TOUCH.matches) field.blur();
    else field.focus();
    if (submit) sending?.requestSubmit();
  };

  button.addEventListener("pointerdown", quietPress);
  button.addEventListener("click", () => {
    if (recorder && recorder.state !== "inactive") recorder.stop();
    else if (!recorder && !opening) void start();
  });
  pause.addEventListener("click", () => {
    if (recorder?.state === "recording") {
      spokenMs += Date.now() - since;
      recorder.pause();
      setPause(true);
    } else if (recorder?.state === "paused") {
      since = Date.now();
      recorder.resume();
      setPause(false);
    }
    showTime();
  });
  trash.addEventListener("click", () => {
    if (!recorder || recorder.state === "inactive") return;
    dropped = true;
    recorder.stop();
    note.textContent = "Deleted: nothing was written in.";
  });
  done.addEventListener("click", () => {
    if (recorder && recorder.state !== "inactive") recorder.stop();
  });
  return wrap;
}
