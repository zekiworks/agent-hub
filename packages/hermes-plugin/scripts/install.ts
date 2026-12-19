// `agent-hub install hermes` (Ümit #33323, #34016): puts this machine's Hermes Agent on the Hub, the steps
// docs/harnesses/hermes.md did by hand. It copies the message-bus plugin into Hermes's plugins folder
// (${HERMES_HOME:-~/.hermes}/plugins/message-bus), enables it, and sets its Hub URL, its name on the Hub and gateway
// injection with `hermes config set`, so Hermes writes its own config. The chat that Hub messages go into
// (settings.session_key) only the person knows: --session-key sets it; without it the plugin does not join, and doctor
// and the installer say how to set it. The gateway loads the plugin at its next start (hermes gateway restart).
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DEFAULT_INSTALL_URL, harnessCli, writeMetadata, type InstallOptions, type InstallStatus } from "../../client/src/install";
import { hubEnv } from "../../protocol/src/home";

const PLUGIN = "message-bus";
const SOURCE = path.resolve(import.meta.dir, "..", PLUGIN);
const KEY = `plugins.entries.${PLUGIN}`;

export interface HermesInstallOptions extends InstallOptions {
  /** The agent's name on the Hub (`--name`): kept from the config when not given, else "hermes". */
  agentName?: string;
  /** The gateway session Hub messages go into (`--session-key`), e.g. agent:main:discord:group:<chat>:<user>. */
  sessionKey?: string;
}

const hermesHome = (): string => path.resolve(process.env.HERMES_HOME || path.join(os.homedir(), ".hermes"));
const pluginFolder = (opts: InstallOptions): string => path.resolve(opts.dir ?? path.join(hermesHome(), "plugins", PLUGIN));

/** The plugin's entry in Hermes's config.yaml: its settings and whether the gateway may inject into a session. */
function entry(): { url?: string; name?: string; sessionKey?: string; injection?: boolean } {
  const file = path.join(hermesHome(), "config.yaml");
  if (!existsSync(file)) return {};
  try {
    const config = Bun.YAML.parse(readFileSync(file, "utf8")) as { plugins?: { entries?: Record<string, unknown> } } | null;
    const mine = (config?.plugins?.entries?.[PLUGIN] ?? {}) as { allow_gateway_injection?: unknown; settings?: Record<string, unknown> };
    const text = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);
    return {
      url: text(mine.settings?.url),
      name: text(mine.settings?.name),
      sessionKey: text(mine.settings?.session_key),
      injection: mine.allow_gateway_injection === true,
    };
  } catch {
    return {};
  }
}

/**
 * The authors this plugin's plugin.yaml has had: this repository's, and the one before it was public (copies made by
 * hand from either are ours to replace). Exactly these: anything else is someone else's folder (Codex #34288).
 */
const AUTHORS = ["agent-hub (github.com/zekiworks/agent-hub, packages/hermes-plugin)", "message-bus (~/code/message-bus/packages/hermes-plugin)"];

/** Whether `dir` holds this plugin: its plugin.yaml names it, by one of its authors. */
function ours(dir: string): boolean {
  try {
    const manifest = Bun.YAML.parse(readFileSync(path.join(dir, "plugin.yaml"), "utf8")) as { name?: unknown; author?: unknown } | null;
    return manifest?.name === PLUGIN && typeof manifest.author === "string" && AUTHORS.includes(manifest.author);
  } catch {
    return false;
  }
}

/** The gateway sessions Hermes knows, the keys --session-key takes (sessions/sessions.json). */
function knownSessions(): string[] {
  try {
    return Object.keys(JSON.parse(readFileSync(path.join(hermesHome(), "sessions", "sessions.json"), "utf8")) as object);
  } catch {
    return [];
  }
}

function sessionHint(): string {
  const known = knownSessions();
  return `set the chat Hub messages go into: agent-hub install hermes --session-key KEY${known.length > 0 ? ` (Hermes knows: ${known.join(", ")})` : ` (the key of a chat with Hermes, once there is one: ${path.join(hermesHome(), "sessions", "sessions.json")})`}`;
}

