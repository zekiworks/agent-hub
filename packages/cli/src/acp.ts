// `agent-hub acp`: starts a coding tool as an agent of Agent Hub itself, and the host that runs it
// (packages/acp-host; Can #50755). The command only asks and passes on: once it ends, the agent stays.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import path from "node:path";
import type { Writable } from "node:stream";
import { createInterface } from "node:readline/promises";
import { AcpError, AcpTool, AUTH_REQUIRED, pastSessions, type PastSession, type ToolLevel } from "../../acp-host/src/acp";
import { ask, hostPaths, SERVICE_VAR, type HostState } from "../../acp-host/src/host";
import { holderOf } from "../../acp-host/src/holder";
import { TOOLS, type HostedTool } from "../../acp-host/src/tools";
import { agentToken } from "../../client/src/connection";
import { envBusUrl, realFolder } from "../../client/src/runtime";
import { slugifyId } from "../../protocol/src/address";

export const ACP_USAGE = `Usage: agent-hub acp TOOL [--level LEVEL] [--name NAME] [--for PERSON] [--yes] [--url http://HUB:7800]
                         [--continue | --session ID]
       agent-hub acp list
       agent-hub acp open @AGENT
       agent-hub acp stop|start|remove @AGENT
       agent-hub acp allow TOOL [--level LEVEL,LEVEL] [--for PERSON] [--yes]
       agent-hub acp disallow TOOL [--for PERSON]
TOOL is one of ${Object.keys(TOOLS).join(", ")}. It runs in this folder, in Agent Hub: close the terminal and it stays.
--continue: with the last conversation TOOL had here in a terminal; --session: with that one. Close it there first.
allow: the website may start TOOL in this folder, at these levels, for you as an administrator there.`;

const SERVICE = "agent-hub-acp";
const START_MS = 20_000;
const CONFIRM_MS = 15 * 60_000;

const say = (line = ""): void => console.log(line);

export async function runAcp(args: string[]): Promise<number> {
  const [what, ...rest] = args;
  const paths = hostPaths();
  if (what === undefined || what === "--help" || what === "-h") {
    say(ACP_USAGE);
    return what === undefined ? 2 : 0;
  }
  if (what === "list") {
    const state = await ask(paths, { op: "state" }).catch(() => undefined);
    for (const o of state?.offers ?? []) say(`The website may start ${TOOLS[o.tool]?.name ?? o.tool} in ${o.folder}${o.levels.length > 0 ? ` (${o.levels.map((l) => l.id).join(", ")})` : ""}, for @${o.person}`);
    if (!state || state.agents.length === 0) say(state ? "No agents run in Agent Hub on this computer." : "Nothing runs in Agent Hub on this computer.");
    else for (const a of state.agents) say(`@${a.name}  ${a.phase}  ${TOOLS[a.tool]?.name ?? a.tool}${a.level ? `, ${a.level}` : ""}, in ${a.folder}, for @${a.person}${a.paused ? `\n    ${a.paused.replaceAll("\n", "\n    ")}` : ""}`);
    return 0;
  }
  if (what === "stop" || what === "start" || what === "remove") {
    const [name, ...more] = rest;
    if (!name || more.length > 0) throw new Error(`Name the agent: agent-hub acp ${what} @agent`);
    const state = await ask(paths, { op: what === "start" ? "resume" : what, name }).catch((error: NodeJS.ErrnoException) => {
      throw noHost(error);
    });
    const now = state.agents.find((a) => a.name === name.replace(/^@/, "").toLowerCase());
    if (what === "start" && now?.paused) throw new Error(`${name} could not start. ${now.paused}`);
    say({ stop: `${name} is stopped. Messages wait for it: agent-hub acp start ${name}`, start: `${name} runs again.`, remove: `${name} is gone from Agent Hub. Its conversation is still with the tool.` }[what]);
    return 0;
  }
  if (what === "open") {
    const [name, ...more] = rest;
    if (!name || more.length > 0) throw new Error("Name the agent: agent-hub acp open @agent");
    return openAgent(name);
  }
  if (what === "disallow") {
    const [tool, only, person, ...more] = rest;
    if (!tool || (only !== undefined && (only !== "--for" || !person)) || more.length > 0) throw new Error("Name the tool, in its folder: agent-hub acp disallow TOOL [--for PERSON]");
    const folder = realFolder(process.cwd());
    await ask(paths, { op: "disallow", tool, folder, ...(person ? { person: person.replace(/^@/, "").toLowerCase() } : {}) }).catch((error: NodeJS.ErrnoException) => {
      throw noHost(error);
    });
    say(`The website can't start ${TOOLS[tool]?.name ?? tool} in ${folder} any more. Agents that run go on.`);
    return 0;
  }
  const allow = what === "allow";
  const id = (allow ? rest.shift() : what) ?? "";
  const tool = TOOLS[id];
  if (!tool) throw new Error(`Agent Hub can't run "${id}" itself. It can run: ${Object.keys(TOOLS).join(", ")}`);
  const opts: StartOptions = {};
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]!;
    const value = (): string => {
      const v = rest[++i];
      if (v === undefined) throw new Error(`${arg} needs a value`);
      return v;
    };
    if ((arg === "--continue" || arg === "--session") && opts.past) throw new Error("Name one conversation: --continue or --session ID");
    if (arg === "--level") opts.level = value();
    else if (arg === "--continue" && !allow) opts.past = "last";
    else if (arg === "--session" && !allow) opts.past = { id: value() };
    else if (arg === "--name" && !allow) opts.name = value();
    else if (arg === "--for") opts.person = value().replace(/^@/, "").toLowerCase();
    else if (arg === "--url") opts.url = value().replace(/\/+$/, "");
    else if (arg === "--yes") opts.yes = true;
    else throw new Error(`Unknown option "${arg}"\n${ACP_USAGE}`);
  }
  return allow ? allowWebsite(id, tool, opts) : startAgent(id, tool, opts);
}

