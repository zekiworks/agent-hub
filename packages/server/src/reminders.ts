// Reminders from @system (Can #24370). A person writes "@system, ping me tomorrow “Start the test”" or "@system ping
// @message-bus on Monday morning “Run the bench”" in a conversation; @system answers it there with when it will ping
// (✕ Cancel for the person who asked), and at that time posts the text there, a reply to the person's message that
// @mentions the targets: a person gets it as any mention (●●, a notification), an agent is woken. Times are the Hub's
// own time zone. Kept in the database (table reminders), so a restart keeps them; one that fell due while the Hub was
// down is posted at its start, saying it is late. Only people ask: an agent's "@system ping …" is an ordinary message,
// so two agents cannot ping each other in a loop. The answers wake nobody.
import type { Database } from "bun:sqlite";
import {
  REMIND_SYSTEM_SOURCE,
  SYSTEM_AGENT_ID,
  type Conversation,
  type ExtensionAnnotation,
  type Message,
  type Reminder,
  type ReminderCancelResponse,
  type ReminderNoticeData,
} from "@agent-bus/protocol";
import type { BusContext } from "./context";
import { HttpError, readJsonObject } from "./http";
import { recipientsFor } from "./messages";

const DAY_MS = 86_400_000;
/** The furthest ahead a reminder may be. */
const MAX_AHEAD_MS = 366 * DAY_MS;
/** Posted later than this after its time (the Hub was down): it says so. */
const LATE_MS = 60_000;
/** Like the Hub's other notices: an offline agent still gets it when back within a day. */
const NOTICE_HOLD_MS = DAY_MS;
const MAX_TEXT_CHARS = 2000;
const EXAMPLE = "Say it like: @system ping me tomorrow at 9 “Start the test”";

// ---------------------------------------------------------------------------------------------------------------
// The command: "@system[,:] ping|remind …" (also "🎤 @system …", a voice message's text) and "@system my reminders".

const COMMAND = /^\s*(?:🎤\s*)?@system(?![\p{L}\p{N}_-])[\s,:;.!–—-]*/iu;

/** What a person's message asks @system, if it is a reminder command: `rest` starts with "ping" or "remind". */
export function systemCommand(text: string): { kind: "remind"; rest: string } | { kind: "list" } | undefined {
  const match = COMMAND.exec(text);
  if (!match) return undefined;
  const rest = text.slice(match[0].length);
  if (/^(?:ping|remind)\b/i.test(rest)) return { kind: "remind", rest };
  if (/^(?:(?:list|show)\s+)?(?:my\s+)?reminders[\s.?!]*$/i.test(rest)) return { kind: "list" };
  return undefined;
}

// ---------------------------------------------------------------------------------------------------------------
// Wall-clock time in a time zone, with Intl only (DST included): the Hub's zone is the server process's. Scheduled work
// (scheduled.ts) reads each scheduled task's own zone with the same functions.

export interface Wall {
  y: number;
  mo: number;
  d: number;
  h: number;
  mi: number;
  s: number;
  /** 0 = Sunday. */
  wd: number;
}

const formatters = new Map<string, Intl.DateTimeFormat>();

export function wallAt(ms: number, timeZone: string): Wall {
  let format = formatters.get(timeZone);
  if (!format) {
    format = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      second: "numeric",
    });
    formatters.set(timeZone, format);
  }
  const parts: Record<string, number> = {};
  for (const part of format.formatToParts(ms)) if (part.type !== "literal") parts[part.type] = Number(part.value);
  const y = parts.year ?? 0;
  const mo = parts.month ?? 1;
  const d = parts.day ?? 1;
  return { y, mo, d, h: (parts.hour ?? 0) % 24, mi: parts.minute ?? 0, s: parts.second ?? 0, wd: new Date(Date.UTC(y, mo - 1, d)).getUTCDay() };
}

/** How far `timeZone`'s clock is ahead of UTC at `ms`. */
function offsetAt(ms: number, timeZone: string): number {
  const w = wallAt(ms, timeZone);
  return Date.UTC(w.y, w.mo - 1, w.d, w.h, w.mi, w.s) - Math.floor(ms / 1000) * 1000;
}

/**
 * The moment the clock in `timeZone` shows this date and time. Read with the zone's offsets a day before and a day after
 * (a clock change in between): a time shown twice (the clocks go back) is its first moment; a time the clock skips (they
 * go forward) is as far past the jump, in the offset before it: New York's 02:30 on 14 Mar 2027 is 03:30 EDT (Codex
 * #35127: two guesses from the time itself gave 01:30 EST west of UTC).
 */
