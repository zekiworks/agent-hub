// Voice calls between the Hub's people (Can #40083). A person has one audio channel to the Hub at a time, on the page
// they called or answered from (WS /ws/call): their microphone goes up, the others' sound mixed together comes down, so
// a call works wherever the website does. Calls live in memory only: nothing is recorded or stored, and a restart of
// the Hub ends them.
//
// Who is in a call is for those in it (Can #40093, Codex #40095). A call or an offer to put two calls together names only
// who makes it, and holds for the calls as they were then: anyone joining or leaving withdraws an offer. Whoever comes in
// hears a person only once that person's page has shown the new name and played its sound for it ("shown").
//
// A room's call (Can #40096, experimental) rings the room's people, and any of them may join it while it runs. What is
// said is written into the room (call-text.ts), which the prompt and the call say; it is never put together with a call
// between people, of which nothing is written down. The caller picks whom it rings and which of the room's agents listen
// (Ümit #40622); with an agent listening one person alone is a call too, unless the others have left it (Can #49950).
//
// Cameras: the page that has a person's sound may show their camera too, on a channel of its own (WS /ws/call-video), so
// that no picture is in the way of the sound. Pictures are passed on as they come and never kept: a page gets a few at a
// time, and while it is behind only the newest of each camera waits. They follow the sound's rule for whoever comes in.
// Beside its camera a page may show its person's screen (Ümit #41583, #43556): larger pictures, which go in pieces. The two
// are apart in everything, but for the page they go to, which gets them in turn.
//
// A camera's pictures come in steps (STEPS), side by side: each viewer gets those of one step, which is what they see it
// large enough for and what both lines carry, and a page is asked for a step only while someone gets it. So a viewer on a
// slow line has the small ones and nobody else has less for it; leaving out pictures for that one alone would not do, as
// each large one holds their sound up. A page makes two sizes at most, the first and one larger, which all have who get a
// larger one; a phone only one, for its battery and what it sends: the larger one if everyone's line carries it. While
// someone shares a screen all are of the first step.
import {
  CALL_CLOSED,
  MAX_CALL_AGENTS,
  MAX_CALL_PEOPLE,
  RING_MS,
  type CallRoom,
  type CallSeatResponse,
  type CallServerFrame,
  type CallState,
  type CallVideoServerFrame,
  type IncomingRing,
  type PictureSource,
} from "@agent-bus/protocol";
import { CALL_FRAME, JitterBuffer, toSamples } from "./call-audio";
import { Talking } from "./call-talking";
import type { CallText } from "./call-text";
import { HOLD_MS, Line, PageClock, WINDOW_BYTES, type Load } from "./call-line";
import { MAX_SCREEN_BYTES, MAX_SHOWN_BYTES, PICTURES, PIECE_BIT, PIECE_BYTES, SCREEN_PIECE, SCREEN_SIDE, STEPS, readPicture, stepOf } from "./call-video";
import { CallVoice } from "./call-voice";
import type { Socket } from "./hub";
import { HttpError } from "./http";

/** A page whose channel broke has this long to come back; one that joined, to open its microphone (the browser may ask). */
const LOST_MS = 20_000;
/** A channel that does not sign in this soon is closed. */
const SIGN_IN_MS = 10_000;
const OPENING_MS = 60_000;
const TICK_MS = (CALL_FRAME / 16_000) * 1000;
/** Sound a slow connection has not taken yet, above which its next frames are left out (half a second). */
const BEHIND_BYTES = 16_000;
/** The longest frame taken, a quarter of a second. */
const MAX_FRAME_BYTES = 8000;

/**
 * Pictures on their way to one page at most, from all the others together: more would hold the sound up behind them. On a
 * line quick enough for larger steps, as many as it still takes within the time one may (Line.holds).
 */
const PICTURES_AHEAD = 2;
/** Never more than this (and WINDOW_BYTES), whatever its line is taken for: that rests on what the page says, and one may stop drawing at any time. */
const AHEAD_MOST = 8;
/** Sent and not taken by a connection, whatever its page says it has drawn: more than two of the largest small pictures. */
const STUCK_BYTES = 200_000;
/**
 * Pictures are passed on this far apart, but for a few that came late together: a page takes one of its camera every 125 ms
 * and more often of a larger step, of its screen every 400 ms at most.
 */
const GAP = 0.64;
const BURST_MS = 240;
const SCREEN_GAP_MS = 250;
const SCREEN_BURST_MS = 1000;
/**
 * What the cameras of a call may send at most, all together and one alone (bytes a ms): each the less, the more are on, but
 * always enough for the first step. Half a second of it may come at once.
 */
const CALL_BYTES = 4000;
const CAMERA_BYTES = 1000;
const CAMERA_BURST_MS = 500;
/**
 * The largest step in a call where so many cameras are each seen by so many (4 people who all see each other are 12, 6 are
 * 30): the Hub sends out up to 6 MB a second then.
 */
const VIEWS = [Infinity, 30, 12] as const;
/** How often a page is asked for its clock, and how long its answer is waited for. */
const CLOCK_MS = 1000;
const CLOCK_WAIT_MS = 3000;

/** Who is talking is told this often at most. */
const TALKING_MS = 250;

/** No sound from someone's page for this long is a gap people hear (JitterBuffer waits 0.3 s at most). */
const GAP_MS = 300;

/** What went wrong with one person's sound, for the Hub's log: whose connection it was, or the Hub's own delay. */
interface Trouble {
  since: number;
  /** When the last frame came; undefined while none is due (muted, alone, not connected). */
  last?: number;
  gaps: number;
  longest: number;
  /** Frames of the others not sent, as this page had not taken the earlier ones. */
  unsent: number;
  /** Times the page's channel broke. */
  broke: number;
  /** The longest the Hub was late with everyone's sound meanwhile. */
  late: number;
}

const noTrouble = (): Trouble => ({ since: Date.now(), gaps: 0, longest: 0, unsent: 0, broke: 0, late: 0 });

const NEXT: Record<PictureSource, string[]> = {
  camera: STEPS.map(({ side }) => JSON.stringify({ type: "next", of: "camera", side } satisfies CallVideoServerFrame)),
  screen: [JSON.stringify({ type: "next", of: "screen" } satisfies CallVideoServerFrame)],
};
const MORE = JSON.stringify({ type: "more" } satisfies CallVideoServerFrame);

const CHANGED = "Who is in the call has changed: press 📞 again if you still want to.";

const OLD_PAGE = "The page with your call is from before an update of Agent Hub: reload it, and join again, to use cameras and shared screens.";

interface Seat {
  person: string;
  device: string;
  turn: number;
  ticket: string;
  muted: boolean;
  socket?: Socket;
  /** The sign-in the channel was opened with: signed out, the person leaves the call. */
  session?: string;
  heard: JitterBuffer;
  talking: Talking;
  /** Who is talking, as this page was last told. */
  toldTalking: string;
  /** This coming into the call, by which the others' pages say they have shown the person. */
  entry: number;
  /**
   * Who may hear this person: those their page has shown, by entry, since `at` (performance.now()), after `skip` samples
   * said before that are over.
   */
  open: Map<number, { skip: number; at: number }>;
  /** The channel for pictures of the page that has the sound, while it has one. */
  video?: Socket;
  shows: Partial<Record<PictureSource, Source>>;
  /** What its lines carry, each way; of the others' cameras, by number, the step it needs; and the largest it makes of its own. */
  down: Line;
  up: Line;
  wants?: Map<number, number>;
  gives: number;
  oneSize: boolean;
  /** Its clock, the last question for it until it answered, and when the next is due; and when it said that a picture follows. */
  clock: PageClock;
  asking?: { n: number; at: number };
  clockDue: number;
  sendingAt?: number;
  /** Until when it has used up what its camera may send (CALL_BYTES), also when that goes off and on. */
  usedUntil: number;
  /**
   * Pictures on their way to this page by their number, those it has `drawn` too while one before them is not (`came`: when,
   * if it said a time that can be); and by source the newest that waits until it has drawn one.
   */
  ahead: Map<number, { at: number; bytes: number; drawn?: true; came?: number }>;
  sent: number;
  /** The screen's picture going out in pieces, from `at` on; `turn`: its next piece goes before a camera's picture. */
  partial?: { source: Source; picture: Uint8Array; at: number; turn: boolean };
  waiting: Map<Source, { picture: Uint8Array; step: number }>;
  trouble: Trouble;
  timer?: ReturnType<typeof setTimeout>;
}