/** Its conversation in the tool's own window, here; Agent Hub has it back when that is closed. */
async function openAgent(given: string): Promise<number> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error("It opens in a terminal: run this command in one.");
  const paths = hostPaths();
  const state = await ask(paths, { op: "open", name: given, holder: holderOf(process.pid) }).catch((error: NodeJS.ErrnoException) => {
    throw noHost(error);
  });
  const { id, name, tool, command, folder } = state.open!;
  say(`${tool} opens with @${name}'s conversation. Messages wait for it until you close ${tool}.`);
  process.on("SIGINT", () => {}); // The keys are the tool's.
  // The process is there first and becomes the tool only once the host has written down that it has the conversation: if
  // this command ends before that, or the host does not answer, nothing opens (Codex #50987).
  const child = spawn("/bin/sh", ["-c", 'read -r go <&3 || exit 1; exec 3<&-; exec "$@"', "sh", ...command], { cwd: folder, stdio: ["inherit", "inherit", "inherit", "pipe"], env: { ...process.env, AGENT_HUB_HOSTED: "1" } });
  const gate = child.stdio[3] as Writable;
  gate.on("error", () => {}); // It ended first: "exit" says so.
  // The window is closed. A tool that goes on without one (Qwen Code 0.28.4 does) would keep the agent for good.
  process.on("SIGHUP", () => {
    setTimeout(() => child.kill("SIGTERM"), 2000);
    setTimeout(() => child.kill("SIGKILL"), 7000);
  });
  const ended = new Promise<number | Error>((resolve) => child.once("error", resolve).once("exit", (code) => resolve(code ?? 1)));
  const unheld = child.pid === undefined ? undefined : await ask(paths, { op: "held", name, id, holder: holderOf(child.pid) }).then(() => undefined, noHost);
  if (unheld) gate.end();
  else gate.end("go\n");
  const end = await ended;
  const back = await ask(paths, { op: "back", name, id }).then(() => true, () => false);
  say(back ? `@${name} is back in Agent Hub.` : `Agent Hub takes @${name} back by itself.`);
  if (unheld || end instanceof Error) throw new Error(`${tool} was not opened: ${(unheld ?? (end as Error)).message}`);
  return end;
}

const noHost = (error: NodeJS.ErrnoException): Error => (error.code === "ENOENT" || error.code === "ECONNREFUSED" ? new Error("nothing runs in Agent Hub on this computer") : error);

interface StartOptions {
  level?: string;
  name?: string;
  person?: string;
  yes?: boolean;
  url?: string;
  /** Goes on with a conversation from a terminal (Can #51000): the last of this folder, or the one named. */
  past?: "last" | { id: string };
}

