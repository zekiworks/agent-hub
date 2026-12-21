// The installer's tools menu (Can #35625): install.sh shows every coding tool it can connect, the ones found (and the
// ones connected before) checked, and connects what the person leaves checked. Driven here through a stand-in
// terminal: the bytes a person types, what the menu draws, and whether the terminal is put back.
import { afterAll, afterEach, expect, spyOn, test } from "bun:test";
import { EventEmitter } from "node:events";
import { HEADING, main, render, runMenu, initialState, step, toolItems, type MenuTerminal } from "../packages/cli/src/tool-menu";

const TOOLS = ["omp", "pi", "claude", "codex", "copilot", "opencode", "antigravity", "qwen", "grok", "hermes"];
const ARGS = ["--tools", TOOLS.join(","), "--found", "claude,qwen,grok", "--connected", "qwen"];
const DOWN = "\x1b[B";

/** A terminal that types `input` (then ends, or with `hang`, waits for ever) and records what happens to it. */
function terminal(input: string, opts: { columns?: number; hang?: boolean; fail?: Error } = {}) {
  const bytes = [...Buffer.from(input, "latin1")];
  const log: string[] = [];
  let screen = "";
  let reads = 0;
  const { promise: waiting, resolve: nowWaiting } = Promise.withResolvers<void>();
  const term: MenuTerminal & { close(): void } = {
    readByte() {
      reads++;
      if (bytes.length > 0) return Promise.resolve(bytes.shift()!);
      if (opts.fail) return Promise.reject(opts.fail);
      if (!opts.hang) return Promise.resolve(null);
      nowWaiting();
      return new Promise<never>(() => {});
    },
    write: (text) => void (screen += text),
    columns: () => opts.columns ?? 100,
    raw: () => void log.push("raw"),
    restore: () => void log.push("restore"),
    close: () => void log.push("close"),
  };
  return { term, log, screen: () => screen, reads: () => reads, left: () => bytes.length, waiting };
}

let logged: string[] = [];
const out = spyOn(console, "log").mockImplementation((line: string) => void logged.push(line));
afterEach(() => {
  logged = [];
  out.mockClear();
});
afterAll(() => out.mockRestore());

test("the menu lists every tool, the found and connected ones first and checked, the others unchecked and not found", () => {
  const lines = render(initialState(toolItems(TOOLS, ["claude", "qwen", "grok"], ["qwen"])), 100);
  expect(lines[0]).toBe(HEADING);
  const rows = lines.filter((l) => /^[> ] \[[x ]\] /.test(l));
  expect(rows.map((l) => l.replace(/\s+/g, " ").trim())).toEqual([
    "> [x] Claude Code found",
    "[x] Qwen Code connected before",
    "[x] Grok Build found",
    "[ ] OMP (recommended) not found on this machine",
    "[ ] pi (pi-coding-agent) not found on this machine",
    "[ ] Codex not found on this machine",
    "[ ] GitHub Copilot not found on this machine",
    "[ ] OpenCode V2 not found on this machine",
    "[ ] Antigravity not found on this machine",
    "[ ] Hermes Agent not found on this machine",
  ]);
});

test("the focused tool's longer description shows under the list and follows the arrow keys", () => {
  let state = initialState(toolItems(TOOLS, ["claude", "qwen"], ["qwen"]));
  expect(render(state, 100).join(" ")).toContain("Claude Code gets the message-bus plugin");
  state = step(state, "down");
  const text = render(state, 100).join(" ").replace(/\s+/g, " ");
  expect(text).toContain("Qwen Code gets the message-bus MCP server");
  expect(text).toContain("Connected before: checked, its adapter is updated");
  expect(text).not.toContain("Claude Code gets");
  // Up from the first tool goes round to the last, which is not on this machine.
  const last = render(step(step(state, "up"), "up"), 100).join(" ").replace(/\s+/g, " ");
  expect(last).toContain("Hermes Agent gets the message-bus plugin");
  expect(last).toContain("Not found on this machine: connecting it needs the hermes command, so install Hermes Agent first;");
});

