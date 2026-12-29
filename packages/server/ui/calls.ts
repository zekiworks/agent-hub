// Voice calls (Can #40083): 📞 on a person's row in the sidebar calls them, or brings them into the call I am in; Join on
// their page starts it; ⏻ beside PEOPLE hangs up. The Hub mixes the sound (server's calls.ts): this page sends it my
// microphone and plays the one channel that comes back.
//
// iOS lets a page open the microphone and play sound only inside the tap, so both start before the Hub is asked
// anything (antigravity-benchmark #40088); refused or answered elsewhere, they are closed again at once.
//
// Whoever comes in hears me only once this page has shown their name and played its sound (Can #40093): it tells the Hub
// so ("shown"), which holds my voice back from them until then.
import { CALL_CLOSED, MAX_CALL_AGENTS, MAX_CALL_PEOPLE, SYSTEM_AGENT_ID, isSpokenLine, plainText, type CallSeatResponse, type CallServerFrame, type Conversation, type CallState, type IncomingRing, type Message, type MyCall } from "@agent-bus/protocol";
import { chooseVoice } from "./agentvoice";
import { ApiError, postJson, SESSION_KEY } from "./api";
import { backdropButton } from "./backdrop";
import { drawFeed, drawTalking, feedShown, wordsShown } from "./callfeed";
import { drawCallRow, type RowParts } from "./callrow";
import { reportVoice } from "./crashlog";
import { cameraNote, drawCamera, drawScreen, flipButtons, followCameras, pictures, pressCamera, pressScreen, seenByNote, showing } from "./cameras";
import { drawWhisperHint } from "./composer";
import { askChoice } from "./dialogs";
import { barSmall, dom, HANDHELD, paneCovers, PHONE, roomBehind } from "./dom";
import { errorText, nameList } from "./format";
import { hooks } from "./hooks";
import { h } from "./html";
import { icon, setIcon } from "./icons";
import { menuKeys } from "./menukeys";
import { pictureDue } from "./pace";
import { closePane } from "./pane";
import { setPhoneList } from "./phones";
import { callHere, onQuiet, quietFor } from "./quiet";
import { navigate, threadHash, viewHash } from "./routing";
import { pictureCall, showPictureButton } from "./showpicture";
import { conversationTitle, dmWith, participantDisplayName, state as page, type View } from "./state";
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
export interface Sound {
  audio: AudioContext;
  mic?: MediaStream;
  speaker?: AudioWorkletNode;
  /** What the others say, and what I say, for the feed's waveform. */
  heard?: AnalyserNode;
  said?: AnalyserNode;
  socket?: WebSocket;
  ticket?: string;
  /** The people (by entry) this page has shown and sounded for, and those whose sound is playing. */
  shown: Set<number>;
  sounding: Set<number>;
  muted: boolean;
  /** The device keeps the microphone off, as an iPhone does for another app (Ümit #44106). */
  cut: boolean;
  /** Nothing comes from the microphone, though it is on: it ended, or the browser only says that it runs (Ümit #48314). */
  lost: boolean;
  /** The device gave it back, which is still to be said: the call hears nothing yet, as during a whisper. */
  back: boolean;
  /** The browser holds all the call's sound back, as during a phone call; since when. */
  held: boolean;
  heldSince?: number;
  /** When the last piece of sound came from it, from when on the next is due, and since when nobody hears me though I am on. */
  cameAt: number;
  dueFrom: number;
  deafSince?: number;
  /** It is being opened again; when it last was so by itself. */
  reopening?: true;
  triedAt?: number;
  /** When I came back to the page, until its microphone was looked at or changed. */
  backAt?: number;
  /** That it stays lost has been said. */
  lostSaid?: true;
  /** What takes its sound to the call, and what it comes from. */
  taker?: AudioWorkletNode;
  source?: MediaStreamAudioSourceNode;
  closed: boolean;
  /** The feed was brought in front once, on a phone's list. */
  brought?: true;
  wake?: WakeLockSentinel;
  /** Ends the wait for the microphone, should this be closed before the browser has answered. */
  givenUp?: () => void;
}
let sound: Sound | undefined;
/** The step that brings a call here, from its press on: its sound, the prompt it answers, and whether the Hub was asked. */
let coming: { mine: Sound; ring?: string; asked: boolean } | undefined;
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

/**
 * Opens the microphone and the way out for sound. Call it in the tap itself, of the button that calls or joins: a phone
 * shows its sign for an open microphone at once, which looked like being heard while still choosing (Ümit #42968).
 */
function openSound(): { mine: Sound; ready: Promise<void> } {
  if (!navigator.mediaDevices?.getUserMedia || typeof AudioWorkletNode === "undefined") {
    throw new Error("Calls need the microphone, which this browser gives only to an https address (or localhost). Open Agent Hub at its https address.");
  }
  audioSession("play-and-record");
  const audio = new AudioContext({ latencyHint: "interactive" });
  void audio.resume().catch(() => undefined);
  const mine: Sound = { audio, shown: new Set(), sounding: new Set(), muted: false, cut: false, lost: false, held: false, back: false, cameAt: performance.now(), dueFrom: performance.now(), closed: false };
  sound = mine;
  callHere(true);
  // An iPhone can hold the sound back for a moment (a phone call, Siri): who came in then is sounded for after it.
  audio.addEventListener("statechange", announce);
  audio.addEventListener("statechange", () => audio.state === "running" && letGo(mine));
  const microphone = openCallMicrophone();
  const ready = (async () => {
    const opened = microphone.then(
      (stream) => {
        // Known from the moment it is open, so it is closed whatever else fails; given up meanwhile, at once.
        mine.mic = stream;
        if (mine.closed) stopTracks(stream);
        else if (silent(mine)) sayMuted(mine);
        return stream;
      },
      (error: unknown) => {
        throw new Error(microphoneError(error).replace(/^Nothing was recorded/, "No call"));
      }
    );
    const [mic] = await Promise.all([opened, audio.audioWorklet.addModule("/call-worklet.js")]);
    if (mine.closed) return;
    mine.said = audio.createAnalyser();
    mine.speaker = new AudioWorkletNode(audio, "call-speaker", { numberOfInputs: 0, outputChannelCount: [1] });
    mine.speaker.connect(audio.destination);
    mine.heard = audio.createAnalyser();
    mine.speaker.connect(mine.heard);
    hearFrom(mine, mic);
  })();
  // An error is for whoever waits; one that comes after giving up is for nobody.
  ready.catch(() => undefined);
  return { mine, ready };
}

const micTrack = (mine: Sound): MediaStreamTrack | undefined => mine.mic?.getAudioTracks()[0];

