// Crash and problem reports reach the Hub (Ümit #17132, #17141), which logs them and passes them to the agent named by
// `serve --bug-reports-to`. Script errors are caught by the small script at the top of index.html, so a page that dies
// while starting still reports. This module adds what that script cannot see:
// - a page that ended without closing: iOS kills a Home Screen app's page when it runs out of memory or hangs, and no
//   script runs then. The page keeps a heartbeat while open and marks a normal close (hidden or closed); the next start
//   finds an unmarked heartbeat and reports it, with the view that was open. Only within an hour: a person who
//   force-quits a frozen app reopens it minutes later (the first version's 60 s limit missed Ümit's 19 min, #17310),
//   while a gap of hours is iOS suspending the app without telling the page and discarding it later, not a crash
//   (Can's iPhone: 619, 816 and 669 min, the last after a single heartbeat; #20374). A page with a single heartbeat was
//   left within 5 s: it counts only when opened again within two minutes, as after a crash at the start (Can's iPhone
//   again, opened and put away: 24 and 55 min; #29832, #38686);
// - a freeze the page recovers from: the heartbeat falls far behind while the page stays visible;
// - Tools → Report a problem, for anything a person notices.
import type { AboutResponse } from "@agent-bus/protocol";
import { api, postJson } from "./api";
import { h } from "./html";

const ALIVE_KEY = "agent-bus.page-alive";
/** Set in this tab just before the page reloads itself; read once by the next start. */
const RELOADED_KEY = "agent-bus.reloadedOnPurpose";
/** The `since` of the last ended page reported, so it is reported once. */
const REPORTED_KEY = "agent-bus.page-ended-reported";

type Kind = "crash" | "ended" | "freeze" | "start" | "report";
let started = false;

function report(kind: Kind, text: string, stack?: string): Promise<{ sent: boolean }> {
  return postJson<{ sent: boolean }>("/api/bug-reports", {
    kind,
    text,
    stack,
    where: location.hash,
    device: navigator.userAgent,
    standalone: matchMedia("(display-mode: standalone)").matches || (navigator as { standalone?: boolean }).standalone === true,
  });
}

/** The start needed more than one try to reach the Hub: sent once it got through, with the last failure. */
export function reportStartRetries(attempts: number, lastError: string, seconds: number): void {
  void report("start", `The app needed ${attempts} tries (${seconds} s) to reach the Hub when it opened. Last failure: ${lastError}.`).catch(() => undefined);
}

/** Called once the app has drawn something (its first view, or "Connecting…"): the watchdog in index.html stops waiting. */
export function startCrashLog(): void {
  if (started) return;
  started = true;
  (window as { agentHubStarted?: boolean }).agentHubStarted = true;
  // This tab was reloaded by the page itself (a newer website): the page before it closed normally. sessionStorage
  // outlives the reload; the localStorage mark below may not, on an iPhone (Ümit #21552, #21558).
  const reloaded = sessionStorage.getItem(RELOADED_KEY) === "1";
  sessionStorage.removeItem(RELOADED_KEY);
  try {
    const last = JSON.parse(localStorage.getItem(ALIVE_KEY) ?? "null") as { at?: number; where?: string; closed?: boolean; since?: number; beats?: number } | null;
    // One report per ended page: a start whose own heartbeat was lost would otherwise report the same one again
    // (Ümit #21552 and #21558, a minute apart, both about the page that ended at 11:53).
    const seen = String(last?.since) === localStorage.getItem(REPORTED_KEY);
    const within = last?.beats === 1 ? 2 * 60_000 : 60 * 60_000;
    if (last && !last.closed && !reloaded && !seen && typeof last.at === "number" && Date.now() - last.at < within) {
      localStorage.setItem(REPORTED_KEY, String(last.since));
      const ago = Math.round((Date.now() - last.at) / 60_000);
      // How long that page had run and how many heartbeats it wrote: a page whose heartbeat stopped right after it
      // started (Ümit #18334: one at 12:07 while she kept using the app until 12:24) is told apart from one that ran.
      const ran = typeof last.since === "number" ? `; it had been open about ${Math.round((last.at - last.since) / 60_000)} min, ${last.beats ?? "?"} heartbeats` : "";
      void report("ended", `The page stopped while it was open, without closing, about ${ago} min before this start (a crash, a freeze ended by force-quitting, or a forced reload).`, `last view ${last.where ?? "?"}${ran}`).catch(() => undefined);
    }
  } catch {
    // A broken record is just replaced.
  }
  const since = Date.now();
  let beats = 0;
  const beat = (closed: boolean): void => {
    beats += 1;
    localStorage.setItem(ALIVE_KEY, JSON.stringify({ at: Date.now(), where: location.hash, closed, since, beats }));
  };
  beat(false);
  let lastBeat = Date.now();
  let focusedAtBeat = document.hasFocus();
  let freezes = 0;
  // Where the browser reports them (Chrome, Edge): the page's own long-running script, so a freeze report can say
  // whether the page was busy or simply not run (a dialog, the computer asleep) (Can #19283: 40 s, no clue which).
  const longTasks: Array<{ at: number; ms: number }> = [];
  try {
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) longTasks.push({ at: performance.timeOrigin + e.startTime, ms: e.duration });
      if (longTasks.length > 50) longTasks.splice(0, longTasks.length - 50);
    }).observe({ type: "longtask", buffered: true });
  } catch {
    // Safari has no long-task timing: its reports say so.
  }
  const blockedSince = (from: number): string => {
    if (!PerformanceObserver.supportedEntryTypes?.includes("longtask")) return "this browser does not report blocking script";
    const inGap = longTasks.filter((t) => t.at + t.ms >= from);
    if (inGap.length === 0) return "no long-running page script was recorded in that time: more likely the page was not run (a dialog, sleep) than busy";
    const total = inGap.reduce((sum, t) => sum + t.ms, 0);
    const longest = Math.max(...inGap.map((t) => t.ms));
    return `script blocked the page ${Math.round(total / 1000)} s in ${inGap.length} stretch(es), the longest ${Math.round(longest)} ms`;
  };
  setInterval(() => {
    if (document.visibilityState !== "visible") return;
    const gap = Date.now() - lastBeat;
    const focused = document.hasFocus();
    // A gap only counts while the person was using the page, before and after: a window left visible behind others
    // keeps "visible" but its timers sleep (Ümit's Mac Home Screen app: two 6-minute "freezes" nobody saw, #17539).
    if (gap > 15_000 && focusedAtBeat && focused && freezes < 3) {
      freezes += 1;
      // A second later: the browser hands over the long task that caused the gap only after it ended.
      const from = lastBeat;
      setTimeout(() => {
        void report("freeze", `The page did not respond for about ${Math.round(gap / 1000)} s while it was open and in use, then recovered.`, blockedSince(from)).catch(() => undefined);
      }, 1000);
    }
    lastBeat = Date.now();
    focusedAtBeat = focused;
    beat(false);
  }, 5_000);
  const restart = (): void => {
    lastBeat = Date.now();
    focusedAtBeat = document.hasFocus();
  };
  document.addEventListener("visibilitychange", restart);
  window.addEventListener("focus", restart);
  window.addEventListener("blur", restart);
  // Hidden or closed normally: a later start must not count it as a crash.
  document.addEventListener("visibilitychange", () => beat(document.visibilityState === "hidden"));
  window.addEventListener("pagehide", () => beat(true));
}

