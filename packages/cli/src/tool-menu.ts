// The installer's tools menu (Can #35625): after the Hub is up, install.sh lists the coding tools it can connect, the
// ones found on this machine and the ones it connected before already checked, and lets the person pick with the
// arrow keys, Space and Enter; the focused tool's longer description shows under the list. The check list itself
// (MenuItem, runMenu) is also the extensions question's (extension-setup.ts).
//
//   bun packages/cli/src/tool-menu.ts --tools omp,pi,… --found claude,qwen --connected qwen
//
// --connected names the adapters installed before, wherever they point and whether or not the tool is found now. It
// talks to the person on /dev/tty only (under `curl | sh` stdin is the script itself) and prints the checked tools on
// stdout, one per line, for install.sh to read: it updates or connects them, and asks before disconnecting a tool
// connected before that was unchecked. End of input on the terminal keeps what ask() kept there: the tools connected
// before stay, nothing new is connected. Ctrl-C (and SIGINT, SIGTERM, SIGHUP) ends it with 128 + the signal's number,
// as the installer's own traps do, so the install stops as it would at any other question. The terminal is always put
// back as it was.
import { spawnSync } from "node:child_process";
import { closeSync, openSync, read, writeSync } from "node:fs";
import { HARNESSES } from "./harnesses";

/** What connecting each tool does, in a sentence or two: shown under the list for the focused tool. */
export const TOOL_ABOUT: Readonly<Record<string, string>> = {
  omp: "We recommend omp: it is open source, works with many model providers, and starts a turn by itself when a message arrives. Every omp session you start joins the Hub under its project folder and gets the message-bus tool (an extension file in ~/.omp/agent/extensions). Hub messages reach a session after its current tool call and wake it when idle.",
  pi: "Every pi session you start joins the Hub under its project folder and gets the message-bus tool (an extension file in ~/.pi/agent/extensions). Hub messages reach a session after its current tool call and wake it when idle.",
  claude: "Claude Code gets the message-bus plugin, installed with the claude command from a local marketplace. Its sessions join the Hub; an idle one wakes for a message only with a claude.ai login and the channel flag.",
  codex: "Codex gets the message-bus plugin, registered with the codex command. Its sessions join the Hub once you trust the plugin's hooks in Codex (its Review hooks prompt, or /hooks).",
  copilot: "GitHub Copilot CLI and app sessions join the Hub through a Copilot extension in ~/.copilot/extensions. Copilot needs its experimental extensions turned on for it.",
  opencode: "OpenCode V2 gets a server plugin in ~/.config/opencode/plugins. Its sessions join the Hub, and a direct message wakes an idle one.",
  antigravity: "Antigravity gets the message-bus plugin in ~/.gemini/config/plugins. Its sessions join the Hub and get Hub messages after the current tool call.",
  qwen: "Qwen Code gets the message-bus MCP server in ~/.qwen/settings.json. Its sessions join the Hub; version 0.28 wakes for a message, the 1.0 previews read it at the next prompt.",
  grok: "Grok Build gets the message-bus MCP server in ~/.grok/config.toml. Its sessions join the Hub; an idle one wakes only in leader mode, which you are asked about next.",
  hermes: "Hermes Agent gets the message-bus plugin, enabled and set with its own hermes commands. It joins the Hub and gets Hub messages in one chat, which you are asked for next (or set later).",
};

/**
 * Tools whose adapter is installed through the tool's own command (`agent-hub install` fails with "Could not run
 * claude…" without it): checking one that is not found cannot work until the tool is installed, so the menu says so.
 */
const NEEDS_ITS_COMMAND: Readonly<Record<string, true>> = { claude: true, codex: true, hermes: true };

/** The tool the README recommends, marked so in its row (Ümit #38134). */
const RECOMMENDED = "omp";

/** A row of a check list. */
export interface MenuItem {
  id: string;
  /** Its name in the row. */
  label: string;
  /** Shown at the row's end, the short one where the long one does not fit. */
  status: readonly [long: string, short: string];
  /** Shown under the list while it is focused. */
  about: string;
  /** Checked at the start. */
  checked: boolean;
  /** Kept when the terminal ends without an answer. */
  kept: boolean;
}