/** Someone's camera while it is on, or the screen while they share it. */
interface Source {
  /** This turning on of it. */
  id: number;
  of: PictureSource;
  seat: Seat;
  /** Pieces of a screen's next picture that are here, and how many bytes are still to come. */
  pieces: Uint8Array[];
  left: number;
  /** A screen's newest picture, and for whom: it is sent again only once the screen changes, so who comes later gets it here. */
  last?: { shown: number[]; picture: Uint8Array };
  /** By step, a screen having one: how many more pictures its page was asked for, and when one that keeps the pace sends the next. */
  steps: { asked: number; due: number }[];
  /** How many bytes a picture of a camera's first step has. */
  bytes: number;
}

interface Call {
  id: string;
  seats: Map<string, Seat>;
  /** Changes with everyone who comes or goes. */
  version: number;
  since?: number;
  room?: CallRoom;
  /** Writes a room's call down, once two are in it or an agent listens. */
  text?: CallText;
  listening: string[];
  /** Someone who was in it with others has left: one person left over ends it then, though agents listen (Can #49950). */
  parted?: boolean;
  /** Reads the listening agents' answers aloud, unless its people turned that off. */
  voice?: CallVoice;
}

interface Ring {
  id: string;
  from: string;
  to: string;
  call: Call;
  /** The call `to` is in, to be put together with `call`. */
  theirs?: Call;
  quiet: boolean;
  expiresAt: number;
  timer: ReturnType<typeof setTimeout>;
}

export interface CallsOptions {
  isPerson(id: string): boolean;
  /** Sends `state` (and a line to show) to every open page of `person`. */
  tell(person: string, state: CallState, notice?: string): void;
  /** `person` set `from` to Quiet. */
  quiet(person: string, from: string): boolean;
  /** Alerts all of `person`'s devices that `from` is calling. */
  alert(person: string, from: string, ring: string, room?: CallRoom): void;
  /** Nobody answered: a line in their DM. `written`: the message under which a room's call is written down. */
  missed(person: string, from: string, quiet: boolean, room?: CallRoom, written?: number): void;
  humanOfSession(session: string): string | undefined;
  /** The room `id` and its people, when `person` is in it. */
  room(person: string, id: string): { room: CallRoom; people: string[] } | undefined;
  /** Everyone in room `id`. */
  roomPeople(id: string): string[];
  /** The agents of room `id` that may listen: connected, and not muting it. */
  roomAgents(id: string): string[];
  /** `agent` is in room `id` still. */
  inRoom(agent: string, id: string): boolean;
  /** Starts writing `room`'s call down; undefined without a speech-to-text service. */
  write(room: CallRoom, by: string, echoOf: (words: string, began: number, ended: number) => string | undefined, thinks: (moment?: { agent: string; words: string }) => void): CallText | undefined;
  /** `text` spoken, as WAV; undefined without a text-to-speech server. */
  speak?: (text: string, agent: string, fixed?: boolean) => Promise<ArrayBuffer>;
  /** Shorter in tests. */
  ringMs?: number;
  lostMs?: number;
  /** Tests: Line's. */
  quicker?: number;
  signInMs?: number;
  /** A listening agent's turns: after everyone was quiet this long, and one agent's no closer together than this. */
  pauseMs?: number;
  turnMs?: number;
  /** An agent asked something says after this long that it is at it. */
  momentMs?: number;
  /** Someone's words join their last line in a room's call within this long after them (30 s). */
  joinMs?: number;
}

/** `value`, which must be a short list of ids, each once. */
function idList(what: string, value: unknown): string[] {
  if (!Array.isArray(value) || value.length > 200 || !value.every((id) => typeof id === "string")) throw new HttpError(400, `${what} must be a list of ids`);
  return [...new Set((value as string[]).map((id) => id.replace(/^@/, "").toLowerCase()))];
}

const names = (ids: readonly string[]): string => ids.map((id) => `@${id}`).join(", ");

export class Calls {
  private readonly calls = new Set<Call>();
  private readonly rings = new Map<string, Ring>();
  private mixer: ReturnType<typeof setInterval> | undefined;
  private nextTick = 0;
  private nextTalking = 0;
  private entries = 0;
  private sources = 0;
  /** What is still being written, of calls that ended too. */
  private readonly texts = new Set<CallText>();
  /** Who was in each room's call when its people were last told. */
  private toldRooms = new Map<string, string>();
  /** Signs offers, so a page can hold one without learning anything from it. */
  private readonly secret = crypto.randomUUID();

  constructor(private readonly options: CallsOptions) {}

  stateOf(person: string): CallState {
    const call = this.callOf(person);
    const seat = call?.seats.get(person);
    const rings: IncomingRing[] = [];
    for (const ring of this.rings.values()) if (ring.to === person) rings.push(this.incoming(ring));
    return {
      ...(call && seat
        ? {
            call: {
              id: call.id,
              device: seat.device,
              turn: seat.turn,
              people: [...call.seats.values()].map((s) => ({ id: s.person, entry: s.entry, ...(s.muted ? { muted: true as const } : {}), ...(s.shows.camera ? { camera: s.shows.camera.id } : {}), ...(s.shows.screen ? { screen: s.shows.screen.id } : {}) })),
              ringing: [...this.rings.values()].filter((r) => r.call === call).map((r) => r.to),
              ...(call.since !== undefined ? { since: call.since } : {}),
              ...(call.room ? { room: call.room } : {}),
              ...(call.text?.root !== undefined ? { thread: call.text.root } : {}),
              ...(call.listening.length > 0 ? { listening: call.listening } : {}),
              ...(call.voice ? { aloud: true as const } : {}),
              ...(call.voice?.speaking !== undefined ? { speaking: call.voice.speaking } : {}),
              ...(call.text?.thinking.length ? { thinking: call.text.thinking } : {}),
            },
          }
        : {}),
      rings,
      ...this.roomsOf(person),
    };
  }

  /** Running calls of the rooms `person` is in. */
  private roomsOf(person: string): Pick<CallState, "rooms"> {
    const rooms = [...this.calls]
      .filter((call) => call.room && call.since !== undefined && this.options.room(person, call.room.id))
      .map((call) => ({ id: call.room!.id, call: call.id, since: call.since!, people: this.people(call), ...(call.listening.length > 0 ? { listening: call.listening } : {}) }));
    return rooms.length > 0 ? { rooms } : {};
  }

  /** POST /api/calls/<action> by the signed-in `person`. */
  handle(person: string, action: string, body: Record<string, unknown>): CallSeatResponse {
    try {
      return this.act(person, action, body);
    } finally {
      this.tellRooms();
    }
  }

  private act(person: string, action: string, body: Record<string, unknown>): CallSeatResponse {
    const text = (key: string): string => {
      const value = body[key];
      if (typeof value !== "string" || value === "" || value.length > 100) throw new HttpError(400, `Give ${key}`);
      return value;
    };
    if (action === "ring") return this.ring(person, text("device"), text("to").replace(/^@/, "").toLowerCase(), body.merge);
    if (action === "answer") return this.answer(person, text("device"), text("ring"), body);
    if (action === "room") return this.callRoom(person, text("device"), text("room"), body);
    if (action === "listen") return this.listen(person, text("call"), body);
    if (action === "take") return this.take(person, text("device"), text("call"));
    if (action === "leave") {
      const seat = this.callOf(person)?.seats.get(person);
      if (!seat || this.callOf(person)?.id !== text("call") || seat.turn !== body.turn) throw new HttpError(409, "You are no longer in that call here.");
      this.leave(person);
      return {};
    }
    throw new HttpError(404, `No call action "${action}"`);
  }

