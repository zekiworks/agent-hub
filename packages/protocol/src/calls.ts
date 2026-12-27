// Voice calls between the Hub's people (Can #40083). Each person in a call has one audio channel to the Hub, on one of
// their pages: their microphone goes up, everyone else's sound mixed together comes down.

/** People in one call at most, those being rung included. */
export const MAX_CALL_PEOPLE = 8;
/** Agents listening to a room's call at most: each gets a turn at every pause (Ümit #40622). */
export const MAX_CALL_AGENTS = 3;
/** How long a call rings. */
export const RING_MS = 30_000;

/** The room a call belongs to (Can #40096): its people are rung, and what they say is written into it. */
export interface CallRoom {
  /** Its conversation id. */
  id: string;
  name: string;
  /** Words are written down: the Hub has a speech-to-text service. */
  written: boolean;
}

/** What a person in a call can show, each by itself. */
export type PictureSource = "camera" | "screen";

/** The call a person is in, as their own pages see it. */
export interface MyCall {
  id: string;
  /** The page of theirs that carries the sound (its own `device`), and how often it has changed: names this seat. */
  device: string;
  turn: number;
  /**
   * Everyone in it, the person too. `entry`: this coming in of theirs, which the page says it has shown ("shown").
   * `camera`: theirs is on; this turning on of it, which its pictures carry. `screen`: the same of the screen they share,
   * beside it (Ümit #43556).
   */
  people: ({ id: string; entry: number; muted?: true } & Partial<Record<PictureSource, number>>)[];
  /** People it is ringing. */
  ringing: string[];
  /** When a second person came in; undefined while it only rings. */
  since?: number;
  /** A room's call; without, one between people, of which nothing is written down. */
  room?: CallRoom;
  /** The first message of the thread it is written into. */
  thread?: number;
  /** Agents of the room listening to it; their answers read aloud in it, and whose is being read. */
  listening?: string[];
  aloud?: true;
  speaking?: string;
  /** Agents that were asked something and have not answered yet. */
  thinking?: string[];
}

/** Someone is calling this person. Only the caller is named: who else is in a call is for those in it (Can #40093). */
export interface IncomingRing {
  id: string;
  from: string;
  /** The caller is not alone in their call. */
  others?: true;
  /** This person is in a call too: joining puts the two together. */
  merging?: true;
  /** A call of this room, which they are in, and the agents listening to it. */
  room?: CallRoom;
  listening?: string[];
  /** The person set this caller to Quiet (Settings → Who may notify me): shown without a sound. */
  quiet?: true;
  expiresAt: number;
}

export interface CallState {
  call?: MyCall;
  rings: IncomingRing[];
  /** Calls running in rooms this person is in, which they may join. `since`: as in MyCall (Ümit #43517). */
  rooms?: { id: string; call: string; since: number; people: string[]; listening?: string[] }[];
}

/**
 * POST /api/calls/ring {to, device, merge?}: 409 with `merge` when `to` is in a call of their own; sent back with it, they
 * are asked to put the two together, as long as neither has changed. /api/calls/answer {ring, device, accept, others?, listening?}, and
 * /api/calls/take {call, device}. /api/calls/room {room, device, call?, ring?, listen?} joins a room's running `call`, or
 * calls the people `ring` names (without it, everyone in the room) with the agents `listen` names listening.
 * /api/calls/listen {call, agents, aloud?} changes who listens, by anyone in the call. `aloud` (in both): their answers are
 * read aloud in it, as unless false, when the Hub has a text-to-speech server. Whoever comes in names the `listening`
 * agents they were shown: 409 when there are more.
 */
export interface CallSeatResponse {
  /** For the page that now carries the sound: signs its /ws/call and /ws/call-video in. */
  ticket?: string;
}

/**
 * The first frame on WS /ws/call; then binary frames of 16 kHz mono 16-bit little-endian samples go both ways. "shown":
 * the page has shown these people's names and played its sound for them; only from then on do they hear this person.
 */
export type CallClientFrame = { type: "auth"; session: string; ticket: string } | { type: "muted"; muted: boolean } | { type: "shown"; entries: number[] } | { type: "leave" };

/** The one text frame the Hub sends on /ws/call: who is talking now, by `entry`, of those this page hears, and its own person. */
export type CallServerFrame = { type: "talking"; entries: number[] };

/**
 * WS /ws/call-video, the pictures of cameras and shared screens, apart from the sound so that none is in its way: open
 * while the page is in front and one of them is on, or it shares its own screen, signed in as /ws/call is. "showing" turns
 * the person's camera or screen on or off. Pictures (call-video.ts) go as binary frames, one of the source each "next" of
 * the Hub names, which it sends while someone is there to see it; the page says "got" once it has drawn one of the others'.
 * A screen's picture goes in pieces, two on their way at most: up, the next for each "more"; down, for each "got".
 *
 * A camera's pictures are of the `side` a "next" names (STEPS of call-video.ts; without it the smallest). A page may say with
 * "wants" how large it needs those of a camera, by its number, and with "gives" the largest it can make, and whether only `one` size at a time; until then, as a
 * page from before does, it gets and gives the smallest. By the page's own clock, for what the line carries (call-line.ts):
 * `at` of "got", when the `n`th binary frame of this channel came; "sending", right before a picture of its camera; and "clock",
 * said back at once with its `n`.
 */
export type CallVideoClientFrame =
  | { type: "auth"; session: string; ticket: string; pictures: number }
  | { type: "showing"; of: PictureSource; on: boolean }
  | { type: "got"; n: number; at: number }
  | { type: "wants"; sides: Record<number, number> }
  | { type: "gives"; side: number; one?: true }
  | { type: "sending"; at: number }
  | { type: "clock"; n: number; at: number };
export type CallVideoServerFrame = { type: "next"; of: PictureSource; side?: number } | { type: "more" } | { type: "clock"; n: number };

/** Why the Hub closed a /ws/call: the page does not connect again with that ticket. */
export const CALL_CLOSED = { refused: 4401, over: 4000, moved: 4001 } as const;