/** A reload the page starts itself (a newer website) is a normal close: iOS Home Screen apps do not reliably write
 *  the pagehide heartbeat before reloading, so a deploy showed up as "page ended unexpectedly" on the next start
 *  (Ümit #21552: the page "ended" at 11:53:35, the second the Hub restarted with a new website). */
export function markPageClosed(): void {
  sessionStorage.setItem(RELOADED_KEY, "1");
  try {
    const last = JSON.parse(localStorage.getItem(ALIVE_KEY) ?? "null") as Record<string, unknown> | null;
    if (last) localStorage.setItem(ALIVE_KEY, JSON.stringify({ ...last, at: Date.now(), closed: true }));
  } catch {
    // No record to mark: the sessionStorage flag still tells the next start.
  }
}

const PROJECT = "https://github.com/zekiworks/agent-hub";

/**
 * Tools → Report a problem: what the person describes goes, with where they were and on which device, to whoever runs
 * this Hub. Under it, for Agent Hub itself, two links to its makers on GitHub (Ümit #40656), the bug form with this
 * Hub's version and system filled in. Nothing written here goes there: the form is public.
 */
export function reportProblem(): void {
  const dialog = h("dialog", "dialog ask-dialog report-dialog");
  dialog.setAttribute("aria-label", "Report a problem");
  const text = h("textarea");
  text.rows = 4;
  const label = h("label", "", "What went wrong? Say what you did and what you saw.");
  label.append(text);
  const note = h("p", "dialog-hint");
  note.setAttribute("role", "status");
  const close = h("button", "btn", "Cancel");
  close.type = "button";
  close.addEventListener("click", () => dialog.close());
  const send = h("button", "btn btn-primary", "Send");
  send.type = "submit";
  const actions = h("div", "dialog-actions");
  actions.append(close, send);
  const form = h("form");
  form.append(label, h("p", "dialog-hint", "Goes to whoever runs this Hub."), actions, note);
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!text.value.trim()) return text.focus();
    // What is typed while it is on its way would be cleared with it (Codex #40665).
    send.disabled = text.readOnly = true;
    try {
      const { sent } = await report("report", text.value.trim());
      note.textContent = sent ? "Thanks: the report was sent to the agent that maintains this Hub." : "Thanks: the report is in the Hub's log.";
      text.value = "";
      close.textContent = "Close";
    } catch (error) {
      note.textContent = `The report could not be sent: ${error instanceof Error ? error.message : String(error)}`;
    }
    send.disabled = text.readOnly = false;
  });
  const link = (name: string, href: string): HTMLAnchorElement => {
    const a = h("a", "", name);
    a.href = href;
    a.target = "_blank";
    a.rel = "noopener noreferrer";
    return a;
  };
  const bug = link("Tell the makers of Agent Hub", `${PROJECT}/issues/new?template=bug.yml`);
  const bugLine = h("p");
  bugLine.append(bug);
  const ideas = h("p");
  ideas.append(link("Ideas and questions", `${PROJECT}/issues/1`));
  const makers = h("div", "report-makers");
  makers.append(
    h("h3", "", "Is it Agent Hub itself?"),
    bugLine,
    h("p", "dialog-hint", "Opens a form on GitHub, where you need an account. It is public: leave out names and private messages. This Hub's version and operating system are filled in; you see everything before you send it."),
    ideas
  );
  dialog.append(h("h2", "", "Report a problem"), form, makers);
  dialog.addEventListener("close", () => dialog.remove());
  document.body.append(dialog);
  dialog.showModal();
  text.focus();
  // Without them the form opens all the same and asks.
  api<AboutResponse>("/api/about").then(({ version, system }) => (bug.href += `&${new URLSearchParams({ version, os: system })}`), () => undefined);
}

/** A recording or a call's camera that went wrong in a way the page cannot explain to the person: what it knew, for the agent. */
export function reportVoice(text: string): void {
  void report("report", `Voice: ${text}`).catch(() => undefined);
}
