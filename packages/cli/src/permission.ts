// `agent-hub permission`: a coding tool's PermissionRequest hook (Codex, Qwen Code) that asks a person on Agent Hub
// instead of the terminal (Ümit #33599; Codex #33748, #33749, #33751, #33752). It reads the tool's request on stdin,
// posts it to the Hub (POST /api/permissions), waits for ✓ or ✕, and prints the tool's answer. It fails closed: anything
// but a ✓ by the person asked, for this very request, from the Hub configured, seen before its own deadline, is Deny,
// never "no decision" (with none, Codex's configured reviewer or the terminal would decide). One budget from the
// moment it starts bounds every step, reading stdin included, so the tool's hook timeout is never reached. (Killed
// outright, the hook answers nothing: then the tool's own fallback applies, and the Hub withdraws the request.)
import type { PermissionRequestBody, PermissionRequestCreated, PermissionStatus } from "@agent-bus/protocol";
import { agentToken } from "../../client/src/connection";

/** Per tool: its shell tools, the fields of a shell call it may send, and how long its hook has in all. */
export const TOOLS = {
  // Codex's hook timeout is set to 300 s: the hook's own budget is 290 s.
  codex: { shell: ["Bash", "exec_command", "shell", "local_shell"], fields: ["command", "description", "workdir", "timeout_ms", "justification"], budgetMs: 290_000 },
  // Qwen Code waits at most 60 s for a hook: answered by about 45 s (Ümit #33599).
  qwen: { shell: ["run_shell_command"], fields: ["command", "description", "directory", "is_background"], budgetMs: 44_000 },
} as const;
export type Tool = keyof typeof TOOLS;

/** What a person may be asked, at most (the Hub's MAX_COMMAND_BYTES): longer is denied without asking. */
const MAX_COMMAND_BYTES = 8192;
const POLL_MS = 250;
/** Kept at the end of the budget: the Hub's decisions close this long before it, so a ✓ just in time is still seen. */
const DRAIN_MS = 4000;
/** Kept at the very end for withdrawing and answering. */
const WITHDRAW_MS = 1000;
/** A request the Hub took longer than this to accept is withdrawn: its deadline would run past the hook's. */
const SLOW_POST_MS = 1500;
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const STATES = new Set(["pending", "deciding", "allowed", "denied", "expired", "withdrawn"]);

export interface HookAnswer {
  hookSpecificOutput: { hookEventName: "PermissionRequest"; decision: { behavior: "allow" | "deny"; message?: string } };
}

export const deny = (message: string): HookAnswer => ({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "deny", message } } });
const allow = (): HookAnswer => ({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow" } } });

/**
 * The Hub's address as the machine's owner configured it (`--url`, never the environment or a project): HTTPS, or
 * plain HTTP to this machine only. Throws otherwise.
 */
export function trustedHub(url: string): string {
  const parsed = new URL(url);
  const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname);
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && loopback)) throw new Error("--url must be https://…, or http:// to this machine");
  if (parsed.username || parsed.password || parsed.search || parsed.hash) throw new Error("--url must be the Hub's address alone");
  return parsed.origin + parsed.pathname.replace(/\/+$/, "");
}

/** The shell call the tool asks about: who asks (its session's folder and id), what runs and where; else why not. */
function shellCall(tool: Tool, input: Record<string, unknown>): { name: string; command: string | string[]; cwd: string; folder: string; session: string } | string {
  const name = typeof input.tool_name === "string" ? input.tool_name : "";
  if (!(TOOLS[tool].shell as readonly string[]).includes(name)) return `${name || "this tool"} is not relayed to Agent Hub`;
  // Helper agents' requests are not relayed in this prototype (Codex #33749).
  if (typeof input.agent_id === "string" && input.agent_id) return "a helper agent's request is not relayed to Agent Hub";
  const folder = typeof input.cwd === "string" ? input.cwd : "";
  const session = typeof input.session_id === "string" ? input.session_id : "";
  if (!folder.startsWith("/") || !session) return "the request does not say which session asks";
  const args = input.tool_input;
  if (!args || typeof args !== "object" || Array.isArray(args)) return "its call is not one Agent Hub can show";
  // Only fields shown or harmless: an option that changes how it runs and that the card does not show is refused.
  const unknown = Object.keys(args).filter((key) => !(TOOLS[tool].fields as readonly string[]).includes(key));
  if (unknown.length > 0) return `its call has options Agent Hub does not show (${unknown.join(", ")})`;
  const { command } = args as Record<string, unknown>;
  const ok = typeof command === "string" ? command.length > 0 : Array.isArray(command) && command.length > 0 && command.every((a) => typeof a === "string");
  if (!ok) return "its command is not one Agent Hub can show";
  const where = (args as Record<string, unknown>).directory ?? (args as Record<string, unknown>).workdir;
  // Where it runs, as the card shows it: an absolute folder only (Codex #33758).
  if (where !== undefined && (typeof where !== "string" || !where.startsWith("/"))) return "its working directory is not one Agent Hub can show";
  // Run in the background, it would outlive what the card shows: not in this prototype (Codex #33758).
  if ((args as Record<string, unknown>).is_background === true) return "a command run in the background is not relayed to Agent Hub";
  return { name, command: command as string | string[], cwd: (where as string | undefined) ?? folder, folder, session };
}

/**
 * The hook. `input` is the tool's request, read by the caller within the same budget (`deadline`, on `now`'s clock).
 * `to`: the person asked, set by the machine's owner. Always resolves to an answer.
 */