/**
 * The menu's items: the found or connected tools first (in the installer's order), then the others. A tool found on
 * this machine is checked at the start; so is one connected (its adapter installed by the installer before, to this
 * Hub or another), which is also kept when the terminal ends without an answer, and never pointed at another Hub.
 */
export function toolItems(tools: readonly string[], found: readonly string[], connected: readonly string[]): MenuItem[] {
  if (tools.length === 0) throw new Error("no tools to list (--tools)");
  const items = tools.map((id): MenuItem => {
    const about = TOOL_ABOUT[id];
    const title = HARNESSES.find((h) => h.name === id)?.title;
    if (about === undefined || title === undefined) throw new Error(`unknown tool "${id}"`);
    const isFound = found.includes(id);
    const isConnected = connected.includes(id);
    const more = isConnected
      ? isFound
        ? " Connected before: checked, its adapter is updated and keeps its Hub URL; unchecked, you are asked whether to disconnect it."
        : " Connected before, but not found on this machine now: checked, its adapter is left as it is, with its own Hub URL; unchecked, you are asked whether to disconnect it."
      : isFound
        ? ""
        : NEEDS_ITS_COMMAND[id]
          ? ` Not found on this machine: connecting it needs the ${id} command, so install ${title} first; checked now, it fails and says so.`
          : " Not found on this machine: checked, its adapter is installed anyway, ready for when you install it.";
    return {
      id,
      // The recommended tool's label is no wider than the longest title, so it never pushes every row's status out.
      label: id === RECOMMENDED ? `${id.toUpperCase()} (recommended)` : title,
      status: isConnected
        ? isFound ? ["connected before", "found"] : ["connected before, not found now", "not found"]
        : isFound ? ["found", "found"] : ["not found on this machine", "not found"],
      about: `${about}${more}`,
      checked: isFound || isConnected,
      kept: isConnected,
    };
  });
  return [...items.filter((i) => i.checked), ...items.filter((i) => !i.checked)];
}

export type MenuKey = "up" | "down" | "toggle" | "enter" | "interrupt" | "eof";

/**
 * Turns the terminal's bytes into keys, one byte at a time: arrow keys come as ESC [ A or ESC O A (cursor-key mode),
 * other escape sequences are swallowed whole, and anything else unknown is ignored. Raw mode turns off the terminal's
 * own Ctrl-C and Ctrl-D, so they come here as bytes 3 and 4.
 */
export class KeyDecoder {
  private escape: "" | "esc" | "csi" | "ss3" = "";

  feed(byte: number): MenuKey | undefined {
    // Ctrl-C, Ctrl-D and Enter act even inside an escape sequence, as control bytes do there: ESC and then Ctrl-C
    // still stops the install, rather than being swallowed so that the next Enter installs (Codex #35719).
    if (byte === 0x03) return "interrupt";
    if (byte === 0x04) return "eof";
    if (byte === 0x0d || byte === 0x0a) return "enter";
    if (byte === 0x1b) {
      this.escape = "esc";
      return undefined;
    }
    if (byte < 0x20) return undefined;
    if (this.escape === "esc") {
      this.escape = byte === 0x5b ? "csi" : byte === 0x4f ? "ss3" : "";
      return undefined;
    }
    if (this.escape !== "") {
      // CSI: parameter bytes until a final byte (0x40-0x7e); SS3: a single final byte.
      if (this.escape === "csi" && (byte < 0x40 || byte > 0x7e)) return undefined;
      this.escape = "";
      return byte === 0x41 ? "up" : byte === 0x42 ? "down" : undefined;
    }
    switch (byte) {
      case 0x6b: // k
        return "up";
      case 0x6a: // j
        return "down";
      case 0x20:
        return "toggle";
      default:
        return undefined;
    }
  }
}

export interface MenuState {
  heading: string;
  items: readonly MenuItem[];
  checked: readonly boolean[];
  focus: number;
}

export const HEADING = "Select the coding tool integrations you want to use:";

export const initialState = (items: readonly MenuItem[], heading = HEADING): MenuState => ({
  heading,
  items,
  checked: items.map((i) => i.checked),
  focus: 0,
});