/** The call hears `mic` from now on, by a way of its own: one whose processor failed stays silent for good (Codex #48362). */
function hearFrom(mine: Sound, mic: MediaStream): void {
  mine.mic = mic;
  mine.source?.disconnect();
  mine.taker?.port.close();
  const node = new AudioWorkletNode(mine.audio, "call-microphone", { numberOfOutputs: 0 });
  mine.taker = node;
  node.port.onmessage = (event: MessageEvent<ArrayBuffer>) => {
    if (mine.taker !== node) return;
    const { socket } = mine;
    mine.cameAt = performance.now();
    if (mine.lost && !mine.reopening && micTrack(mine)?.readyState === "live") found(mine);
    if (!silent(mine) && socket?.readyState === WebSocket.OPEN && socket.bufferedAmount < BEHIND_BYTES) socket.send(event.data);
    pictureDue();
  };
  node.addEventListener("processorerror", () => mine.taker === node && lose(mine));
  mine.source = mine.audio.createMediaStreamSource(mic);
  mine.source.connect(node);
  mine.source.connect(mine.said!);
  mine.dueFrom = performance.now();
  const track = micTrack(mine);
  const cut = (on: boolean): void => {
    if (mine.closed || mine.mic !== mic || mine.cut === on) return;
    mine.cut = on;
    // Coming back is about the cut from before it, not about a later one with the page in front (Codex #48509).
    if (mine.backAt !== undefined && (!on || performance.now() - mine.backAt > CUT_BEFORE_MS)) mine.backAt = undefined;
    if (on) showNotice(CUT);
    else {
      if (noticeText === CUT) noticeText = "";
      // Heard again with its first piece of sound.
      mine.lost = true;
      mine.dueFrom = performance.now();
    }
    sayMuted(mine);
  };
  track?.addEventListener("ended", () => mine.mic === mic && lose(mine));
  track?.addEventListener("mute", () => cut(true));
  track?.addEventListener("unmute", () => cut(false));
  cut(track?.muted === true);
}

/** Longer than this without a piece of sound from an open microphone, and none comes. */
const NOTHING_MS = 3000;
/** Longer than this unheard is for the Hub's log; a recording or a voice message takes its time. */
const DEAF_MS = 5000;
const QUIET_MS = 60_000;

/** One that is lost again so soon after it was opened by itself waits for a press. */
const TRY_AGAIN_MS = 30_000;
/** So long after I came back to the page the device has had time to give the microphone back by itself. */
const BACK_MS = 1000;
/** The device's word that it had cut the microphone meanwhile can come this long after the page is in front again. */
const CUT_BEFORE_MS = 300;
const LOST = "Nothing comes from your microphone, so the others can't hear you. Press the microphone button to open it again.";

/**
 * Every second: whether the call still gets my sound. Until then a dead microphone looked like one that is on (Ümit
 * #48314). One that is lost is opened again only while the call would hear it: not over a recording, which has a copy of it,
 * nor while the device keeps it or all sound (Codex #48362).
 * An iPhone keeps it from a Home Screen app that is not in front, and may go on doing so once it is (Ümit #48502): coming
 * back to the page opens it again, once. Kept off with the page in front all along, something else may be using it.
 */
function checkMicrophone(): void {
  const mine = sound;
  if (!mine?.source || mine.ticket === undefined || mine.reopening) return;
  const at = performance.now();
  if (mine.audio.state !== "running") {
    void mine.audio.resume().catch(() => undefined);
    mine.heldSince ??= at;
    if (!mine.held && at - mine.heldSince > NOTHING_MS) {
      mine.held = true;
      sayMuted(mine);
    }
  } else if (micTrack(mine)?.readyState !== "live") lose(mine);
  else if (silent(mine)) mine.dueFrom = mine.lost ? mine.dueFrom : at;
  else if (at - Math.max(mine.cameAt, mine.dueFrom) > NOTHING_MS) lose(mine);
  if (mine.backAt !== undefined && at - mine.backAt > BACK_MS) {
    if (!mine.cut || mine.muted) mine.backAt = undefined;
    else if (document.visibilityState === "visible" && mine.audio.state === "running" && !quietFor()) {
      mine.backAt = undefined;
      mine.triedAt = at;
      return void reopen(mine);
    }
  }
  // One just opened has its moment for a first piece, too (Codex #48383); one that ended has none to wait for.
  const due = micTrack(mine)?.readyState !== "live" || at - mine.dueFrom > NOTHING_MS;
  if (mine.lost && due && !mine.held && mine.audio.state === "running" && !mine.muted && !mine.cut && !quietFor()) {
    // Refused, or silent all the same: it is not asked for over and over.
    if (!mine.lostSaid && (mine.triedAt === undefined || at - mine.triedAt > TRY_AGAIN_MS)) {
      mine.triedAt = at;
      void reopen(mine);
    } else if (!mine.lostSaid) {
      mine.lostSaid = true;
      showNotice(LOST);
    }
  }
  if (!silent(mine) || mine.muted) mine.deafSince = undefined;
  else if (mine.deafSince === undefined) mine.deafSince = at;
  else if (mine.deafSince > 0 && at - mine.deafSince > (quietFor() ? QUIET_MS : DEAF_MS)) {
    tellUnheard(mine, `for ${Math.round((at - mine.deafSince) / 1000)} s`);
    // Once for each time.
    mine.deafSince = 0;
  }
}

/** The browser lets the call's sound on again: the microphone has a moment for its first piece. */
function letGo(mine: Sound): void {
  mine.heldSince = undefined;
  mine.dueFrom = performance.now();
  if (!mine.held) return;
  mine.held = false;
  if (!mine.closed) sayMuted(mine);
}

function tellUnheard(mine: Sound, what: string): void {
  const track = micTrack(mine);
  const why = quietFor() ?? (mine.cut ? "cut by the device" : mine.held ? "the browser holds all sound back" : mine.lost ? "nothing comes from it" : "it is back");
  reportVoice(`nobody in the call hears the microphone, ${what}: ${why}; track ${track?.readyState}, muted ${track?.muted}, enabled ${track?.enabled}, last sound ${Math.round(performance.now() - mine.cameAt)} ms ago; audio ${mine.audio.state}; page ${document.visibilityState}, in the call's room ${!dom.callFeed.hidden}.`);
}

/** Nothing comes from the microphone any more: the others see it, and checkMicrophone opens it again. */
function lose(mine: Sound): void {
  if (mine.closed || mine.lost) return;
  mine.lost = true;
  tellUnheard(mine, "as of now");
  sayMuted(mine);
}

/** The first piece of sound is here again. */
function found(mine: Sound): void {
  mine.lost = false;
  mine.lostSaid = undefined;
  if (noticeText === LOST) noticeText = "";
  mine.back = !mine.muted;
  sayMuted(mine);
}