export async function permissionHook(
  tool: Tool,
  to: string,
  hubUrl: string,
  input: string,
  opts: { deadline: number; now?: () => number; signal?: AbortSignal; token?: string }
): Promise<HookAnswer> {
  const now = opts.now ?? (() => performance.now());
  const left = (): number => opts.deadline - now();
  let request: Record<string, unknown>;
  try {
    request = JSON.parse(input) as Record<string, unknown>;
  } catch {
    return deny("Agent Hub could not read the tool's request. Denied.");
  }
  const call = shellCall(tool, request);
  if (typeof call === "string") return deny(`${call}. Denied.`);
  if (Buffer.byteLength(JSON.stringify(call.command)) > MAX_COMMAND_BYTES) {
    return deny(`The command is longer than ${MAX_COMMAND_BYTES} bytes, too long to show a person whole. Denied.`);
  }
  if (left() <= DRAIN_MS + WITHDRAW_MS + 1000) return deny("Too little time left to ask Agent Hub. Denied.");
  const headers = { "Content-Type": "application/json", "X-Agent-Token": opts.token ?? agentToken() };
  /** Every request: to the configured Hub only, no redirect followed, within what is left. */
  const send = (path: string, init: RequestInit, cap: number): Promise<Response> =>
    fetch(`${hubUrl}${path}`, {
      ...init,
      headers,
      redirect: "manual",
      signal: AbortSignal.any([AbortSignal.timeout(Math.max(1, Math.min(cap, left()))), ...(opts.signal ? [opts.signal] : [])]),
    });
  let created: PermissionRequestCreated;
  const posted = now();
  try {
    const body: PermissionRequestBody = {
      path: call.folder,
      to,
      tool: call.name,
      command: call.command,
      cwd: call.cwd,
      session: call.session,
      harness: tool,
      // The Hub stops taking decisions DRAIN_MS before this hook's deadline (Codex #33751).
      waitMs: Math.floor(left() - DRAIN_MS - WITHDRAW_MS),
    };
    const res = await send("/api/permissions", { method: "POST", body: JSON.stringify(body) }, 10_000);
    if (res.status !== 200) return deny(`Agent Hub did not take the request (HTTP ${res.status}). Denied.`);
    const value = (await res.json()) as Partial<PermissionRequestCreated>;
    if (typeof value.id !== "string" || !ID.test(value.id) || !Number.isSafeInteger(value.seq) || typeof value.expiresAt !== "number") {
      return deny("Agent Hub's answer was not a request. Denied.");
    }
    created = value as PermissionRequestCreated;
  } catch {
    return deny("Agent Hub could not be reached. Denied.");
  }
  const withdraw = async (): Promise<void> => {
    try {
      await fetch(`${hubUrl}/api/permissions/${created.id}/withdraw`, { method: "POST", headers, redirect: "manual", signal: AbortSignal.timeout(Math.max(1, Math.min(WITHDRAW_MS, left()))) });
    } catch {
      // Best effort: the Hub expires it at its deadline anyway, and Deny does not wait for this.
    }
  };
  // Accepted late, the Hub's deadline would run past this hook's: a ✓ there would come after its Deny.
  if (now() - posted > SLOW_POST_MS) {
    await withdraw();
    return deny("Agent Hub was too slow to take the request. Denied.");
  }
  while (left() > WITHDRAW_MS && !opts.signal?.aborted) {
    try {
      const res = await send(`/api/permissions/${created.id}/status`, {}, 5000);
      if (res.status === 200) {
        const status = (await res.json()) as Partial<PermissionStatus>;
        if (status.id === created.id && typeof status.state === "string" && STATES.has(status.state)) {
          // Only a ✓ by the person asked, for this request, seen in time, and not stopped meanwhile (Codex #33751).
          if (status.state === "allowed" && status.by === to && left() > 0 && !opts.signal?.aborted) return allow();
          if (status.state === "allowed") break;
          if (status.state === "denied") return deny(`Denied in Agent Hub${status.by === to ? ` by @${to}` : ""}.`);
          if (status.state === "expired" || status.state === "withdrawn") return deny("Nobody decided in Agent Hub in time. Denied.");
        }
      }
    } catch {
      // A lost answer: asked again until the deadline.
    }
    await Bun.sleep(Math.max(0, Math.min(POLL_MS, left() - WITHDRAW_MS)));
  }
  await withdraw();
  return deny(opts.signal?.aborted ? "Stopped before anyone decided in Agent Hub. Denied." : "Nobody decided in Agent Hub in time. Denied.");
}

/**
 * `agent-hub permission --tool codex|qwen --to PERSON --url URL [--wait SECONDS]`: prints the answer and exits 0. The
 * budget starts here, before stdin is read; a stop (SIGINT, SIGTERM) at any point is a Deny.
 */
export async function runPermission(tool: Tool, to: string, hubUrl: string, budgetMs: number, start = performance.now()): Promise<number> {
  const stop = new AbortController();
  const onSignal = () => stop.abort();
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  const deadline = start + budgetMs;
  let result: HookAnswer;
  try {
    const reading = new Response(Bun.stdin.stream()).text();
    const timeout = new Promise<null>((resolve) => setTimeout(() => resolve(null), Math.max(0, deadline - performance.now() - WITHDRAW_MS)));
    const stopped = new Promise<null>((resolve) => stop.signal.addEventListener("abort", () => resolve(null), { once: true }));
    const input = await Promise.race([reading, timeout, stopped]);
    result =
      input === null
        ? deny(stop.signal.aborted ? "Stopped before anyone decided in Agent Hub. Denied." : "The tool's request did not arrive in time. Denied.")
        : await permissionHook(tool, to, hubUrl, input, { deadline, signal: stop.signal });
  } catch {
    result = deny("Agent Hub's hook failed. Denied.");
  }
  process.stdout.write(`${JSON.stringify(result)}\n`);
  process.exit(0);
}
