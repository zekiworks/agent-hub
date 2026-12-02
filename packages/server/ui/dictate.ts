import type { FileRef } from "@agent-bus/protocol";
import { h } from "./html";
import { setIcon } from "./icons";
import { uploadFile } from "./send";
import { chosenMicrophone, MIME_TYPES, microphoneError, PHONE_TOUCH, transcribe } from "./voice";

/**
 * A microphone in every box a person writes in, besides the message box's own (Ümit #19957: the New thread window had
 * none). Tap, speak, tap again: the recording goes to the Hub's speech-to-text and its words are put where the cursor
 * is, to read and change before saving. Nothing is sent by it; the recording is not kept as a message.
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
  // pause, 🗑 to throw it away, ➤ to write it into the box (Ümit #21964: a second tap on the microphone was not
  // obvious; the recording stayed red). The microphone again does the same as ➤.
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
  setIcon(done, "send");
  done.title = "Done: write it into the box";
  done.setAttribute("aria-label", done.title);
  bar.append(dot, time, pause, trash, done);
  wrap.append(field, button, bar, note);
  let ticking: ReturnType<typeof setInterval> | undefined;
  let spokenMs = 0;
  let since = 0;
  const showTime = (): void => {
    const ms = spokenMs + (recorder?.state === "recording" ? Date.now() - since : 0);
    const s = Math.floor(ms / 1000);
    time.textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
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
  /** The window closed while recording: what was said is not written in. */
  let dropped = false;
  let stream: MediaStream | undefined;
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
  };
  idle();

  const open = async (): Promise<MediaStream> => {
    const wanted = chosenMicrophone();
    if (wanted) {
      try {
        return await navigator.mediaDevices.getUserMedia({ audio: { deviceId: { exact: wanted } } });
      } catch {
        // The chosen microphone is gone: the browser's default below.
      }
    }
    return navigator.mediaDevices.getUserMedia({ audio: true });
  };

  /** The microphone is being opened: a second tap must not open another one. */
  let opening = false;
  const start = async (): Promise<void> => {
    note.textContent = "Opening the microphone…";
    dropped = false;
    opening = true;
    try {
      // As in the message box (ce3266a): with the phone's keyboard up, an iPhone may never finish opening the
      // microphone (Ümit #21364, #21624 in the New thread window), so the keyboard goes down first.
      if (PHONE_TOUCH.matches && document.activeElement === field) {
        field.blur();
        await new Promise((resolve) => setTimeout(resolve, 350));
      }
      stream = await open();
    } catch (error) {
      note.textContent = microphoneError(error);
      return;
    } finally {
      opening = false;
    }
    const mimeType = MIME_TYPES.find((type) => MediaRecorder.isTypeSupported(type));
    const chunks: Blob[] = [];
    const rec = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
    recorder = rec;
    rec.addEventListener("dataavailable", (event) => {
      if (event.data.size > 0) chunks.push(event.data);
    });
    rec.addEventListener("stop", () => void write(new Blob(chunks, { type: rec.mimeType || "audio/webm" })));
    rec.start();
    button.classList.add("recording");
    button.title = "Stop, and write what you said into the box";
    button.setAttribute("aria-label", button.title);
    note.textContent = "";
    showBar(true);
  };

  const write = async (blob: Blob): Promise<void> => {
    showBar(false);
    stopTracks();
    recorder = undefined;
    if (dropped || !wrap.isConnected) {
      idle();
      return;
    }
    if (blob.size < 1000) {
      idle();
      note.textContent = "Nothing was recorded: the microphone gave no sound.";
      return;
    }
    button.classList.remove("recording");
    button.classList.add("writing");
    button.disabled = true;
    note.textContent = "Writing it out…";
    const ext = blob.type.includes("mp4") ? "m4a" : blob.type.includes("ogg") ? "ogg" : "webm";
    let said: string | undefined;
    try {
      const stamp = new Date().toISOString().slice(0, 19).replace(/[-:]/g, "").replace("T", "-");
      const ref = await uploadFile(new File([blob], `${kept ? `voice-${stamp}` : "dictation"}.${ext}`, { type: blob.type }));
      kept?.(ref);
      said = (await transcribe(ref.id))?.trim();
    } catch {
      said = undefined;
    }
    idle();
    if (said === undefined) {
      note.textContent = "Could not write it out: this Hub's speech-to-text did not answer. Type it instead.";
      return;
    }
    if (said === "") {
      note.textContent = "No speech was recognized.";
      return;
    }
    note.textContent = "";
    const start = field.selectionStart ?? field.value.length;
    const end = field.selectionEnd ?? start;
    const before = field.value.slice(0, start);
    const text = before && !/\s$/.test(before) ? ` ${said}` : said;
    field.setRangeText(text, start, end, "end");
    field.dispatchEvent(new Event("input", { bubbles: true }));
    field.focus();
  };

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
  // A window closed while recording: stop and drop it.
  field.closest("dialog")?.addEventListener("close", () => {
    if (!recorder || recorder.state === "inactive") return;
    dropped = true;
    recorder.stop();
    note.textContent = "";
  });
  return wrap;
}