  private ring(me: string, device: string, to: string, merge: unknown): CallSeatResponse {
    if (to === me || !this.options.isPerson(to)) throw new HttpError(404, `There is no other person "${to}" on this Hub`);
    if ([...this.rings.values()].some((r) => r.from === to && r.to === me)) throw new HttpError(409, `@${to} is calling you: press Join.`);
    const mine = this.callOf(me);
    const theirs = this.callOf(to);
    // What a room's call writes down is the room's: nobody comes into it, or out of a private call into it, this way.
    if (theirs?.room && mine !== theirs) throw new HttpError(409, `@${to} is in a room's call. Someone in that room can join it there.`);
    if (mine?.room && !this.options.room(to, mine.room.id)) throw new HttpError(409, `@${to} is not in ${mine.room.name}, whose call this is.`);
    if (mine?.room && theirs && mine !== theirs) throw new HttpError(409, `@${to} is in another call.`);
    if (mine && (mine === theirs || [...this.rings.values()].some((r) => r.call === mine && r.to === to))) return {};
    const size = (mine ? this.reach(mine) : 1) + (theirs ? this.reach(theirs) : 1);
    if (size > MAX_CALL_PEOPLE) throw new HttpError(409, `A call holds at most ${MAX_CALL_PEOPLE} people, and this would be more. Nobody was called.`);
    if (theirs) {
      const offer = this.offer(me, to, mine, theirs);
      if (merge !== offer) throw new HttpError(409, `@${to} is already in a call.`, { merge: offer });
    }
    const call = mine ?? { id: crypto.randomUUID(), seats: new Map<string, Seat>(), version: 0, listening: [] };
    const seat = mine ? undefined : this.sit(call, me, device);
    this.calls.add(call);
    // Those calling me asked for a person who was free.
    if (seat) this.withdraw((r) => r.to === me, `@${me} is in another call now.`);
    this.startRing(call, me, to, theirs);
    this.tell([...this.people(call), to]);
    return seat ? { ticket: seat.ticket } : {};
  }

  private startRing(call: Call, me: string, to: string, theirs?: Call): void {
    const id = crypto.randomUUID();
    const quiet = this.options.quiet(to, me);
    const ringMs = this.options.ringMs ?? RING_MS;
    const ring: Ring = {
      id,
      from: me,
      to,
      call,
      ...(theirs ? { theirs } : {}),
      quiet,
      expiresAt: Date.now() + ringMs,
      timer: setTimeout(() => {
        this.stopRing(ring, true);
        // The call as it is now: put together with another, the ring went with it.
        this.finish(ring.call, `@${to} did not answer.`, [me]);
      }, ringMs),
    };
    this.rings.set(id, ring);
    if (!quiet) this.options.alert(to, me, id, call.room);
  }

  /**
   * Room `id`'s running call joined, as whoever is in the room may; or else a call begun, which rings those of its people
   * `body.ring` names (everyone, when it names none) and has the agents of `body.listen` listen.
   */
  private callRoom(me: string, device: string, id: string, body: Record<string, unknown>): CallSeatResponse {
    const joining = body.call;
    const here = this.options.room(me, id);
    if (!here) throw new HttpError(404, "You are not in that room.");
    const mine = this.callOf(me);
    const running = [...this.calls].find((call) => call.room?.id === id);
    // Whom I picked was for a call that had not begun.
    if (running && running !== mine && body.ring !== undefined) throw new HttpError(409, "A call has begun in this room meanwhile: press 📞 again to join it.");
    if (mine) {
      if (mine === running) return {};
      throw new HttpError(409, "You are in another call. Hang up first: a room's call is its own.");
    }
    // They pressed Join on a call that is over: nobody is rung for that.
    if (joining !== undefined && running?.id !== joining) throw new HttpError(410, "That call has ended.");
    if (running) {
      this.agreed(running, me, body.listening);
      const asked = [...this.rings.values()].filter((ring) => ring.to === me && ring.call === running);
      if (this.reach(running) - asked.length + 1 > MAX_CALL_PEOPLE) throw new HttpError(409, `This call is full: it holds at most ${MAX_CALL_PEOPLE} people.`);
      // Rung for it already: this is the answer.
      for (const ring of asked) this.stopRing(ring, false);
      return { ticket: this.enter(running, me, device) };
    }
    const listening = body.listen === undefined ? [] : this.listeners(here.room, body.listen);
    const wanted = body.ring === undefined ? undefined : idList("ring", body.ring);
    const others = here.people.filter((person) => person !== me && (wanted === undefined || wanted.includes(person)));
    const gone = wanted?.filter((person) => !here.people.includes(person)) ?? [];
    if (gone.length > 0) throw new HttpError(409, `${names(gone)} ${gone.length === 1 ? "is" : "are"} not in this room. Nobody was called.`);
    if (others.length === 0 && listening.length === 0) throw new HttpError(409, wanted ? "Choose someone to call, or an agent to listen." : "There is no other person in this room to call.");
    if (others.length + 1 > MAX_CALL_PEOPLE) throw new HttpError(409, `That is ${others.length + 1} people with you, and a call holds at most ${MAX_CALL_PEOPLE}. Nobody was called.`);
    const busy = others.filter((person) => this.callOf(person));
    const free = others.filter((person) => !busy.includes(person));
    if (free.length === 0 && listening.length === 0) throw new HttpError(409, `${names(busy)} ${busy.length === 1 ? "is" : "are"} in another call.`);
    const call: Call = { id: crypto.randomUUID(), seats: new Map(), version: 0, room: here.room, listening: [] };
    const seat = this.sit(call, me, device);
    this.calls.add(call);
    this.withdraw((r) => r.to === me, `@${me} is in another call now.`);
    if (listening.length > 0) this.setListening(call, listening, body.aloud !== false, me);
    for (const person of free) this.startRing(call, me, person);
    this.tell(free);
    this.tell([me], busy.length > 0 ? `${names(busy)} ${busy.length === 1 ? "is" : "are"} in another call.` : undefined);
    return { ticket: seat.ticket };
  }

  /** Nobody comes into a call an agent listens to without having been shown that it does (`shown`; Codex #40771). */
  private agreed(call: Call, me: string, shown: unknown): void {
    const known = shown === undefined ? [] : idList("listening", shown);
    const more = call.listening.filter((agent) => !known.includes(agent));
    if (more.length === 0) return;
    this.tell([me]);
    throw new HttpError(409, `${names(more)} ${more.length === 1 ? "listens" : "listen"} to this call now. Look again, then join if you still want to.`);
  }

  /** `asked`, as agents that may listen to `room`'s call; those listening already (`now`) may be away for a moment. */
  private listeners(room: CallRoom, asked: unknown, now: readonly string[] = []): string[] {
    const agents = idList("agents", asked);
    if (agents.length === 0) return [];
    if (!room.written) throw new HttpError(409, "Agents read what is said, and this Hub has no speech-to-text service.");
    const may = this.options.roomAgents(room.id);
    const not = agents.filter((id) => !may.includes(id) && !now.includes(id));
    if (not.length > 0) throw new HttpError(409, `${names(not)} can't listen: not an agent of this room that is connected now.`);
    if (agents.length > MAX_CALL_AGENTS) throw new HttpError(409, `At most ${MAX_CALL_AGENTS} agents listen to a call.`);
    return agents;
  }

  /** Someone in room call `id` changes which agents listen. */
  private listen(me: string, id: string, body: Record<string, unknown>): CallSeatResponse {
    const call = this.callOf(me);
    if (!call || call.id !== id) throw new HttpError(409, "You are no longer in that call.");
    if (!call.room) throw new HttpError(409, "Agents listen only to a room's call: one between people is not written down.");
    this.setListening(call, this.listeners(call.room, body.agents, call.listening), body.aloud !== false, me);
    this.finish(call, undefined, []);
    return {};
  }