/** The microphone afresh, in a call that goes on. It is lost until its first piece of sound comes. */
async function reopen(mine: Sound): Promise<void> {
  if (mine.reopening || mine.closed || !mine.taker || quietFor()) return;
  mine.reopening = true;
  mine.backAt = undefined;
  mine.lost = true;
  mine.lostSaid = undefined;
  for (const track of mine.mic?.getTracks() ?? []) track.stop();
  // Stopped, it never says that the device gave it back.
  mine.cut = false;
  if (noticeText === CUT) noticeText = "";
  draw();
  try {
    const mic = await openCallMicrophone();
    if (mine.closed) return stopTracks(mic);
    hearFrom(mine, mic);
  } catch (error) {
    if (mine.closed) return;
    mine.lostSaid = true;
    showNotice(microphoneError(error).replace(/^Nothing was recorded/, "The others can't hear you"));
  } finally {
    mine.reopening = undefined;
    if (!mine.closed) sayMuted(mine);
  }
}

function stopTracks(stream: MediaStream): void {
  for (const track of stream.getTracks()) track.stop();
  if (!sound) releaseCallMicrophone();
}

function closeSound(mine: Sound | undefined): void {
  if (!mine || mine.closed) return;
  mine.closed = true;
  mine.givenUp?.();
  if (sound === mine) callHere(false);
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
    if (silent(mine)) socket.send(JSON.stringify({ type: "muted", muted: true }));
    if (mine.shown.size > 0) socket.send(JSON.stringify({ type: "shown", entries: [...mine.shown] }));
    announce();
    // The cameras' channel stands beside this one.
    draw();
  });
  socket.addEventListener("message", (event: MessageEvent<unknown>) => {
    if (event.data instanceof ArrayBuffer) mine.speaker?.port.postMessage(event.data, [event.data]);
    else if (mine.socket === socket) drawTalking((JSON.parse(String(event.data)) as CallServerFrame).entries);
  });
  socket.addEventListener("close", (event) => {
    if (mine.socket !== socket || mine.closed) return;
    drawTalking([]);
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
  if (!sound.reopening) sound.backAt = performance.now();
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
 * goes wrong is shown, and the microphone closed again. Given up meanwhile (hung up, "Not now" to `ring`), the Hub is asked
 * for nothing more, and a seat it gave already is left (Codex #43010).
 */
async function step(here: boolean, ask: () => Promise<CallSeatResponse | undefined>, ring?: string): Promise<void> {
  if (busy) return;
  if (here && recordingNow()) return showNotice("Send or drop your recording first: a call needs the microphone.");
  busy = true;
  let mine: Sound | undefined;
  try {
    if (here) {
      const opened = openSound();
      mine = opened.mine;
      coming = { mine, asked: false, ...(ring !== undefined ? { ring } : {}) };
      const givenUp = new Promise<void>((resolve) => (opened.mine.givenUp = resolve));
      draw();
      await Promise.race([opened.ready, givenUp]);
      if (mine.closed) return;
      coming.asked = true;
    }
    const answer = await ask();
    if (mine?.closed && answer?.ticket) leaveWith(answer.ticket);
    else if (mine && answer?.ticket) {
      mine.ticket = answer.ticket;
      connect(mine);
      mine = undefined;
    }
  } catch (error) {
    if (!mine?.closed) showNotice(errorText(error));
  } finally {
    coming = undefined;
    closeSound(mine);
    busy = false;
    draw();
  }
}

/** Leaves the call this `ticket` is for, which this page no longer wants to be in. */
function leaveWith(ticket: string): void {
  const socket = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws/call`);
  socket.addEventListener("open", () => {
    socket.send(JSON.stringify({ type: "auth", session: localStorage.getItem(SESSION_KEY) ?? "", ticket }));
    socket.send(JSON.stringify({ type: "leave" }));
  });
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
  void step(
    !now.call,
    () => postJson<CallSeatResponse>("/api/calls/answer", { ring: ring.id, device, accept: true, others: ring.others, listening: ring.listening }),
    ring.id
  );
}

/** Whom I last rang from each room, and who listened, on this device. */
const PICKS_KEY = "agent-hub.call-picks";
interface Pick {
  ring: string[];
  listen: string[];
  /** The agents' answers are read aloud in the call. */
  aloud: boolean;
}
function lastPicks(): Record<string, Pick> {
  try {
    return (JSON.parse(localStorage.getItem(PICKS_KEY) ?? "{}") ?? {}) as Record<string, Pick>;
  } catch {
    return {};
  }
}

/** The agents of `conv` that can listen: those connected now. */
const mayListen = (conv: Conversation): string[] =>
  page.participants.filter((p) => p.kind === "agent" && p.id !== SYSTEM_AGENT_ID && conv.members.includes(p.id) && conv.notify?.[p.id] !== "none" && p.online).map((p) => p.id).sort();

/** Whom a call from `conv` can ring, and which agents can listen to it: that takes a speech-to-text service. */
const mayRing = (conv: Conversation): string[] => conv.members.filter((id) => page.humans.includes(id) && id !== page.me);
const mayHear = (conv: Conversation): string[] => (page.speechToText ? mayListen(conv) : []);

/**
 * Whom to ring and which agents listen (Ümit #40622), each with a tick: people ticked and agents not, or as last time in
 * this room. `calling`: a call to begin; else one going on, whose listening agents are changed. `only`: that person or
 * agent alone is ticked, and the room's ticks stay as they were (Ümit #43517). Undefined: not after all.
 */
function pick(conv: Conversation, calling: boolean, chosen?: (picked: Pick) => void, only?: string): Promise<Pick | undefined> {
  const dialog = h("dialog", "dialog ask-dialog call-pick");
  const heading = calling ? `Call in ${conversationTitle(conv)}` : "Agents listening to this call";
  dialog.setAttribute("aria-label", heading);
  const last = lastPicks()[conv.id];
  const agents = mayHear(conv);
  // One listening that is away just now stays, unless unticked.
  const listening = now.call?.listening ?? [];
  const go = h("button", "btn btn-primary", calling ? "Call" : "Save");
  go.type = "submit";
  const why = h("p", "dialog-hint");
  why.setAttribute("role", "status");
  const list = (name: string, ids: readonly string[], ticked: (id: string) => boolean): { box: HTMLElement; chosen: () => string[] } => {
    const box = h("fieldset", "new-thread-members");
    const rows = h("div", "new-thread-member-list");
    const ticks = ids.map((id) => {
      const row = h("label", "new-thread-member");
      const tick = h("input");
      tick.type = "checkbox";
      tick.checked = ticked(id);
      tick.addEventListener("change", check);
      row.append(tick, h("span", "", participantDisplayName(id)));
      rows.append(row);
      return { id, tick };
    });
    box.append(h("legend", "", name), rows);
    return { box, chosen: () => ticks.filter(({ tick }) => tick.checked).map(({ id }) => id) };
  };
  const people = mayRing(conv);
  const ring = list("Ring", people, (id) => (only !== undefined ? id === only : last ? last.ring.includes(id) : people.length < MAX_CALL_PEOPLE));
  const listen = list(`Listening agents, up to ${MAX_CALL_AGENTS}`, [...new Set([...agents, ...(calling ? [] : listening)])], (id) => (only !== undefined ? id === only : calling ? last?.listen.includes(id) === true : listening.includes(id)));
  const aloud = h("label", "new-thread-member");
  const aloudTick = h("input");
  aloudTick.type = "checkbox";
  aloudTick.checked = calling || listening.length === 0 ? last?.aloud !== false : now.call?.aloud === true;
  aloud.append(aloudTick, h("span", "", "Read their answers aloud in the call"));
  // Where someone first hears them is where they look for changing them (Ümit #42856).
  const voices = h("div", "call-voices");
  const cost = h("p", "dialog-hint", "Each turn of a listening agent uses its own model.");
  function check(): void {
    const [called, heard] = [calling ? ring.chosen().length : 0, listen.chosen().length];
    aloud.hidden = cost.hidden = heard === 0;
    voices.replaceChildren(
      ...page.participants
        .filter((p) => aloudTick.checked && listen.chosen().includes(p.id))
        .map((agent) => {
          const button = control("link-btn", () => chooseVoice(agent));
          button.textContent = `Voice of ${participantDisplayName(agent.id)}…`;
          return button;
        })
    );
    why.textContent =
      called + 1 > MAX_CALL_PEOPLE ? `A call holds ${MAX_CALL_PEOPLE} people, you included.` : heard > MAX_CALL_AGENTS ? `At most ${MAX_CALL_AGENTS} agents listen to a call.` : calling && called + heard === 0 ? "Tick someone to ring, or an agent to listen." : "";
    go.disabled = why.textContent !== "";
  }
  aloudTick.addEventListener("change", check);
  check();
  const cancel = control("btn", () => dialog.close());
  cancel.textContent = "Cancel";
  const actions = h("div", "dialog-actions");
  actions.append(cancel, go);
  const form = h("form");
  if (calling && people.length > 0) form.append(ring.box);
  // One line says it, the paragraphs unfold from it (Ümit #41578).
  const notes = h("details", "dialog-hint call-notes");
  const about = !calling ? "What a listening agent does" : page.speechToText ? "What everyone says is written into this room, for its agents too" : "What is said is not written down";
  notes.append(h("summary", "", about));
  if (calling) notes.append(h("p", "", `${page.speechToText ? "Speech-to-text writes it." : "This Hub has no speech-to-text service."} The sound is not kept. Experimental.`));
  if (listen.box.querySelector("input")) {
    if (page.textToSpeech) listen.box.append(aloud, voices);
    form.append(listen.box, cost);
    notes.append(h("p", "", "A listening agent gets a turn at each pause and answers in the call's thread when it has something to add."));
  } else if (!calling) form.append(h("p", "", "No agent of this room is connected now."));
  if (notes.querySelector("p")) form.append(notes);
  form.append(why, actions);
  dialog.append(h("h2", "", heading), form);
  document.body.append(dialog);
  return new Promise((resolve) => {
    let answer: Pick | undefined;
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      answer = { ring: ring.chosen(), listen: listen.chosen(), aloud: aloudTick.checked };
      if (calling && only === undefined) localStorage.setItem(PICKS_KEY, JSON.stringify({ ...lastPicks(), [conv.id]: answer }));
      dialog.close();
      chosen?.(answer);
    });
    dialog.addEventListener("close", () => {
      dialog.remove();
      resolve(answer);
    });
    dialog.showModal();
    (go.disabled ? cancel : go).focus();
  });
}

/** 👂 in the call's line: which agents listen, changed by anyone in the call. */
function changeListening(): void {
  const at = now.call;
  const conv = at?.room && page.conversations.get(at.room.id);
  if (!at || !conv) return;
  void pick(conv, false).then((picked) => picked && postJson("/api/calls/listen", { call: at.id, agents: picked.listen, aloud: picked.aloud })).catch((error: unknown) => showNotice(errorText(error)));
}

/**
 * 📞 in a room's bar (Can #40096, experimental): joins the room's running call, once I agree that what is said is written
 * into the room, else begins one with whom I pick, `only` ticked if given.
 */
function callRoom(only?: string): void {
  const conv = page.view.kind === "conversation" ? page.conversations.get(page.view.id) : undefined;
  if (!conv) return;
  const running = now.rooms?.find((r) => r.id === conv.id);
  // Where the call was started is where people look for its end (Ümit's first room call: "I can't close the room").
  if (now.call?.room?.id === conv.id) return hangUp();
  if (now.call) return showNotice("You are in another call. Hang up first: a room's call is its own.");
  if (busy) return;
  const into = (how: object): void => void step(true, () => postJson<CallSeatResponse>("/api/calls/room", { room: conv.id, device, ...how }));
  if (!running) void pick(conv, true, into, only);
  else {
    const written = page.speechToText ? "What everyone says is written into this room by speech-to-text, for its agents too." : "It is not written down: this Hub has no speech-to-text service.";
    void askChoice(
      `Join the call in ${conversationTitle(conv)}?`,
      [`In it: ${others(running.people)}.${heardBy(running.listening)}`, `${written} The sound is not kept. Experimental.`],
      ["Join"],
      () => into({ call: running.call, listening: running.listening })
    );
  }
}

/** "jack, zeki and can". */
const listed = (ids: readonly string[]): string => new Intl.ListFormat("en-GB").format(ids.map(participantDisplayName));
/** " codex and jack are listening." */
const heardBy = (agents: readonly string[] | undefined): string => (agents?.length ? ` ${listed(agents)} ${agents.length === 1 ? "is" : "are"} listening.` : "");

/** The other person of the direct messages in view, before the first message too. */
function personHere(): string | undefined {
  const { view } = page;
  const conv = view.kind === "conversation" ? page.conversations.get(view.id) : undefined;
  const members = view.kind === "draft" ? (view.project === undefined ? view.to : []) : conv?.kind === "dm" && conv.members.includes(page.me) ? conv.members : [];
  const others = members.filter((id) => id !== page.me);
  return others.length === 1 && page.humans.includes(others[0]!) ? others[0] : undefined;
}

/**
 * The room's button, the only coloured one of its bar (Ümit #43517): there for a room, project or group of mine with
 * another person in it, or an agent that can listen. Three in one (Can #40926): Call, with an arrow to choose whom;
 * Join, with the call's time, while one I am not in runs here, missed or not; Hang up, red. In direct messages with a
 * person it calls them, as the phone on their row does, or hangs up (Ümit #43770).
 */
export function drawRoomCall(): void {
  const conv = page.view.kind === "conversation" ? page.conversations.get(page.view.id) : undefined;
  const button = dom.convCallBtn;
  const person = personHere();
  const inRoom = conv !== undefined && !conv.archived && (conv.kind === "project" || conv.kind === "group") && conv.members.includes(page.me) && mayRing(conv).length + mayHear(conv).length > 0;
  const withPerson = person !== undefined && !now.call?.room && (now.call?.people.some((p) => p.id === person) || now.call?.ringing.includes(person)) === true;
  const mine = withPerson || (inRoom && now.call?.room?.id === conv.id);
  const running = inRoom && !mine ? now.rooms?.find((r) => r.id === conv.id) : undefined;
  // On a phone the call's own red button is enough (Ümit #42912).
  dom.convCall.hidden = (!inRoom && person === undefined) || (mine && PHONE.matches);
  // In a call, another room's is grey (Can #47837): one call at a time.
  const other = !mine && now.call !== undefined;
  button.disabled = dom.convCallWho.disabled = other;
  const does = mine ? "end" : running ? "join" : "call";
  dom.convCallWho.hidden = does !== "call" || !inRoom;
  if (dom.convCall.hidden || dom.convCallWho.hidden || other) closeWho();
  // Only when it becomes another one: a press on it would otherwise land on nothing.
  if (button.dataset.does !== does) {
    button.dataset.does = does;
    button.classList.toggle("call-end", mine);
    if (running) button.replaceChildren(h("span", "call-dot"), h("span", "icon-label", "Join"), h("span", "call-running"));
    else setIcon(button, mine ? "phone-off" : "phone", mine ? undefined : "Call");
  }
  const time = button.querySelector<HTMLElement>(".call-running");
  if (time && running) time.dataset.since = String(running.since);
  tickRunning();
  const name = person && participantDisplayName(person);
  button.title = name ? (mine ? `Hang up: you leave the call with ${name}` : `Call ${name}`) : mine ? "Hang up: you leave this room's call" : running ? `A call is running here: ${listed(running.people)}. Join it` : "Call people in this room (experimental): what is said is written here";
  button.setAttribute("aria-label", name ? (mine ? `Hang up the call with ${name}` : button.title) : mine ? "Hang up this room's call" : running ? "Join the call in this room" : "Call people in this room");
  if (other) {
    button.title = "You are in a call. Hang up first to start or join another one";
    button.setAttribute("aria-label", `${running ? "Join" : "Call"}: you are in another call`);
  }
  dom.convInCall.hidden = running === undefined;
  dom.convInCall.textContent = dom.convInCall.title = running ? `${listed(running.people)} ${running.people.length === 1 ? "is" : "are"} in a call.${heardBy(running.listening)}` : "";
  fitCall();
}
dom.convCallBtn.addEventListener("click", () => {
  const person = personHere();
  if (person === undefined) callRoom();
  else if (now.call) hangUp();
  else call(person);
});
PHONE.addEventListener("change", drawRoomCall);

function tickRunning(): void {
  const time = dom.convCallBtn.querySelector<HTMLElement>(".call-running");
  if (time) time.textContent = ` · ${clock(Number(time.dataset.since))}`;
}

const THREAD_PX = 130;
/**
 * Leaves out what the button can do without while the room's name is cut off (Ümit #43517): first the call's time and, on
 * a phone, the arrow, then the word "Call" (styles.css).
 */
export function fitCall(): void {
  // In the small bar an open thread's name, which is long: enough of it is enough.
  const thread = barSmall() ? dom.barThread.querySelector<HTMLElement>(".bar-title-text") : null;
  const name = thread ?? dom.convTitle;
  if (dom.convCall.hidden || name.classList.contains("expanded")) return;
  for (const drop of ["0", "1", "2"]) {
    dom.convCall.dataset.drop = drop;
    if (thread && thread.clientWidth >= THREAD_PX) return;
    if (name.scrollWidth <= name.clientWidth && name.scrollHeight < name.clientHeight + 8) return;
  }
}
// The bar's room changes with the window, the Workspace, the pins and the call's time.
const barChanged = new ResizeObserver(() => requestAnimationFrame(fitCall));
for (const el of [dom.convMenuBtn.parentElement!, dom.barThread]) barChanged.observe(el);

let whoMenu: HTMLElement | undefined;
function closeWho(focus = false): void {
  if (!whoMenu) return;
  whoMenu.remove();
  whoMenu = undefined;
  dom.convCallWho.setAttribute("aria-expanded", "false");
  if (focus) dom.convCallWho.focus();
}

/** The arrow beside Call: the whole room, one person or one agent, ticked in the same window (Ümit #43517). */
dom.convCallWho.addEventListener("click", () => {
  if (whoMenu) return closeWho();
  const conv = page.view.kind === "conversation" ? page.conversations.get(page.view.id) : undefined;
  if (!conv) return;
  const menu = h("div", "entry-menu name-menu call-who-menu");
  menu.setAttribute("role", "menu");
  menu.setAttribute("aria-label", "Choose who to call");
  menuKeys(menu);
  const item = (label: string, only?: string): void => {
    const choice = control("entry-menu-item", () => {
      closeWho(true);
      callRoom(only);
    });
    choice.textContent = label;
    choice.setAttribute("role", "menuitem");
    menu.append(choice);
  };
  item("The whole room");
  for (const [heading, ids] of [["People", mayRing(conv)], ["Agents", mayHear(conv)]] as const) {
    if (ids.length > 0) menu.append(h("div", "ws-menu-head", heading));
    for (const id of ids) item(participantDisplayName(id), id);
  }
  document.body.append(menu);
  const at = dom.convCallWho.getBoundingClientRect();
  menu.style.top = `${Math.round(at.bottom + 4)}px`;
  menu.style.left = `${Math.round(Math.max(8, Math.min(at.right - menu.offsetWidth, innerWidth - menu.offsetWidth - 8)))}px`;
  menu.style.maxHeight = `calc(100dvh - ${Math.round(at.bottom + 12)}px)`;
  whoMenu = menu;
  dom.convCallWho.setAttribute("aria-expanded", "true");
  menu.querySelector<HTMLButtonElement>(".entry-menu-item")!.focus();
});
document.addEventListener("click", (event) => {
  if (!dom.convCallWho.contains(event.target as Node)) closeWho();
});
// Before the Workspace's own Esc, which would hide it (pane.ts).
document.addEventListener(
  "keydown",
  (event) => {
    if (event.key !== "Escape" || !whoMenu) return;
    event.preventDefault();
    closeWho(true);
  },
  true
);
window.addEventListener("hashchange", () => closeWho());

/** On the tab and the row of a room while a call runs in it, for those who are elsewhere (Ümit #43517). */
export function callMark(id: string): HTMLElement[] {
  if (!now.rooms?.some((r) => r.id === id)) return [];
  const mark = h("span", "call-mark");
  setIcon(mark, "phone");
  mark.setAttribute("role", "img");
  mark.title = "A call is on";
  mark.setAttribute("aria-label", mark.title);
  return [mark];
}

/** What was open when the call was last drawn, and the call's thread, if I left its room with that open. */
let drawnAt = "";
let leftThread: number | undefined;
/** For the header of what is open now (render.ts): the feed knows at once whether that is the call's own room. */
export function drawCallHere(): void {
  const at = `${viewHash(page.view)} ${page.thread ?? ""}`;
  if (at === drawnAt || sound?.ticket === undefined) return drawRoomCall();
  drawnAt = at;
  draw();
}

/**
 * Where the call `at` is: its room, or the messages with its one other person, in it or still rung, before the first
 * message too. A call of several people that is no room's has no place of its own: it is wherever I am.
 */
function placeOf(at: MyCall): View | undefined {
  if (at.room) return { kind: "conversation", id: at.room.id };
  const others = new Set([...at.people.map((p) => p.id), ...at.ringing].filter((id) => id !== page.me));
  const [person] = others;
  if (person === undefined || others.size > 1) return undefined;
  const dm = dmWith(person);
  return dm ? { kind: "conversation", id: dm.id } : { kind: "draft", to: [person] };
}

/**
 * From another conversation back to the one of the call `at`, at the call's thread if I left it open there (Ümit #43666).
 * Undefined in it.
 */
function wayBack(at: MyCall): (() => void) | undefined {
  const place = placeOf(at);
  if (!place) return undefined;
  const { thread } = at;
  if (viewHash(place) === viewHash(page.view)) {
    leftThread = page.thread === thread ? thread : undefined;
    return undefined;
  }
  return () => {
    if (place.kind === "conversation" && thread !== undefined && leftThread === thread) location.hash = threadHash(place.id, thread);
    else navigate(place);
  };
}

function decline(ring: IncomingRing): void {
  if (coming?.ring === ring.id) {
    const { asked } = coming;
    closeSound(coming.mine);
    // The Hub has my Join already: the step leaves once it has its answer.
    if (asked) return;
  }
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
  sayMuted(sound);
}

const silent = (mine: Sound): boolean => mine.muted || mine.cut || mine.lost || mine.held || quietFor() !== undefined;
onQuiet(() => sound && sayMuted(sound));

const CUT = "Your device has turned your microphone off for now. The others can't hear you until it's back.";

function sayMuted(mine: Sound): void {
  const muted = silent(mine);
  if (mine.back && !muted) {
    mine.back = false;
    showNotice("They can hear you again.");
  }
  // Not for the device's own cut, which it ends by itself.
  for (const track of mine.mic?.getAudioTracks() ?? []) track.enabled = !mine.muted && quietFor() === undefined;
  if (mine.socket?.readyState === WebSocket.OPEN) mine.socket.send(JSON.stringify({ type: "muted", muted }));
  draw();
}

/** Whether a press on its button brings my microphone back: the device keeps it off, or it sends nothing. */
const recoverable = (mine: Sound): boolean => !quietFor() && (mine.cut || mine.held || (mine.lost && !mine.muted));
function pressMicrophone(): void {
  if (!sound) return;
  // A press may let sound on where the page alone may not.
  if (sound.audio.state !== "running") void sound.audio.resume().catch(() => undefined);
  if (!recoverable(sound)) setMuted(!sound.muted);
  else if (!sound.held) void reopen(sound);
}

/** Frame "call" from the Hub: my call and who is calling me, as they are now. */
export function applyCall(next: CallState, notice?: string): void {
  const roomsWithCalls = (state: CallState): string => (state.rooms ?? []).map((r) => r.id).sort().join();
  const moved = roomsWithCalls(next) !== roomsWithCalls(now);
  now = next;
  if (moved) hooks.roomCalls();
  pictureCall(now.call);
  // Over, or moved to another page of mine: this one lets go of the microphone.
  if (sound?.ticket !== undefined && now.call?.device !== device) closeSound(sound);
  // It rings no more before I am in: they hung up, or I answered on another device.
  if (coming?.ring !== undefined && !coming.asked && !now.rings.some((r) => r.id === coming!.ring)) {
    closeSound(coming.mine);
    notice ??= "That call is no longer ringing.";
  }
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
  const button = h("button", "icon-btn call-btn");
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

export function showNotice(text: string): void {
  noticeText = text;
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => {
    noticeText = "";
    draw();
  }, NOTICE_MS + text.length * 30);
  draw();
}

/** An open window, or the feed on the full screen, hides all outside it: the cards go into it, and back out after it. */
function placeCards(): void {
  // Of a call that is over, the feed is empty, though the browser takes a moment to leave its full screen.
  const full = dom.callFeed.hidden ? null : document.fullscreenElement;
  const over = [...document.querySelectorAll<HTMLDialogElement>("dialog[open]")].at(-1) ?? full ?? document.body;
  if (cards.parentElement !== over) over.append(cards);
}
new MutationObserver(placeCards).observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ["open"] });
document.addEventListener("fullscreenchange", placeCards);
// The list of a phone, or its Workspace, comes over the feed or goes: the call's line is on a card meanwhile.
new MutationObserver(() => draw()).observe(dom.app, { attributes: true, attributeFilter: ["class"] });

let headingSeen = false;
new IntersectionObserver((entries) => {
  headingSeen = entries.at(-1)?.isIntersecting === true;
  draw();
}).observe(dom.callHangup);

/** "With Umit, Zarife", "Calling Umit…", and what is particular about it. */
function describe(at: MyCall, titled = false): string {
  const people = at.people.filter((p) => p.id !== page.me).map((p) => `${participantDisplayName(p.id)}${p.muted ? " (muted)" : ""}`);
  const parts = [people.length > 0 ? `With ${nameList(people)}` : "", at.ringing.length > 0 ? `Calling ${others(at.ringing)}…` : ""];
  // The feed has the room in its title, and room to say what becomes of the words (Ümit #42912).
  if (at.room && !titled) parts.push(at.room.name);
  if (at.room?.written && titled) parts.push("What you say is saved here as text");
  return parts.filter(Boolean).join(" · ");
}

/** "4:12", "1:04:12", and never less than 0:00 should this device's clock be behind the Hub's. */
const clock = (since: number | undefined): string => {
  if (since === undefined) return "";
  const seconds = Math.max(0, Math.floor((Date.now() - since) / 1000));
  const two = (n: number): string => String(n % 60).padStart(2, "0");
  const minutes = Math.floor(seconds / 60);
  return minutes < 60 ? `${minutes}:${two(seconds)}` : `${Math.floor(minutes / 60)}:${two(minutes)}:${two(seconds)}`;
};
setInterval(() => {
  if (now.call) for (const el of document.querySelectorAll(".call-time")) el.textContent = clock(now.call.since);
  tickRunning();
  checkMicrophone();
}, 1000);

/** Why the call hears nothing of me now, whatever I chose. */
function deafNote(): string | undefined {
  if (sound?.cut) return "Your device keeps your microphone off: nobody hears you";
  if (sound?.held) return "Your device holds the call's sound back: nobody hears you";
  const why = quietFor();
  if (sound?.lost && !sound.muted && !why) return sound.reopening ? "Your microphone is being opened again" : "Nothing comes from your microphone: nobody hears you";
  return why && (why === "record" ? "The call can't hear you while you record" : "The call can't hear you while this plays");
}

function drawMute(button: HTMLButtonElement): void {
  const deaf = sound && deafNote();
  const muted = deaf !== undefined || sound?.muted === true;
  // The call's sound may be on another page of mine, whose microphone it is.
  button.hidden = sound?.ticket === undefined;
  setIcon(button, muted ? "mic-off" : "mic");
  button.classList.toggle("on", muted);
  const again = sound !== undefined && recoverable(sound) && !sound.reopening;
  button.disabled = deaf !== undefined && !again;
  button.title = again ? `${deaf}. Press to open it again` : deaf ?? (muted ? "Your microphone is off: turn it on" : "Turn your microphone off");
  button.setAttribute("aria-label", button.title);
  button.setAttribute("aria-pressed", String(muted));
}

/** `word`: stands under it where there is room (styles.css; Ümit #43764); its name says more. */
function control(className: string, act: () => void, word?: string): HTMLButtonElement {
  const button = h("button", className);
  button.type = "button";
  if (word) button.dataset.word = word;
  button.addEventListener("click", act);
  return button;
}

/** What the call is, its time, and "Move here" when another page of mine carries it. */
function lineOf(at: MyCall, titled = false): HTMLElement[] {
  const parts: HTMLElement[] = [h("span", "call-with", describe(at, titled)), h("span", "call-time", clock(at.since))];
  if (at.room?.written) {
    const ear = control("link-btn call-ears", changeListening);
    const doing = (sign: string, who: string[], what: string): void => {
      // The verb goes first where the line is short (styles.css).
      ear.append(`${sign} ${nameList(who.map(participantDisplayName))}`, h("span", "call-ears-verb", ` ${who.length === 1 ? "is" : "are"} ${what}`));
    };
    if (at.speaking) ear.textContent = `🔊 ${participantDisplayName(at.speaking)}`;
    else if (at.thinking?.length) doing("💭", at.thinking, "thinking…");
    else if (at.listening?.length) doing("👂", at.listening, "listening");
    else ear.textContent = "👂 No agent is listening";
    ear.classList.toggle("some", !!at.listening?.length);
    ear.title = "Agents listening to this call: change them";
    parts.push(ear);
  }
  if (at.device !== device && !busy) {
    const move = control("link-btn", () => moveHere(at));
    move.textContent = "Move here";
    move.title = "The call is on another page or device of yours: take its sound over here";
    parts.push(move);
  }
  const seen = titled ? seenByNote(at.listening ?? []) : "";
  if (seen) {
    const note = h("span", "call-sharing");
    setIcon(note, showing().includes("screen") ? "monitor-up" : "video", seen);
    parts.push(note);
  }
  const show = titled && showing().length > 0 ? showPictureButton(at) : undefined;
  show?.classList.add("call-show");
  if (show) parts.push(show);
  const deaf = titled && sound && deafNote();
  if (deaf) parts.push(h("span", "call-sharing call-deaf", deaf));
  if (cameraNote()) parts.push(h("span", "call-camera-note", cameraNote()));
  return parts;
}

/** Camera, what stands behind me, screen, microphone and hanging up. */
function callControls(): HTMLElement[] {
  const camera = control("call-control", pressCamera, "Camera");
  drawCamera(camera);
  // Also while the camera is off: for when it is on again (Ümit #43624).
  const behind = backdropButton();
  behind.dataset.word = "Background";
  behind.classList.add("call-behind");
  behind.hidden = camera.hidden;
  const screen = control("call-control call-share", pressScreen, "Share screen");
  drawScreen(screen);
  const mute = control("call-control", pressMicrophone, "Mic");
  drawMute(mute);
  const end = control("call-control call-end", hangUp, "Hang up");
  setIcon(end, "phone-off");
  end.title = "Hang up";
  end.setAttribute("aria-label", end.title);
  return [camera, behind, screen, mute, end];
}

/** The call at the top of the page, while its room is not in view. */
function rowOf(at: MyCall): RowParts {
  const people = at.people.filter((p) => p.id !== page.me).map((p) => `@${participantDisplayName(p.id)}`);
  const words = at.room ? `In a call: ${at.room.name}` : people.length > 0 ? `In a call with ${nameList(people)}` : `Calling ${nameList(at.ringing.map((id) => `@${participantDisplayName(id)}`))}…`;
  const [camera, , screen, mute, end] = callControls() as [HTMLElement, HTMLElement, HTMLElement, HTMLElement, HTMLElement];
  const deaf = deafNote() && (sound?.cut || sound?.held || (sound?.lost && !quietFor()) ? "Nobody hears you" : "The call can't hear you now");
  return { words, ...(deaf ? { deaf } : {}), time: h("span", "call-time", clock(at.since)), back: () => showFeed(at), buttons: [...(showing().includes("camera") ? [camera] : []), ...(showing().includes("screen") ? [screen] : []), mute, end] };
}

/** On a phone, whose own picture is too small for them (styles.css). */
function amongButtons(button: HTMLButtonElement): HTMLButtonElement {
  button.dataset.word = "Flip";
  button.classList.remove("call-flip");
  button.classList.add("phone-only");
  return button;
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
  if (ring.listening?.length) lines.push(heardBy(ring.listening).trim());
  const yes = control("btn btn-primary", () => join(ring));
  setIcon(yes, "phone", together ? "Put together" : ring.merging ? "Let in" : "Join");
  const no = control("btn", () => decline(ring));
  no.textContent = "Not now";
  const actions = h("div", "call-actions");
  actions.append(yes, no);
  card.append(title, ...lines.map((line) => h("span", "", line)), actions);
  return card;
}

/** To where the call is, in front of a phone's list and of a Workspace that covers it. */
function showFeed(at: MyCall): void {
  const back = wayBack(at);
  if (!dom.pane.hidden && paneCovers()) closePane();
  back?.();
  setPhoneList(false);
}

/** The last lines written of the call I am in, and answers to them: whether one was heard, seen where the call is (Ümit #42207). */
const WORDS = 2;
let words: { seq: number; who: string; text: string }[] = [];
/** The thread they are from: the words of a call that is over may still come while the next one runs (Codex #42302). */
let wordsOf: number | undefined;

/**
 * `message` was said in my call, or answers it. A sub-thread is a talk of its own, but for the message it starts at,
 * which stands in the call's thread too.
 */
function ofMyCall(message: Message): boolean {
  if (now.call?.thread === undefined || message.threadId !== now.call.thread) return false;
  return (isSpokenLine(message) || message.from !== SYSTEM_AGENT_ID) && !message.threadKnots?.some((start) => start !== message.seq);
}
hooks.callFrom = (view) => {
  if (!now.call || sound?.ticket === undefined) return undefined;
  const place = placeOf(now.call);
  return place && viewHash(place) === viewHash(view) ? "here" : "elsewhere";
};
hooks.shownInCall = (message) => {
  if (now.call?.thread === undefined || sound?.ticket === undefined) return false;
  // That it began, or who listens: the call itself says so.
  const notice = message.from === SYSTEM_AGENT_ID && !isSpokenLine(message);
  if (notice) return (message.threadId ?? message.seq) === now.call.thread && feedShown();
  return ofMyCall(message) && wordsShown();
};

/** The end of what someone goes on saying: their line grows (call-text.ts), its place in the feed does not. */
const lastWords = (text: string): string => (text.length <= 160 ? text : `…${text.slice(text.indexOf(" ", text.length - 160))}`);

/** `message` came, or changed: a line of my call shows in the feed. */
export function callWords(message: Message): void {
  const thread = now.call?.thread;
  const mine = ofMyCall(message);
  if (!mine && !words.some((w) => w.seq === message.seq)) return;
  const spoken = isSpokenLine(message);
  const kept = wordsOf === thread ? words.filter((w) => w.seq !== message.seq) : [];
  wordsOf = thread;
  if (message.deletedAt || !mine) words = kept;
  else {
    const [, who = "", text = ""] = spoken ? (/🎙 ([^:]+): (.*)$/su.exec(message.text) ?? []) : ["", message.from, plainText(message.text)];
    words = [...kept, { seq: message.seq, who: participantDisplayName(who), text: lastWords(text) }].sort((a, b) => a.seq - b.seq).slice(-WORDS);
  }
  draw();
}

function drawWords(at: MyCall): HTMLElement | undefined {
  if (!at.room?.written) return undefined;
  const shown = wordsOf === at.thread ? words : [];
  if (shown.length === 0) return h("p", "call-words", "What is said shows here a moment later.");
  const box = control("call-words", () => void hooks.showMessage(shown.at(-1)!.seq));
  box.title = "Show it in the call's thread";
  for (const { who, text } of shown) {
    const line = h("span", "call-said");
    line.append(h("strong", "", who), ` ${text}`);
    box.append(line);
  }
  return box;
}

let drawn = "";
export function draw(): void {
  const at = now.call;
  const mine = at !== undefined && sound?.ticket !== undefined;
  const open = mine ? wayBack(at) : undefined;
  // In its own room only (Can #43609).
  if (mine) dom.callFeed.hidden = open !== undefined;
  if (mine && !sound!.brought) {
    sound!.brought = true;
    // Called, joined or moved here from another room or a phone's list: to where the call is.
    if (open || (PHONE.matches && roomBehind() === "list")) showFeed(at);
  }
  followCameras(sound?.ticket !== undefined ? sound : undefined, at?.people ?? []);
  drawWhisperHint();
  dom.callHangup.hidden = !at;
  dom.callLine.hidden = !at;
  dom.callLine.replaceChildren(...(at ? lineOf(at) : []));
  drawMute(dom.callMute);
  drawCamera(dom.callCamera);
  drawRoomCall();
  for (const button of dom.peopleList.querySelectorAll<HTMLButtonElement>(".call-btn")) drawButton(button);

  const away = mine && !feedShown();
  // It is on another page or device of mine.
  const bar = at !== undefined && !mine && !headingSeen;
  // Drawn only when something on them changed: a press between two drawings would otherwise land on nothing.
  const next = JSON.stringify([now, noticeText, bar, sound?.muted, sound?.ticket, busy, showing(), cameraNote(), pictures.childElementCount, away, open !== undefined, sound?.heard !== undefined, words, sound && deafNote(), sound?.reopening]);
  if (next === drawn) return;
  drawn = next;
  drawFeed(
    mine
      ? {
          ...(at.room ? { room: at.room.name } : {}),
          line: lineOf(at, true),
          people: at.people.map((p) => ({ entry: p.entry, name: participantDisplayName(p.id), ...(p.id === page.me ? { me: true as const } : {}) })),
          agents: (at.listening ?? []).map((id) => ({ name: participantDisplayName(id), doing: at.speaking === id ? "talking" : at.thinking?.includes(id) ? "thinking" : "listening" })),
          pictures,
          words: drawWords(at),
          buttons: [...flipButtons().map(amongButtons), ...callControls()],
          heard: sound?.heard,
          said: sound?.said,
          elsewhere: open !== undefined,
        }
      : undefined
  );
  drawCallRow(away ? rowOf(at) : undefined);
  if (mine) hooks.inCall();
  const shown: HTMLElement[] = now.rings.map(ringCard);
  if (noticeText) {
    const note = h("div", "call-card call-note", noticeText);
    note.setAttribute("role", "status");
    shown.push(note);
  }
  if (at && bar) {
    const mini = h("div", "call-card call-bar");
    const row = h("div", "call-row");
    const line = h("div", "call-line");
    line.append(...lineOf(at));
    row.append(line, ...callControls());
    mini.append(row);
    shown.push(mini);
  }
  cards.replaceChildren(...shown);
  placeCards();
}

setIcon(dom.callHangup, "phone-off");
dom.callHangup.addEventListener("click", hangUp);
dom.callMute.addEventListener("click", pressMicrophone);
dom.callCamera.addEventListener("click", pressCamera);
