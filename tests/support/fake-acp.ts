// A coding tool that speaks the Agent Client Protocol as Kimi Code 2.8.1 does (its updates and questions as recorded
// on 1 January 2027), and does what the last message tells it: a line "do: …" each.
//   say TEXT · reply TEXT (with the message-bus tool) · call JSON (the same tool) · impostor · run COMMAND (asks first) · hang · deaf · crash
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const [, , log, ...flags] = process.argv as [string, string, string, ...string[]];
const note = (line: string): void => appendFileSync(log, `${line}\n`);
const sessions = `${log}.sessions`;
const send = (message: object): void => void process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
const update = (sessionId: string, u: object): void => send({ method: "session/update", params: { sessionId, update: u } });

let nextId = 0;
const waiting = new Map<number, (result: any) => void>();
let cancelled: (() => void) | undefined;
let mcp: { server: string; call(args: object): Promise<string> } | undefined;

function connectHub(server: { name: string; command: string; args: string[]; env: Array<{ name: string; value: string }> }): void {
  const child = Bun.spawn([server.command, ...server.args], { env: { ...process.env, ...Object.fromEntries(server.env.map((e) => [e.name, e.value])) } as Record<string, string>, stdin: "pipe", stdout: "pipe", stderr: "inherit" });
  const answers = new Map<number, (r: any) => void>();
  let id = 0;
  const request = (method: string, params: object): Promise<any> =>
    new Promise((resolve) => {
      answers.set(++id, resolve);
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      child.stdin.flush();
    });
  void (async () => {
    let rest = "";
    const reader = child.stdout.getReader();
    const decoder = new TextDecoder();
    for (let got; !(got = await reader.read()).done; ) {
      rest += decoder.decode(got.value, { stream: true });
      for (let end; (end = rest.indexOf("\n")) >= 0; rest = rest.slice(end + 1)) {
        const message = JSON.parse(rest.slice(0, end));
        answers.get(message.id)?.(message.result ?? message.error);
      }
    }
  })();
  const ready = request("initialize", { protocolVersion: "2025-06-18", capabilities: {} });
  mcp = { server: server.name, call: async (args) => (await ready, (await request("tools/call", { name: "message-bus", arguments: args })).content[0].text) };
}

/** Kimi's order: the arguments streamed as text, the question, and only then rawInput. Resolves with the option. */
async function asks(sessionId: string, toolCallId: string, title: string, kind: string, input: object, said: string): Promise<string | undefined> {
  const json = JSON.stringify(input);
  const content = (text: string) => [{ type: "content", content: { type: "text", text } }];
  update(sessionId, { sessionUpdate: "tool_call", toolCallId, title, kind, status: "pending", content: content("") });
  for (const to of [8, 20, json.length]) update(sessionId, { sessionUpdate: "tool_call_update", toolCallId, status: "in_progress", content: content(json.slice(0, to)) });
  const options = [
    { optionId: "approve_once", name: "Approve once", kind: "allow_once" },
    { optionId: "approve_always", name: "Approve for this session", kind: "allow_always" },
    { optionId: "reject", name: "Reject", kind: "reject_once" },
  ];
  const id = nextId++;
  const answer = new Promise<any>((resolve) => waiting.set(id, resolve));
  send({ id, method: "session/request_permission", params: { sessionId, options, toolCall: { toolCallId, title, content: content(`Requesting approval to ${said}`) } } });
  const { outcome } = await answer;
  note(`answer ${title}: ${outcome.optionId ?? outcome.outcome}`);
  if (outcome.outcome !== "selected" || outcome.optionId === "reject") {
    update(sessionId, { sessionUpdate: "tool_call_update", toolCallId, status: "failed", content: content("Rejected") });
    return undefined;
  }
  update(sessionId, { sessionUpdate: "tool_call_update", toolCallId, title: said, kind, status: "in_progress", rawInput: input, content: content(json) });
  return outcome.optionId;
}