/** The state after a moving or toggling key; up and down wrap around. */
export function step(state: MenuState, key: MenuKey): MenuState {
  const n = state.items.length;
  if (key === "up") return { ...state, focus: (state.focus - 1 + n) % n };
  if (key === "down") return { ...state, focus: (state.focus + 1) % n };
  if (key === "toggle") return { ...state, checked: state.checked.map((c, i) => (i === state.focus ? !c : c)) };
  return state;
}

const HINT = "Up/Down (or k/j) moves, Space checks or unchecks, Enter confirms, Ctrl-C stops the install.";

/** Words in lines of at most `width` characters (a longer word is cut). */
function wrap(text: string, width: number): string[] {
  const lines: string[] = [];
  let line = "";
  for (const word of text.split(/\s+/).filter(Boolean)) {
    if (line === "") line = word;
    else if (line.length + 1 + word.length <= width) line += ` ${word}`;
    else {
      lines.push(line);
      line = word;
    }
  }
  if (line !== "") lines.push(line);
  return lines.map((l) => l.slice(0, width));
}

/**
 * The menu's lines, none longer than `columns` less one (a line that fills the last column wraps on some terminals,
 * and the redraw would then miscount): the heading and the hint wrapped, a line per item cut, and, while it is open,
 * the focused item's description, wrapped. `open: false` is the record left after Enter.
 */
export function render(state: MenuState, columns: number, open = true): string[] {
  const text = Math.max(20, columns - 3);
  const indent = (lines: string[]): string[] => lines.map((l) => `  ${l}`);
  const lines = wrap(state.heading, text + 2);
  if (open) lines.push(...indent(wrap(HINT, text)));
  const width = Math.max(...state.items.map((i) => i.label.length));
  // Room left for the status after "> [x] ", the label and two spaces: when the long status does not fit, the short
  // one, so a narrow terminal still shows which tools are on this machine.
  const room = Math.max(1, columns - 1) - 6 - width - 2;
  state.items.forEach(({ label, status: [long, short] }, i) => {
    const marker = open && i === state.focus ? ">" : " ";
    lines.push(`${marker} [${state.checked[i] ? "x" : " "}] ${label.padEnd(width)}  ${long.length <= room ? long : short}`);
  });
  const item = state.items[state.focus];
  if (open && item) lines.push("", ...indent(wrap(item.about, text)));
  return lines.map((l) => l.slice(0, Math.max(1, columns - 1)));
}

export interface MenuTerminal {
  /** The next byte typed, or null at the end of input. */
  readByte(): Promise<number | null>;
  write(text: string): void;
  columns(): number;
  /** Each key as it is typed, not echoed, Ctrl-C and Ctrl-D as bytes. */
  raw(): void;
  /** Back as it was before raw(); safe to call more than once. */
  restore(): void;
}

/** Where the menu hears of signals: the process, or a stand-in in tests. */
export interface SignalSource {
  on(signal: NodeJS.Signals, listener: () => void): unknown;
  off(signal: NodeJS.Signals, listener: () => void): unknown;
}

export type MenuResult =
  | { kind: "chosen"; ids: string[] }
  /** The terminal ended without an answer: the items kept then (the tools connected before), nothing new. */
  | { kind: "eof"; ids: string[] }
  | { kind: "stopped"; signal: "SIGINT" | "SIGTERM" | "SIGHUP" };

const STOP_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

