// Installs the shared stdio MCP bridge into harness-native user configuration without replacing unrelated servers.
import { randomUUID } from "node:crypto";
import {
  appendFileSync,
  chmodSync,
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { hubHome } from "../../protocol/src/home";
import {
  acquireLock,
  alive,
  bundleForNode,
  configBusUrl,
  installBusUrl,
  jsRuntime,
  manifestName,
  writeJson,
  writeMetadata,
  writePrivateJson,
  type InstallOptions,
  type InstallStatus,
} from "../../client/src/install";

export type UniversalAdapterName = "qwen" | "grok";

export interface UniversalInstallOptions extends InstallOptions {
  /** Grok only: turn leader mode on (`--leader`) or leave it as it is without asking (`--no-leader`). */
  leader?: boolean;
}

interface Definition {
  title: string;
  command: string;
  kind: "json" | "grok";
  config: string;
  key?: "mcpServers";
}

const DEFINITIONS: Record<UniversalAdapterName, Definition> = {
  qwen: { title: "Qwen Code", command: "qwen", kind: "json", config: path.join(os.homedir(), ".qwen", "settings.json"), key: "mcpServers" },
  grok: { title: "Grok Build", command: "grok", kind: "grok", config: path.join(process.env.GROK_HOME || path.join(os.homedir(), ".grok"), "config.toml") },
};

const root = path.resolve(import.meta.dir, "..");
const targetDir = (name: UniversalAdapterName, opts: InstallOptions): string =>
  path.resolve(opts.dir ?? path.join(hubHome(), "adapters", name));
const manifest = (target: string): string => path.join(target, "package.json");
const ownedName = (name: UniversalAdapterName): string => `@agent-bus/${name}-mcp`;
const serverFile = (target: string): string => path.join(target, "server.mjs");
const inboxHookFile = (target: string): string => path.join(target, "inbox-hook.mjs");
const configFile = (target: string): string => path.join(target, "config.json");
const configSnapshotFile = (target: string): string => path.join(target, "config-snapshot.json");

/** The harness config file's exact bytes before install and as installed, so uninstall can restore them untouched. */
interface ConfigSnapshot {
  originalExists: boolean;
  original: string;
  installed: string;
  /** Grok: present when this install turned leader mode on; `replaced` is the `use_leader = false` line it replaced. */
  leader?: { replaced?: string };
}
const argsFor = (name: UniversalAdapterName, target: string, url: string): string[] => [
  serverFile(target), "--harness", name, "--url", url, "--managed-by", "agent-bus",
];

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function readJson(file: string): Record<string, unknown> {
  if (!existsSync(file)) return {};
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw new Error(`Could not parse ${file} (${(error as Error).message}); nothing was changed`);
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`Could not parse ${file} (expected a JSON object); nothing was changed`);
  }
  return value as Record<string, unknown>;
}

/** Where writes to `file` land: its target when it is a link, which stays a link. */
function writePath(file: string): string {
  try {
    if (!lstatSync(file).isSymbolicLink()) return file;
  } catch {
    return file; // Not there yet.
  }
  try {
    return realpathSync(file);
  } catch {
    throw new Error(`${file} is a link to a missing file; nothing was changed. Point it at a file, or replace it with one, and run this again.`);
  }
}

/**
 * Replaces a harness config in one rename, so a reader or a crash sees its old bytes or its new ones, never part: the
 * new bytes go to a temporary file of a fresh name beside it (made only if nothing is there), with its mode, then over
 * it. A link is written through: its target is replaced, and the link stays. Within an install, the temporary file's
 * name is added to the transaction's `journal` before the file is made, so recovery removes exactly that file.
 */
function replaceFile(file: string, data: string | Uint8Array, journal?: string): void {
  const dest = writePath(file);
  mkdirSync(path.dirname(dest), { recursive: true });
  const temp = `${dest}.agent-hub-tmp-${process.pid}-${randomUUID()}`;
  if (journal) appendFileSync(journal, `${temp}\n`);
  const mode = existsSync(dest) ? statSync(dest).mode & 0o7777 : undefined;
  let made = false;
  try {
    writeFileSync(temp, data, { mode: mode ?? 0o666, flag: "wx" });
    made = true;
    if (mode !== undefined) chmodSync(temp, mode);
    renameSync(temp, dest);
  } catch (error) {
    if (made) rmSync(temp, { force: true });
    throw error;
  }
}

/** In a transaction folder: the temporary files its config writes made, one path a line, each listed before made. */
const TEMPS = "temps";

/** Removes the temporary files a transaction's journal lists, and only those. */
function clearJournal(tx: string): void {
  const journal = path.join(tx, TEMPS);
  if (!existsSync(journal)) return;
  for (const temp of readFileSync(journal, "utf8").split("\n")) if (temp) rmSync(temp, { force: true });
  rmSync(journal, { force: true });
}

/**
 * Removes Agent Hub's server from a JSON config, and the `mcpServers` object with it when that leaves it empty, unless
 * the person had one in `original` (the settings before Agent Hub).
 */
function dropJsonServer(config: Record<string, unknown>, key: string, original?: string): void {
  const servers = object(config[key]);
  delete servers["agent-hub"];
  let hadKey = false;
  try {
    hadKey = original !== undefined && key in object(JSON.parse(original));
  } catch {
    // Not JSON: it had no such key.
  }
  if (Object.keys(servers).length > 0 || hadKey) config[key] = servers;
  else delete config[key];
}

function managedEntry(value: unknown): boolean {
  const args = object(value).args;
  return Array.isArray(args) && args.includes("--managed-by") && args.includes("agent-bus");
}

const QWEN_HOOK_MARKER = "--managed-by agent-bus";

/** Agent Hub's hook: the shell-form command it writes, or the exec form (`args`) installed before 24 Nov. */
function managedQwenHook(hook: unknown): boolean {
  const command = object(hook).command;
  return managedEntry(hook) || (typeof command === "string" && command.endsWith(` ${QWEN_HOOK_MARKER}`));
}