  private setListening(call: Call, agents: string[], aloud: boolean, by?: string): void {
    call.listening = agents;
    if (agents.length === 0 || !aloud || !this.options.speak) {
      call.voice?.stop();
      call.voice = undefined;
    } else {
      call.voice ??= new CallVoice(this.options.speak, () => this.tell(this.people(call)));
      call.voice.keep(agents);
    }
    // An agent is there as soon as it is ticked: the call has begun.
    if (agents.length > 0) this.together(call);
    call.text?.listen(agents, by);
  }

  /** `me` comes into `call`, free until now: the ticket for their page. */
  private enter(call: Call, me: string, device: string): string {
    const { ticket } = this.sit(call, me, device);
    this.withdraw((r) => r.to === me, `@${me} is in another call now.`);
    this.together(call);
    this.tell(this.people(call).filter((p) => p !== me), `@${me} joined.`);
    this.tell([me]);
    this.tellRung(call);
    this.withdraw((r) => r.theirs === call || (r.call === call && r.theirs !== undefined), CHANGED);
    return ticket;
  }

  /** Two are in `call`: its time starts, and a room's call is written down from here. */
  private together(call: Call): void {
    if (call.since === undefined) {
      call.since = Date.now();
      // What was said while it only rang is for nobody.
      for (const seat of call.seats.values()) this.hush(seat);
    }
    if (call.room && !call.text) {
      call.text = this.options.write(call.room, this.people(call)[0]!, (words, began, ended) => call.voice?.echoOf(words, began, ended), (moment) => {
        if (moment) return call.voice?.moment(moment.agent, moment.words);
        for (const agent of call.listening) if (!call.text?.thinking.includes(agent)) call.voice?.noMoment(agent);
        this.tell(this.people(call));
      });
      if (call.text) this.texts.add(call.text);
    }
  }

  private answer(me: string, device: string, ringId: string, body: Record<string, unknown>): CallSeatResponse {
    const ring = this.rings.get(ringId);
    if (!ring || ring.to !== me) throw new HttpError(410, "That call is no longer ringing.");
    if (ring.call.room && !this.options.room(me, ring.call.room.id)) {
      this.stopRing(ring, false);
      this.finish(ring.call, undefined, []);
      throw new HttpError(410, "You are no longer in that room.");
    }
    const { call, theirs } = ring;
    if (body.accept === true) this.agreed(call, me, body.listening);
    if (body.accept !== true) {
      this.stopRing(ring, false);
      this.finish(call, `@${me} can't talk now.`, [ring.from]);
      this.tell([me]);
      return {};
    }
    // Someone else came into the caller's call since the prompt was drawn, or left it: they look again. Not for a room's
    // call, which asks everyone in the room at once.
    if (!call.room && (this.incoming(ring).others === true) !== (body.others === true)) {
      this.tell([me]);
      throw new HttpError(409, "The call has just changed. Look again before you join.");
    }
    const joining = theirs ? this.reach(theirs) : 1;
    if (this.reach(call) - this.weight(ring) + joining > MAX_CALL_PEOPLE) throw new HttpError(409, `A call holds at most ${MAX_CALL_PEOPLE} people.`);
    this.stopRing(ring, false);
    if (!theirs) return { ticket: this.enter(call, me, device) };
    // The two become one; everyone keeps the page that carries their sound.
    const came = this.people(theirs);
    for (const seat of theirs.seats.values()) call.seats.set(seat.person, seat);
    call.version++;
    this.calls.delete(theirs);
    // Whoever either call was ringing was asked into a smaller one: they are asked again, or not (Codex #40146).
    const changed = (r: Ring): boolean => [r.call, r.theirs].some((c) => c === call || c === theirs);
    const askers = [...this.rings.values()].filter(changed).map((r) => r.from);
    this.withdraw(changed);
    // Someone alone who joins a running call joins it at its time.
    if (theirs.since !== undefined) call.since = Math.min(call.since ?? theirs.since, theirs.since);
    this.together(call);
    const others = this.people(call).filter((p) => !came.includes(p));
    this.tell(others, `${names(came)} joined.`);
    this.tell(came, `${names(others)} joined.`);
    // Last, as a page shows the latest line: what they asked for was withdrawn, and how to ask again.
    this.tell(askers, CHANGED);
    return {};
  }

  /** The person's sound moves to another page of theirs. */
  private take(me: string, device: string, callId: string): CallSeatResponse {
    const call = this.callOf(me);
    const seat = call?.seats.get(me);
    if (!call || !seat || call.id !== callId) throw new HttpError(409, "You are no longer in that call.");
    this.drop(call, seat, CALL_CLOSED.moved);
    Object.assign(seat, { device, turn: seat.turn + 1, ticket: crypto.randomUUID(), muted: false });
    // The new page has shown nobody yet.
    seat.open.clear();
    this.await(seat, OPENING_MS);
    this.tell(this.people(call));
    return { ticket: seat.ticket };
  }

  /** `person` hangs up, or is gone: what they were ringing stops, and a call of one ends. */
  leave(person: string, why = `@${person} left.`): void {
    const call = this.callOf(person);
    const seat = call?.seats.get(person);
    if (!call || !seat) return;
    call.text?.pause(person);
    call.seats.delete(person);
    // One whose page never connected was not there.
    if (call.seats.size > 0 && seat.session !== undefined) call.parted = true;
    call.version++;
    for (const other of call.seats.values()) other.open.delete(seat.entry);
    this.drop(call, seat, CALL_CLOSED.over);
    const mine = [...this.rings.values()].filter((r) => r.call === call && r.from === person);
    for (const ring of mine) this.stopRing(ring, true);
    this.withdraw((r) => r.theirs === call || (r.call === call && r.theirs !== undefined), CHANGED);
    this.tell([person, ...mine.map((r) => r.to)]);
    this.finish(call, why, this.people(call));
    this.tellRooms();
  }

  // ---- The channel ----

  /** A /ws/call or /ws/call-video was opened: its first frame has to sign it in soon. */
  opened(ws: Socket): void {
    setTimeout(() => {
      if (ws.data.kind === "call" && ws.data.person === undefined) ws.close(CALL_CLOSED.refused, "Sign in first");
    }, this.options.signInMs ?? SIGN_IN_MS).unref();
  }

  /** The first frame of either: the page a ticket was given to, signed in as the person it is for. */
  open(ws: Socket, session: unknown, ticket: unknown, pictures?: unknown): void {
    if (ws.data.kind !== "call") return;
    const person = typeof session === "string" ? this.options.humanOfSession(session) : undefined;
    const seat = person === undefined ? undefined : this.callOf(person)?.seats.get(person);
    if (!seat || typeof ticket !== "string" || seat.ticket !== ticket) return ws.close(CALL_CLOSED.refused, "Not a channel of this call");
    if (ws.data.carries === "pictures") return this.openPictures(ws, seat, session, pictures);
    clearTimeout(seat.timer);
    const old = seat.socket;
    seat.socket = ws;
    // The same page again, before the Hub saw its old channel break.
    old?.close(CALL_CLOSED.moved, "Connected again");
    seat.session = session as string;
    seat.toldTalking = "";
    this.hush(seat);
    ws.data.person = seat.person;
    this.startMixing();
  }