/** Runs the menu on `term` until Enter, the end of input, Ctrl-C or a signal; the terminal is restored in every case. */
export async function runMenu(items: readonly MenuItem[], term: MenuTerminal, signals: SignalSource = process, heading = HEADING): Promise<MenuResult> {
  let state = initialState(items, heading);
  let drawn = 0;
  let columns = term.columns();
  const draw = (lines: string[], done = false): void => {
    // Back to the first line drawn (the cursor stays at the end of the last one), then clear below and draw again.
    const up = drawn > 1 ? `\x1b[${drawn - 1}A` : "";
    term.write(`${drawn > 0 ? `\r${up}\x1b[J` : ""}${lines.join("\n")}${done ? "\n" : ""}`);
    drawn = lines.length;
  };
  const { promise: stopped, resolve: stop } = Promise.withResolvers<(typeof STOP_SIGNALS)[number]>();
  const handlers = STOP_SIGNALS.map((signal) => [signal, () => stop(signal)] as const);
  const resize = (): void => {
    columns = term.columns();
    draw(render(state, columns));
  };
  for (const [signal, handler] of handlers) signals.on(signal, handler);
  signals.on("SIGWINCH", resize);
  const decoder = new KeyDecoder();
  try {
    term.raw();
    term.write("\x1b[?25l"); // the cursor hidden: the > marks the focus
    draw(render(state, columns));
    for (;;) {
      const next = await Promise.race([term.readByte().then((byte) => ({ byte })), stopped.then((signal) => ({ signal }))]);
      if ("signal" in next) {
        term.write("\n");
        return { kind: "stopped", signal: next.signal };
      }
      const key = next.byte === null ? "eof" : decoder.feed(next.byte);
      if (key === undefined) continue;
      if (key === "interrupt") {
        term.write("\n");
        return { kind: "stopped", signal: "SIGINT" };
      }
      if (key === "enter" || key === "eof") {
        if (key === "eof") state = { ...state, checked: state.items.map((i) => i.kept) };
        draw(render(state, columns, false), true);
        const ids = state.items.filter((_, i) => state.checked[i]).map((i) => i.id);
        return { kind: key === "enter" ? "chosen" : "eof", ids };
      }
      state = step(state, key);
      draw(render(state, columns));
    }
  } finally {
    term.write("\x1b[?25h");
    term.restore();
    for (const [signal, handler] of handlers) signals.off(signal, handler);
    signals.off("SIGWINCH", resize);
  }
}

/** /dev/tty, set with stty (Linux and macOS): opened here because stdin is the install script under `curl | sh`. */
export function openTty(): MenuTerminal & { close(): void } {
  const fd = openSync("/dev/tty", "r+");
  const stty = (...args: string[]): string => {
    const run = spawnSync("stty", args, { stdio: [fd, "pipe", "pipe"] });
    if (run.status !== 0) throw new Error(`stty ${args.join(" ")} failed: ${run.stderr?.toString().trim() || run.error?.message}`);
    return run.stdout.toString().trim();
  };
  const saved = stty("-g");
  let isRaw = false;
  const byte = Buffer.alloc(1);
  return {
    // One byte per read, never more: what is typed ahead for the installer's next question stays in the terminal.
    readByte() {
      const { promise, resolve, reject } = Promise.withResolvers<number | null>();
      read(fd, byte, 0, 1, null, (error, n) => (error ? reject(error) : resolve(n === 0 ? null : byte[0]!)));
      return promise;
    },
    write: (text) => void writeSync(fd, text),
    columns: () => Number(stty("size").split(/\s+/)[1]) || 80,
    raw() {
      stty("-icanon", "-echo", "-isig", "min", "1", "time", "0");
      isRaw = true;
    },
    restore() {
      if (!isRaw) return;
      isRaw = false;
      stty(saved);
    },
    close: () => closeSync(fd),
  };
}

const list = (args: string[], flag: string): string[] => {
  const at = args.indexOf(flag);
  return at >= 0 ? (args[at + 1] ?? "").split(",").filter(Boolean) : [];
};

export const SIGNAL_CODE = { SIGHUP: 129, SIGINT: 130, SIGTERM: 143 } as const;

/** The menu as install.sh runs it: the chosen tools on stdout, one per line, and the exit code (128 + a signal's). */
export async function main(args: string[], open: () => MenuTerminal & { close(): void } = openTty): Promise<number> {
  const items = toolItems(list(args, "--tools"), list(args, "--found"), list(args, "--connected"));
  const tty = open();
  try {
    const result = await runMenu(items, tty);
    if (result.kind === "stopped") return SIGNAL_CODE[result.signal];
    for (const id of result.ids) console.log(id);
    return 0;
  } finally {
    tty.close();
  }
}

if (import.meta.main) {
  try {
    process.exit(await main(process.argv.slice(2)));
  } catch (error) {
    console.error(`tools menu: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