/** The tool in this folder: what runs it, and its levels; with `past`, undefined when that conversation is not closed yet. */
async function here(tool: HostedTool, past?: StartOptions["past"]): Promise<{ command: string[]; folder: string; levels: ToolLevel[]; session?: PastSession } | undefined> {
  const program = Bun.which(tool.command[0]!);
  if (!program) throw new Error(`${tool.name} isn't installed here (no "${tool.command[0]}" on the PATH).`);
  const folder = realFolder(process.cwd());
  if (folder === homedir() || folder === "/") throw new Error("Start it in the project's folder: here it could change everything you have.");
  const command = [program, ...tool.command.slice(1)];
  const session = past && (await pastSession(command, folder, tool, past));
  if (session && !(await closedInTerminal(session))) return undefined;
  const { levels, version } = await levelsOf(command, folder, tool, session);
  say(`${tool.name} ${version} in ${folder}`);
  if (version && version !== tool.tried) say(`(Agent Hub was tried with ${tool.tried} of it.)`);
  if (levels.length === 0 && !tool.unasked) throw new Error(`${tool.name} did not say which levels it has. Without one, nobody knows what it would do without asking.`);
  return { command, folder, levels, ...(session ? { session } : {}) };
}

/** For whom it works here, allowed on the website if they have not yet; undefined when they don't. */
async function personFor(opts: StartOptions): Promise<string | undefined> {
  const state = await ask(hostPaths(), { op: "people" });
  const url = state.url ?? opts.url ?? envBusUrl();
  if (opts.url && state.url && opts.url !== state.url) throw new Error(`The agents here are on ${state.url}. Remove them first to use another Hub.`);
  const person = opts.person ?? (state.people.length === 1 ? state.people[0] : undefined);
  if (!person && state.people.length > 1) throw new Error(`Say for whom it works: --for ${state.people.join(" or --for ")}`);
  return person && state.people.includes(person) ? person : pair(url, person);
}

/** `acp allow`: what the website may start is fixed here, at the computer, and nothing else can be started from there. */
async function allowWebsite(id: string, tool: HostedTool, opts: StartOptions): Promise<number> {
  const { command, folder, levels } = (await here(tool))!;
  const asking = levels.filter((l) => !tool.asksNobody.includes(l.id));
  const allowed = opts.level === undefined ? asking : [...new Set(opts.level.split(",").map((given) => levelNamed(tool, levels, given.trim())))];
  // Saved without a level, it would start at the tool's own, whatever that asks.
  if (levels.length > 0 && allowed.length === 0) throw new Error(`Every level of ${tool.name} may act without asking anybody. Name what you want: --level ${levels.map((l) => l.id).join(",")}`);
  const silent = allowed.filter((l) => tool.asksNobody.includes(l.id));
  const risk = silent.length > 0 ? silentRisk(silent) : levels.length === 0 ? tool.unasked : undefined;
  if (risk && !(await sure(risk, opts.yes))) return 1;
  await startHost();
  const person = await personFor(opts);
  if (!person) return 1;
  await ask(hostPaths(), { op: "allow", offer: { person, tool: id, command, folder, path: process.env.PATH ?? "", levels: allowed } });
  say(`\n@${person} can now start ${tool.name} in ${folder} from the website${allowed.length > 0 ? `, at ${allowed.map((l) => l.id).join(" or ")}` : ""}: “+ Agent”, which administrators see.`);
  say(`To take it back, here: agent-hub acp disallow ${id}`);
  return 0;
}