export async function install(opts: HermesInstallOptions): Promise<void> {
  const target = pluginFolder(opts);
  const hermes = harnessCli("hermes", "Hermes Agent");
  if (!opts.buildOnly && !hermes.present) throw new Error("hermes is not on PATH: install Hermes Agent first (https://github.com/NousResearch/hermes-agent)");
  if (existsSync(target) && !ours(target)) {
    if (!opts.force) throw new Error(`${target} is there and is not the Agent Hub plugin; not touching it (--force moves it aside).`);
    // Out of the plugins folder, where Hermes would find two plugins of that name.
    const aside = path.join(path.dirname(path.dirname(target)), `${PLUGIN}.before-agent-hub-${Date.now()}`);
    renameSync(target, aside);
    console.log(`Moved ${target} aside to ${aside}.`);
  }
  const before = entry();
  const url = (opts.url?.trim() || before.url || hubEnv("URL")?.trim() || DEFAULT_INSTALL_URL).replace(/\/+$/, "");
  const name = opts.agentName?.trim() || before.name || "hermes";
  // The copy is made, and the old plugin kept until the copy is in its place, in folders Hermes never reads as plugins
  // (.install-* and .update-*: hermes_cli/plugin_identity.py) inside the plugins folder itself, so every move is a
  // rename on one filesystem even when plugins/ is a mount or a link elsewhere (Codex #34391). Whatever fails, the
  // plugin that was there stays.
  const plugins = path.dirname(target);
  mkdirSync(plugins, { recursive: true });
  const fresh = mkdtempSync(path.join(plugins, `.install-${PLUGIN}-`));
  let old: string | undefined;
  try {
    cpSync(SOURCE, fresh, { recursive: true, filter: (src) => path.basename(src) !== "__pycache__" });
    writeMetadata(fresh, "hermes", "Hermes Agent plugin that puts this machine's Hermes on Agent Hub.");
    if (existsSync(target)) {
      old = path.join(plugins, `.update-${PLUGIN}-${Date.now()}`);
      renameSync(target, old);
    }
    try {
      renameSync(fresh, target);
    } catch (error) {
      if (old) renameSync(old, target);
      old = undefined;
      throw error;
    }
  } catch (error) {
    rmSync(fresh, { recursive: true, force: true });
    throw error;
  }
  if (old) rmSync(old, { recursive: true, force: true });
  console.log(`Installed the ${PLUGIN} plugin in ${target}.`);
  if (opts.buildOnly) return;
  hermes.must("plugins", "enable", PLUGIN);
  hermes.must("config", "set", `${KEY}.allow_gateway_injection`, "true");
  hermes.must("config", "set", `${KEY}.settings.url`, url);
  hermes.must("config", "set", `${KEY}.settings.name`, name);
  if (opts.sessionKey?.trim()) hermes.must("config", "set", `${KEY}.settings.session_key`, opts.sessionKey.trim());
  console.log(`Hermes joins the Hub at ${url} as ${name} once its gateway restarts: hermes gateway restart (it waits for running turns).`);
  if (!entry().sessionKey) console.log(`Hub messages go nowhere until you ${sessionHint()}.`);
}

export async function uninstall(opts: InstallOptions): Promise<void> {
  const target = pluginFolder(opts);
  if (!existsSync(target)) {
    console.log(`Nothing to remove: ${target} is not there.`);
    return;
  }
  if (!ours(target)) throw new Error(`${target} is not the Agent Hub plugin; not touching it.`);
  const hermes = harnessCli("hermes", "Hermes Agent");
  if (hermes.present) hermes.run("plugins", "disable", PLUGIN);
  rmSync(target, { recursive: true });
  console.log(`Removed ${target}; Hermes leaves the Hub when its gateway restarts (hermes gateway restart). Its settings stay in config.yaml (${KEY}).`);
}

export function status(opts: InstallOptions): InstallStatus {
  const target = pluginFolder(opts);
  if (!existsSync(target)) return { installed: false, where: target, notes: [] };
  const notes: string[] = [];
  if (!ours(target)) notes.push("not the Agent Hub plugin");
  const config = entry();
  if (!config.injection) notes.push(`gateway injection is off: hermes config set ${KEY}.allow_gateway_injection true`);
  if (!config.sessionKey) notes.push(`session_key not set: ${sessionHint()}`);
  return { installed: ours(target), where: target, ...(config.url ? { busUrl: config.url } : {}), notes };
}