const shellQuote = (value: string): string => `'${value.replaceAll("'", `'\\''`)}'`;

/** Whether an MCP entry or hook (`args`, or a shell `command`) runs `file`: the adapter it belongs to. */
function runs(value: unknown, file: string): boolean {
  const { args, command } = object(value);
  return (Array.isArray(args) && args.includes(file)) || (typeof command === "string" && command.includes(shellQuote(file)));
}

/**
 * Removes only Agent Hub's hooks from UserPromptSubmit, one by one: a definition that also holds the person's hooks
 * keeps them, in order, with its other fields; one left with no hooks goes. With `hookFile`, only the hooks that run
 * it (one installation's). Returns whether any was present.
 */
function removeManagedQwenHooks(config: Record<string, unknown>, hookFile?: string): boolean {
  const hooks = object(config.hooks);
  const definitions = hooks.UserPromptSubmit;
  if (!Array.isArray(definitions)) return false;
  const ours = (hook: unknown): boolean => managedQwenHook(hook) && (hookFile === undefined || runs(hook, hookFile));
  let removed = false;
  const kept = definitions.flatMap((definition) => {
    const nested = object(definition).hooks;
    if (!Array.isArray(nested) || !nested.some(ours)) return [definition];
    removed = true;
    const theirs = nested.filter((hook) => !ours(hook));
    return theirs.length > 0 ? [{ ...object(definition), hooks: theirs }] : [];
  });
  if (!removed) return false;
  if (kept.length > 0) hooks.UserPromptSubmit = kept;
  else delete hooks.UserPromptSubmit;
  if (Object.keys(hooks).length > 0) config.hooks = hooks;
  else delete config.hooks;
  return true;
}

function addQwenHook(config: Record<string, unknown>, target: string, url: string): void {
  removeManagedQwenHooks(config);
  const hooks = object(config.hooks);
  const definitions = Array.isArray(hooks.UserPromptSubmit) ? hooks.UserPromptSubmit : [];
  definitions.push({
    hooks: [{
      type: "command",
      // Shell form: Qwen Code 0.28 ignores `args` (exec form exists only in the 1.0 previews), and both run this.
      command: [jsRuntime(), inboxHookFile(target), "--harness", "qwen", "--url", url].map(shellQuote).join(" ") + ` ${QWEN_HOOK_MARKER}`,
      timeout: 15,
      statusMessage: "Checking Agent Hub Inbox",
    }],
  });
  hooks.UserPromptSubmit = definitions;
  config.hooks = hooks;
}

const jsonText = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;

function readConfigSnapshot(target: string): ConfigSnapshot | undefined {
  try {
    const value = JSON.parse(readFileSync(configSnapshotFile(target), "utf8")) as Partial<ConfigSnapshot>;
    return typeof value.originalExists === "boolean" && typeof value.original === "string" && typeof value.installed === "string"
      ? value as ConfigSnapshot
      : undefined;
  } catch {
    return undefined;
  }
}

/** What a JSON (Qwen) install will write, worked out and checked before anything is built or written. */
interface JsonPlan {
  file: string;
  record: ConfigSnapshot;
  config: Record<string, unknown>;
}

function planJsonEntry(name: UniversalAdapterName, definition: Definition, target: string, url: string, previous?: ConfigSnapshot): JsonPlan {
  const file = definition.config!;
  const existed = existsSync(file);
  const before = existed ? readFileSync(file, "utf8") : "";
  const config = readJson(file);
  const servers = object(config[definition.key!]);
  if (servers["agent-hub"] !== undefined && !managedEntry(servers["agent-hub"])) {
    throw new Error(`${file} already has an agent-hub MCP server not written by Agent Hub; not replacing it`);
  }
  const hadManagedEntry = managedEntry(servers["agent-hub"]);
  const hadManagedHook = name === "qwen" && removeManagedQwenHooks(config);
  let originalExists = existed;
  let original = before;
  if (previous && before === previous.installed) {
    originalExists = previous.originalExists;
    original = previous.original;
  } else if (hadManagedEntry || hadManagedHook) {
    // An orphaned or edited prior install has no exact usable snapshot. Preserve its current user settings, but not
    // stale Agent Hub entries that this install replaces.
    if (hadManagedEntry) dropJsonServer(config, definition.key!, previous?.original);
    original = jsonText(config);
  }
  config[definition.key!] = { ...object(config[definition.key!]), "agent-hub": { command: jsRuntime(), args: argsFor(name, target, url) } };
  if (name === "qwen") addQwenHook(config, target, url);
  return { file, config, record: { originalExists, original, installed: jsonText(config) } };
}

function writeJsonEntry(plan: JsonPlan, snapshot: string, journal: string): void {
  // The snapshot first: a settings file is never left edited without the record that undoes the edit.
  writePrivateJson(snapshot, plan.record);
  replaceFile(plan.file, jsonText(plan.config), journal);
}

/**
 * Takes the installation at `target` out of a JSON config: only the entry and hooks that run its files. Its snapshot
 * is applied only while the active entry runs its server: a copy of an adapter folder carries the same snapshot.
 */
function removeJsonEntry(definition: Definition, target: string, snapshot: ConfigSnapshot | undefined, journal: string): boolean {
  const file = definition.config!;
  if (!existsSync(file)) return false;
  const current = readFileSync(file, "utf8");
  const config = readJson(file);
  const entry = object(config[definition.key!])["agent-hub"];
  const hadManagedEntry = managedEntry(entry) && runs(entry, serverFile(target));
  if (hadManagedEntry && snapshot && current === snapshot.installed) {
    if (snapshot.originalExists) replaceFile(file, snapshot.original, journal);
    else rmSync(file);
    return true;
  }
  const hadManagedHook = definition.command === "qwen" && removeManagedQwenHooks(config, inboxHookFile(target));
  if (!hadManagedEntry && !hadManagedHook) return false;
  if (hadManagedEntry) dropJsonServer(config, definition.key!, snapshot?.original);
  replaceFile(file, jsonText(config), journal);
  return true;
}

const GROK_BEGIN = "# agent-bus:grok begin";
const GROK_END = "# agent-bus:grok end";
/** Agent Hub's block; each line may end with LF or CRLF. `$1`: the line break ending the line before it. */
const GROK_BLOCK = /(\r?\n)?(?:\r?\n)*# agent-bus:grok begin\r?\n[\s\S]*?# agent-bus:grok end(?:\r?\n)?/g;
/** Marks the `use_leader = true` line an install wrote, and a `[cli]` header it added because the file had none. */
const LEADER_MARK = "# agent-bus:grok leader";
const LEADER_LINE = new RegExp(`^\\s*(?:cli\\s*\\.\\s*)?use_leader\\s*=\\s*true\\s*${LEADER_MARK}\\s*$`);
const LEADER_HEADER = new RegExp(`^\\s*\\[\\s*cli\\s*\\]\\s*${LEADER_MARK}\\s*$`);

/**
 * Removes Agent Hub's MCP block, leaving the line break that ended the line before it, so the settings on either side
 * stay on their own lines and every other line keeps its own line ending. Installs before 27 Nov kept a `[cli]` table
 * at the end of the block; the person's keys there survive as their own `[cli]` table, and only an unchanged
 * `use_leader = true` (Agent Hub's) goes.
 */
function stripGrokBlock(text: string): string {
  return text.replace(GROK_BLOCK, (block, before: string | undefined) => {
    const eol = before ?? "\n";
    const cli = /\r?\n\[cli\]\r?\n([\s\S]*?)# agent-bus:grok end/.exec(block);
    const kept = cli?.[1]!.split(/\r?\n/).filter((line) => line.trim() !== "" && line.trim() !== "use_leader = true") ?? [];
    return kept.length ? `${eol}${eol}[cli]${eol}${kept.join(eol)}${eol}` : eol;
  });
}

const BY_HAND = "If Grok reads it fine, add the [mcp_servers.agent-hub] block by hand (see docs/harnesses/universal-mcp.md).";

type Toml = Record<string, unknown>;

/**
 * Parses `text` with Bun, or throws so nothing is written: Agent Hub never leaves a config.toml it cannot read. Bun's
 * parser may reject a file Grok reads, so the message says so instead of calling the file invalid.
 */
function parseToml(text: string, subject: string, hint: string): Toml {
  try {
    return Bun.TOML.parse(text) as Toml;
  } catch (error) {
    throw new Error(`Bun could not parse ${subject} (${error instanceof Error ? error.message : String(error)}); nothing was changed. ${hint}`);
  }
}

/** `cli.use_leader` as Grok reads it. */
const leaderOf = (config: Toml): unknown => object(config.cli).use_leader;

/**
 * A parsed config without the two values Agent Hub may change: its MCP server and `cli.use_leader`. Copies only the
 * two tables it edits: TOML dates parse to Temporal objects, which structuredClone cannot copy.
 */
function withoutOurs(config: Toml): Toml {
  const copy: Toml = { ...config };
  for (const [table, key] of [["mcp_servers", "agent-hub"], ["cli", "use_leader"]] as const) {
    if (copy[table] === undefined) continue;
    const rest = { ...object(copy[table]) };
    delete rest[key];
    if (Object.keys(rest).length > 0) copy[table] = rest;
    else delete copy[table];
  }
  return copy;
}

/** The index just past the TOML string starting at `start` (basic, literal, or their multi-line forms); -1 if open. */
function skipTomlString(line: string, start: number): number {
  const quote = line[start]!;
  const triple = quote.repeat(3);
  if (line.startsWith(triple, start)) {
    let end = line.indexOf(triple, start + 3);
    if (quote === '"') while (end > 0 && line[end - 1] === "\\") end = line.indexOf(triple, end + 1);
    if (end < 0) return -1;
    end += 3;
    for (let extra = 0; extra < 2 && line[end] === quote; extra++) end++; // it may end in up to two more quotes
    return end;
  }
  for (let at = start + 1; at < line.length; at++) {
    if (quote === '"' && line[at] === "\\") at++;
    else if (line[at] === quote) return at + 1;
  }
  return -1;
}

/**
 * `line` (`cli = { … }`) with leader mode on, every other token kept verbatim: the `use_leader` value directly inside
 * cli's braces becomes `true`, or `use_leader = true` goes first in them. Reads the inline table token by token, so
 * strings and nested tables are left alone. Undefined when the line is not a one-line inline table this can read.
 */
function inlineLeaderLine(line: string): string | undefined {
  const head = new RegExp(`^\\s*${tomlKey("cli")}\\s*=\\s*\\{`).exec(line);
  if (!head) return undefined;
  const open = head[0].length - 1;
  const pairs: Array<[number, number]> = [];
  let pairStart = open + 1;
  let depth = 0;
  let close = -1;
  for (let at = open; at < line.length && close < 0; at++) {
    const char = line[at]!;
    if (char === '"' || char === "'") {
      const end = skipTomlString(line, at);
      if (end < 0) return undefined;
      at = end - 1;
    } else if (char === "#") return undefined;
    else if (char === "{" || char === "[") depth++;
    else if (char === "}" || char === "]") {
      depth--;
      if (depth === 0) {
        pairs.push([pairStart, at]);
        close = at;
      }
    } else if (char === "," && depth === 1) {
      pairs.push([pairStart, at]);
      pairStart = at + 1;
    }
  }
  if (close < 0) return undefined;
  const setting = new RegExp(`^(\\s*${tomlKey("use_leader")}\\s*=\\s*)(.*?)(\\s*)$`);
  for (const [start, end] of pairs) {
    const pair = setting.exec(line.slice(start, end));
    if (pair) return `${line.slice(0, start)}${pair[1]}true${pair[3]}${line.slice(end)}`;
  }
  const inner = line.slice(open + 1, close);
  if (inner.trim() === "") return `${line.slice(0, open)}{ use_leader = true }${line.slice(close + 1)}`;
  return `${line.slice(0, open + 1)} use_leader = true,${/^\s/.test(inner) ? "" : " "}${line.slice(open + 1)}`;
}

/**
 * What to tell a person whose `cli` is an inline table (line `index` of `base`): the line to write, checked to parse to
 * the same config with only `cli.use_leader` changed, to true; or, when there is no such line, the key to set.
 */
function inlineLeaderEdit(base: string, parsedBase: Toml, index: number): string {
  const lines = base.split("\n");
  const line = inlineLeaderLine(lines[index]!);
  if (line !== undefined) {
    lines[index] = line;
    try {
      const after = Bun.TOML.parse(lines.join("\n")) as Toml;
      if (leaderOf(after) === true && Bun.deepEquals(withoutOurs(parsedBase), withoutOurs(after))) {
        return `change that line to \`${line.trim()}\``;
      }
    } catch {
      // Falls through to the key to set.
    }
  }
  return "inside cli = { … } set use_leader = true";
}