  frame(ws: Socket, raw: string | Buffer): void {
    const seat = this.seatOf(ws);
    if (!seat) {
      if (typeof raw !== "string") return ws.close(CALL_CLOSED.refused, "Sign in first");
      const frame = this.parse(raw);
      return frame?.type === "auth" ? this.open(ws, frame.session, frame.ticket, frame.pictures) : ws.close(CALL_CLOSED.refused, "Sign in first");
    }
    if (seat.video === ws) return this.pictures(seat, raw);
    if (typeof raw !== "string") {
      const call = this.callOf(seat.person);
      if (!call || (call.seats.size < 2 && call.listening.length === 0) || seat.muted || raw.byteLength % 2 !== 0 || raw.byteLength > MAX_FRAME_BYTES) return;
      const { trouble } = seat;
      const at = performance.now();
      if (trouble.last !== undefined && at - trouble.last > GAP_MS) {
        trouble.gaps++;
        trouble.longest = Math.max(trouble.longest, at - trouble.last);
      }
      trouble.last = at;
      const sound = new Int16Array(new Uint8Array(raw).buffer);
      seat.talking.hear(sound);
      if (call.seats.size > 1) seat.heard.write(sound);
      call.text?.hear(seat.person, sound, call.seats.size === 1);
      return;
    }
    const frame = this.parse(raw);
    if (frame?.type === "leave") return this.leave(seat.person);
    if (frame?.type === "shown" && Array.isArray(frame.entries)) {
      const call = this.callOf(seat.person)!;
      for (const other of call.seats.values()) {
        if (other === seat || !frame.entries.includes(other.entry) || seat.open.has(other.entry)) continue;
        seat.open.set(other.entry, { skip: seat.heard.waiting, at: performance.now() });
        this.showScreen(call, other, seat);
      }
      return this.askPictures(call, seat);
    }
    if (frame?.type === "muted" && typeof frame.muted === "boolean" && frame.muted !== seat.muted) {
      seat.muted = frame.muted;
      this.hush(seat);
      const call = this.callOf(seat.person);
      if (seat.muted) call?.text?.pause(seat.person);
      if (call) this.tell(this.people(call));
    }
  }

  closed(ws: Socket): void {
    const seat = this.seatOf(ws);
    if (!seat) return;
    // Whichever of the two broke: nobody goes on seeing someone they cannot hear, or a last picture.
    const pictures = seat.video === ws;
    this.endPictures(this.callOf(seat.person)!, seat);
    if (pictures) return;
    seat.socket = undefined;
    seat.trouble.broke++;
    this.hush(seat);
    this.await(seat, this.options.lostMs ?? LOST_MS);
  }

  /** `agent`, called `name`, wrote `text` in the thread of a room's call: read aloud there if it listens. */
  answered(agent: string, name: string, thread: number, text: string): void {
    for (const call of this.calls) if (call.text?.root === thread) call.text.answered(agent);
    for (const call of this.calls) if (call.text?.root === thread && call.listening.includes(agent)) call.voice?.answer(agent, call.listening.length > 1 ? name : undefined, text);
  }

  /** People signed out, removed, or taken out of the call's room leave the call; run every few seconds. */
  recheck(): void {
    for (const call of [...this.calls]) {
      for (const seat of [...call.seats.values()]) {
        const gone = seat.session === undefined ? !this.options.isPerson(seat.person) : this.options.humanOfSession(seat.session) !== seat.person;
        if (gone) this.leave(seat.person);
        else if (call.room && !this.options.room(seat.person, call.room.id)) this.leave(seat.person, `@${seat.person} is no longer in ${call.room.name}.`);
      }
      // An agent taken out of the room hears nothing more; one only disconnected may be back.
      const still = call.listening.filter((agent) => this.options.inRoom(agent, call.room!.id));
      if (still.length < call.listening.length && this.calls.has(call)) {
        this.setListening(call, still, call.voice !== undefined);
        this.finish(call, undefined, []);
      }
    }
  }

  stop(): void {
    clearInterval(this.mixer);
    this.mixer = undefined;
    for (const ring of this.rings.values()) clearTimeout(ring.timer);
    this.rings.clear();
    for (const call of this.calls) {
      for (const seat of call.seats.values()) clearTimeout(seat.timer);
      call.voice?.stop();
    }
    this.calls.clear();
    for (const text of this.texts) text.stop();
  }

  private parse(raw: string): Record<string, unknown> | undefined {
    try {
      const frame: unknown = JSON.parse(raw);
      return typeof frame === "object" && frame !== null ? (frame as Record<string, unknown>) : undefined;
    } catch {
      return undefined;
    }
  }

  private seatOf(ws: Socket): Seat | undefined {
    const person = ws.data.kind === "call" ? ws.data.person : undefined;
    const seat = person === undefined ? undefined : this.callOf(person)?.seats.get(person);
    return seat?.socket === ws || seat?.video === ws ? seat : undefined;
  }

  // ---- Pictures ----

  /** A page's channel for pictures: only beside its sound, under the same sign-in, which `recheck` looks at. */
  private openPictures(ws: Socket, seat: Seat, session: unknown, pictures: unknown): void {
    if (!seat.socket || seat.session !== session) return ws.close(CALL_CLOSED.refused, "Not beside this person's sound");
    const call = this.callOf(seat.person)!;
    // The same page again, before the Hub saw its old channel break.
    this.endPictures(call, seat, CALL_CLOSED.moved);
    seat.video = ws;
    // A page from before the last change of how pictures are sent shows none and sends none anyone sees (Codex #43883).
    if (pictures !== PICTURES) this.options.tell(seat.person, this.stateOf(seat.person), OLD_PAGE);
    if (ws.data.kind === "call") ws.data.person = seat.person;
    for (const other of call.seats.values()) {
      this.showScreen(call, seat, other);
      this.askPictures(call, other);
    }
  }

  /** A frame on the pictures' channel of `seat`. */
  private pictures(seat: Seat, raw: string | Buffer): void {
    const call = this.callOf(seat.person)!;
    if (typeof raw !== "string") return this.picture(call, seat, raw);
    const frame = this.parse(raw);
    if (frame?.type === "got") return this.got(call, seat, frame);
    if (frame?.type === "clock" && seat.asking && frame.n === seat.asking.n) {
      this.tells(call, seat, frame.at, seat.asking.at);
      seat.asking = undefined;
    }
    if (frame?.type === "sending") seat.sendingAt = this.tells(call, seat, frame.at) ? frame.at : undefined;
    if (frame?.type === "wants" && typeof frame.sides === "object" && frame.sides !== null) {
      seat.wants = new Map(Object.entries(frame.sides).slice(0, MAX_CALL_PEOPLE).map(([id, side]) => [Number(id), stepOf(side)]));
      this.judge(call, seat);
      this.askAll(call);
    }
    if (frame?.type === "gives") {
      seat.gives = stepOf(frame.side);
      seat.oneSize = frame.one === true;
      // It answers none it was asked for above that.
      seat.shows.camera?.steps.forEach((step, k) => k > seat.gives && (step.asked = 0));
      this.askAll(call);
    }
    if (frame?.type !== "showing" || (frame.of !== "camera" && frame.of !== "screen")) return;
    if (frame.on !== true) return this.turnOff(call, seat, frame.of);
    if (seat.shows[frame.of]) return;
    const steps = (frame.of === "camera" ? STEPS : [0]).map(() => ({ asked: 0, due: 0 }));
    seat.shows[frame.of] = { id: ++this.sources, of: frame.of, seat, pieces: [], left: 0, steps, bytes: 0 };
    // Beside its screen a page answers for the first step alone.
    if (frame.of === "screen") seat.shows.camera?.steps.forEach((step, k) => k > 0 && (step.asked = 0));
    this.tell(this.people(call));
    this.askAll(call);
  }

  /** `seat`'s page has drawn a picture; one from before an update does not say which, nor when it came. */
  private got(call: Call, seat: Seat, { n, at }: Record<string, unknown>): void {
    const known = typeof n === "number" ? seat.ahead.get(n) : undefined;
    const one = known ?? [...seat.ahead.values()].find(({ drawn }) => !drawn);
    if (!one || one.drawn) return;
    one.drawn = true;
    if (known && this.tells(call, seat, at, one.at)) one.came = at;
    // In the order they were sent: what one took counts from the end of the one before it.
    for (const [which, { at: sent, bytes, drawn, came }] of seat.ahead) {
      if (!drawn) break;
      seat.ahead.delete(which);
      if (came !== undefined) seat.down.picture(sent, seat.clock.came(came), bytes);
    }
    if (this.judge(call, seat)) this.askAll(call);
    this.sendWaiting(call, seat);
  }