async function startAgent(id: string, tool: HostedTool, opts: StartOptions): Promise<number> {
  const start = await here(tool, opts.past);
  if (!start) return 1;
  const { command, folder, levels, session } = start;
  const chosen = await chooseLevel(tool, levels, opts);
  if (!chosen) return 1;
  const paths = hostPaths();
  await startHost();
  const beside = (await ask(paths, { op: "state" })).agents.filter((a) => a.folder === folder);
  if (beside.length > 0) say(`\n${beside.map((a) => `@${a.name}`).join(" and ")} also ${beside.length > 1 ? "work" : "works"} in this folder. They can overwrite each other's changes.`);

  const person = await personFor(opts);
  if (!person) return 1;
  const name = slugifyId(opts.name?.replace(/^@/, "") ?? `${path.basename(folder)}-${id}`);
  if (!name) throw new Error("Give it a name: --name NAME");
  const before = new Set((await ask(paths, { op: "state" })).agents.map((a) => a.name));
  await ask(paths, { op: "start", agent: { name, person, tool: id, command, folder, path: process.env.PATH ?? "", level: chosen.level, ...(session ? { session: session.id } : {}) } });
  // Up before this says so: what keeps it from starting is said here, not found out later.
  for (const end = Date.now() + START_MS; Date.now() < end; await Bun.sleep(200)) {
    const mine = (await ask(paths, { op: "state" })).agents.find((a) => !before.has(a.name) && a.folder === folder && a.tool === id);
    if (mine?.phase === "paused") throw new Error(`@${mine.name} could not start. ${mine.paused}`);
    if (mine?.phase === "idle") {
      say(`\n@${mine.name} is on Agent Hub. You can close this terminal.`);
      return 0;
    }
  }
  say(`\n@${name} is still starting. See: agent-hub acp list`);
  return 0;
}

/** Runs the tool for a moment, to ask it something. No model runs. */
async function probe<T>(command: string[], folder: string, tool: HostedTool, work: (running: AcpTool) => Promise<T>): Promise<T> {
  const env = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined));
  const nothing = (): void => {};
  const running = new AcpTool(command, folder, { ...env, AGENT_HUB_HOSTED: "1" }, { text: nothing, call: nothing, plan: nothing, level: nothing, ask: async () => undefined, exit: nothing });
  try {
    await running.start();
    return await work(running);
  } catch (error) {
    if (error instanceof AcpError && error.code === AUTH_REQUIRED) throw new Error(`${tool.name} isn't signed in on this computer. Run \`${tool.signIn}\`, then this command again.`);
    throw new Error(`${tool.name} could not be started: ${(error as Error).message}`);
  } finally {
    await running.kill();
  }
}

/** Which conversation `past` means; one that an agent here has is that agent's. */
async function pastSession(command: string[], folder: string, tool: HostedTool, past: NonNullable<StartOptions["past"]>): Promise<PastSession> {
  let known: PastSession[];
  if (tool.past) {
    const listed = spawnSync(command[0]!, tool.past(folder), { cwd: folder, encoding: "utf8" });
    if (listed.status !== 0) throw new Error(`${tool.name} did not list its conversations: ${listed.stderr?.trim() || listed.error?.message || "no answer"}`);
    known = pastSessions(JSON.parse(listed.stdout), folder);
  } else known = await probe(command, folder, tool, (running) => running.sessions());
  const agents = (await ask(hostPaths(), { op: "state" }).catch(() => undefined))?.agents ?? [];
  const holder = (id: string) => agents.find((agent) => agent.session === id);
  const found = past === "last" ? known.find((s) => !holder(s.id)) : (known.find((s) => s.id === past.id) ?? { id: past.id, title: "", at: 0 });
  if (!found) throw new Error(`${tool.name} has no conversation in ${folder} that Agent Hub doesn't have already.`);
  const has = holder(found.id);
  if (has) throw new Error(`@${has.name} has this conversation already.`);
  return found;
}

/** Said before anything touches it: two programs on one conversation mix it up, and a window of its own nobody here sees. */
async function closedInTerminal(session: PastSession): Promise<boolean> {
  say(`It goes on with ${session.title ? `“${session.title}”` : session.id}${session.at ? `, last used ${new Date(session.at).toLocaleString()}` : ""}.`);
  const warning = "If it is still open in a terminal, close it there first: two windows on one conversation mix it up.";
  if (!process.stdin.isTTY) {
    say(warning);
    return true;
  }
  if (/^y(es)?$/i.test(await question(`${warning} Is it closed? [y/N] `))) return true;
  say("Nothing was started.");
  return false;
}

/** The levels of the tool, and of the conversation it is to go on with. */
async function levelsOf(command: string[], folder: string, tool: HostedTool, session?: PastSession): Promise<{ levels: ToolLevel[]; version: string }> {
  return probe(command, folder, tool, async (running) => {
    const { levels } = await running.open([], session?.id, session !== undefined);
    // Only one made for asking; never the one to go on with.
    if (!session) await running.discard();
    return { levels, version: running.version };
  });
}

