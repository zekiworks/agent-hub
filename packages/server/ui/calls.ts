// Voice calls (Can #40083): 📞 on a person's row in the sidebar calls them, or brings them into the call I am in; Join on
// their page starts it; ⏻ beside PEOPLE hangs up. The Hub mixes the sound (server's calls.ts): this page sends it my
// microphone and plays the one channel that comes back.
//
// iOS lets a page open the microphone and play sound only inside the tap, so both start before the Hub is asked
// anything (antigravity-benchmark #40088); refused or answered elsewhere, they are closed again at once.
//
// Whoever comes in hears me only once this page has shown their name and played its sound (Can #40093): it tells the Hub
// so ("shown"), which holds my voice back from them until then.
import { CALL_CLOSED, type CallSeatResponse, type CallState, type IncomingRing, type MyCall } from "@agent-bus/protocol";
import { ApiError, postJson, SESSION_KEY } from "./api";
import { askChoice } from "./dialogs";
import { dom, HANDHELD } from "./dom";
import { errorText, nameList } from "./format";
import { h } from "./html";
import { icon, setIcon } from "./icons";
import { conversationTitle, participantDisplayName, state as page } from "./state";
import { microphoneError, openCallMicrophone, recordingNow, releaseCallMicrophone } from "./voice";

/** This page, among all of mine: the Hub gives a call's sound to one of them. */
const device = [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("");
const NOTICE_MS = 7000;
/** The sound for someone coming in, and how long until it has been heard. */
const CAME_IN = [660, 880];
const CAME_IN_MS = 450;
/** Sound the connection has not taken yet, above which new frames are left out (half a second). */
const BEHIND_BYTES = 16_000;

let now: CallState = { rings: [] };

/** My microphone and the call's sound on this page. */
interface Sound {
  audio: AudioContext;
  mic?: MediaStream;
  speaker?: AudioWorkletNode;
  socket?: WebSocket;
  ticket?: string;
  /** The people (by entry) this page has shown and sounded for, and those whose sound is playing. */
  shown: Set<number>;
  sounding: Set<number>;
  muted: boolean;
  closed: boolean;
  wake?: WakeLockSentinel;
}
let sound: Sound | undefined;
/** A call is being placed, answered or moved here: another press does nothing. */
let busy = false;

/** This page carries a call's sound: it must not reload by itself. */
export function inCallHere(): boolean {
  return sound !== undefined;
}

/** Tells iOS that sound is coming and going (its speaker choice, the silent switch); others have no such setting. */
function audioSession(type: "play-and-record" | "auto"): void {
  const session = (navigator as { audioSession?: { type: string } }).audioSession;
  if (session) session.type = type;
}

/** Opens the microphone and the way out for sound. Call it in the tap itself. */
function openSound(): { mine: Sound; ready: Promise<void> } {
  if (!navigator.mediaDevices?.getUserMedia || typeof AudioWorkletNode === "undefined") {
    throw new Error("Calls need the microphone, which this browser gives only to an https address (or localhost). Open Agent Hub at its https address.");
  }
  audioSession("play-and-record");
  const audio = new AudioContext({ latencyHint: "interactive" });
  void audio.resume().catch(() => undefined);
  const mine: Sound = { audio, shown: new Set(), sounding: new Set(), muted: false, closed: false };
  sound = mine;
  // An iPhone can hold the sound back for a moment (a phone call, Siri): who came in then is sounded for after it.
  audio.addEventListener("statechange", announce);
  const microphone = openCallMicrophone();
  const ready = (async () => {
    const opened = microphone.then(
      (stream) => {
        // Known from the moment it is open, so it is closed whatever else fails; given up meanwhile, at once.
        mine.mic = stream;
        if (mine.closed) stopTracks(stream);
        return stream;
      },
      (error: unknown) => {
        throw new Error(microphoneError(error).replace(/^Nothing was recorded/, "No call"));
      }
    );
    const [mic] = await Promise.all([opened, audio.audioWorklet.addModule("/call-worklet.js")]);
    if (mine.closed) return;
    const node = new AudioWorkletNode(audio, "call-microphone", { numberOfOutputs: 0 });
    node.port.onmessage = (event: MessageEvent<ArrayBuffer>) => {
      const { socket } = mine;
      if (!mine.muted && socket?.readyState === WebSocket.OPEN && socket.bufferedAmount < BEHIND_BYTES) socket.send(event.data);
    };
    audio.createMediaStreamSource(mic).connect(node);
    mine.speaker = new AudioWorkletNode(audio, "call-speaker", { numberOfInputs: 0, outputChannelCount: [1] });
    mine.speaker.connect(audio.destination);
    const track = mic.getAudioTracks()[0];
    track?.addEventListener("ended", () => {
      if (!mine.closed) showNotice("The microphone stopped (unplugged, or taken by another app). The others can't hear you: hang up and call again.");
    });
    track?.addEventListener("mute", () => {
      if (!mine.closed) showNotice("Your device has cut off the microphone for now. The others can't hear you until it comes back.");
    });
  })();
  // An error is for whoever waits; one that comes after giving up is for nobody.
  ready.catch(() => undefined);
  return { mine, ready };
}

function stopTracks(stream: MediaStream): void {
  for (const track of stream.getTracks()) track.stop();
  if (!sound) releaseCallMicrophone();
}

function closeSound(mine: Sound | undefined): void {
  if (!mine || mine.closed) return;
  mine.closed = true;
  if (sound === mine) sound = undefined;
  if (mine.mic) stopTracks(mine.mic);
  mine.socket?.close();
  void mine.wake?.release().catch(() => undefined);
  void mine.audio.close().catch(() => undefined);
  if (!sound) {
    releaseCallMicrophone();
    audioSession("auto");
  }
  draw();
}

/** Joins the call's sound with the ticket the Hub gave this page; a broken connection is made again with it. */
function connect(mine: Sound): void {
  if (mine.closed) return;
  const socket = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws/call`);
  socket.binaryType = "arraybuffer";
  mine.socket = socket;
  socket.addEventListener("open", () => {
    socket.send(JSON.stringify({ type: "auth", session: localStorage.getItem(SESSION_KEY) ?? "", ticket: mine.ticket }));
    if (mine.muted) socket.send(JSON.stringify({ type: "muted", muted: true }));
    if (mine.shown.size > 0) socket.send(JSON.stringify({ type: "shown", entries: [...mine.shown] }));
    announce();
  });
  socket.addEventListener("message", (event: MessageEvent<unknown>) => {
    if (event.data instanceof ArrayBuffer) mine.speaker?.port.postMessage(event.data, [event.data]);
  });
  socket.addEventListener("close", (event) => {
    if (mine.socket !== socket || mine.closed) return;
    if (Object.values(CALL_CLOSED).some((code) => code === event.code)) return closeSound(mine);
    setTimeout(() => connect(mine), 1000);
  });
  keepAwake(mine);
}

/** Sounds for those whose name this page shows now, then lets them hear me. */
function announce(): void {
  const mine = sound;
  if (!mine || mine.audio.state !== "running" || mine.socket?.readyState !== WebSocket.OPEN) return;
  const here = () => now.call?.people ?? [];
  const fresh = here().filter((p) => p.id !== page.me && !mine.shown.has(p.entry) && !mine.sounding.has(p.entry));
  if (fresh.length === 0) return;
  for (const p of fresh) mine.sounding.add(p.entry);
  chime(mine.audio, CAME_IN);
  setTimeout(() => {
    for (const p of fresh) mine.sounding.delete(p.entry);
    const still = fresh.filter((p) => here().some((q) => q.entry === p.entry)).map((p) => p.entry);
    if (mine.closed || mine.audio.state !== "running" || still.length === 0) return;
    for (const entry of still) mine.shown.add(entry);
    // Broken meanwhile: said again once connected.
    if (mine.socket?.readyState === WebSocket.OPEN) mine.socket.send(JSON.stringify({ type: "shown", entries: still }));
  }, CAME_IN_MS);
}

/** A phone that locks itself cuts the microphone: its screen stays on during a call. */
function keepAwake(mine: Sound): void {
  if (!HANDHELD || mine.wake || document.visibilityState !== "visible") return;
  void navigator.wakeLock?.request("screen").then(
    (wake) => {
      if (mine.closed) return void wake.release();
      mine.wake = wake;
      wake.addEventListener("release", () => (mine.wake = undefined));
    },
    () => undefined
  );
}

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState !== "visible" || !sound) return;
  void sound.audio.resume().catch(() => undefined);
  keepAwake(sound);
});
// The page goes: the others need not wait for its connection to be missed.
window.addEventListener("pagehide", () => {
  if (sound?.socket?.readyState === WebSocket.OPEN) sound.socket.send(JSON.stringify({ type: "leave" }));
  closeSound(sound);
});

/**
 * Runs one step (`ask` asks the Hub), with this page's sound opened first when the step brings the call here. What
 * goes wrong is shown, and the microphone closed again.
 */
async function step(here: boolean, ask: () => Promise<CallSeatResponse | undefined>): Promise<void> {
  if (busy) return;
  if (here && recordingNow()) return showNotice("Send or drop your recording first: a call needs the microphone.");
  busy = true;
  let mine: Sound | undefined;
  try {
    if (here) {
      const opened = openSound();
      mine = opened.mine;
      draw();
      await opened.ready;
    }
    const answer = await ask();
    if (mine && answer?.ticket && !mine.closed) {
      mine.ticket = answer.ticket;
      connect(mine);
      mine = undefined;
    }
  } catch (error) {
    showNotice(errorText(error));
  } finally {
    closeSound(mine);
    busy = false;
    draw();
  }
}

const others = (ids: readonly string[]): string => nameList(ids.filter((id) => id !== page.me).map(participantDisplayName));

/** 📞 on `to`'s row: calls them, or asks them into my call; in a call of their own, once I agree to put the two together. */
function call(to: string): void {
  // They are calling me: that call, not a second one.
  const ringing = now.rings.find((r) => r.from === to);
  // A room's call is written down, which its own prompt says: this button does not stand for it.
  if (ringing?.room) return showNotice(`${participantDisplayName(to)} is calling ${ringing.room.name}. Press Join or Not now in that prompt first.`);
  if (ringing) return join(ringing);
  void step(!now.call, async () => {
    let merge: string | undefined;
    for (;;) {
      try {
        return await postJson<CallSeatResponse>("/api/calls/ring", { to, device, merge });
      } catch (error) {
        const offer = error instanceof ApiError ? (error.body as { merge?: string }).merge : undefined;
        if (!offer) throw error;
        // Asked again when either call changed meanwhile.
        merge = offer;
        const name = participantDisplayName(to);
        const alone = (now.call?.people.length ?? 0) < 2;
        const answer = await askChoice(
          `${name} is in a call`,
          [alone ? `Ask to join it? ${name} decides.` : `Put your call and theirs together? ${name} decides. Everyone will hear everyone.`],
          [alone ? "Ask to join" : "Ask to put together"]
        );
        if (answer === null) return undefined;
      }
    }
  });
}

/** Agrees to what the prompt showed; the Hub refuses it if the call has changed since. */
function join(ring: IncomingRing): void {
  void step(!now.call, () =>
    postJson<CallSeatResponse>("/api/calls/answer", { ring: ring.id, device, accept: true, others: ring.others })
  );
}

/**
 * 📞 in a room's bar (Can #40096, experimental): joins the room's running call, else rings everyone in it, once I agree
 * that what is said is written into the room.
 */
function callRoom(): void {
  const conv = page.view.kind === "conversation" ? page.conversations.get(page.view.id) : undefined;
  if (!conv) return;
  const running = now.rooms?.find((r) => r.id === conv.id);
  // Where the call was started is where people look for its end (Ümit's first room call: "I can't close the room").
  if (now.call?.room?.id === conv.id) return hangUp();
  if (now.call) return showNotice("You are in another call. Hang up first: a room's call is its own.");
  void step(true, async () => {
    const written = page.speechToText ? "What everyone says is written into this room by speech-to-text, for its agents too." : "It is not written down: this Hub has no speech-to-text service.";
    const answer = await askChoice(
      running ? `Join the call in ${conversationTitle(conv)}?` : `Call everyone in ${conversationTitle(conv)}?`,
      [running ? `In it: ${others(running.people)}.` : `This rings ${others(conv.members.filter((id) => page.humans.includes(id)))}.`, `${written} The sound is not kept. Experimental.`],
      [running ? "Join" : "Call"]
    );
    return answer === null ? undefined : postJson<CallSeatResponse>("/api/calls/room", { room: conv.id, device, call: running?.call });
  });
}

/** The room's 📞: there for a room, project or group of mine with another person in it. */
export function drawRoomCall(): void {
  const conv = page.view.kind === "conversation" ? page.conversations.get(page.view.id) : undefined;
  const people = conv?.members.filter((id) => page.humans.includes(id)) ?? [];
  const button = dom.convCallBtn;
  button.hidden = !conv || conv.archived === true || (conv.kind !== "project" && conv.kind !== "group") || !people.includes(page.me) || people.length < 2;
  if (button.hidden || !conv) return;
  const running = now.rooms?.find((r) => r.id === conv.id);
  const mine = now.call?.room?.id === conv.id;
  button.classList.toggle("on", running !== undefined && !mine);
  button.classList.toggle("call-end", mine);
  setIcon(button, mine ? "phone-off" : "phone");
  button.title = mine ? "Hang up: you leave this room's call" : running ? `A call is running here: ${nameList(running.people.map(participantDisplayName))}. Join it` : "Call everyone in this room (experimental): what is said is written here";
  button.setAttribute("aria-label", mine ? "Hang up this room's call" : running ? "Join the call in this room" : "Call everyone in this room");
}
dom.convCallBtn.addEventListener("click", callRoom);

function decline(ring: IncomingRing): void {
  void postJson("/api/calls/answer", { ring: ring.id, device, accept: false }).catch((error: unknown) => showNotice(errorText(error)));
}

function moveHere(at: MyCall): void {
  void step(true, () => postJson<CallSeatResponse>("/api/calls/take", { call: at.id, device }));
}

function hangUp(): void {
  const at = now.call;
  closeSound(sound);
  if (at) void postJson("/api/calls/leave", { call: at.id, turn: at.turn }).catch((error: unknown) => showNotice(errorText(error)));
}

function setMuted(muted: boolean): void {
  if (!sound) return;
  sound.muted = muted;
  for (const track of sound.mic?.getAudioTracks() ?? []) track.enabled = !muted;
  if (sound.socket?.readyState === WebSocket.OPEN) sound.socket.send(JSON.stringify({ type: "muted", muted }));
  draw();
}

/** Frame "call" from the Hub: my call and who is calling me, as they are now. */
export function applyCall(next: CallState, notice?: string): void {
  now = next;
  // Over, or moved to another page of mine: this one lets go of the microphone.
  if (sound?.ticket !== undefined && now.call?.device !== device) closeSound(sound);
  if (notice) showNotice(notice.replace(/@([\w.-]+)/g, (whole, id: string) => (page.humans.includes(id) ? participantDisplayName(id) : whole)));
  ringAloud();
  draw();
  announce();
  if (now.rings.length === 0) void clearAlerts();
}

/** "… is calling you" on this device, once nobody is. */
async function clearAlerts(): Promise<void> {
  const reg = await navigator.serviceWorker?.getRegistration().catch(() => undefined);
  for (const shown of (await reg?.getNotifications().catch(() => [])) ?? []) if (shown.tag.startsWith("call-")) shown.close();
}

// ---- Tones ----

function chime(audio: AudioContext, notes: readonly number[], volume = 0.08): void {
  if (audio.state !== "running") return;
  notes.forEach((note, i) => {
    const at = audio.currentTime + i * 0.18;
    const tone = audio.createOscillator();
    const level = audio.createGain();
    tone.frequency.value = note;
    level.gain.setValueAtTime(0, at);
    level.gain.linearRampToValueAtTime(volume, at + 0.02);
    level.gain.exponentialRampToValueAtTime(0.0001, at + 0.17);
    tone.connect(level).connect(audio.destination);
    tone.start(at);
    tone.stop(at + 0.18);
  });
}

let bell: { audio: AudioContext; timer: ReturnType<typeof setInterval> } | undefined;
let waitTone: ReturnType<typeof setInterval> | undefined;

/** The bell while someone calls (a browser may keep it silent until the page was used once), a soft tone while I wait. */
function ringAloud(): void {
  const wanted = now.rings.some((r) => !r.quiet);
  if (wanted && !bell && typeof AudioContext !== "undefined") {
    const audio = new AudioContext();
    const ring = (): void => {
      chime(audio, [880, 660, 880, 660], 0.15);
      if (HANDHELD) navigator.vibrate?.([300, 150, 300]);
    };
    void audio.resume().then(ring, () => undefined);
    bell = { audio, timer: setInterval(ring, 2500) };
  } else if (!wanted && bell) {
    clearInterval(bell.timer);
    void bell.audio.close().catch(() => undefined);
    bell = undefined;
  }
  const waiting = now.call?.since === undefined && (now.call?.ringing.length ?? 0) > 0;
  if (waiting && !waitTone) {
    waitTone = setInterval(() => {
      if (sound?.ticket !== undefined) chime(sound.audio, [440, 440], 0.04);
    }, 3000);
  } else if (!waiting) {
    clearInterval(waitTone);
    waitTone = undefined;
  }
}

// ---- What shows ----

/** The 📞 of `id`'s row (sidebar.ts). */
export function callButton(id: string): HTMLButtonElement {
  const button = h("button", "call-btn");
  button.type = "button";
  button.dataset.person = id;
  button.append(icon("phone"));
  button.addEventListener("click", () => call(id));
  drawButton(button);
  return button;
}

function drawButton(button: HTMLButtonElement): void {
  const id = button.dataset.person!;
  const name = participantDisplayName(id);
  const inIt = now.call?.people.some((p) => p.id === id) === true;
  const rung = now.call?.ringing.includes(id) === true;
  button.classList.toggle("on", inIt);
  button.classList.toggle("ringing", rung);
  button.disabled = inIt || rung;
  button.title = inIt ? `${name} is in the call` : rung ? `Calling ${name}…` : now.call ? `Bring ${name} into the call` : `Call ${name}`;
  button.setAttribute("aria-label", button.title);
}

/** Cards over the page: who is calling, a line about the call, and its buttons where the sidebar's are out of sight. */
const cards = h("div", "call-cards");
cards.setAttribute("role", "region");
cards.setAttribute("aria-label", "Voice call");
let noticeText = "";
let noticeTimer: ReturnType<typeof setTimeout> | undefined;

function showNotice(text: string): void {
  noticeText = text;
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => {
    noticeText = "";
    draw();
  }, NOTICE_MS + text.length * 30);
  draw();
}

/** An open window makes all outside it unusable: the cards go into it, and back out when it closes. */
function placeCards(): void {
  const over = [...document.querySelectorAll<HTMLDialogElement>("dialog[open]")].at(-1) ?? document.body;
  if (cards.parentElement !== over) over.append(cards);
}
new MutationObserver(placeCards).observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ["open"] });

let headingSeen = false;
new IntersectionObserver((entries) => {
  headingSeen = entries.at(-1)?.isIntersecting === true;
  draw();
}).observe(dom.callHangup);

/** "With Umit, Zarife", "Calling Umit…", and what is particular about it. */
function describe(at: MyCall): string {
  const people = at.people.filter((p) => p.id !== page.me).map((p) => `${participantDisplayName(p.id)}${p.muted ? " (muted)" : ""}`);
  const parts = [people.length > 0 ? `With ${nameList(people)}` : "", at.ringing.length > 0 ? `Calling ${others(at.ringing)}…` : ""];
  if (at.room) parts.push(`${at.room.name}${at.room.written ? ", written down there" : ""}`);
  return parts.filter(Boolean).join(" · ");
}

const clock = (at: MyCall): string => {
  if (at.since === undefined) return "";
  const seconds = Math.max(0, Math.floor((Date.now() - at.since) / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
};
setInterval(() => {
  if (now.call) for (const el of document.querySelectorAll(".call-time")) el.textContent = clock(now.call);
}, 1000);

function drawMute(button: HTMLButtonElement): void {
  const muted = sound?.muted === true;
  // The call's sound may be on another page of mine, whose microphone it is.
  button.hidden = sound?.ticket === undefined;
  setIcon(button, muted ? "mic-off" : "mic");
  button.classList.toggle("on", muted);
  button.title = muted ? "Your microphone is off: turn it on" : "Turn your microphone off";
  button.setAttribute("aria-label", button.title);
  button.setAttribute("aria-pressed", String(muted));
}

function control(className: string, act: () => void): HTMLButtonElement {
  const button = h("button", className);
  button.type = "button";
  button.addEventListener("click", act);
  return button;
}

/** What the call is, its time, and "Move here" when another page of mine carries it. */
function lineOf(at: MyCall): HTMLElement[] {
  const parts: HTMLElement[] = [h("span", "call-with", describe(at)), h("span", "call-time", clock(at))];
  if (at.device !== device && !busy) {
    const move = control("link-btn", () => moveHere(at));
    move.textContent = "Move here";
    move.title = "The call is on another page or device of yours: take its sound over here";
    parts.push(move);
  }
  return parts;
}

function ringCard(ring: IncomingRing): HTMLElement {
  const card = h("div", "call-card call-ring");
  card.setAttribute("role", "alertdialog");
  const from = participantDisplayName(ring.from);
  const together = ring.merging === true && ring.others === true;
  const title = h("strong", "", together ? `${from} wants to put your call and theirs together` : ring.merging ? `${from} wants to join your call` : `${from} is calling${ring.room ? ` ${ring.room.name}` : ""}`);
  card.setAttribute("aria-label", title.textContent!);
  const lines = ring.merging ? ["Everyone will hear everyone."] : ring.others ? ["Others are in the call too."] : [];
  if (ring.room?.written) lines.push("What you say in it is written into the room by speech-to-text, for its agents too.");
  const yes = control("btn btn-primary", () => join(ring));
  setIcon(yes, "phone", together ? "Put together" : ring.merging ? "Let in" : "Join");
  const no = control("btn", () => decline(ring));
  no.textContent = "Not now";
  const actions = h("div", "call-actions");
  actions.append(yes, no);
  card.append(title, ...lines.map((line) => h("span", "", line)), actions);
  return card;
}

let drawn = "";
function draw(): void {
  const at = now.call;
  dom.callHangup.hidden = !at;
  dom.callLine.hidden = !at;
  dom.callLine.replaceChildren(...(at ? lineOf(at) : []));
  drawMute(dom.callMute);
  drawRoomCall();
  for (const button of dom.peopleList.querySelectorAll<HTMLButtonElement>(".call-btn")) drawButton(button);

  const bar = at !== undefined && !headingSeen;
  // Drawn only when something on them changed: a press between two drawings would otherwise land on nothing.
  const next = JSON.stringify([now, noticeText, bar, sound?.muted, sound?.ticket, busy]);
  if (next === drawn) return;
  drawn = next;
  const shown: HTMLElement[] = now.rings.map(ringCard);
  if (noticeText) {
    const note = h("div", "call-card call-note", noticeText);
    note.setAttribute("role", "status");
    shown.push(note);
  }
  if (at && bar) {
    const mini = h("div", "call-card call-bar");
    const mute = control("call-control", () => setMuted(!sound?.muted));
    drawMute(mute);
    const end = control("call-control call-end", hangUp);
    setIcon(end, "phone-off");
    end.title = "Hang up";
    end.setAttribute("aria-label", end.title);
    mini.append(...lineOf(at), mute, end);
    shown.push(mini);
  }
  cards.replaceChildren(...shown);
  placeCards();
}

setIcon(dom.callHangup, "phone-off");
dom.callHangup.addEventListener("click", hangUp);
dom.callMute.addEventListener("click", () => setMuted(!sound?.muted));
