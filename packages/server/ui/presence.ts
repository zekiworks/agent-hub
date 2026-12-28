// A small dot before each person's name, as agents have: here, away or gone (Ümit #47189), each with its own shape too. What
// the Hub last said is drawn into every dot and line that stands on the page, wherever it was made.
import type { PersonPresence } from "@agent-bus/protocol";
import { dayFormat, dayKey, timeFormat } from "./format";
import { h } from "./html";
import { state } from "./state";

const DOT = { online: "dot-on", away: "dot-away", offline: "dot-off" } as const;

/** "Online", "Away for 20 minutes", "Last seen at 14:20"; "" for whoever does not show it. */
export function presenceWords(person: string, now = Date.now()): string {
  const it: PersonPresence | undefined = state.presence[person];
  if (!it) return "";
  if (it.state === "online") return "Online";
  if (it.since === undefined) return "Offline";
  if (it.state === "away") {
    const minutes = Math.max(1, Math.floor((now - it.since) / 60_000));
    return `Away for ${minutes} minute${minutes === 1 ? "" : "s"}`;
  }
  const at = timeFormat.format(it.since);
  if (dayKey(it.since) === dayKey(now)) return `Last seen at ${at}`;
  const yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1);
  if (dayKey(it.since) === dayKey(yesterday.getTime())) return `Last seen yesterday at ${at}`;
  return `Last seen on ${dayFormat.format(it.since)}`;
}

/** The dot before `person`'s name; it follows by itself. Where they do not show it, its place is empty. */
export function presenceDot(person: string): HTMLSpanElement {
  const dot = h("span");
  dot.dataset.presence = person;
  draw(dot);
  return dot;
}

/** The same in words, following too. */
export function presenceLine(person: string): HTMLSpanElement {
  const line = h("span");
  line.dataset.presenceWords = person;
  drawWords(line);
  return line;
}

function draw(dot: HTMLElement): void {
  const it = state.presence[dot.dataset.presence!];
  dot.className = `dot person-dot ${it ? DOT[it.state] : "dot-hidden"}`;
  const words = presenceWords(dot.dataset.presence!);
  dot.title = words;
  if (words) {
    dot.setAttribute("role", "img");
    dot.setAttribute("aria-label", words);
  } else {
    dot.removeAttribute("role");
    dot.removeAttribute("aria-label");
  }
}

function drawWords(line: HTMLElement): void {
  const words = presenceWords(line.dataset.presenceWords!);
  if (line.textContent !== words) line.textContent = words;
}

function drawAll(): void {
  for (const dot of document.querySelectorAll<HTMLElement>("[data-presence]")) draw(dot);
  for (const line of document.querySelectorAll<HTMLElement>("[data-presence-words]")) drawWords(line);
}

/** `shown`: my own switch, which stands in the open Settings of my other devices too (Codex #47259). */
export function presenceChanged(people: Record<string, PersonPresence>, shown = state.presenceShown): void {
  state.presence = people;
  state.presenceShown = shown;
  const box = document.querySelector<HTMLInputElement>("#show-presence");
  if (box) box.checked = shown;
  drawAll();
}

// "Away for 20 minutes" goes on counting.
setInterval(drawAll, 30_000);