  /** Whether the time `at` that `seat`'s page says now can be (PageClock). With a clock that is lost its lines are new ones too. */
  private tells(call: Call, seat: Seat, at: unknown, sent?: number): at is number {
    if (seat.clock.tells(at, performance.now(), sent)) return true;
    if (!seat.clock.lost) return false;
    Object.assign(seat, { clock: new PageClock(), down: new Line(this.options.quicker), up: new Line(this.options.quicker) });
    // Times by the old one say nothing by the new.
    for (const one of seat.ahead.values()) one.came = undefined;
    this.askAll(call);
    return false;
  }

  /** Asks `seat`'s page now and then for its clock, one that knows of it; also while pictures are on their way, as the quickest answer counts. */
  private askClock(seat: Seat, now: number): void {
    if (!seat.wants || now < seat.clockDue || (seat.asking && now - seat.asking.at < CLOCK_WAIT_MS)) return;
    seat.clockDue = now + CLOCK_MS;
    seat.asking = { n: (seat.asking?.n ?? seat.sent) + 1, at: now };
    seat.video!.send(JSON.stringify({ type: "clock", n: seat.asking.n } satisfies CallVideoServerFrame));
  }

  // ---- Steps ----

  /** The largest step any camera of `call` may have now. */
  private most(call: Call): number {
    const seats = [...call.seats.values()];
    if (seats.some((seat) => seat.shows.screen)) return 0;
    const views = seats.filter((seat) => seat.shows.camera).length * (seats.filter((seat) => seat.video).length - 1);
    return VIEWS.findLastIndex((most) => views <= most);
  }

  /** The step of `camera` that `viewer` gets, were their line good for `down` and its person's for `up`. */
  private step(call: Call, viewer: Seat, camera: Source, down = viewer.down.step, up = camera.seat.up.step): number {
    const most = Math.min(up, camera.seat.gives, this.most(call));
    if (most === 0) return 0;
    let [line, wanted] = [down, viewer.wants?.get(camera.id) ?? 0];
    const { oneSize } = camera.seat;
    if (!oneSize && Math.min(line, wanted) === 0) return 0;
    // The others: with one size all have it, else those who have a larger one have the same.
    for (const other of call.seats.values()) {
      if (other === viewer || !this.maySee(other, camera.seat)) continue;
      const theirs = other.wants?.get(camera.id) ?? 0;
      if (oneSize) wanted = Math.max(wanted, theirs);
      if (oneSize || Math.min(other.down.step, theirs) > 0) line = Math.min(line, oneSize ? other.down.step : Math.min(other.down.step, theirs));
    }
    return Math.min(line, wanted, most);
  }

  /** Whether what `seat`'s line carries down has changed. */
  private judge(call: Call, seat: Seat): boolean {
    const cameras = [...call.seats.values()].flatMap((other) => (this.maySee(seat, other) && other.shows.camera ? [other.shows.camera] : []));
    if (cameras.length === 0) return false;
    return seat.down.judge(seat.clock.trip, (k) => cameras.map((camera) => this.load(camera, this.step(call, seat, camera, k))), (k) => Math.max(...cameras.map((camera) => this.load(camera, k).bytes)));
  }

  /** The same of what `camera`'s page sends: the steps that someone gets. */
  private judgeUp(call: Call, camera: Source): boolean {
    const viewers = [...call.seats.values()].filter((viewer) => this.maySee(viewer, camera.seat));
    if (viewers.length === 0) return false;
    const loads = (k: number): Load[] => [...new Set(viewers.map((viewer) => this.step(call, viewer, camera, undefined, k)))].map((step) => this.load(camera, step));
    return camera.seat.up.judge(camera.seat.clock.trip, loads, (k) => this.load(camera, k).bytes, true);
  }

  /** Pictures of `camera` at step `k`: the larger ones as its page is to write them. */
  private load({ bytes }: Source, k: number): Load {
    const { aim, ms } = STEPS[k]!;
    return { bytes: k === 0 ? bytes : aim, ms };
  }

  /**
   * A piece of a shared `screen`: the whole picture once the last is there. Each but the last is full and says rightly what
   * comes after it; a page that does otherwise loses its pictures' channel, not the call.
   */
  private piece(call: Call, screen: Source, raw: Buffer): Buffer | undefined {
    const data = raw.subarray(4);
    const left = raw.byteLength > 4 ? raw.readUInt32LE(0) : 0;
    const right = left > 0 ? data.byteLength === PIECE_BYTES : data.byteLength > 0 && data.byteLength <= PIECE_BYTES;
    const follows = screen.pieces.length > 0 ? data.byteLength + left === screen.left : data.byteLength + left <= MAX_SHOWN_BYTES + MAX_SCREEN_BYTES;
    if (!right || !follows) return void this.endPictures(call, screen.seat, CALL_CLOSED.refused);
    screen.pieces.push(data);
    screen.left = left;
    if (left > 0) return void screen.seat.video!.send(MORE);
    return Buffer.concat(screen.pieces.splice(0));
  }

  /**
   * A picture from `sender`'s page, of its camera or its screen as the first byte says, for those it had shown when it took
   * it: one taken before that is for nobody.
   */
  private picture(call: Call, sender: Seat, data: Buffer): void {
    const screen = data[0] === SCREEN_PIECE;
    const k = screen ? 0 : STEPS.findIndex(({ kind }) => kind === data[0]);
    const source = screen ? sender.shows.screen : k >= 0 ? sender.shows.camera : undefined;
    if (!source) return;
    const step = source.steps[k]!;
    const now = performance.now();
    const { sendingAt } = sender;
    sender.sendingAt = undefined;
    // A larger one only when asked for; nor does another say anything of the line.
    const asked = step.asked > 0;
    if (k > 0 && !asked) return;
    this.askClock(sender, now);
    const raw = screen ? this.piece(call, source, data.subarray(1)) : data.subarray(1);
    if (!raw) return;
    step.asked = Math.max(0, step.asked - 1);
    const [gapMs, burstMs] = screen ? [SCREEN_GAP_MS, SCREEN_BURST_MS] : [STEPS[k]!.ms * GAP, BURST_MS];
    const picture = step.due - now > burstMs || (!screen && !this.mayUse(call, sender, raw.byteLength, now)) ? undefined : readPicture(raw, screen ? { side: SCREEN_SIDE, most: MAX_SCREEN_BYTES } : STEPS[k]!);
    if (picture?.shown.length) {
      step.due = Math.max(step.due, now) + gapMs;
      // The source's number takes the place of the last entry, right before the JPEG: nothing is copied.
      const out = raw.subarray(picture.at - 4);
      out.writeUInt32LE(source.id);
      if (screen) source.last = { shown: picture.shown, picture: out };
      else {
        // Larger ones count at once, smaller ones little by little.
        if (k === 0) source.bytes = Math.max(out.byteLength, source.bytes * 0.8 + out.byteLength * 0.2);
        if (asked && sendingAt !== undefined) sender.up.picture(sender.clock.sent(sendingAt), now, data.byteLength);
        this.judgeUp(call, source);
      }
      for (const viewer of call.seats.values()) {
        if (!this.maySee(viewer, sender) || !picture.shown.includes(viewer.entry)) continue;
        if (!screen && this.step(call, viewer, source) !== k) continue;
        viewer.waiting.set(source, { picture: out, step: k });
        this.sendWaiting(call, viewer);
      }
    }
    this.askPicture(call, source);
  }

  /** Whether `sender`'s camera may send so many bytes more now: a page that sends more than one does floods the others (CALL_BYTES). */
  private mayUse(call: Call, sender: Seat, bytes: number, now: number): boolean {
    if (sender.usedUntil - now > CAMERA_BURST_MS) return false;
    const cameras = [...call.seats.values()].filter((seat) => seat.shows.camera).length;
    sender.usedUntil = Math.max(sender.usedUntil, now) + bytes / Math.min(CAMERA_BYTES, CALL_BYTES / cameras);
    return true;
  }

  /** `viewer` is there to look, and `sender`'s page has shown their name: from then on they are heard, and seen. */
  private maySee(viewer: Seat, sender: Seat): boolean {
    return viewer !== sender && viewer.video !== undefined && sender.open.has(viewer.entry);
  }