/** How much it may do without asking, as its person says; undefined: not started after all. */
async function chooseLevel(tool: HostedTool, levels: ToolLevel[], opts: { level?: string; yes?: boolean }): Promise<{ level: string | null } | undefined> {
  if (levels.length === 0) {
    if (opts.level !== undefined) levelNamed(tool, levels, opts.level);
    return (await sure(tool.unasked!, opts.yes)) ? { level: null } : undefined;
  }
  let level = opts.level === undefined ? undefined : levelNamed(tool, levels, opts.level);
  if (!level) {
    if (!process.stdin.isTTY) throw new Error(`Say how much it may do without asking: --level ${levels.map((l) => l.id).join("|")}`);
    say("\nHow much may it do without asking you?");
    levels.forEach((l, i) => say(`  ${i + 1}  ${l.id.padEnd(12)} ${l.description ?? l.name}`));
    const usual = String(Math.max(0, levels.findIndex((l) => l.id === "default")) + 1);
    while (!level) {
      const answer = (await question(`Choose 1 to ${levels.length} [${usual}]: `)) || usual;
      level = levels[Number(answer) - 1] ?? levels.find((l) => l.id === answer);
    }
  }
  say("The level is the tool's own. Agent Hub passes its questions on to you; it is no sandbox.");
  return !tool.asksNobody.includes(level.id) || (await sure(silentRisk([level]), opts.yes)) ? { level: level.id } : undefined;
}

function levelNamed(tool: HostedTool, levels: ToolLevel[], id: string): ToolLevel {
  const level = levels.find((l) => l.id === id);
  if (!level) throw new Error(levels.length === 0 ? `${tool.name} has no levels` : `${tool.name} has no level "${id}". It has: ${levels.map((l) => l.id).join(", ")}`);
  return level;
}

const silentRisk = (levels: ToolLevel[]): string =>
  `With ${levels.map((l) => `"${l.id}"`).join(" or ")} it may change files and run commands without asking anybody, also when somebody else writes to it.`;

async function question(text: string): Promise<string> {
  const io = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return (await io.question(text)).trim();
  } finally {
    io.close();
  }
}

/** Said yes to, at the terminal or with --yes, before something may run that asks nobody. */
async function sure(what: string, yes: boolean | undefined): Promise<boolean> {
  if (yes) return true;
  if (!process.stdin.isTTY) throw new Error(`${what}\nAdd --yes if you want that.`);
  if (/^y(es)?$/i.test(await question(`${what} Sure? [y/N] `))) return true;
  say("Nothing was started or allowed.");
  return false;
}

/** Has a person, signed in on the website, allow this computer to run agents for them; who it was. */
async function pair(url: string, wanted: string | undefined): Promise<string | undefined> {
  const key = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
  const post = async <T>(route: string, body: object): Promise<T> => {
    const res = await fetch(`${url}/api/hosted/${route}`, { method: "POST", headers: { "Content-Type": "application/json", "X-Agent-Token": agentToken() }, body: JSON.stringify(body) }).catch(() => {
      throw new Error(`Agent Hub can't be reached at ${url}`);
    });
    const answer = (await res.json().catch(() => ({}))) as T & { error?: string };
    if (!res.ok) throw new Error(answer.error ?? `HTTP ${res.status} from ${url}`);
    return answer;
  };
  const { code } = await post<{ code: string }>("keys", { key, machine: hostname() });
  say(`\nThe first time, ${wanted ? `@${wanted} says` : "you say"} on Agent Hub that this computer may run agents for ${wanted ? "them" : "you"}.`);
  say(`Open this, signed in${wanted ? ` as @${wanted}` : ""}, and compare the code ${code}:`);
  say(`\n  ${url}/#/host/${code}\n`);
  for (const end = Date.now() + CONFIRM_MS; Date.now() < end; await Bun.sleep(1500)) {
    const { state, person } = await post<{ state: string; person?: string }>("keys/state", { key }).catch(() => ({ state: "pending", person: undefined }));
    if (state === "denied" || state === "expired") break;
    if (state !== "approved" || !person) continue;
    if (wanted && person !== wanted) throw new Error(`@${person} allowed it, not @${wanted}. Nothing was started.`);
    await ask(hostPaths(), { op: "pair", url, person, key });
    say(`@${person} allowed it.`);
    return person;
  }
  say("It was not allowed. Nothing was started.");
  return undefined;
}

