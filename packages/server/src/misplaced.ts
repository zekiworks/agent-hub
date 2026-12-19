// Messages that may be in the wrong room or thread (Ümit #35075: her "v3 room" message landed in the decision models
// room's "v3" thread, and agents kept answering there). A person's first line that names where the message is meant to
// go ("v3 room", "For the Windows thread") is compared with where that person sent the same line before: the place is
// learned from their own messages, never guessed from titles (Codex #35060: "v3" is a thread's title in one room and
// what she calls another), and nothing is moved. Only a clear habit flags: two earlier uses at least, nearly all in one
// other place.
import { conversationLabel, placeHeader, type Message, type MisplacedCheck, type MisplacedMessage } from "@agent-bus/protocol";
import type { BusDatabase } from "./db";

/** How far back a person's own messages teach where a line goes. */
const LEARN_MS = 90 * 24 * 3600_000;
/** Earlier uses of a line before it counts as a habit. */
const MIN_USES = 2;
/** The share of them in one place that makes the place clear. */
const CLEAR_SHARE = 0.8;

/** A conversation, and the thread in it (its first message) when the message is in one. */
export interface Place {
  conversationId: string;
  threadRoot?: number;
}

/** "Room › Thread" as people read them: the room's title (else its address) and the thread's title (else its #number). */
function placePath(db: BusDatabase, place: Place): string {
  const conversation = db.getConversation(place.conversationId);
  const room = !conversation ? place.conversationId : conversation.kind === "project" && conversation.title ? conversation.title : conversationLabel(conversation);
  if (place.threadRoot === undefined) return room;
  return `${room} › ${db.threadTitleOf(place.threadRoot)?.title ?? `thread #${place.threadRoot}`}`;
}

/** Where stored message `seq` is: its conversation, and its thread unless it is the first message of its own. */
function placeOf(db: BusDatabase, seq: number, conversationId: string): Place {
  const root = db.threadRootOf(seq);
  return root === null || root === seq ? { conversationId } : { conversationId, threadRoot: root };
}

/** Where a message replying to `replyToSeq` (or none) in `conversationId` will be: that message's thread, if any. */
export function placeFor(db: BusDatabase, conversationId: string, replyToSeq: number | undefined): Place {
  if (replyToSeq === undefined) return { conversationId };
  const root = db.subThreadOf(replyToSeq) ?? db.chainRootOf(replyToSeq);
  return root === null ? { conversationId } : { conversationId, threadRoot: root };
}

/** The place nearly all of `uses` went to (CLEAR_SHARE): one thread, else one conversation; undefined when none is clear. */
function usualPlace(uses: readonly Place[]): Place | undefined {
  if (uses.length < MIN_USES) return undefined;
  const clear = (key: (p: Place) => string): Place | undefined => {
    const counts = new Map<string, { place: Place; n: number }>();
    for (const use of uses) {
      const entry = counts.get(key(use)) ?? { place: use, n: 0 };
      entry.n++;
      counts.set(key(use), entry);
    }
    const top = [...counts.values()].sort((a, b) => b.n - a.n)[0];
    return top && top.n / uses.length >= CLEAR_SHARE ? top.place : undefined;
  };
  const thread = clear((p) => `${p.conversationId} ${p.threadRoot ?? ""}`);
  if (thread) return thread;
  const room = clear((p) => p.conversationId);
  return room && { conversationId: room.conversationId };
}

/**
 * Whether person `from`'s message `text`, written now at `here`, may be in the wrong place: its first line names a place
 * (placeHeader), and `from`'s earlier uses of that line clearly went to another room, or to another thread of this room
 * (that place, as it is now). A message written outside any thread of the usual room is not flagged: it is in that room.
 */
function misplacedAt(db: BusDatabase, from: string, text: string, here: Place, now: number): { header: string; usual: Place } | undefined {
  const header = placeHeader(text);
  if (!header) return undefined;
  const uses = db
    .placeHeaderCandidates(from, now - LEARN_MS)
    .filter((m) => placeHeader(m.text)?.key === header.key)
    .map((m) => placeOf(db, m.seq, m.conversationId));
  const usual = usualPlace(uses);
  if (!usual) return undefined;
  const elsewhere =
    usual.conversationId !== here.conversationId || (usual.threadRoot !== undefined && here.threadRoot !== undefined && usual.threadRoot !== here.threadRoot);
  return elsewhere ? { header: header.line, usual } : undefined;
}

/**
 * What the writer is told before sending (MisplacedCheck): whether it may be in the wrong place, and where they usually
 * send the line, only while they may read that room and its thread's room now (`readable`; Codex #35184: learned from
 * old messages, the room may since have shut them out, been renamed, or taken in their messages from a room they
 * never read). Otherwise only that it may be (Codex #35131: never a room they cannot read).
 */
export function misplacedCheck(
  db: BusDatabase,
  from: string,
  text: string,
  here: Place,
  readable: (conversationId: string) => boolean,
  now = Date.now()
): MisplacedCheck | undefined {
  const found = misplacedAt(db, from, text, here, now);
  if (!found) return undefined;
  const { header, usual } = found;
  const threadRoom = usual.threadRoot === undefined ? usual.conversationId : db.getMessage(usual.threadRoot)?.conversationId;
  const shown = readable(usual.conversationId) && threadRoom !== undefined && readable(threadRoom);
  return shown ? { header, usual: { ...usual, path: placePath(db, usual) } } : { header };
}

/**
 * The flag stored on person `from`'s message (Message.misplaced): that it may be in the wrong place, never where the
 * usual place is, since everyone who reads the message sees it (Codex #35131).
 */
export function misplacedFlag(db: BusDatabase, from: string, text: string, here: Place, now = Date.now()): MisplacedMessage | undefined {
  const found = misplacedAt(db, from, text, here, now);
  return found && { header: found.header, from };
}

/**
 * The flag an agent's reply to `replied` carries (Ümit #35075: a chain of agents' answers in the wrong place should not
 * go on unawares): the flagged person message's, while no person has written on that reply's chain since: between the
 * person's message and `replied`, or under `replied` (Codex #35131: not elsewhere in the thread).
 */
export function inheritedMisplaced(db: BusDatabase, replied: Message): MisplacedMessage | undefined {
  const flag = replied.misplaced;
  if (!flag) return undefined;
  const origin = flag.seq ?? replied.seq;
  return db.personWroteOnChain(origin, replied.seq) ? undefined : { ...flag, seq: origin };
}