  /** `viewer` may see `sender` from now on: at once what was last taken of their screen, if it was for them too. */
  private showScreen(call: Call, viewer: Seat, sender: Seat): void {
    const { screen } = sender.shows;
    if (!screen?.last?.shown.includes(viewer.entry) || !this.maySee(viewer, sender)) return;
    viewer.waiting.set(screen, { picture: screen.last.picture, step: 0 });
    this.sendWaiting(call, viewer);
  }

  /**
   * Sends `viewer` what waits, as far as its page keeps up, the source longest without a turn first. One screen's picture
   * at a time goes out, a piece of it in turn with the cameras' pictures, which are no larger.
   */
  private sendWaiting(call: Call, viewer: Seat): void {
    for (;;) {
      const { partial } = viewer;
      const next = partial?.turn ? undefined : [...viewer.waiting].find(([source]) => !partial || source.of === "camera");
      if (!next) {
        if (!partial || viewer.ahead.size >= PICTURES_AHEAD || this.stuck(viewer)) return;
        this.sendPiece(call, viewer, partial);
        continue;
      }
      const [source, { picture, step }] = next;
      const late = source.of === "camera" && step > this.step(call, viewer, source);
      if (!late && !this.hasRoom(viewer, picture.byteLength)) return;
      viewer.waiting.delete(source);
      if (source.of === "screen") {
        viewer.partial = { source, picture: picture.subarray(4), at: 0, turn: true };
        continue;
      }
      // Larger than what they get by now.
      if (!late) {
        if (partial) partial.turn = true;
        this.send(viewer, picture);
      }
      this.askPicture(call, source);
    }
  }

  private hasRoom(viewer: Seat, bytes: number): boolean {
    const { ahead, down, partial } = viewer;
    if (this.stuck(viewer)) return false;
    if (ahead.size === 0) return true;
    if (down.step === 0 || partial) return ahead.size < PICTURES_AHEAD;
    // Overdue, the line may be another than it was: what is on it is enough.
    const [oldest] = ahead.values();
    if (performance.now() - oldest!.at > viewer.clock.trip + 2 * HOLD_MS) return false;
    const all = [...ahead.values()].reduce((sum, one) => sum + one.bytes, bytes);
    return ahead.size < AHEAD_MOST && all <= WINDOW_BYTES && (ahead.size < PICTURES_AHEAD || down.holds(all));
  }

  /** `viewer`'s connection has not taken what was sent, though the page may say that it has drawn it. */
  private stuck(viewer: Seat): boolean {
    return viewer.video!.getBufferedAmount() > STUCK_BYTES;
  }

  /** A binary frame for `viewer`. */
  private send(viewer: Seat, data: Uint8Array): void {
    const at = performance.now();
    this.askClock(viewer, at);
    viewer.ahead.set(++viewer.sent, { at, bytes: data.byteLength });
    viewer.video!.send(data);
  }

  private sendPiece(call: Call, viewer: Seat, partial: NonNullable<Seat["partial"]>): void {
    const { source, picture, at } = partial;
    const data = picture.subarray(at, at + PIECE_BYTES);
    const piece = Buffer.allocUnsafe(8 + data.byteLength);
    piece.writeUInt32LE((source.id | PIECE_BIT) >>> 0, 0);
    piece.writeUInt32LE(picture.byteLength - at - data.byteLength, 4);
    piece.set(data, 8);
    this.send(viewer, piece);
    Object.assign(partial, { at: at + data.byteLength, turn: false });
    if (partial.at < picture.byteLength) return;
    viewer.partial = undefined;
    // Only now: the next one is as new as it can be once there is room for it.
    this.askPicture(call, source);
  }

  private askPictures(call: Call, sender: Seat): void {
    for (const source of Object.values(sender.shows)) this.askPicture(call, source);
  }

  /** Once who gets which step may have changed. */
  private askAll(call: Call): void {
    for (const seat of call.seats.values()) this.askPictures(call, seat);
  }

  /** Asks for the next picture of `source`, of each step that someone gets who has none of it waiting. */
  private askPicture(call: Call, source: Source): void {
    const viewers = [...call.seats.values()].filter((viewer) => this.maySee(viewer, source.seat));
    for (const [k, step] of source.steps.entries()) {
      const mine = source.of === "screen" ? viewers : viewers.filter((viewer) => this.step(call, viewer, source) === k);
      if (!mine.some((viewer) => !viewer.waiting.has(source) && viewer.partial?.source !== source)) continue;
      if (step.asked > 0) continue;
      step.asked = 1;
      source.seat.video!.send(NEXT[source.of][k]!);
    }
  }

  /** What `seat` shows `of` these is off: everyone's page takes it away, and what still waits of it is for nobody any more. */
  private turnOff(call: Call, seat: Seat, ...of: PictureSource[]): void {
    const off = of.flatMap((which) => seat.shows[which] ?? []);
    for (const source of off) {
      delete seat.shows[source.of];
      for (const other of call.seats.values()) {
        other.waiting.delete(source);
        if (other.partial?.source === source) other.partial = undefined;
      }
    }
    if (off.length > 0) this.tell(this.people(call));
    // With a screen or a camera less, or someone who no longer looks, the others may be larger.
    this.askAll(call);
  }

  /** `seat`'s pictures end, both ways. */
  private endPictures(call: Call, seat: Seat, code?: number): void {
    const { video } = seat;
    seat.video = undefined;
    // The next one may be another page, on another line.
    Object.assign(seat, { down: new Line(this.options.quicker), up: new Line(this.options.quicker), wants: undefined, gives: 0, oneSize: false, clock: new PageClock(), asking: undefined, clockDue: 0, sendingAt: undefined, sent: 0 });
    seat.ahead.clear();
    seat.partial = undefined;
    seat.waiting.clear();
    this.turnOff(call, seat, "camera", "screen");
    video?.close(code);
  }

  // ---- Mixing ----

  private startMixing(): void {
    if (this.mixer) return;
    this.nextTick = performance.now();
    this.mixer = setInterval(() => {
      const now = performance.now();
      const late = now - this.nextTick;
      if (late > GAP_MS) for (const call of this.calls) for (const { trouble } of call.seats.values()) trouble.late = Math.max(trouble.late, late);
      // After a long stop, what was missed is left out rather than caught up with.
      if (now - this.nextTick > 500) this.nextTick = now;
      for (; this.nextTick <= now; this.nextTick += TICK_MS) this.mix();
      if (now >= this.nextTalking) {
        this.nextTalking = now + TALKING_MS;
        this.tellTalking();
      }
      if ([...this.calls].every((call) => [...call.seats.values()].every((seat) => !seat.socket))) {
        clearInterval(this.mixer);
        this.mixer = undefined;
      }
    }, TICK_MS / 2);
  }

  /** One frame for everyone in a call: the others who may be heard by them, together, never their own voice, and an agent's answer. */
  private mix(): void {
    for (const call of this.calls) {
      if (call.text?.speaks) call.voice?.giveWay();
      const answer = call.voice && new Float32Array(CALL_FRAME);
      const reading = answer !== undefined && call.voice!.read(answer, !call.text?.speaking, call.text?.paused);
      if (call.seats.size < 2 && !reading) continue;
      const seats = [...call.seats.values()].filter((seat) => seat.socket);
      const mixes = seats.map(() => (reading ? answer!.slice() : new Float32Array(CALL_FRAME)));
      const sound = new Float32Array(CALL_FRAME);
      for (const speaker of seats) {
        if (!speaker.heard.read(sound)) continue;
        for (const [n, listener] of seats.entries()) {
          const before = speaker.open.get(listener.entry);
          if (listener === speaker || before === undefined) continue;
          if (before.skip > 0) {
            // Said before this listener's name was shown.
            before.skip -= CALL_FRAME;
            continue;
          }
          const mix = mixes[n]!;
          for (let i = 0; i < CALL_FRAME; i++) mix[i]! += sound[i]!;
        }
      }
      for (const [n, seat] of seats.entries()) {
        if (seat.socket!.getBufferedAmount() <= BEHIND_BYTES) seat.socket!.send(toSamples(mixes[n]!));
        else seat.trouble.unsent++;
      }
    }
  }