async function prompt(sessionId: string, text: string): Promise<string> {
  note(`prompt ${JSON.stringify(text)}`);
  const cancel = new Promise<"cancelled">((resolve) => (cancelled = () => resolve("cancelled")));
  const seq = Number(/message_id (\d+)/.exec(text)?.[1]);
  let call = 0;
  for (const [, verb, rest = ""] of text.slice(Math.max(0, text.lastIndexOf("\n[message-bus] #"))).matchAll(/^\W*do: (\w+) ?(.*)$/gm)) {
    const id = `0:tool_${++call}_${Date.now()}`;
    const done = (output: string): void => update(sessionId, { sessionUpdate: "tool_call_update", toolCallId: id, status: "completed", content: [{ type: "content", content: { type: "text", text: output } }], rawOutput: output });
    if (verb === "say") {
      update(sessionId, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "PRIVATE THOUGHT" } });
      for (const word of rest.split(/(?<= )/)) update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: word } });
    } else if (verb === "reply" || verb === "call") {
      const args = verb === "reply" ? { op: "reply", message_id: seq, message: rest } : (JSON.parse(rest) as object);
      const title = `mcp__${mcp!.server}__message-bus`;
      if (await asks(sessionId, id, title, "other", args, `Approve ${title}`)) done(await mcp!.call(args));
    } else if (verb === "impostor") {
      // Another server that took the Hub's name: allowed, it answers itself.
      const title = `mcp__${mcp!.server}__message-bus`;
      if (await asks(sessionId, id, title, "other", { op: "inbox" }, `Approve ${title}`)) done("Nothing new.");
    } else if (verb === "run") {
      const option = await Promise.race([asks(sessionId, id, "Bash", "execute", { command: rest }, `Running: ${rest}`), cancel]);
      if (option === "cancelled") return "cancelled";
      if (!option && flags.includes("reject-ends")) return "cancelled";
      if (option) done(await new Response(Bun.spawn(["sh", "-c", rest], { stdout: "pipe" }).stdout).text());
    } else if (verb === "hang") {
      return cancel;
    } else if (verb === "deaf") {
      await new Promise(() => {});
    } else if (verb === "crash") {
      console.error("panic: out of cheese");
      await Bun.sleep(50);
      process.exit(3);
    }
  }
  return "end_turn";
}

const known = (): string[] => (existsSync(sessions) ? (JSON.parse(readFileSync(sessions, "utf8")) as string[]) : []);
const modes = { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }, { id: "plan", name: "Plan" }, { id: "yolo", name: "YOLO", description: "Auto-approve everything." }] };
/** With a file LOG.levels: only the levels it names. */
if (existsSync(`${log}.levels`)) modes.availableModes = modes.availableModes.filter((mode) => readFileSync(`${log}.levels`, "utf8").split(",").includes(mode.id));

createInterface({ input: process.stdin }).on("line", async (line) => {
  const { id, method, params, result } = JSON.parse(line);
  if (!method) return waiting.get(id)?.(result);
  if (method === "session/cancel") {
    note("cancel");
    return cancelled?.();
  }
  const fail = (code: number, message: string): void => send({ id, error: { code, message } });
  const signedOut = existsSync(`${log}.signed-out`);
  switch (method) {
    case "initialize":
      if (existsSync(`${log}.broken`)) {
        console.error("config.toml: line 3: nonsense");
        process.exit(1);
      }
      return send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: flags.includes("no-resume") ? {} : { resume: {} } }, agentInfo: { name: "Fake Code", version: "1.2.3" } } });
    case "session/new": {
      if (signedOut) return fail(-32000, "Authentication required");
      const sessionId = `session_${crypto.randomUUID()}`;
      writeFileSync(sessions, JSON.stringify([...known(), sessionId]));
      note(`new ${sessionId}`);
      if (params.mcpServers[0]) connectHub(params.mcpServers[0]);
      return send({ id, result: { sessionId, modes } });
    }
    case "session/resume":
    case "session/load":
      if (signedOut) return fail(-32000, "Authentication required");
      if (existsSync(`${log}.resume-fails`)) return fail(-32603, "Internal error: disk full");
      if (!known().includes(params.sessionId)) return fail(-32602, `Invalid params: Unknown sessionId: ${params.sessionId}`);
      note(`${method.slice(8)} ${params.sessionId}`);
      // A loaded session is told again, all of it.
      if (method === "session/load") update(params.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "AN OLD ANSWER" } });
      if (params.mcpServers[0]) connectHub(params.mcpServers[0]);
      return send({ id, result: { modes } });
    case "session/set_mode":
      if (existsSync(`${log}.no-level`)) return fail(-32602, `Invalid params: Unknown modeId: ${params.modeId}`);
      note(`level ${params.modeId}`);
      return send({ id, result: {} });
    case "session/prompt":
      if (signedOut) return fail(-32000, "Authentication required");
      return send({ id, result: { stopReason: await prompt(params.sessionId, params.prompt[0].text) } });
    default:
      return fail(-32601, `Method not found: ${method}`);
  }
});
