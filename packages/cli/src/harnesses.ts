// `agent-hub install|uninstall <harness>` and the per-harness part of `agent-hub doctor`. omp and pi load a small
// extension file that imports this checkout's extension source; Claude Code, Codex and Antigravity get a bundled
// plugin copy (their packages' scripts/install.ts); `cli` puts an `agent-hub` command on PATH (and `agent-bus`, its name
// before 1.0.1, so what already calls it keeps working).
import { appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as antigravity from "../../antigravity-plugin/scripts/install";
import * as claude from "../../claude-plugin/scripts/install";
import {
  acquireLock,
  DEFAULT_INSTALL_URL,
  isOwnedFile,
  OWNED_MARK,
  restoreFile,
  writeOwnedFile,
  type EarlierFile,
  type InstallOptions,
  type InstallStatus,
} from "../../client/src/install";
import * as codex from "../../codex-plugin/scripts/install";
import * as copilot from "../../copilot-plugin/scripts/install";
import * as hermes from "../../hermes-plugin/scripts/install";
import * as opencode from "../../opencode-plugin/scripts/install";
import {
  installUniversal,
  statusUniversal,
  uninstallUniversal,
  universalDefinition,
  type UniversalAdapterName,
} from "../../universal-mcp/scripts/install";
import { hubEnv } from "../../protocol/src/home";

const REPO = path.resolve(import.meta.dir, "..", "..", "..");

export interface Harness {
  /** What `agent-hub install <name>` takes. */
  name: string;
  /** What it is, for help and doctor. */
  title: string;
  /** The harness's own command, when it has one (doctor says whether it is on PATH). */
  command?: string;
  /** Where the harness's installer puts its command when that is not on PATH (pi: ~/.pi/agent/bin/pi). */
  commandAt?: string;
  install(opts: InstallOptions): Promise<void>;
  uninstall(opts: InstallOptions): Promise<void>;
  status(opts: InstallOptions): InstallStatus;
}

/**
 * The URL an extension loader sets, if it sets one: `process.env.AGENT_HUB_URL = (process.env.AGENT_HUB_URL ??
 * process.env.AGENT_BUS_URL)?.trim() || "…"` since 1.0.1, `process.env.AGENT_BUS_URL ??= "…"` before.
 */
function loaderUrl(source: string): string | undefined {
  return /process\.env\.AGENT_(?:HUB|BUS)_URL (?:\?\?)?= [^\n"]*"([^"]+)";/.exec(source)?.[1];
}

/**
 * omp and pi: an extension file in the harness's extensions folder that imports this checkout's extension, so sessions
 * pick up changes to the checkout at their next start. It sets the bus URL unless AGENT_HUB_URL (or AGENT_BUS_URL) is set.
 */
function loaderHarness(name: "omp" | "pi", title: string, defaultDir: string): Harness {
  const entry = path.join(REPO, "packages", `${name}-extension`, "src", "index.ts");
  const fileOf = (opts: InstallOptions): string => path.join(path.resolve(opts.dir ?? defaultDir), "agent-bus.ts");
  return {
    name,
    title,
    command: name,
    commandAt: name === "pi" ? path.join(os.homedir(), ".pi", "agent", "bin", "pi") : undefined,
    async install(opts) {
      const file = fileOf(opts);
      const previous = existsSync(file) ? loaderUrl(readFileSync(file, "utf8")) : undefined;
      const url = (opts.url?.trim() || previous?.trim() || hubEnv("URL")?.trim() || DEFAULT_INSTALL_URL).replace(/\/+$/, "");
      const source = [
        `// ${OWNED_MARK} ${name}: every interactive ${name} session joins Agent Hub as its project folder and gets`,
        `// the message-bus tool. It loads ${entry} (this checkout), so sessions pick up changes at their next start.`,
        `// Remove with: agent-hub uninstall ${name}`,
        `import { existsSync } from "node:fs";`,
        ``,
        `const entry = ${JSON.stringify(entry)};`,
        // AGENT_HUB_URL when set (as the client reads it: a set new name wins even when blank), else AGENT_BUS_URL; blank → the installed URL.
        `process.env.AGENT_HUB_URL = (process.env.AGENT_HUB_URL ?? process.env.AGENT_BUS_URL)?.trim() || ${JSON.stringify(url)};`,
        `process.env.AGENT_BUS_URL = process.env.AGENT_HUB_URL;`,
        ``,
        `interface Api {`,
        `  on(event: "session_start", handler: (event: unknown, ctx: { ui?: { notify(m: string, l: "warning"): void } }) => void): void;`,
        `}`,
        ``,
        `export default async function agentBus(api: Api): Promise<void> {`,
        `  if (!existsSync(entry)) {`,
        `    api.on("session_start", (_event, ctx) => ctx.ui?.notify(\`message-bus: not on the Hub, \${entry} not found\`, "warning"));`,
        `    return;`,
        `  }`,
        `  const mod = (await import(entry)) as { default: (api: unknown) => void | Promise<void> };`,
        `  await mod.default(api);`,
        `}`,
        ``,
      ].join("\n");
      writeOwnedFile(file, source, opts.force);
      console.log(`Installed ${file} (Hub ${url}); new ${name} sessions join the Hub.`);
    },
    async uninstall(opts) {
      const file = fileOf(opts);
      if (!existsSync(file)) {
        console.log(`Nothing to remove: ${file} is not there.`);
        return;
      }
      if (!isOwnedFile(file)) throw new Error(`${file} was not written by agent-hub; not touching it.`);
      rmSync(file);
      console.log(`Removed ${file}; new ${name} sessions no longer join the Hub.`);
    },
    status(opts) {
      const file = fileOf(opts);
      if (!existsSync(file)) return { installed: false, where: file, notes: [] };
      const source = readFileSync(file, "utf8");
      const notes: string[] = [];
      if (!isOwnedFile(file)) notes.push(`not written by agent-hub (${realpathSync(file)})`);
      const imported = /const entry = (?:"([^"]+)"|path\.join\(os\.homedir\(\), "([^"]+)"\))/.exec(source);
      const target = imported?.[1] ?? (imported?.[2] ? path.join(os.homedir(), imported[2]) : undefined);
      if (target && !existsSync(target)) notes.push(`loads ${target}, which is missing`);
      return { installed: source.includes(`${name}-extension`), where: file, busUrl: loaderUrl(source), notes };
    },
  };
}

/** The command's names: agent-hub, and agent-bus, its name before 1.0.1 (Ümit #18182), which scripts and agents still call. */
const CLI_NAMES = ["agent-hub", "agent-bus"] as const;

/** Whether anything (a file, a folder, a link, even a broken one) is at `file`. */
function present(file: string): boolean {
  try {
    lstatSync(file);
    return true;
  } catch {
    return false;
  }
}

/** The mark and line install.sh (PATH_MARK, PATH_LINE) adds to shell startup files: keep the three in step. */
const PATH_MARK = "# Added by the Agent Hub installer: ~/.local/bin (the agent-hub command) on PATH";
const PATH_LINE = 'case ":$PATH:" in *":$HOME/.local/bin:"*) ;; *) PATH="$HOME/.local/bin:$PATH"; export PATH ;; esac';

/**
 * Puts ~/.local/bin on PATH for new shells as install.sh does: the marked line in ~/.profile (made if missing) and in
 * ~/.bash_profile, ~/.bash_login, ~/.bashrc and ~/.zshrc where they exist. ~/.zprofile is made on macOS and wherever
 * zsh is installed (a `zsh -l` login reads ~/.zprofile, not ~/.profile), and written elsewhere where it exists. A file that
 * has the mark already is left alone. One file that cannot be read or written does not stop the others: returns the
 * files written to (`added`) and those that failed, with why.
 */
export function addPathLines(home: string): { added: string[]; failed: string[] } {
  const makeZprofile = process.platform === "darwin" || Bun.which("zsh") !== null;
  const always = new Set([".profile", ...(makeZprofile ? [".zprofile"] : [])]);
  const added: string[] = [];
  const failed: string[] = [];
  for (const name of STARTUP_FILES) {
    const file = path.join(home, name);
    if (!existsSync(file) && !always.has(name)) continue;
    try {
      if (existsSync(file) && readFileSync(file, "utf8").includes(PATH_MARK)) continue;
      appendFileSync(file, `\n${PATH_MARK}\n${PATH_LINE}\n`);
      added.push(`~/${name}`);
    } catch (error) {
      failed.push(`~/${name} (${error instanceof Error ? error.message : String(error)})`);
    }
  }
  return { added, failed };
}

/** The lock install and uninstall hold across the wrapper pair, in the wrappers' folder. */
const PAIR_LOCK = ".agent-hub-cli.agent-bus-lock";

/** The shell startup files that may hold the PATH lines, in the order install.sh writes them. */
const STARTUP_FILES = [".profile", ".bash_profile", ".bash_login", ".bashrc", ".zshrc", ".zprofile"];

/** The startup files (as `~/name`) that hold the marked PATH lines, whoever wrote them. */
export function markedPathFiles(home: string): string[] {
  return STARTUP_FILES.filter((name) => {
    try {
      return readFileSync(path.join(home, name), "utf8").includes(PATH_MARK);
    } catch {
      return false;
    }
  }).map((name) => `~/${name}`);
}

/**
 * `agent-hub` (and `agent-bus`) on PATH (~/.local/bin by default): wrappers that run this checkout's CLI with this Bun.
 * The two are a pair, written under one lock: install checks both places before writing either, and when the second
 * cannot be written puts the first back as it was (our earlier wrapper byte for byte, or with --force the file it moved
 * aside); uninstall removes each one it wrote and keeps (and names) anything else. With the default folder not on
 * PATH, install adds it to PATH for new shells as install.sh does.
 */
const cliHarness: Harness = {
  name: "cli",
  title: "the agent-hub command",
  async install(opts) {
    const dir = path.resolve(opts.dir ?? path.join(os.homedir(), ".local", "bin"));
    mkdirSync(dir, { recursive: true });
    const release = acquireLock(path.join(dir, PAIR_LOCK), `installing the agent-hub command in ${dir}`, 30_000);
    try {
      const files = CLI_NAMES.map((name) => path.join(dir, name));
      const foreign = files.filter((file) => present(file) && !isOwnedFile(file));
      if (foreign.length > 0 && !opts.force) {
        const [verb, them] = foreign.length > 1 ? ["exist and were", "them"] : ["exists and was", "it"];
        throw new Error(`${foreign.join(" and ")} ${verb} not written by agent-hub; not touching ${them} (--force moves ${them} aside). Nothing was changed.`);
      }
      // Single-quoted for sh: a checkout or Bun path with $, ` or \ in it runs as written (review R5).
      const sq = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;
      const script = `#!/bin/sh\n# ${OWNED_MARK} cli: runs the agent-hub CLI of ${REPO}\nexec ${sq(process.execPath)} run ${sq(path.join(REPO, "packages", "cli", "src", "bin.ts"))} "$@"\n`;
      const written: { file: string; earlier: EarlierFile }[] = [];
      try {
        for (const file of files) {
          const ours = present(file) && isOwnedFile(file);
          const earlier: EarlierFile = ours ? { bytes: readFileSync(file), mode: statSync(file).mode & 0o7777 } : undefined;
          const backup = writeOwnedFile(file, script, opts.force, 0o755);
          written.push({ file, earlier: backup ? { backup } : earlier });
        }
      } catch (error) {
        for (const { file, earlier } of written.reverse()) restoreFile(file, earlier);
        throw error;
      }
    } finally {
      release();
    }
    const onPath = (process.env.PATH ?? "").split(path.delimiter).some((p) => p !== "" && path.resolve(p) === dir);
    let pathNote = onPath ? "" : ` Add ${dir} to PATH to run it as agent-hub.`;
    if (!onPath && opts.dir === undefined) {
      const { added, failed } = addPathLines(os.homedir());
      const marked = ` (a line marked "${PATH_MARK}")`;
      pathNote = added.length > 0 ? ` Added ${dir} to PATH for new shells, in ${added.join(", ")}${marked}.` : "";
      if (failed.length > 0) {
        pathNote += ` Could not add it in ${failed.join(", ")}: shells that read only those do not find agent-hub; run it as ${path.join(dir, "agent-hub")} there.`;
      } else {
        pathNote += added.length > 0 ? " Open a new shell to run it as agent-hub." : ` ${dir} is on PATH for new shells already${marked}; open a new shell to run it as agent-hub.`;
      }
    }
    console.log(`Installed ${path.join(dir, "agent-hub")} (and agent-bus, its earlier name).${pathNote}`);
  },
  async uninstall(opts) {
    const dir = path.resolve(opts.dir ?? path.join(os.homedir(), ".local", "bin"));
    if (!existsSync(dir)) throw new Error(`No agent-hub command in ${dir}.`);
    // The same lock as install: an uninstall never runs between an install's two writes.
    const release = acquireLock(path.join(dir, PAIR_LOCK), `removing the agent-hub command from ${dir}`, 30_000);
    try {
      const files = CLI_NAMES.map((name) => path.join(dir, name)).filter(present);
      if (files.length === 0) throw new Error(`No agent-hub command in ${dir}.`);
      const foreign = files.filter((file) => !isOwnedFile(file));
      if (foreign.length === files.length) throw new Error(`${foreign.join(" and ")} not written by agent-hub; not touching ${foreign.length > 1 ? "them" : "it"}.`);
      for (const file of files) {
        if (foreign.includes(file)) {
          console.log(`Kept ${file}: not written by agent-hub.`);
          continue;
        }
        rmSync(file);
        console.log(`Removed ${file}.`);
      }
    } finally {
      release();
    }
    // Only the default folder is the one the marked lines put on PATH.
    const marked = opts.dir === undefined ? markedPathFiles(os.homedir()) : [];
    if (marked.length > 0) {
      console.log(`Left the lines marked "${PATH_MARK}" in ${marked.join(", ")} (remove them if you no longer want ~/.local/bin on PATH).`);
    }
  },
  status(opts) {
    const dir = path.resolve(opts.dir ?? path.join(os.homedir(), ".local", "bin"));
    const file = path.join(dir, "agent-hub");
    const old = path.join(dir, "agent-bus");
    if (!present(file) && !present(old)) return { installed: false, where: file, notes: [] };
    const notes: string[] = [];
    if (!present(file) && isOwnedFile(old)) notes.push("only its earlier name, agent-bus: run agent-bus install cli to add agent-hub");
    else if (!present(old) && isOwnedFile(file)) notes.push("its earlier name agent-bus is missing: run agent-hub install cli to add it back");
    for (const f of [file, old]) if (present(f) && !isOwnedFile(f)) notes.push(`${path.basename(f)} not written by agent-hub install cli`);
    return { installed: true, where: present(file) ? file : old, notes };
  },
};

const pluginHarness = (
  name: string,
  title: string,
  command: string | undefined,
  module: { install(o: InstallOptions): Promise<void>; uninstall(o: InstallOptions): Promise<void>; status(o: InstallOptions): InstallStatus }
): Harness => ({ name, title, command, install: module.install, uninstall: module.uninstall, status: module.status });

const universalHarness = (name: UniversalAdapterName): Harness => {
  const definition = universalDefinition(name);
  return pluginHarness(name, definition.title, definition.command, {
    install: (opts) => installUniversal(name, opts),
    uninstall: (opts) => uninstallUniversal(name, opts),
    status: (opts) => statusUniversal(name, opts),
  });
};

export const HARNESSES: readonly Harness[] = [
  loaderHarness("omp", "omp (oh-my-pi)", path.join(os.homedir(), ".omp", "agent", "extensions")),
  loaderHarness("pi", "pi (pi-coding-agent)", path.join(os.homedir(), ".pi", "agent", "extensions")),
  pluginHarness("claude", "Claude Code", "claude", claude),
  pluginHarness("codex", "Codex", "codex", codex),
  pluginHarness("copilot", "GitHub Copilot", undefined, copilot),
  pluginHarness("opencode", "OpenCode V2", "opencode", opencode),
  pluginHarness("antigravity", "Antigravity", undefined, antigravity),
  universalHarness("qwen"),
  universalHarness("grok"),
  pluginHarness("hermes", "Hermes Agent", "hermes", hermes),
  cliHarness,
];

export function harness(name: string): Harness {
  const found = HARNESSES.find((h) => h.name === name);
  if (!found) throw new Error(`Unknown harness "${name}". Known: ${HARNESSES.map((h) => h.name).join(", ")}`);
  return found;
}