  /** Tells each page in a call who is talking, when that changed: of the others only those it hears (Ümit #43672). */
  private tellTalking(): void {
    for (const call of this.calls) {
      const seats = [...call.seats.values()];
      for (const viewer of seats) {
        const hears = (seat: Seat): boolean => {
          const open = seat.open.get(viewer.entry);
          return !!open && open.skip <= 0 && seat.talking.now(open.at);
        };
        const entries = seats.filter((seat) => (seat === viewer ? seat.talking.now() : hears(seat))).map((seat) => seat.entry);
        if (!viewer.socket || String(entries) === viewer.toldTalking) continue;
        viewer.toldTalking = String(entries);
        viewer.socket.send(JSON.stringify({ type: "talking", entries } satisfies CallServerFrame));
      }
    }
  }

  // ---- Helpers ----

  private callOf(person: string): Call | undefined {
    for (const call of this.calls) if (call.seats.has(person)) return call;
    return undefined;
  }

  private people(call: Call): string[] {
    return [...call.seats.keys()];
  }

  /** How many a ring may bring in: the person, or their whole call. */
  private weight(ring: Ring): number {
    return ring.theirs ? ring.theirs.seats.size : 1;
  }

  /**
   * `me` asking `to` as `mine` (none yet: the caller alone) and `theirs` are now, in a form only the Hub can make or
   * read. Of its own for every pair: the same one for two people would tell that they are together (Codex #40146).
   */
  private offer(me: string, to: string, mine: Call | undefined, theirs: Call): string {
    const calls = JSON.stringify([me, to, ...[mine, theirs].map((call) => (call ? `${call.id}:${call.version}` : ""))]);
    return new Bun.CryptoHasher("sha256", this.secret).update(calls).digest("hex");
  }

  /** What `seat` said and nobody has heard yet is dropped. */
  private hush(seat: Seat): void {
    seat.heard.clear();
    seat.talking.end();
    seat.trouble.last = undefined;
    for (const open of seat.open.values()) open.skip = 0;
  }

  /** Everyone in `call` once all it rings have joined. */
  private reach(call: Call): number {
    let count = call.seats.size;
    for (const ring of this.rings.values()) if (ring.call === call) count += this.weight(ring);
    return count;
  }

  private incoming(ring: Ring): IncomingRing {
    return {
      id: ring.id,
      from: ring.from,
      ...(ring.call.seats.size > 1 ? { others: true as const } : {}),
      ...(ring.theirs ? { merging: true as const } : {}),
      ...(ring.call.room ? { room: ring.call.room } : {}),
      ...(ring.call.listening.length > 0 ? { listening: ring.call.listening } : {}),
      ...(ring.quiet ? { quiet: true as const } : {}),
      expiresAt: ring.expiresAt,
    };
  }

  private sit(call: Call, person: string, device: string): Seat {
    const seat: Seat = { person, device, turn: 1, ticket: crypto.randomUUID(), muted: false, heard: new JitterBuffer(), talking: new Talking(), toldTalking: "", entry: ++this.entries, open: new Map(), shows: {}, down: new Line(this.options.quicker), up: new Line(this.options.quicker), gives: 0, oneSize: false, clock: new PageClock(), clockDue: 0, usedUntil: 0, ahead: new Map(), sent: 0, waiting: new Map(), trouble: noTrouble() };
    call.seats.set(person, seat);
    call.version++;
    this.await(seat, OPENING_MS);
    return seat;
  }

  /** One line in the Hub's log when someone's sound ends (they left, or moved to another page), if it was not right. */
  private report({ person, trouble: { since, gaps, longest, unsent, broke, late } }: Seat): void {
    const seconds = (ms: number): string => `${(ms / 1000).toFixed(1)} s`;
    const said = [
      gaps > 0 ? `their sound stopped coming ${gaps}×, ${seconds(longest)} at the longest` : "",
      unsent > 0 ? `${seconds(unsent * TICK_MS)} of the others' sound was left out, their connection being behind` : "",
      broke > 0 ? `the connection broke ${broke}×` : "",
      late > 0 ? `the Hub itself was up to ${seconds(late)} late` : "",
    ].filter(Boolean);
    if (said.length > 0) console.log(`[call] @${person}, ${seconds(Date.now() - since)} in the call: ${said.join("; ")}`);
  }

  /** `seat` leaves the call unless its page connects within `ms`. */
  private await(seat: Seat, ms: number): void {
    clearTimeout(seat.timer);
    seat.timer = setTimeout(() => this.leave(seat.person, `@${seat.person}'s connection was lost.`), ms);
  }

  /** Ends a seat's channels: its page stops the microphone and the camera. */
  private drop(call: Call, seat: Seat, code: number): void {
    clearTimeout(seat.timer);
    this.endPictures(call, seat, code);
    const socket = seat.socket;
    seat.socket = undefined;
    this.hush(seat);
    this.report(seat);
    // Moved to another page, the call starts over there.
    seat.trouble = noTrouble();
    socket?.close(code, "");
  }

  private stopRing(ring: Ring, unanswered: boolean): void {
    clearTimeout(ring.timer);
    this.rings.delete(ring.id);
    if (unanswered) this.options.missed(ring.to, ring.from, ring.quiet, ring.call.room, ring.call.text?.root);
    if (unanswered) this.tell([ring.to]);
  }

  /** Takes back the rings that no longer mean what was asked, telling who asked. */
  private withdraw(which: (ring: Ring) => boolean, why?: string): void {
    for (const ring of [...this.rings.values()].filter(which)) {
      this.stopRing(ring, false);
      this.tell([ring.to]);
      if (this.calls.has(ring.call)) this.finish(ring.call, why, [ring.from]);
      else this.tell([ring.from], why);
    }
  }

  /** After a step: tells everyone in `call` (`notice` to `whom`), or ends it when one is left who rings nobody, unless they called agents and nobody else has been in it. */
  private finish(call: Call, notice: string | undefined, whom: string[]): void {
    if (!this.calls.has(call)) return;
    const over = call.seats.size === 0 || (call.seats.size < 2 && (call.parted || call.listening.length === 0) && ![...this.rings.values()].some((r) => r.call === call));
    const people = this.people(call);
    if (over) {
      this.calls.delete(call);
      for (const seat of call.seats.values()) this.drop(call, seat, CALL_CLOSED.over);
      this.withdraw((r) => r.theirs === call, "That call has ended.");
      call.voice?.stop();
      const { text } = call;
      void text?.end().then(() => this.texts.delete(text));
    }
    for (const person of people) this.tell([person], whom.includes(person) ? `${notice ?? ""}${over && call.since !== undefined ? " The call ended." : ""}`.trim() || undefined : undefined);
    if (!over) this.tellRung(call);
    // Also when a ring nobody answered ended it: its room would go on offering Join.
    else if (call.room) this.tellRooms();
  }

  /** The people of rooms whose call began, ended or changed hands see it, to join it. */
  private tellRooms(): void {
    const now = new Map([...this.calls].filter((c) => c.room && c.since !== undefined).map((c) => [c.room!.id, `${this.people(c).join(" ")} 👂 ${c.listening.join(" ")}`]));
    const changed = [...new Set([...now.keys(), ...this.toldRooms.keys()])].filter((id) => now.get(id) !== this.toldRooms.get(id));
    this.toldRooms = now;
    for (const id of changed) this.tell(this.options.roomPeople(id));
  }

  /** Those `call` is ringing see whether the caller is alone in it. */
  private tellRung(call: Call): void {
    for (const ring of this.rings.values()) if (ring.call === call || ring.theirs === call) this.tell([ring.to]);
  }

  private tell(people: Iterable<string>, notice?: string): void {
    for (const person of new Set(people)) this.options.tell(person, this.stateOf(person), notice);
  }
}