test("a tool not found says whether checking it can connect it: Codex needs its command, Qwen Code does not", () => {
  // (#35718) Codex's adapter is registered with the codex command, so checking it fails until Codex is installed.
  const items = toolItems(TOOLS, [], []);
  const about = (id: string): string => {
    const focus = items.findIndex((i) => i.id === id);
    return render({ ...initialState(items), focus }, 100).join(" ").replace(/\s+/g, " ");
  };
  expect(about("codex")).toContain("Not found on this machine: connecting it needs the codex command, so install Codex first; checked now, it fails and says so.");
  expect(about("qwen")).toContain("Not found on this machine: checked, its adapter is installed anyway, ready for when you install it.");
});

test("a tool connected before but not found now is listed as connected, checked, and kept by Enter or the end of input", async () => {
  // Codex #35719: qwen's adapter points at another Hub and qwen is off this run's PATH; claude is found. The menu must
  // show qwen as connected (install.sh then leaves it as it is) rather than as a new tool to connect to this Hub.
  const args = ["--tools", TOOLS.join(","), "--found", "claude", "--connected", "qwen"];
  const lines = render(initialState(toolItems(TOOLS, ["claude"], ["qwen"])), 200);
  expect(lines.filter((l) => /\[x\]/.test(l)).map((l) => l.replace(/\s+/g, " ").trim())).toEqual([
    "> [x] Claude Code found",
    "[x] Qwen Code connected before, not found now",
  ]);
  const text = render(step(initialState(toolItems(TOOLS, ["claude"], ["qwen"])), "down"), 200).join(" ");
  expect(text).toContain("its adapter is left as it is, with its own Hub URL; unchecked, you are asked whether to disconnect it.");
  const enter = terminal("\r");
  expect(await main(args, () => enter.term)).toBe(0);
  expect(logged).toEqual(["claude", "qwen"]);
  logged = [];
  const eof = terminal("");
  expect(await main(args, () => eof.term)).toBe(0);
  expect(logged).toEqual(["qwen"]);
});

test("arrow keys and j/k move, Space checks and unchecks, and Enter prints the checked tools one per line", async () => {
  // Down to Qwen Code and uncheck it; j to Grok Build; down (as cursor-key mode sends it) to omp, down to pi, j to
  // Codex and check it; k back up to pi; Enter.
  const t = terminal(`${DOWN} j\x1bOB${DOWN}j k\r`);
  expect(await main(ARGS, () => t.term)).toBe(0);
  expect(logged).toEqual(["claude", "grok", "codex"]);
  expect(t.log).toEqual(["raw", "restore", "close"]);
  // What stays on the screen after Enter: the list as chosen, without the focus mark or the description.
  expect(t.screen()).toMatch(/\[ \] Qwen Code +connected before\n/);
  expect(t.screen().endsWith("\n\x1b[?25h")).toBe(true);
});

test("Enter with nothing changed connects the found tools and updates the ones connected before", async () => {
  const t = terminal("\n");
  expect(await main(ARGS, () => t.term)).toBe(0);
  expect(logged).toEqual(["claude", "qwen", "grok"]);
});

test("keys typed ahead for the installer's next question are left unread after Enter", async () => {
  // install.sh asks about Live next; its answer, typed before the menu ends, must still be there for it.
  const t = terminal(" \ny\n");
  expect(await main(ARGS, () => t.term)).toBe(0);
  expect(t.reads()).toBe(2);
  expect(t.left()).toBe(2);
});

test("the end of input keeps what the old questions did: the tools connected before, nothing new", async () => {
  // Even with Codex checked by hand first: the terminal ended, nobody confirmed it.
  for (const input of ["\x1b[B\x1b[B\x1b[B\x1b[B\x1b[B ", "\x04"]) {
    const t = terminal(input);
    expect(await main(ARGS, () => t.term)).toBe(0);
    expect(logged).toEqual(["qwen"]);
    expect(t.log).toEqual(["raw", "restore", "close"]);
    logged = [];
  }
  const first = terminal("");
  expect(await main(["--tools", TOOLS.join(","), "--found", "claude"], () => first.term)).toBe(0);
  expect(logged).toEqual([]);
});