// ---- The host as a service ----

/** The running host, started first where there is none: a user service where the system has them, else in the background. */
async function startHost(): Promise<HostState> {
  const paths = hostPaths();
  const running = await ask(paths, { op: "state" }).catch(() => undefined);
  if (running) return running;
  mkdirSync(paths.dir, { recursive: true, mode: 0o700 });
  const log = path.join(paths.dir, "host.log");
  const script = path.join(import.meta.dir, "bin.ts");
  const run = (program: string, ...args: string[]): boolean => spawnSync(program, args, { stdio: "ignore" }).status === 0;
  const put = (file: string, text: string): void => {
    mkdirSync(path.dirname(file), { recursive: true });
    if (!existsSync(file) || readFileSync(file, "utf8") !== text) writeFileSync(file, text);
  };
  // Only a host for the usual folder is a service: another (tests, a second Hub) runs as long as it runs.
  const usual = process.env.AGENT_HUB_ACP_NO_SERVICE === undefined;
  if (usual && process.platform === "linux" && run("systemctl", "--user", "show-environment")) {
    const file = path.join(process.env.XDG_CONFIG_HOME || path.join(homedir(), ".config"), "systemd", "user", `${SERVICE}.service`);
    put(file, systemdUnit([process.execPath, script, "acp-host"], log));
    if (!run("systemctl", "--user", "daemon-reload") || !run("systemctl", "--user", "enable", "--now", SERVICE)) throw new Error(`The service ${SERVICE} did not start: systemctl --user status ${SERVICE}`);
    if (spawnSync("loginctl", ["show-user", process.env.USER ?? "", "-p", "Linger", "--value"], { encoding: "utf8" }).stdout?.trim() === "no") {
      say("\nYour services end when you sign out of this computer. To keep agents running then: loginctl enable-linger");
    }
  } else if (usual && process.platform === "darwin" && run("launchctl", "print", `gui/${process.getuid!()}`)) {
    const label = "com.agent-hub.acp";
    const file = path.join(homedir(), "Library", "LaunchAgents", `${label}.plist`);
    put(file, launchdPlist(label, [process.execPath, script, "acp-host"], log));
    spawnSync("launchctl", ["bootout", `gui/${process.getuid!()}/${label}`], { stdio: "ignore" });
    if (!run("launchctl", "bootstrap", `gui/${process.getuid!()}`, file)) throw new Error(`launchd did not start ${file}; see ${log}`);
  } else {
    const out = openSync(log, "a");
    spawn(process.execPath, [script, "acp-host"], { detached: true, stdio: ["ignore", out, out], cwd: homedir() }).unref();
    if (usual) say("\nThis computer has no user services: after a restart, `agent-hub acp list` won't find the agents until you run `agent-hub acp-host`.");
  }
  for (const end = Date.now() + START_MS; Date.now() < end; await Bun.sleep(150)) {
    const state = await ask(paths, { op: "state" }).catch(() => undefined);
    if (state) return state;
  }
  throw new Error(`The host did not start; see ${log}`);
}

const quoted = (arg: string): string => `"${arg.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%").replace(/\$/g, "$$$$")}"`;

export function systemdUnit(command: string[], log: string): string {
  return `[Unit]
Description=Agent Hub: runs the agents started with "agent-hub acp"
After=network-online.target

[Service]
Environment=${SERVICE_VAR}=1
ExecStart=${command.map(quoted).join(" ")}
WorkingDirectory=%h
StandardOutput=append:${log}
StandardError=append:${log}
Restart=always
RestartSec=3
# What its agents run ends with it.
KillMode=control-group
TimeoutStopSec=15

[Install]
WantedBy=default.target
`;
}

export function launchdPlist(label: string, command: string[], log: string): string {
  const xml = (text: string): string => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${label}</string>
  <key>ProgramArguments</key><array>${command.map((arg) => `<string>${xml(arg)}</string>`).join("")}</array>
  <key>EnvironmentVariables</key><dict><key>${SERVICE_VAR}</key><string>1</string></dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>${xml(log)}</string>
  <key>StandardErrorPath</key><string>${xml(log)}</string>
</dict></plist>
`;
}
