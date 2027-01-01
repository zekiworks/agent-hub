// Pure text helpers of the conversations page: names, paths, times.
import type { Participant } from "@agent-bus/protocol";

/**
 * Whether `err` is fetch() failing outright, with no answer from the Hub: "Failed to fetch" / "Load failed" /
 * "NetworkError…" (offline, the Hub restarting, or a dead connection the phone just woke to; Ümit #38190).
 */
export function noConnection(err: unknown): boolean {
  return err instanceof TypeError && /fetch|load failed|network/i.test(err.message);
}

/** Said when the Hub could not be reached: true also when it is up and the connection dropped (Ümit #38190). */
export const UNREACHED = "Could not reach Agent Hub (the connection dropped, or the Hub is restarting).";

export function errorText(err: unknown): string {
  // Said for what it means for the person, not in the browser's own words (launch check, 16 Nov).
  if (noConnection(err)) return `${UNREACHED} Nothing was lost: try again in a moment.`;
  return err instanceof Error ? err.message : String(err);
}

export function sortedUnique(ids: readonly string[]): string[] {
  return Array.from(new Set(ids)).sort();
}

/** Names as the website shows them: plain ids, no "@" (that is only for addressing in message text). */
export function nameList(ids: readonly string[]): string {
  return ids.join(", ");
}

export function shortPath(path: string): string {
  return path.replace(/^\/(?:home|Users)\/[^/]+(?=\/|$)/, "~");
}

/** How each coding tool is named for people; unknown ones show as sent. */
const TOOL_NAMES: Record<string, string> = {
  omp: "OMP",
  pi: "Pi",
  claude: "Claude Code",
  codex: "Codex",
  copilot: "Copilot",
  opencode: "OpenCode",
  antigravity: "Antigravity",
  hermes: "Hermes",
  qwen: "Qwen Code",
  grok: "Grok Build",
  kimi: "Kimi Code",
};

/** A coding tool's name for people ("codex" → "Codex"); unknown ones as sent. */
export function toolName(harness: string): string {
  return TOOL_NAMES[harness] ?? harness;
}

/**
 * Second sidebar line for an agent: its folder and the coding tool it runs in, plus the host when it disambiguates.
 * The tool is named because the host alone read like one (launch review, 26 Nov: "~/code/webapp · studio").
 */
export function agentDetail(agent: Participant, showHost: boolean): string {
  const parts: string[] = [];
  if (agent.path) parts.push(shortPath(agent.path));
  if (agent.harness && agent.harness !== "system") parts.push(toolName(agent.harness));
  if (agent.host && (showHost || !agent.path)) parts.push(agent.host);
  return parts.join(" · ");
}

export const timeFormat = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" });
const numericDate = new Intl.DateTimeFormat(undefined, { year: "numeric", month: "numeric", day: "numeric" });
const clockFormat = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });

/**
 * A message's or a file's stamp: date and time together, written as WhatsApp does (Ümit #27585): "12/8/2026 at 4:00pm"
 * in a US browser, the date's order and the 12- or 24-hour clock following the browser's language ("8.12.2026 at
 * 16:00" in a German one). A time alone left the day to the divider far above (Ümit #27437).
 */
export function dateTime(ts: number): string {
  return `${numericDate.format(ts)} at ${clock(ts)}`;
}

function clock(ts: number): string {
  return clockFormat.format(ts).replace(/\s*([ap])\.?\s*m\.?$/i, (_, half: string) => `${half.toLowerCase()}m`);
}

/** When something was last brought up to date: "13:40" (or "1:40pm") today, else with its date. */
export function updateTime(ts: number): string {
  return dayKey(ts) === dayKey(Date.now()) ? clock(ts) : dateTime(ts);
}
export const dayFormat = new Intl.DateTimeFormat(undefined, {
  weekday: "short",
  day: "numeric",
  month: "short",
  year: "numeric",
});
export const fullFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "medium" });

export function dayKey(ts: number): string {
  const d = new Date(ts);
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
}

const shortDayFormat = new Intl.DateTimeFormat(undefined, { weekday: "short", day: "numeric", month: "short" });

/** A day as a heading: "Today", "Yesterday", "Thu 3 Dec" (with the year when it is not this year's). */
export function dayLabel(ts: number): string {
  const now = new Date();
  if (dayKey(ts) === dayKey(now.getTime())) return "Today";
  if (dayKey(ts) === dayKey(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1).getTime())) return "Yesterday";
  return new Date(ts).getFullYear() === now.getFullYear() ? shortDayFormat.format(ts) : dayFormat.format(ts);
}

export function relativeTime(ts: number): string {
  const diff = Date.now() - ts;
  if (diff < 60_000) return "just now";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} min ago`;
  if (dayKey(ts) === dayKey(Date.now())) return timeFormat.format(ts);
  return dayFormat.format(ts);
}

/** "40 s", "14 min", "2 h 5 min". */
export function elapsed(ts: number): string {
  const s = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min`;
  return `${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} min` : ""}`;
}