/**
 * Throws unless the edited config differs from the one before only where Agent Hub meant to change it: its MCP server
 * there (install) or gone (uninstall), `cli.use_leader` equal to `leader.value` (null: not checked), all else equal.
 */
function checkGrokEdit(file: string, before: Toml, after: Toml, server: boolean, leader: { value: unknown } | null, hint: string): void {
  const ok = Bun.deepEquals(withoutOurs(before), withoutOurs(after))
    && (object(after.mcp_servers)["agent-hub"] !== undefined) === server
    && (leader === null || leaderOf(after) === leader.value);
  if (!ok) throw new Error(`Agent Hub could not edit ${file} without changing other settings; nothing was changed. ${hint}`);
}

/** A TOML key as a regex: bare, "basic-quoted" or 'literal-quoted'. */
const tomlKey = (name: string): string => `(?:${name}|"${name}"|'${name}')`;
const CLI_FALSE = new RegExp(`^\\s*${tomlKey("use_leader")}\\s*=\\s*false\\b`);
const ROOT_FALSE = new RegExp(`^\\s*${tomlKey("cli")}\\s*\\.\\s*${tomlKey("use_leader")}\\s*=\\s*false\\b`);
const ROOT_DOTTED = new RegExp(`^\\s*${tomlKey("cli")}\\s*\\.`);
const ROOT_INLINE = new RegExp(`^\\s*${tomlKey("cli")}\\s*=`);