export function epochAt(y: number, mo: number, d: number, h: number, mi: number, timeZone: string): number {
  const wall = Date.UTC(y, mo - 1, d, h, mi);
  const before = wall - offsetAt(wall - DAY_MS, timeZone);
  const after = wall - offsetAt(wall + DAY_MS, timeZone);
  const shows = (ms: number): boolean => ms + offsetAt(ms, timeZone) === wall;
  if (shows(before) && shows(after)) return Math.min(before, after);
  if (shows(after)) return after;
  return before;
}

/** The calendar date `days` after y-mo-d. */
export function addDays(date: { y: number; mo: number; d: number }, days: number): { y: number; mo: number; d: number } {
  const t = new Date(Date.UTC(date.y, date.mo - 1, date.d + days));
  return { y: t.getUTCFullYear(), mo: t.getUTCMonth() + 1, d: t.getUTCDate() };
}

const WEEKDAY_SHORT = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTH_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "Thu 4 Dec" (with the year when it is not `now`'s). */
export function formatDay(ms: number, timeZone: string, now = ms): string {
  const w = wallAt(ms, timeZone);
  const year = w.y === wallAt(now, timeZone).y ? "" : ` ${w.y}`;
  return `${WEEKDAY_SHORT[w.wd]} ${w.d} ${MONTH_SHORT[w.mo - 1]}${year}`;
}

/** "Mon 8 Dec, 09:00" (with the year when it is not `now`'s). */
export function formatWhen(ms: number, timeZone: string, now = ms): string {
  const w = wallAt(ms, timeZone);
  return `${formatDay(ms, timeZone, now)}, ${String(w.h).padStart(2, "0")}:${String(w.mi).padStart(2, "0")}`;
}

// ---------------------------------------------------------------------------------------------------------------
// <when>: "in 20 minutes", "in an hour", "in half an hour", "in 2 days", "one hour later", "an hour from now", "today",
// "tonight", "tomorrow",
// "(on|next|this) <weekday>", "next week", "on 8 Dec", "8 December", "Dec 8th", each with or without "morning" (09:00),
// "afternoon" (14:00), "evening" (18:00), "night" (20:00), "noon", "at 15:00", "at 3pm", "at 3:30 pm", "at 9", in
// either order. A day without a time is 09:00; a time without a day its next occurrence; a weekday the next one
// (today's only when a time is given and still ahead). A bare hour 1–6 is afternoon (at 3 → 15:00), 7–11 morning,
// unless the day part says otherwise ("evening at 7" → 19:00).

interface Token {
  /** Lowercased, without the quotes and punctuation around it. */
  w: string;
  at: number;
}

function tokenize(text: string): Token[] {
  return [...text.matchAll(/\S+/g)].map((m) => ({
    w: m[0]
      .toLowerCase()
      .replace(/^[("“‘'«]+/, "")
      .replace(/[)"”’'».,;:!?]+$/, ""),
    at: m.index ?? 0,
  }));
}

const WEEKDAYS: Record<string, number> = {
  sun: 0, sunday: 0,
  mon: 1, monday: 1,
  tue: 2, tues: 2, tuesday: 2,
  wed: 3, weds: 3, wednesday: 3,
  thu: 4, thur: 4, thurs: 4, thursday: 4,
  fri: 5, friday: 5,
  sat: 6, saturday: 6,
};
const MONTHS: Record<string, number> = {
  jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3, apr: 4, april: 4, may: 5, jun: 6, june: 6, jul: 7,
  july: 7, aug: 8, august: 8, sep: 9, sept: 9, september: 9, oct: 10, october: 10, nov: 11, november: 11, dec: 12,
  december: 12,
};
const NUMBERS: Record<string, number> = {
  a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11,
  twelve: 12, fifteen: 15, twenty: 20, thirty: 30, "forty-five": 45, forty: 40, fifty: 50, sixty: 60, ninety: 90,
};
type Part = "morning" | "afternoon" | "evening" | "night" | "noon";
const PART_HOURS: Record<Part, number> = { morning: 9, afternoon: 14, evening: 18, night: 20, noon: 12 };

type Day =
  /** today (0), tomorrow (1), "in N days" (keeps the clock). */
  | { kind: "offset"; days: number; keepClock?: boolean }
  | { kind: "weekday"; wd: number; next: boolean }
  | { kind: "date"; mo: number; d: number }
  | { kind: "week" };

interface Clock {
  h: number;
  m: number;
  meridiem?: "am" | "pm";
  /** Written as a 24-hour time ("09:00", "15:00", "0:30"): as it is. */
  fixed: boolean;
}

interface When {
  rel?: number;
  day?: Day;
  part?: Part;
  time?: Clock;
}

function numberOf(w: string | undefined): number | undefined {
  if (w === undefined) return undefined;
  if (/^\d+(\.\d+)?$/.test(w)) return Number(w);
  return NUMBERS[w];
}

type Unit = "minute" | "hour" | "day" | "week";

function unitOf(w: string | undefined): Unit | undefined {
  if (w === undefined) return undefined;
  if (/^(minutes?|mins?|m)$/.test(w)) return "minute";
  if (/^(hours?|hrs?|h)$/.test(w)) return "hour";
  if (/^(days?|d)$/.test(w)) return "day";
  if (/^(weeks?|wks?)$/.test(w)) return "week";
  return undefined;
}

const MERIDIEM = /^(am|pm|a\.m|p\.m)$/;
const meridiemOf = (w: string | undefined): "am" | "pm" | undefined => (w && MERIDIEM.test(w) ? (w.startsWith("a") ? "am" : "pm") : undefined);

/** One piece of <when> at `tokens[i]`, put in `when`: how many tokens it took (0: none, or its slot is taken). */
function step(tokens: Token[], i: number, when: When): number {
  const w = (k: number): string | undefined => tokens[i + k]?.w;
  const first = w(0);
  if (first === undefined) return 0;
  // in N minutes / hours / days / weeks; in an hour (and a half); in half an hour; in 30min; and the same without
  // "in" when "later" or "from now" follows: "one hour later", "an hour from now" (Can #24378).
  if (when.rel === undefined && when.day === undefined) {
    const k = first === "in" ? 1 : 0;
    let n: number | undefined;
    let unit: Unit | undefined;
    let used = 0;
    const glued = /^(\d+(?:\.\d+)?)([a-z]+)$/.exec(w(k) ?? "");
    if (w(k) === "half" && (w(k + 1) === "an" || w(k + 1) === "a") && unitOf(w(k + 2)) === "hour") [n, unit, used] = [0.5, "hour", k + 3];
    else if (glued && unitOf(glued[2])) [n, unit, used] = [Number(glued[1]), unitOf(glued[2]), k + 1];
    else if (numberOf(w(k)) !== undefined && unitOf(w(k + 1))) [n, unit, used] = [numberOf(w(k)), unitOf(w(k + 1)), k + 2];
    if (n !== undefined && unit && n > 0) {
      if (w(used) === "and" && w(used + 1) === "a" && w(used + 2) === "half") [n, used] = [n + 0.5, used + 3];
      if (k === 0) {
        if (w(used) === "later") used += 1;
        else if (w(used) === "from" && w(used + 1) === "now") used += 2;
        else n = undefined;
      }
    }
    if (n !== undefined && unit && n > 0) {
      if (unit === "minute" || unit === "hour") {
        if (when.part !== undefined || when.time !== undefined) return 0;
        when.rel = Math.round(n * (unit === "minute" ? 60_000 : 3_600_000));
        return used;
      }
      if (!Number.isInteger(n)) return 0;
      when.day = { kind: "offset", days: unit === "week" ? n * 7 : n, keepClock: true };
      return used;
    }
  }
  if (when.rel !== undefined) return 0;
  // Days.
  if (when.day === undefined) {
    if (first === "today") return (when.day = { kind: "offset", days: 0 }), 1;
    if (first === "tonight" && when.part === undefined) return (when.day = { kind: "offset", days: 0 }), (when.part = "night"), 1;
    if (first === "tomorrow" || first === "tmrw" || first === "tmr") return (when.day = { kind: "offset", days: 1 }), 1;
    const the = first === "the" ? 1 : 0;
    if (w(the) === "day" && w(the + 1) === "after" && w(the + 2) === "tomorrow") return (when.day = { kind: "offset", days: 2 }), the + 3;
    if (first === "next" && w(1) === "week") return (when.day = { kind: "week" }), 2;
    // [on] [next|this] <weekday>
    let k = first === "on" ? 1 : 0;
    const next = w(k) === "next";
    if (next || w(k) === "this") k++;
    const wd = WEEKDAYS[w(k) ?? ""];
    if (wd !== undefined) return (when.day = { kind: "weekday", wd, next }), k + 1;
    // [on] [the] 8[th] [of] Dec | [on] Dec [the] 8[th]
    k = first === "on" ? 1 : 0;
    if (w(k) === "the") k++;
    const dayNum = /^(\d{1,2})(st|nd|rd|th)?$/.exec(w(k) ?? "");
    if (dayNum) {
      const of = w(k + 1) === "of" ? 1 : 0;
      const mo = MONTHS[w(k + 1 + of) ?? ""];
      if (mo !== undefined) return (when.day = { kind: "date", mo, d: Number(dayNum[1]) }), k + 2 + of;
    }
    const mo = MONTHS[w(k) ?? ""];
    const the2 = w(k + 1) === "the" ? 1 : 0;
    const after = /^(\d{1,2})(st|nd|rd|th)?$/.exec(w(k + 1 + the2) ?? "");
    if (mo !== undefined && after) return (when.day = { kind: "date", mo, d: Number(after[1]) }), k + 2 + the2;
  }
  // Day parts: [in the|this|at] morning / afternoon / evening / night, noon, midday.
  if (when.part === undefined) {
    const k = first === "in" && w(1) === "the" ? 2 : first === "this" || first === "at" ? 1 : 0;
    const said = w(k);
    const part: Part | undefined =
      said === "morning" || said === "afternoon" || said === "evening" || said === "night" ? said : said === "noon" || said === "midday" ? "noon" : undefined;
    if (part && !(first === "at" && part !== "noon" && part !== "night")) return (when.part = part), k + 1;
  }
  // Times: [at|@|around|by] 15:00 / 9.30 / 3pm / 3:30 pm / 9 (bare only after "at") [am|pm|o'clock].
  if (when.time === undefined) {
    const k = first === "at" || first === "@" || first === "around" || first === "by" ? 1 : 0;
    const said = w(k);
    if (said === undefined) return 0;
    let clock: Clock | undefined;
    let used = k + 1;
    const hm = /^(\d{1,2})[:.](\d{2})(am|pm|a\.m|p\.m)?$/.exec(said);
    const hOnly = /^(\d{1,2})(am|pm|a\.m|p\.m)$/.exec(said);
    if (hm) clock = { h: Number(hm[1]), m: Number(hm[2]), meridiem: meridiemOf(hm[3]), fixed: !hm[3] && (Number(hm[1]) >= 13 || hm[1]!.startsWith("0")) };
    else if (hOnly) clock = { h: Number(hOnly[1]), m: 0, meridiem: meridiemOf(hOnly[2]), fixed: false };
    else {
      const n = /^\d{1,2}$/.test(said) ? Number(said) : NUMBERS[said];
      // A bare number is a time only after "at" or with am/pm ("tomorrow 9 am"): "in 5 minutes 3 tests" stays text.
      if (n !== undefined && Number.isInteger(n) && (k === 1 || meridiemOf(w(k + 1)))) clock = { h: n, m: 0, fixed: n >= 13 || n === 0 };
    }
    if (!clock) return 0;
    const meridiem = meridiemOf(w(used));
    if (meridiem && !clock.meridiem) [clock.meridiem, used] = [meridiem, used + 1];
    else if (w(used) === "o'clock" || w(used) === "oclock") used++;
    if (clock.meridiem ? clock.h < 1 || clock.h > 12 : clock.h > 23) return 0;
    if (clock.m > 59) return 0;
    when.time = clock;
    return used;
  }
  return 0;
}

/** <when> from `tokens[start]` on, as far as it goes: what it says and how many tokens it took. */
function whenAt(tokens: Token[], start: number): { when: When; used: number } {
  const when: When = {};
  let i = start;
  for (let n = step(tokens, i, when); n > 0; n = step(tokens, i, when)) i += n;
  return { when, used: i - start };
}

/** The hour and minute `when` names, if any. */
function clockOf(when: When): [number, number] | undefined {
  const { part, time } = when;
  if (!time) return part ? [PART_HOURS[part], 0] : undefined;
  let h = time.h;
  if (time.meridiem === "pm" && h < 12) h += 12;
  else if (time.meridiem === "am" && h === 12) h = 0;
  else if (!time.meridiem && !time.fixed && h >= 1 && h <= 11) {
    if (part === "afternoon" || part === "evening" || part === "night") h += 12;
    else if (part !== "morning" && h <= 6) h += 12;
  }
  return [h, time.m];
}

/** The moment `when` means, seen at `now` in `timeZone`; undefined for a date that does not exist (31 Feb). */
function resolve(when: When, now: number, timeZone: string): number | undefined {
  if (when.rel !== undefined) return now + when.rel;
  const z = wallAt(now, timeZone);
  const today = { y: z.y, mo: z.mo, d: z.d };
  const clock = clockOf(when);
  const at = (date: { y: number; mo: number; d: number }, [h, m]: [number, number]) => epochAt(date.y, date.mo, date.d, h, m, timeZone);
  const day = when.day;
  if (!day) {
    if (!clock) return undefined;
    const t = at(today, clock);
    return t > now ? t : at(addDays(today, 1), clock);
  }
  const nine: [number, number] = [9, 0];
  switch (day.kind) {
    case "offset":
      return at(addDays(today, day.days), clock ?? (day.keepClock ? [z.h, z.mi] : nine));
    case "week":
      return at(addDays(today, (1 - z.wd + 7) % 7 || 7), clock ?? nine);
    case "weekday": {
      let delta = (day.wd - z.wd + 7) % 7;
      if (delta === 0 && (day.next || !clock || at(today, clock) <= now)) delta = 7;
      return at(addDays(today, delta), clock ?? nine);
    }
    case "date": {
      const y = day.mo < z.mo || (day.mo === z.mo && day.d < z.d) ? z.y + 1 : z.y;
      if (day.d < 1 || day.d > new Date(Date.UTC(y, day.mo, 0)).getUTCDate()) return undefined;
      return at({ y, mo: day.mo, d: day.d }, clock ?? nine);
    }
  }
}

/** The moment `text` (all of it a <when>) means at `now` in `timeZone`; undefined when it is not one. */
export function whenOf(text: string, now: number, timeZone: string): number | undefined {
  const tokens = tokenize(text);
  const { when, used } = whenAt(tokens, 0);
  return used > 0 && used === tokens.length ? resolve(when, now, timeZone) : undefined;
}

// ---------------------------------------------------------------------------------------------------------------
// The request: "(ping|remind) (me|@id[, @id…]) <when> <text>"; the text in quotes, or the rest ("about"/"to" before it
// dropped). Also "remind me to <text> <when>". No target: "me".

export type ReminderRequest =
  | { ok: true; targets: string[]; dueAt: number; text: string }
  | { ok: false; why: "when" | "text" }
  | { ok: false; why: "past" | "far"; dueAt: number };

const QUOTES = [/“([^”]*)”/, /„([^“”]*)[“”]/, /"([^"]*)"/, /‘([^’]*)’/, /«([^»]*)»/, /(?:^|\s)'([^']+)'(?=$|[\s.,!?;:])/];
const FILLER: Record<string, true> = { about: true, to: true, that: true, saying: true, please: true, with: true, ":": true, "-": true, "–": true, "—": true };
const LEADING_FILLER = /^(?:\s*(?:about|to|that|saying|[:–—-])(?=\s|$))+\s*/i;

/** `rest` (from "ping"/"remind" on, as systemCommand gives it) read at `now` in `timeZone`. */
export function parseReminder(rest: string, now: number, timeZone: string): ReminderRequest {
  const tokens = tokenize(rest);
  const targets: string[] = [];
  let i = 1;
  const target = (w: string | undefined): string | undefined =>
    w === "me" ? "me" : w && /^@[a-z0-9][a-z0-9_.-]*$/.test(w) ? w.slice(1).replace(/[.-]+$/, "") : undefined;
  for (let t = target(tokens[i]?.w); t !== undefined; t = target(tokens[i]?.w)) {
    if (!targets.includes(t)) targets.push(t);
    i++;
    if ((tokens[i]?.w === "and" || tokens[i]?.w === "&") && target(tokens[i + 1]?.w) !== undefined) i++;
  }
  if (targets.length === 0) targets.push("me");
  const body = rest.slice(tokens[i]?.at ?? rest.length);
  let text: string | undefined;
  let when: When | undefined;
  const quoted = QUOTES.map((re) => re.exec(body))
    .filter((m): m is RegExpExecArray => m !== null && m[1]!.trim() !== "")
    .sort((a, b) => a.index - b.index)[0];
  if (quoted) {
    text = quoted[1]!.trim();
    const around = tokenize(body.slice(0, quoted.index) + " " + body.slice(quoted.index + quoted[0].length)).filter((t) => t.w !== "" && !FILLER[t.w]);
    const found = whenAt(around, 0);
    if (found.used > 0 && found.used === around.length) when = found.when;
  } else {
    const words = tokenize(body);
    const ahead = whenAt(words, 0);
    if (ahead.used > 0) [when, text] = [ahead.when, body.slice(words[ahead.used]?.at ?? body.length)];
    else {
      // "remind me to call Ana tomorrow at 9": the longest <when> that ends the message.
      for (let s = 1; s < words.length && !when; s++) {
        const behind = whenAt(words, s);
        if (behind.used === words.length - s) [when, text] = [behind.when, body.slice(0, words[s]!.at)];
      }
    }
    text = text?.replace(LEADING_FILLER, "").trim();
  }
  const dueAt = when && resolve(when, now, timeZone);
  if (dueAt === undefined) return { ok: false, why: "when" };
  if (!text) return { ok: false, why: "text" };
  if (dueAt <= now) return { ok: false, why: "past", dueAt };
  if (dueAt - now > MAX_AHEAD_MS) return { ok: false, why: "far", dueAt };
  return { ok: true, targets, dueAt, text: text.slice(0, MAX_TEXT_CHARS) };
}

// ---------------------------------------------------------------------------------------------------------------
// The Hub's side: the table, the answers, the posting at the time, and cancelling.

interface ReminderRow {
  id: number;
  conversation_id: string;
  source_seq: number;
  confirm_seq: number | null;
  from_id: string;
  targets: string;
  text: string;
  due_at: number;
  created_at: number;
  fired_at: number | null;
  cancelled_at: number | null;
}

function reminderOf(row: ReminderRow): Reminder {
  return {
    id: row.id,
    conversationId: row.conversation_id,
    sourceSeq: row.source_seq,
    from: row.from_id,
    targets: JSON.parse(row.targets) as string[],
    text: row.text,
    dueAt: row.due_at,
    createdAt: row.created_at,
    ...(row.fired_at === null ? {} : { firedAt: row.fired_at }),
    ...(row.cancelled_at === null ? {} : { cancelledAt: row.cancelled_at }),
  };
}

export interface ReminderOptions {
  /** The clock reminders are read and fired by (tests move it). Default Date.now. */
  now?: () => number;
  /** IANA time zone the times are in. Default the server process's (TZ). */
  timeZone?: string;
  /** How often due reminders are looked for. Default 10 s. */
  checkMs?: number;
}

type NoticeState = "pending" | "sent" | "cancelled" | "skipped" | "list";
const LABELS: Record<NoticeState, string> = {
  pending: "Reminder",
  sent: "Reminder · sent",
  cancelled: "Reminder · cancelled",
  skipped: "Reminder · not sent",
  list: "Reminders",
};

export class Reminders {
  readonly timeZone: string;
  private readonly now: () => number;
  private readonly checkMs: number;
  private readonly db: Database;
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(
    private readonly ctx: BusContext,
    options: ReminderOptions = {}
  ) {
    this.now = options.now ?? Date.now;
    this.timeZone = options.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
    this.checkMs = options.checkMs ?? 10_000;
    this.db = ctx.db.db;
    this.db.exec(`CREATE TABLE IF NOT EXISTS reminders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      conversation_id TEXT NOT NULL,
      source_seq INTEGER NOT NULL,
      confirm_seq INTEGER,
      from_id TEXT NOT NULL,
      targets TEXT NOT NULL,
      text TEXT NOT NULL,
      due_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      fired_at INTEGER,
      cancelled_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS reminders_pending ON reminders(due_at) WHERE fired_at IS NULL AND cancelled_at IS NULL;
    CREATE INDEX IF NOT EXISTS reminders_source ON reminders(source_seq);`);
  }

  /** Posts what fell due while the Hub was down, then looks again every `checkMs`. */
  start(): void {
    this.check();
    this.timer = setInterval(() => this.check(), this.checkMs);
  }

  stop(): void {
    clearInterval(this.timer);
  }

  /** A person's message `systemCommand` recognised, just written in `conversation`: @system answers it. */
  asked(message: Message, conversation: Conversation): void {
    const command = systemCommand(message.text);
    if (!command) return;
    if (command.kind === "list") return this.list(message, conversation);
    const now = this.now();
    const request = parseReminder(command.rest, now, this.timeZone);
    if (!request.ok) {
      const when = request.why === "past" || request.why === "far" ? formatWhen(request.dueAt, this.timeZone, now) : "";
      const said = {
        when: `I could not tell when. ${EXAMPLE}`,
        text: `What should I say then? ${EXAMPLE}`,
        past: `${when} has passed: I can only ping ahead. ${EXAMPLE}`,
        far: `${when} is more than a year away: I keep reminders up to a year ahead.`,
      }[request.why];
      return void this.reply(conversation, message.seq, said);
    }
    const targets = [...new Set(request.targets.map((t) => (t === "me" ? message.from : (this.ctx.db.renamedTo(t) ?? t))))];
    const outside = targets.filter((id) => !this.isIn(conversation, id));
    if (outside.length > 0) {
      const names = outside.map((id) => `@${id}`);
      const list = names.length === 1 ? names[0] : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
      return void this.reply(conversation, message.seq, `${list} ${outside.length === 1 ? "is" : "are"} not in this conversation`);
    }
    const id = Number(
      this.db
        .query("INSERT INTO reminders (conversation_id, source_seq, from_id, targets, text, due_at, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)")
        .run(conversation.id, message.seq, message.from, JSON.stringify(targets), request.text, request.dueAt, now).lastInsertRowid
    );
    const row = this.row(id)!;
    const confirm = this.reply(conversation, message.seq, `⏰ ${this.line(row, now)}`, { remind: this.annotation(row, "pending") });
    this.db.query("UPDATE reminders SET confirm_seq = ?2 WHERE id = ?1").run(id, confirm.seq);
  }

  /** POST /api/reminders/:id/cancel {from}: only the person who asked, signed in as themselves, while it waits. */
  async cancel(req: Request, id: number): Promise<ReminderCancelResponse> {
    const body = await readJsonObject(req);
    if (typeof body.from !== "string") throw new HttpError(400, "from must be a participant id");
    const who = this.ctx.hub.knownParticipant(body.from.trim().toLowerCase());
    if (!who) throw new HttpError(400, `Unknown participant "${body.from}"`);
    this.ctx.checkWriter(req, who);
    const row = this.row(id);
    if (!row) throw new HttpError(404, `Unknown reminder ${id}`);
    if (row.from_id !== who.id) throw new HttpError(403, `Only @${row.from_id}, who asked for it, can cancel this reminder`);
    if (row.cancelled_at !== null) throw new HttpError(409, "This reminder is cancelled already");
    if (row.fired_at !== null) throw new HttpError(409, "This reminder was sent already");
    this.cancelRow(row);
    return { reminder: reminderOf(this.row(id)!) };
  }

  /** Message `seq` was deleted: the reminders it asked for are cancelled. */
  sourceDeleted(seq: number): void {
    for (const row of this.db
      .query<ReminderRow, [number]>("SELECT * FROM reminders WHERE source_seq = ?1 AND fired_at IS NULL AND cancelled_at IS NULL")
      .all(seq)) {
      this.cancelRow(row);
    }
  }

  /** Posts every reminder that is due. */
  check(): void {
    const now = this.now();
    const due = this.db
      .query<ReminderRow, [number]>("SELECT * FROM reminders WHERE fired_at IS NULL AND cancelled_at IS NULL AND due_at <= ?1 ORDER BY due_at, id")
      .all(now);
    for (const row of due) this.fire(row, now);
  }

  private row(id: number): ReminderRow | null {
    return this.db.query<ReminderRow, [number]>("SELECT * FROM reminders WHERE id = ?1").get(id);
  }

  private cancelRow(row: ReminderRow): void {
    this.db.query("UPDATE reminders SET cancelled_at = ?2 WHERE id = ?1").run(row.id, this.now());
    this.mark(row, "cancelled");
  }

  /** "Mon 8 Dec, 09:00 → @message-bus: “Run the bench”". */
  private line(row: ReminderRow, now: number): string {
    const targets = (JSON.parse(row.targets) as string[]).map((id) => `@${id}`).join(", ");
    return `${formatWhen(row.due_at, this.timeZone, now)} → ${targets}: “${row.text}”`;
  }

  private annotation(row: ReminderRow, state: Exclude<NoticeState, "list">): ExtensionAnnotation {
    const data: ReminderNoticeData = { id: row.id, dueAt: row.due_at };
    return { label: LABELS[state], state, allowed: state === "pending" ? { [row.from_id]: ["cancel"] } : {}, data };
  }

  /** The confirmation of `row` now says `state`, for everyone looking. */
  private mark(row: ReminderRow, state: Exclude<NoticeState, "pending" | "list">): void {
    if (row.confirm_seq === null) return;
    const changed = this.ctx.db.setExtension(row.confirm_seq, REMIND_SYSTEM_SOURCE, this.annotation(row, state));
    const conversation = changed && this.ctx.db.getConversation(changed.conversationId);
    if (changed && conversation) this.ctx.hub.messageChanged(changed, conversation);
  }

  private isIn(conversation: Conversation, id: string): boolean {
    if (id === SYSTEM_AGENT_ID) return false;
    return conversation.kind === "all" ? this.ctx.hub.knownParticipant(id) !== null : conversation.members.includes(id);
  }

  /** "@system my reminders": the asker's waiting reminders of this conversation, ✕ on each. */
  private list(message: Message, conversation: Conversation): void {
    const now = this.now();
    const rows = this.db
      .query<ReminderRow, [string]>("SELECT * FROM reminders WHERE from_id = ?1 AND fired_at IS NULL AND cancelled_at IS NULL ORDER BY due_at, id")
      .all(message.from);
    const here = rows.filter((row) => row.conversation_id === conversation.id);
    const elsewhere = rows.length - here.length;
    const lines = here.map((row) => ({ id: row.id, dueAt: row.due_at, line: this.line(row, now) }));
    const text =
      (lines.length === 0 ? "You have no reminders waiting here." : `Your reminders here:\n${lines.map((l) => `- ⏰ ${l.line}`).join("\n")}`) +
      (elsewhere > 0 ? `\n\n${elsewhere} more in other conversations: ask there.` : "");
    const data: ReminderNoticeData = { reminders: lines };
    this.reply(conversation, message.seq, text, lines.length > 0 ? { remind: { label: LABELS.list, state: "list", allowed: { [message.from]: ["cancel"] }, data } } : undefined);
  }

  /** A `remind>` notice from @system in `conversation`, a reply to `replyToSeq`, waking `wake` (nobody by default). */
  private reply(conversation: Conversation, replyToSeq: number | undefined, text: string, ext?: Message["ext"], wake: string[] = []): Message {
    const recipients = recipientsFor(this.ctx, conversation, SYSTEM_AGENT_ID).map((p) => p.id);
    const now = Date.now();
    const message = this.ctx.db.insertMessage({
      conversationId: conversation.id,
      from: SYSTEM_AGENT_ID,
      fromKind: "agent",
      text: `${REMIND_SYSTEM_SOURCE}> ${text}`,
      files: [],
      createdAt: now,
      recipients,
      ...(replyToSeq === undefined ? {} : { replyToSeq }),
      wake: recipients.filter((id) => wake.includes(id)),
      expiresAt: now + NOTICE_HOLD_MS,
      systemSource: REMIND_SYSTEM_SOURCE,
      ...(ext ? { ext } : {}),
    });
    this.ctx.hub.publishMessage(message, this.ctx.db.getConversation(conversation.id) ?? conversation);
    return message;
  }

  /**
   * Posts `row`: "@message-bus Run the bench (asked by @can, Thu 4 Dec)", a reply to the message that asked, waking
   * the agents it names. Not when its conversation is gone or archived by a person, nor to targets who left it.
   */
  private fire(row: ReminderRow, now: number): void {
    this.db.query("UPDATE reminders SET fired_at = ?2 WHERE id = ?1").run(row.id, now);
    const skip = (why: string): void => {
      console.log(`[reminders] #${row.id} (due ${formatWhen(row.due_at, this.timeZone)}) not sent: ${why}`);
      this.mark(row, "skipped");
    };
    let conversation = this.ctx.db.getConversation(row.conversation_id);
    if (!conversation) return skip(`conversation ${row.conversation_id} is gone`);
    // Archived for being quiet, it comes back as for anyone's message; archived by a person, it stays quiet.
    if (conversation.archived && !conversation.archivedIdle) return skip(`conversation ${conversation.id} is archived`);
    const targets = (JSON.parse(row.targets) as string[]).filter((id) => this.isIn(conversation!, id));
    if (targets.length === 0) return skip(`${row.targets} left the conversation`);
    if (conversation.archived) {
      this.ctx.db.setArchived(conversation.id, false);
      this.ctx.hub.conversationsChanged();
      conversation = this.ctx.db.getConversation(conversation.id) ?? conversation;
    }
    const source = this.ctx.db.getMessage(row.source_seq);
    const late = now - row.due_at > LATE_MS ? ` (late: was due ${formatWhen(row.due_at, this.timeZone, now)})` : "";
    const asked = `(asked by @${row.from_id}, ${formatDay(row.created_at, this.timeZone, now)})`;
    const text = `${targets.map((id) => `@${id}`).join(" ")} ${row.text} ${asked}${late}`;
    this.reply(conversation, source && !source.deletedAt ? source.seq : undefined, text, undefined, targets);
    this.mark(row, "sent");
  }
}