test("Ctrl-C stops the install with 130, prints no tools and puts the terminal back", async () => {
  const t = terminal(" \x03\n");
  expect(await main(ARGS, () => t.term)).toBe(130);
  expect(logged).toEqual([]);
  expect(t.log).toEqual(["raw", "restore", "close"]);
  expect(t.screen().endsWith("\x1b[?25h")).toBe(true);
});

test("Ctrl-C or Ctrl-D right after ESC, or inside an unfinished escape sequence, still acts", async () => {
  // Codex #35719: raw mode turns the terminal's own Ctrl-C off, so a Ctrl-C swallowed as part of an escape sequence
  // would let the next Enter install the defaults instead of stopping the install.
  for (const input of ["\x1b\x03\r", "\x1b[\x03\r", "\x1b[1;5\x03\r", "\x1bO\x03\r"]) {
    const t = terminal(input);
    expect(await main(ARGS, () => t.term)).toBe(130);
    expect(logged).toEqual([]);
    expect(t.log).toEqual(["raw", "restore", "close"]);
  }
  const d = terminal("\x1b[\x04 \r");
  expect(await main(ARGS, () => d.term)).toBe(0);
  expect(logged).toEqual(["qwen"]);
});

test("SIGTERM or SIGHUP while it waits for a key puts the terminal back and stops it", async () => {
  for (const signal of ["SIGTERM", "SIGHUP"] as const) {
    const signals = new EventEmitter();
    const t = terminal("", { hang: true });
    const result = runMenu(toolItems(TOOLS, ["claude"], []), t.term, signals);
    await t.waiting;
    signals.emit(signal);
    expect(await result).toEqual({ kind: "stopped", signal });
    expect(t.log).toEqual(["raw", "restore"]);
    // Its handlers are gone: the installer's own traps decide what the next signal does.
    expect(signals.listenerCount(signal)).toBe(0);
  }
});

test("an error reading the terminal still puts it back", async () => {
  const t = terminal(" ", { fail: new Error("EIO") });
  await expect(main(ARGS, () => t.term)).rejects.toThrow("EIO");
  expect(t.log).toEqual(["raw", "restore", "close"]);
  expect(t.screen().endsWith("\x1b[?25h")).toBe(true);
});

test("escape sequences other than up and down change nothing", async () => {
  // Right arrow, Ctrl-Right and Delete, then Enter: the starting choice.
  const t = terminal("\x1b[C\x1b[1;5C\x1b[3~\r");
  expect(await main(ARGS, () => t.term)).toBe(0);
  expect(logged).toEqual(["claude", "qwen", "grok"]);
});

test("on a narrow terminal no line reaches the last column, and the heading and description wrap instead of being cut", () => {
  const state = step(initialState(toolItems(TOOLS, ["claude", "qwen"], ["qwen"])), "down");
  const lines = render(state, 32);
  for (const line of lines) expect(line.length).toBeLessThanOrEqual(31);
  const text = lines.join(" ").replace(/\s+/g, " ");
  expect(text).toContain(HEADING);
  expect(text).toContain("Qwen Code gets the message-bus MCP server in ~/.qwen/settings.json.");
});

test("at 40 columns every row still says whether its tool is found, with OMP marked recommended", () => {
  const lines = render(initialState(toolItems(TOOLS, ["pi", "claude", "qwen"], ["qwen", "grok"])), 40);
  const rows = lines.filter((l) => /^[> ] \[[x ]\] /.test(l)).map((l) => l.replace(/\s+/g, " ").trim());
  for (const line of lines) expect(line.length).toBeLessThanOrEqual(39);
  expect(rows).toEqual([
    "> [x] pi (pi-coding-agent) found",
    "[x] Claude Code found",
    "[x] Qwen Code found",
    "[x] Grok Build not found",
    "[ ] OMP (recommended) not found",
    "[ ] Codex not found",
    "[ ] GitHub Copilot not found",
    "[ ] OpenCode V2 not found",
    "[ ] Antigravity not found",
    "[ ] Hermes Agent not found",
  ]);
});

test("an unknown tool is refused rather than listed without a description", () => {
  expect(() => toolItems(["claude", "kimi"], [], [])).toThrow('unknown tool "kimi"');
});