/**
 * Where to edit Grok's `use_leader` in a config.toml (line numbers), read line by line, skipping multi-line strings.
 * Only for placing the edit: the value Grok sees comes from the parsed file, and every edit is checked against it.
 */
interface LeaderScan {
  /** The `[cli]` header line. */
  cliHeader?: number;
  /** A `use_leader = false` line: under `[cli]`, or a root `cli.use_leader = false`. */
  falseLine?: number;
  falseDotted?: boolean;
  /** The last root `cli.KEY = …` line: `cli` is then a dotted-key table and must not get a `[cli]` header. */
  rootDotted?: number;
  /** `cli = { … }` at the root: an inline table, which cannot take another key. */
  inline?: number;
}

function scanLeader(text: string): LeaderScan {
  const scan: LeaderScan = {};
  let table: string | undefined = "";
  let inString: string | undefined;
  text.split("\n").forEach((line, i) => {
    const quotes = line.match(/"""|'''/g) ?? [];
    if (inString) {
      if (quotes.filter((quote) => quote === inString).length % 2 === 1) inString = undefined;
      return;
    }
    const opening = quotes[0];
    if (opening && quotes.filter((quote) => quote === opening).length % 2 === 1) inString = opening;
    if (/^\s*\[\[/.test(line)) {
      table = undefined;
      return;
    }
    const header = /^\s*\[([^\[\]]+)\]\s*(?:#[^\n]*)?$/.exec(line);
    if (header) {
      table = header[1]!.split(".").map((part) => part.trim().replace(/^"(.*)"$|^'(.*)'$/, "$1$2")).join(".");
      if (table === "cli") scan.cliHeader ??= i;
      return;
    }
    if (table === "cli" ? CLI_FALSE.test(line) : table === "" && ROOT_FALSE.test(line)) {
      scan.falseLine = i;
      scan.falseDotted = table === "";
    }
    if (table === "" && ROOT_DOTTED.test(line)) scan.rootDotted = i;
    if (table === "" && ROOT_INLINE.test(line)) scan.inline = i;
  });
  return scan;
}

/**
 * Sets `use_leader = true` in the user's own `[cli]` table (or root `cli.` keys) when there is one; otherwise adds a
 * `[cli]` table at the end of the file, outside the MCP block, so keys the person adds to it later stay theirs. The
 * file stays valid TOML. `inline`: `cli` is an inline table (`cli = {…}`), which takes no further key; its line number.
 */
function setLeader(text: string): { text: string; replaced?: string } | { inline: number } {
  const scan = scanLeader(text);
  // Lines are split on LF: a CRLF line keeps its CR, and a line written here ends like the line it replaces or follows.
  const lines = text.split("\n");
  const cr = (line: string): string => (line.endsWith("\r") ? "\r" : "");
  if (scan.falseLine !== undefined) {
    const replaced = lines[scan.falseLine]!;
    lines[scan.falseLine] = `${/^\s*/.exec(replaced)![0]}${scan.falseDotted ? "cli." : ""}use_leader = true ${LEADER_MARK}${cr(replaced)}`;
    return { text: lines.join("\n"), replaced };
  }
  if (scan.inline !== undefined) return { inline: scan.inline };
  if (scan.cliHeader !== undefined) lines.splice(scan.cliHeader + 1, 0, `use_leader = true ${LEADER_MARK}${cr(lines[scan.cliHeader]!)}`);
  else if (scan.rootDotted !== undefined) lines.splice(scan.rootDotted + 1, 0, `cli.use_leader = true ${LEADER_MARK}${cr(lines[scan.rootDotted]!)}`);
  else {
    const eol = usesCrlf(text) ? "\r\n" : "\n";
    return { text: `${text}${text && !text.endsWith("\n") ? eol : ""}${text ? eol : ""}[cli] ${LEADER_MARK}${eol}use_leader = true ${LEADER_MARK}${eol}` };
  }
  return { text: lines.join("\n") };
}

/**
 * Takes back the `use_leader = true` line an install wrote, if it is still there and still true: puts back the line it
 * replaced, or removes it, and then the `[cli]` header the install added if the person put nothing under it.
 */
function revertLeader(text: string, replaced?: string): string {
  const lines = text.split("\n");
  const index = lines.findIndex((line) => LEADER_LINE.test(line));
  if (index < 0) return text;
  if (replaced === undefined) lines.splice(index, 1);
  // The line it replaced, ending as the line there now does (the file may have changed line endings since).
  else lines[index] = `${replaced.replace(/\r$/, "")}${lines[index]!.endsWith("\r") ? "\r" : ""}`;
  const header = lines.findIndex((line) => LEADER_HEADER.test(line));
  if (header >= 0) {
    let end = header + 1;
    while (end < lines.length && lines[end]!.trim() === "") end++;
    if (end === lines.length || /^\s*\[/.test(lines[end]!)) {
      let start = header;
      // At the end of the file, the blank line that separated the table goes too.
      if (end === lines.length) while (start > 0 && lines[start - 1]!.trim() === "") start--;
      lines.splice(start, end - start, ...(end === lines.length && start > 0 ? [""] : []));
    }
  }
  return lines.join("\n");
}

const leaderLater = (file: string): string =>
  `To turn it on later: agent-hub install grok --leader, start Grok with grok --leader, or set use_leader = true under [cli] in ${file}.`;

/** Asks a yes/no question on the terminal (/dev/tty, so it works under `curl | sh` too); undefined when there is none. */
function askTerminal(lines: string[], question: string): boolean | undefined {
  if (!process.stdin.isTTY && !process.stdout.isTTY && !process.stderr.isTTY) return undefined;
  let fd: number;
  try {
    fd = openSync("/dev/tty", "r+");
  } catch {
    return undefined;
  }
  try {
    writeSync(fd, `${lines.join("\n")}\n${question} [y/N] `);
    const buffer = Buffer.alloc(256);
    let answer = "";
    while (!answer.includes("\n")) {
      const read = readSync(fd, buffer, 0, buffer.length, null);
      if (read <= 0) break;
      answer += buffer.toString("utf8", 0, read);
    }
    return /^\s*y/i.test(answer);
  } finally {
    closeSync(fd);
  }
}

/** What a Grok install will write, worked out before anything is written. */
interface GrokPlan {
  file: string;
  /** The config to write the MCP block after: the current file without the block, leader setting already applied. */
  base: string;
  /** The file's line breaks are mostly CRLF: the lines Agent Hub adds end with CRLF too. */
  crlf: boolean;
  /** The current file, parsed: the install may change only Agent Hub's server and `cli.use_leader` in it. */
  parsed: Toml;
  /** `cli.use_leader` the written file must have. */
  leaderValue: unknown;
  /** What uninstall restores when the file is untouched since this install: the config without any of our changes. */
  originalExists: boolean;
  original: string;
  /** Present while a `use_leader = true` line in the file is Agent Hub's: the record uninstall reverts it with. */
  leader?: { replaced?: string };
  /** This install turned leader mode on. */
  turnedOn?: boolean;
}

/**
 * Whether most line breaks in `text` are CRLF (a file edited on Windows): lines Agent Hub adds then end with CRLF.
 * Markers and settings are found whatever each line ends with, and every other line keeps its own ending.
 */
const usesCrlf = (text: string): boolean => (text.match(/\r\n/g)?.length ?? 0) > (text.match(/(?:^|[^\r])\n/g)?.length ?? 0);

/** Whether a config.toml text has an Agent Hub block whose parsed server runs `file`. */
function blockRuns(text: string, file: string): boolean {
  return (text.match(GROK_BLOCK) ?? []).some((block) => {
    try {
      return runs(object((Bun.TOML.parse(block) as Toml).mcp_servers)["agent-hub"], file);
    } catch {
      return false;
    }
  });
}

/**
 * Grok reads MCP servers from `[mcp_servers.<name>]` in its config.toml. A plugin under ~/.grok/plugins is not enough:
 * user plugins start disabled (seen with grok 1.0.45, 24 Nov). It wakes for Hub messages only in leader mode, which
 * changes how every Grok session on the machine runs, so the person decides: asked on a terminal, else `--leader`.
 * The leader setting lives in the person's `[cli]` table, never in the MCP block, and is read from the file as it is
 * now: a value the person changed since an earlier install is theirs.
 */
function planGrok(definition: Definition, opts: UniversalInstallOptions, previous?: ConfigSnapshot, decided?: boolean): GrokPlan {
  // Planned twice: once to ask and check before building, again (`decided`: the answer) from the file after it.
  const say = decided === undefined ? (text: string): void => console.log(text) : (): void => {};
  const file = definition.config!;
  const existed = existsSync(file);
  const raw = existed ? readFileSync(file, "utf8") : "";
  const crlf = usesCrlf(raw);
  const before = raw;
  const parsed = parseToml(raw, file, BY_HAND);
  const stripped = stripGrokBlock(before);
  const base = stripped !== before && stripped.trim() === "" ? "" : stripped;
  const parsedBase = parseToml(base, file, BY_HAND);
  if (object(parsedBase.mcp_servers)["agent-hub"] !== undefined) {
    throw new Error(`${file} already has an agent-hub MCP server not written by Agent Hub; not replacing it`);
  }
  const untouched = previous !== undefined && raw === previous.installed;
  const ours = base.split("\n").some((line) => LEADER_LINE.test(line));
  const value = leaderOf(parsedBase);
  const plan: GrokPlan = {
    file,
    base,
    crlf,
    parsed,
    leaderValue: value,
    originalExists: untouched ? previous.originalExists : existed,
    original: untouched ? previous.original : ours ? revertLeader(base, previous?.leader?.replaced) : base,
    ...(ours ? { leader: { replaced: previous?.leader?.replaced } } : {}),
  };
  if (value === true) {
    say(`Grok leader mode is already on in ${file}, so Grok wakes for Agent Hub messages.`);
    return plan;
  }
  if (value === undefined && previous?.leader && leaderOf(parsed) === true) {
    // An install before 27 Nov kept the setting inside the MCP block; it moves to the person's config, still on.
    const set = setLeader(base);
    if ("text" in set) {
      say(`Grok leader mode is already on in ${file}, so Grok wakes for Agent Hub messages.`);
      return { ...plan, base: set.text, leaderValue: true, leader: {} };
    }
  }
  const turnOn = decided ?? opts.leader ?? askTerminal([
    "Grok wakes for Agent Hub messages only in leader mode, and it is off.",
    "In leader mode one Grok process, the leader, owns every Grok session on this machine.",
  ], `Turn on leader mode in ${file}?`);
  if (turnOn === undefined) {
    say(`Grok leader mode is off, so Grok reads Agent Hub messages only when it next calls message-bus. ${leaderLater(file)}`);
    return plan;
  }
  if (!turnOn) {
    say(`Leaving Grok leader mode off. ${leaderLater(file)}`);
    return plan;
  }
  const set = setLeader(base);
  if ("inline" in set) {
    // Asked for and not possible: fail, never install with leader mode silently still off.
    throw new Error(
      `${file} sets cli as an inline table, which Agent Hub does not edit; nothing was changed. To turn leader mode on, ` +
        `${inlineLeaderEdit(base, parsedBase, set.inline)}, then run this again, or start Grok with grok --leader.`,
    );
  }
  return { ...plan, base: set.text, leaderValue: true, leader: { replaced: set.replaced }, turnedOn: true };
}

/**
 * The config.toml this install writes, checked before anything is written: Bun parses it, it has Agent Hub's server
 * and the intended `cli.use_leader`, and every other value is as it was.
 */
function grokInstalled(name: UniversalAdapterName, plan: GrokPlan, target: string, url: string): string {
  const { file, base } = plan;
  const args = argsFor(name, target, url).map((value) => JSON.stringify(value)).join(", ");
  const eol = plan.crlf ? "\r\n" : "\n";
  const body = [GROK_BEGIN, "[mcp_servers.agent-hub]", `command = ${JSON.stringify(jsRuntime())}`, `args = [${args}]`, GROK_END, ""].join(eol);
  const installed = `${base}${base && !base.endsWith("\n") ? eol : ""}${base ? eol : ""}${body}`;
  const after = parseToml(installed, `${file} with Agent Hub's block added`, BY_HAND);
  checkGrokEdit(file, plan.parsed, after, true, { value: plan.leaderValue }, BY_HAND);
  return installed;
}

function writeGrokEntry(plan: GrokPlan, installed: string, snapshot: string, journal: string): void {
  const { file, originalExists, original, leader } = plan;
  writePrivateJson(snapshot, { originalExists, original, installed, ...(leader ? { leader } : {}) });
  replaceFile(file, installed, journal);
}

/**
 * Takes the installation at `target` out of config.toml: its block, only when the block's parsed server runs this
 * target's server.mjs, and its leader line. With no block, the snapshot is used only if what it installed ran this
 * target (a copy of an adapter folder carries another's). Either line ending; the file keeps its own.
 */
function removeGrokEntry(definition: Definition, target: string, snapshot: ConfigSnapshot | undefined, journal: string): boolean {
  const file = definition.config!;
  if (!existsSync(file)) return false;
  const raw = readFileSync(file, "utf8");
  const current = raw;
  const server = serverFile(target);
  // Another installation's block, or (with no block) its snapshot and leader line, is not this uninstall's to take.
  const hasBlock = (current.match(GROK_BLOCK) ?? []).length > 0;
  if (hasBlock ? !blockRuns(current, server) : !(snapshot && blockRuns(snapshot.installed, server))) return false;
  if (snapshot && raw === snapshot.installed) {
    if (snapshot.originalExists) replaceFile(file, snapshot.original, journal);
    else rmSync(file);
    return true;
  }
  // Edited since install: the user's changes stay; only Agent Hub's block and its own unchanged leader line go. A file
  // with neither is left byte for byte, and a hand-written [mcp_servers.agent-hub] (no markers) stays.
  const withoutBlock = stripGrokBlock(current);
  const stripped = revertLeader(withoutBlock, snapshot?.leader?.replaced);
  if (stripped === current) return false;
  const cleaned = withoutBlock === current ? stripped : stripped.replace(/(\r?\n)(?:\r?\n)*$/, "$1");
  let parsed: Toml | undefined;
  try {
    parsed = Bun.TOML.parse(raw) as Toml;
  } catch {
    // Already unreadable: removing Agent Hub's lines cannot make it worse.
  }
  if (parsed) {
    const hint = `If Grok reads it fine, delete the lines from "${GROK_BEGIN}" to "${GROK_END}" by hand.`;
    const handWritten = withoutBlock === current && object(parsed.mcp_servers)["agent-hub"] !== undefined;
    checkGrokEdit(file, parsed, parseToml(cleaned, `${file} with Agent Hub's block removed`, hint), handWritten, null, hint);
  }
  replaceFile(file, /^\r?\n$/.test(cleaned) ? "" : cleaned, journal);
  return true;
}

/** A planned, checked harness config edit, written together with the snapshot that undoes it. */
interface ConfigEdit {
  file: string;
  /** The config's bytes once written. */
  published: string;
  turnedOn?: boolean;
  write(snapshot: string, journal: string): void;
}

/**
 * Inside a transaction folder an install or uninstall made (`<target>.agent-hub-tx-XXXXXX`): marks it, and only it, as
 * removable. Holds the process's pid.
 */
const TX_MARK = ".agent-hub-tx";
/** In an uninstall's transaction folder: the adapter it is deleting, moved there in one rename. */
const REMOVED = "removed";
/** In a transaction folder: the harness config's exact bytes before the install edited it. */
const SETTINGS_BEFORE = "settings-before.json";

interface SettingsBefore {
  file: string;
  existed: boolean;
  /** base64 of the exact bytes. */
  bytes: string;
}

/** The bytes a transaction folder kept from before its install edited the config; undefined if unreadable. */
function settingsBefore(tx: string): SettingsBefore | undefined {
  try {
    const value = JSON.parse(readFileSync(path.join(tx, SETTINGS_BEFORE), "utf8")) as Partial<SettingsBefore>;
    return typeof value.file === "string" && typeof value.existed === "boolean" && typeof value.bytes === "string"
      ? value as SettingsBefore
      : undefined;
  } catch {
    return undefined;
  }
}

/** Makes a transaction folder beside `target`, marked as this process's, for its journal and the adapters it moves. */
function openTransaction(target: string): string {
  mkdirSync(path.dirname(target), { recursive: true });
  const tx = mkdtempSync(`${target}.agent-hub-tx-`);
  chmodSync(tx, 0o700);
  writeFileSync(path.join(tx, TX_MARK), String(process.pid));
  return tx;
}

/**
 * Deletes a transaction folder, its marker last: a run killed while deleting it leaves the rest marked, for the next
 * install or uninstall to finish deleting, never an unmarked part of an adapter that nothing would remove.
 */
function removeTransaction(tx: string): void {
  for (const entry of readdirSync(tx)) if (entry !== TX_MARK) rmSync(path.join(tx, entry), { recursive: true, force: true });
  rmSync(tx, { recursive: true, force: true });
}

/**
 * Clears what an earlier, interrupted install or uninstall of `target` left: transaction folders carrying the marker
 * whose process is gone, with the temporary config files their journals list and an adapter an uninstall had moved
 * there to delete. The working adapter, if an install had already moved it into its folder, goes back first. An
 * install that had staged its config edit (a snapshot in `new`) but not put its adapter in place is rolled back: the
 * config goes back to its bytes from before when it still holds exactly what that install wrote. A config that is
 * neither those bytes nor what the install wrote was changed by someone since: it stays as it is, and the folder is
 * retired, holding only those earlier bytes for the person, so no later run acts on it again.
 */
function recoverTransactions(target: string, owner: string): void {
  const parent = path.dirname(target);
  const prefix = `${path.basename(target)}.agent-hub-tx-`;
  for (const entry of existsSync(parent) ? readdirSync(parent) : []) {
    const tx = path.join(parent, entry);
    if (!entry.startsWith(prefix) || !existsSync(path.join(tx, TX_MARK))) continue;
    const pid = Number(readFileSync(path.join(tx, TX_MARK), "utf8"));
    if (pid !== process.pid && alive(pid)) continue; // Another install of this harness is running.
    const previous = path.join(tx, "previous");
    if (!existsSync(target) && manifestName(manifest(previous)) === owner) renameSync(previous, target);
    clearJournal(tx);
    const staged = path.join(tx, "new");
    // The install writes the earlier bytes, then the snapshot, then the config: no snapshot, no edit to undo.
    const written = existsSync(staged) ? readConfigSnapshot(staged) : undefined;
    const before = written && existsSync(path.join(tx, SETTINGS_BEFORE)) ? settingsBefore(tx) : undefined;
    let retire = false;
    if (written && before) {
      const live = existsSync(before.file) ? readFileSync(before.file) : undefined;
      const original = before.existed ? Buffer.from(before.bytes, "base64") : undefined;
      const unchanged = original === undefined ? live === undefined : live?.equals(original) === true;
      if (!unchanged && live?.equals(Buffer.from(written.installed)) === true) {
        if (original === undefined) rmSync(before.file);
        else replaceFile(before.file, original, path.join(tx, TEMPS));
      } else if (!unchanged) {
        retire = true;
      }
    }
    if (!retire) {
      removeTransaction(tx);
      continue;
    }
    retireTransaction(tx, before!.file);
  }
}

/**
 * Leaves of a transaction only the config's bytes from before it, when the config changed after the install edited it
 * and that change is someone's: nothing acts on the folder again, and the person is told where those bytes are.
 */
function retireTransaction(tx: string, file: string): void {
  clearJournal(tx);
  for (const left of ["new", "previous", TX_MARK]) rmSync(path.join(tx, left), { recursive: true, force: true });
  console.log(
    `${file} changed after an Agent Hub install that did not finish edited it, so it was left as it is; its bytes from ` +
      `before that install are kept in ${path.join(tx, SETTINGS_BEFORE)} (base64, "bytes"). Delete that folder when done.`,
  );
}

/** The Hub URL the harness actually launches Agent Hub's server with: `--url` in its managed entry. */
function harnessBusUrl(definition: Definition): string | undefined {
  const file = definition.config!;
  if (!existsSync(file)) return undefined;
  let entry: unknown;
  try {
    entry = definition.kind === "json"
      ? object(readJson(file)[definition.key!])["agent-hub"]
      : object((Bun.TOML.parse(readFileSync(file, "utf8")) as Toml).mcp_servers)["agent-hub"];
  } catch {
    return undefined;
  }
  if (!managedEntry(entry)) return undefined;
  const args = object(entry).args as unknown[];
  const url = args[args.indexOf("--url") + 1];
  return args.includes("--url") && typeof url === "string" ? url : undefined;
}

/**
 * One install or uninstall at a time per harness config, held from recovery through the snapshot, the config edit and
 * the adapter swap: two overlapping runs would otherwise each take the other's half-done edit for the person's own.
 */
function configLock<T>(name: UniversalAdapterName, work: () => T): T {
  const config = DEFINITIONS[name].config!;
  const locks = path.join(hubHome(), "locks");
  mkdirSync(locks, { recursive: true });
  const release = acquireLock(path.join(locks, `${name}-${Bun.hash(config).toString(16)}.lock`), `changing ${config}`, 10 * 60_000);
  try {
    const result = work();
    if (result instanceof Promise) return result.finally(release) as T;
    release();
    return result;
  } catch (error) {
    release();
    throw error;
  }
}

export const installUniversal = (name: UniversalAdapterName, opts: UniversalInstallOptions): Promise<void> =>
  configLock(name, () => installTransaction(name, opts));

export const uninstallUniversal = (name: UniversalAdapterName, opts: InstallOptions): Promise<void> =>
  configLock(name, async () => uninstallTransaction(name, opts));

async function installTransaction(name: UniversalAdapterName, opts: UniversalInstallOptions): Promise<void> {
  const definition = DEFINITIONS[name];
  const target = targetDir(name, opts);
  recoverTransactions(target, ownedName(name));
  const owned = manifestName(manifest(target)) === ownedName(name);
  if (existsSync(target) && !owned) throw new Error(`${target} exists and is not the ${ownedName(name)} plugin; not touching it.`);
  const previous = owned ? readConfigSnapshot(target) : undefined;
  const url = installBusUrl(configFile(target), opts.url ?? harnessBusUrl(definition));
  const planEdit = (decided?: boolean): ConfigEdit => {
    writePath(definition.config!); // A link to nothing is refused before anything is planned or written.
    if (definition.kind === "grok") {
      const plan = planGrok(definition, opts, previous, decided);
      const installed = grokInstalled(name, plan, target, url);
      return { file: plan.file, published: installed, turnedOn: plan.turnedOn, write: (snapshot, journal) => writeGrokEntry(plan, installed, snapshot, journal) };
    }
    const plan = planJsonEntry(name, definition, target, url, previous);
    return { file: plan.file, published: plan.record.installed, write: (snapshot, journal) => writeJsonEntry(plan, snapshot, journal) };
  };
  // --build-only builds the adapter alone: the harness config, its leader mode and the snapshot stay as they are.
  // Otherwise the person is asked, and the harness config checked, before anything is built.
  const asked = opts.buildOnly ? undefined : planEdit();
  // Built in a transaction folder of its own beside the installed adapter, which keeps working, with its snapshot,
  // until the new one is complete and the harness config points at it. A failure takes back the config edit and puts
  // the previous adapter back. Only that folder, which this install made and marked, is ever removed.
  const tx = openTransaction(target);
  const staging = path.join(tx, "new");
  const journal = path.join(tx, TEMPS);
  const replaced = path.join(tx, "previous");
  mkdirSync(staging, { mode: 0o700 });
  /** Takes the config edit back if the config still holds it; false when someone changed the config since. */
  let restore: (() => boolean) | undefined;
  let configFileName = "";
  let turnedOn = false;
  try {
    const entries: Array<[string, string]> =
      name === "qwen" ? [["src/server.ts", "server"], ["src/inbox-hook.ts", "inbox-hook"]] : [["src/server.ts", "server"]];
    await bundleForNode(root, staging, entries);
    const { version } = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")) as { version: string };
    writeJson(manifest(staging), { name: ownedName(name), version, private: true });
    writeJson(configFile(staging), { busUrl: url, harness: name });
    writeMetadata(staging, "message-bus", `${definition.title} bridge for Agent Hub.`);
    if (asked) {
      // Planned again from the file as it is now, so a change made while the adapter was building is kept; the
      // person's answer about leader mode stands. The config names the final paths (under `target`).
      const edit = planEdit(asked.turnedOn === true);
      const bytes = existsSync(edit.file) ? readFileSync(edit.file) : undefined;
      // Kept in the transaction folder first, so an install killed after the edit can still be rolled back.
      writePrivateJson(path.join(tx, SETTINGS_BEFORE), { file: edit.file, existed: bytes !== undefined, bytes: bytes?.toString("base64") ?? "" });
      edit.write(configSnapshotFile(staging), journal);
      // Only now is there an edit to take back, and only while the config still holds exactly that edit.
      configFileName = edit.file;
      restore = () => {
        const live = existsSync(edit.file) ? readFileSync(edit.file) : undefined;
        if (live?.equals(Buffer.from(edit.published))) {
          if (bytes === undefined) rmSync(edit.file, { force: true });
          else replaceFile(edit.file, bytes, journal);
          return true;
        }
        return bytes === undefined ? live === undefined : live?.equals(bytes) === true;
      };
      turnedOn = edit.turnedOn === true;
    } else if (previous) {
      writePrivateJson(configSnapshotFile(staging), previous);
    }
    if (existsSync(target)) renameSync(target, replaced);
    renameSync(staging, target);
  } catch (error) {
    // Each step back is tried on its own; if either fails the folder stays, marked, for the next run to finish.
    let undone = true;
    let changed = false;
    try {
      if (!existsSync(target) && existsSync(replaced)) renameSync(replaced, target);
    } catch {
      undone = false;
    }
    try {
      changed = restore?.() === false;
    } catch {
      undone = false;
    }
    if (undone && changed) {
      retireTransaction(tx, configFileName);
    } else if (undone) {
      try {
        removeTransaction(tx);
      } catch {
        // Left marked; the next run clears it.
      }
    }
    throw error;
  }
  removeTransaction(tx);
  if (turnedOn) console.log(`Grok leader mode is on: use_leader = true under [cli] in ${definition.config}.`);
  if (asked) console.log(`Installed ${definition.title} Agent Hub adapter in ${target} (Hub ${url}).`);
  else console.log(`Built ${definition.title} Agent Hub adapter in ${target} (Hub ${url}); ${definition.config} not changed (--build-only).`);
}

function uninstallTransaction(name: UniversalAdapterName, opts: InstallOptions): void {
  const definition = DEFINITIONS[name];
  const target = targetDir(name, opts);
  recoverTransactions(target, ownedName(name));
  const owned = manifestName(manifest(target)) === ownedName(name);
  if (existsSync(target) && !owned) throw new Error(`${target} exists and is not the ${ownedName(name)} plugin; not touching it. Nothing was changed.`);
  const snapshot = owned ? readConfigSnapshot(target) : undefined;
  // In a transaction folder of its own, as an install: the config edit lists its temporary file there before making
  // it, and the adapter is moved there in one rename before it is deleted. An uninstall killed partway so leaves no
  // copy of the config beside it, no half-deleted adapter at `target` that the next install refuses as not its own,
  // and the next install or uninstall removes exactly what the folder lists and holds (Codex #37161).
  const tx = openTransaction(target);
  let changed = false;
  try {
    const journal = path.join(tx, TEMPS);
    // Only what belongs to the installation at `target`: another one (another --dir) keeps its entry and hooks.
    changed = definition.kind === "json"
      ? removeJsonEntry(definition, target, snapshot, journal)
      : removeGrokEntry(definition, target, snapshot, journal);
    // The adapter goes only once the config no longer runs it: deleting it first would break the harness.
    if (owned && configRuns(definition, target)) {
      throw new Error(
        `${definition.config} still runs ${serverFile(target)} after Agent Hub took out what it recognises, so ${target} was kept ` +
          `and the harness keeps working. Remove the agent-hub entry from ${definition.config} by hand, then run this again.`,
      );
    }
    if (owned) renameSync(target, path.join(tx, REMOVED));
  } catch (error) {
    try {
      removeTransaction(tx);
    } catch {
      // Left marked; the next run clears it.
    }
    throw error;
  }
  removeTransaction(tx);
  if (owned || changed) console.log(`Removed ${definition.title} Agent Hub adapter.`);
  else console.log(`No ${definition.title} Agent Hub adapter in ${target}, and nothing in ${definition.config} runs one there: nothing removed.`);
}

/** Whether the harness config, as it is now, runs the adapter at `target` (its server, or for Qwen its hook). */
function configRuns(definition: Definition, target: string): boolean {
  const file = definition.config!;
  if (!existsSync(file)) return false;
  // Any mention of its server.mjs: Agent Hub's block, or one Agent Hub does not recognise as its own.
  if (definition.kind === "grok") return readFileSync(file, "utf8").includes(serverFile(target));
  const config = readJson(file);
  const entry = object(config[definition.key!])["agent-hub"];
  return (managedEntry(entry) && runs(entry, serverFile(target))) || removeManagedQwenHooks(config, inboxHookFile(target));
}

export function statusUniversal(name: UniversalAdapterName, opts: InstallOptions): InstallStatus {
  const definition = DEFINITIONS[name];
  const target = targetDir(name, opts);
  const installed = manifestName(manifest(target)) === ownedName(name) && existsSync(serverFile(target));
  const notes: string[] = [];
  if (installed && definition.kind === "json") {
    let config: Record<string, unknown> | undefined;
    try {
      config = readJson(definition.config!);
    } catch (error) {
      notes.push((error as Error).message.replace(/; nothing was changed$/, ""));
    }
    // Entries and hooks that run this target's files: another installation's (another --dir) do not count.
    const entry = config ? object(config[definition.key!])["agent-hub"] : undefined;
    if (config && !(managedEntry(entry) && runs(entry, serverFile(target)))) notes.push(`MCP entry missing from ${definition.config}`);
    if (config && name === "qwen" && !removeManagedQwenHooks(config, inboxHookFile(target))) notes.push(`Inbox hook missing from ${definition.config}`);
  }
  if (installed && definition.kind === "grok") {
    const text = existsSync(definition.config!) ? readFileSync(definition.config!, "utf8") : "";
    let config: Toml | undefined;
    try {
      config = Bun.TOML.parse(text) as Toml;
    } catch {
      notes.push(`Bun could not parse ${definition.config}`);
    }
    if (config && !blockRuns(text, serverFile(target))) notes.push(`MCP entry missing from ${definition.config}`);
    else if (config && leaderOf(config) === true) notes.push("idle wake: leader mode on");
    else if (config) notes.push("no idle wake: leader mode off (agent-hub install grok --leader, or grok --leader)");
  }
  // The URL the harness launches the server with; the bundle's own only when the harness has no managed entry.
  return { installed, where: target, busUrl: harnessBusUrl(definition) ?? configBusUrl(configFile(target)), notes };
}

export const universalDefinition = (name: UniversalAdapterName): Readonly<Definition> => DEFINITIONS[name];
