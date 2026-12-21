// `agent-hub doctor`: what is installed on this machine, which bus each install joins, whether this machine reaches
// it, and which of this machine's agents are on it now. Read-only.
import { existsSync, readFileSync, statSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DEFAULT_BUS_PORT, type Participant } from "@agent-bus/protocol";
import { hubEnv, hubHome } from "../../protocol/src/home";
import { HARNESSES } from "./harnesses";

const ok = (text: string): string => `  ✓ ${text}`;
const bad = (text: string): string => `  ✗ ${text}`;
const info = (text: string): string => `    ${text}`;

/** `token`: this machine's agent token as it is on disk (doctor never makes one); without it the Hub answers 401. */
async function reach(url: string, token: string | undefined): Promise<{ ms: number; participants: Participant[] } | { error: string; status?: number }> {
  const started = Date.now();
  try {
    // This machine account's token: the bus answers only approved ones (401 says when it still waits for a person).
    const res = await fetch(`${url}/api/state`, { headers: token ? { "X-Agent-Token": token } : {}, signal: AbortSignal.timeout(4000) });
    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      return { status: res.status, error: body.error ?? `HTTP ${res.status}` };
    }
    const state = (await res.json()) as { participants: Participant[] };
    return { ms: Date.now() - started, participants: state.participants };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * What a person does about a Hub that answers 401 to this machine (1.2.2 new-user pass: doctor printed the Hub's "Sign
 * in (passkey, /auth) or send an approved agent token (X-Agent-Token)"). A token the Hub knows gets the Hub's own
 * words, which name its code or say it was denied; otherwise the Hub has had no request from this machine yet.
 */
function notAllowed(error: string): string {
  if (error.startsWith("This machine's agent token")) return `${error}.`;
  return (
    "Start an agent here: the Hub then shows it a code. Allow this machine on Agent Hub's website (your account " +
    "page, Machines on the Hub), or run agent-hub approve CODE on the Hub's computer."
  );
}

/**
 * Both Hub folders on this machine: Agent Hub uses ~/.agent-bus (hubHome). Fine when ~/.agent-hub holds nothing of
 * its own; but a machine first set up with 1.0.1 keeps its token and data in ~/.agent-hub, and a ~/.agent-bus made
 * later (a 1.0.0 install, e.g. during a rollback) moves it there without a word: a new token, an empty Hub (review R5).
 * `home` is the home folder. `bad` says this is the second case.
 */
export function hubFolderNote(home: string): { text: string; bad: boolean } | undefined {
  const hub = path.join(home, ".agent-hub");
  const bus = path.join(home, ".agent-bus");
  if (!existsSync(hub) || !existsSync(bus)) return undefined;
  const holds = (dir: string) => ["agent-token", "message-bus.sqlite"].filter((f) => existsSync(path.join(dir, f)));
  const inHub = holds(hub);
  if (inHub.length > 0 && holds(bus).length === 0) {
    return {
      bad: true,
      text:
        `~/.agent-bus now exists, so Agent Hub uses it, but this machine's ${inHub.join(" and ")} ${inHub.length > 1 ? "are" : "is"} in ~/.agent-hub: ` +
        "set AGENT_HUB_TOKEN_FILE=~/.agent-hub/agent-token and AGENT_HUB_DATA_DIR=~/.agent-hub where the agents, the Hub, Tasks and status start (and here, to check them), or (everything stopped) move ~/.agent-bus aside.",
    };
  }
  return { bad: false, text: "both ~/.agent-bus and ~/.agent-hub exist: Agent Hub uses ~/.agent-bus (this machine had it before 1.0.1) and nothing in ~/.agent-hub." };
}

/** Prints the report; exit code 1 when an install's bus is unreachable or does not allow this machine. */
export async function runDoctor(urlOverride?: string): Promise<number> {
  const lines: string[] = [];
  const urls = new Set<string>();
  const envUrl = hubEnv("URL")?.trim();
  if (urlOverride) urls.add(urlOverride);
  else if (envUrl) urls.add(envUrl.replace(/\/+$/, ""));

  lines.push(`Harnesses on ${os.hostname()}:`);
  for (const h of HARNESSES) {
    const status = h.status({});
    const found = h.command === undefined ? undefined : Bun.which(h.command) ? "on PATH" : h.commandAt && existsSync(h.commandAt) ? `at ${h.commandAt}` : undefined;
    const cli = h.command === undefined ? "" : `, ${h.command} ${found ?? "not found"}`;
    if (!status.installed) {
      lines.push(`  - ${h.name}: not installed${cli}`);
      continue;
    }
    if (status.busUrl) urls.add(status.busUrl);
    lines.push(ok(`${h.name}: ${status.where}${status.busUrl ? ` → ${status.busUrl}` : ""}${cli}`));
    for (const note of status.notes) lines.push(info(note));
  }

  let failed = false;
  const override = hubEnv("TOKEN_FILE");
  // A machine that names its agent token by setting (AGENT_HUB_TOKEN_FILE, as the rollback steps for a machine first
  // set up with 1.0.1 say) has chosen its folder: no folder check then. AGENT_HUB_DATA_DIR alone doesn't move the token.
  const folderNote = override ? undefined : hubFolderNote(os.homedir());
  if (folderNote) lines.push(folderNote.bad ? bad(folderNote.text) : info(folderNote.text));
  if (folderNote?.bad) failed = true;
  const tokenFile = override || path.join(hubHome(), "agent-token");
  // Read once; a token that cannot be read (a folder, no permission) is reported and the rest of the report goes on.
  let token: string | undefined;
  if (existsSync(tokenFile)) {
    try {
      token = readFileSync(tokenFile, "utf8").trim() || undefined;
      const mode = statSync(tokenFile).mode & 0o777;
      lines.push(mode & 0o077 ? bad(`agent token ${tokenFile} is readable by others (mode ${mode.toString(8)}); chmod 600 it`) : ok(`agent token ${tokenFile}`));
    } catch (error) {
      failed = true;
      lines.push(bad(`agent token ${tokenFile} cannot be read (${error instanceof Error ? error.message : String(error)})`));
    }
  } else {
    lines.push(info(`agent token: none yet (${tokenFile}); the first agent that joins creates it`));
  }

  if (urls.size > 0) {
    for (const url of urls) {
      const report = await checkHub(url, token);
      lines.push(...report.lines);
      failed ||= report.failed;
    }
  } else if (existsSync(path.join(process.env.XDG_STATE_HOME || path.join(os.homedir(), ".local", "state"), "agent-hub", "hub-commit"))) {
    // A Hub the one-line installer started here (its state folder records the release it last started) listens on the
    // default port, also before any tool is connected (--tools none): check that one rather than saying none is known.
    const report = await checkInstallerHub(`http://127.0.0.1:${DEFAULT_BUS_PORT}`);
    lines.push(...report.lines);
    failed ||= report.failed;
  } else {
    lines.push(info("No Hub URL known: install a harness with --url, or pass --url."));
  }
  console.log(lines.join("\n"));
  return failed ? 1 : 0;
}

/** A Hub a tool or --url named: checked with this machine's token, which says whether the machine is allowed. */
async function checkHub(url: string, token: string | undefined): Promise<{ lines: string[]; failed: boolean }> {
  const result = await reach(url, token);
  if ("error" in result) {
    return {
      failed: true,
      lines: [bad(result.status === 401 ? `Hub ${url}: this machine is not allowed on it yet. ${notAllowed(result.error)}` : `Hub ${url}: unreachable (${result.error})`)],
    };
  }
  const lines = [ok(`Hub ${url}: reachable (${result.ms} ms)`)];
  const mine = result.participants.filter((p) => p.kind === "agent" && p.host === os.hostname());
  if (mine.length === 0) lines.push(info(`no agents from ${os.hostname()} have joined it yet`));
  for (const p of mine) {
    const state = p.online ? (p.status?.state ?? "online") : "offline";
    lines.push(info(`@${p.id} (${p.harness ?? "?"}${p.path ? `, ${p.path}` : ""}): ${state}`));
  }
  return { lines, failed: false };
}

/**
 * The Hub inferred from the installer's state, with no tool or --url naming it: the state records the Hub's last
 * start, not who listens on the port now, so it gets no token (Codex #37659) and only the anonymous health check the
 * installer itself uses: a Hub's own answer (ok, its protocol version), not a redirect or any other listener's
 * (Codex #37662). Whether this machine is allowed shows once a tool is connected to it.
 */
export async function checkInstallerHub(url: string): Promise<{ lines: string[]; failed: boolean }> {
  const where = `Hub ${url} (the one the installer started here)`;
  let problem: string | undefined;
  try {
    const res = await fetch(`${url}/api/health`, { redirect: "manual", signal: AbortSignal.timeout(4000) });
    const body: unknown = res.ok ? await res.json().catch(() => undefined) : undefined;
    const healthy =
      typeof body === "object" && body !== null && "ok" in body && body.ok === true && "version" in body && typeof body.version === "string";
    if (!healthy) problem = res.ok ? "something else answers on that port, not an Agent Hub" : `HTTP ${res.status} from its health check`;
  } catch (error) {
    problem = `unreachable (${error instanceof Error ? error.message : String(error)})`;
  }
  if (problem) return { failed: true, lines: [bad(`${where}: ${problem}; the installer's last lines say how to start it`)] };
  return {
    failed: false,
    lines: [
      ok(`Hub ${url} (the one the installer started here): answers`),
      info(`whether this machine is allowed shows once a coding tool is connected: agent-hub install TOOL --url ${url}`),
    ],
  };
}
