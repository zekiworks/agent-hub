// The host: one process per computer and account that runs the agents started with `agent-hub acp`, several side by side,
// each with a tool, a connection and turns of its own (hosted.ts). The command talks to it over a socket in a folder
// only this account can open, a JSON line each way; the tools reach Agent Hub's tool through it too (mcp.ts).
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, rmSync } from "node:fs";
import { connect, createServer, type Server, type Socket } from "node:net";
import path from "node:path";
import { agentToken } from "../../client/src/connection";
import { hubHome } from "../../protocol/src/home";
import { Hosted, type HostedOptions, type Opened } from "./hosted";
import type { Holder } from "./holder";
import { HostStore, type HostedAgent, type Offer } from "./store";
import { WebsiteStarts } from "./website";

export interface HostPaths {
  dir: string;
  socket: string;
  db: string;
}

export function hostPaths(home = hubHome()): HostPaths {
  const dir = path.join(home, "acp");
  return { dir, socket: path.join(dir, "host.sock"), db: path.join(dir, "host.sqlite") };
}

/** What the command asks the host for. */
export type HostRequest =
  | { op: "state" }
  /** The state, with only the people whose yes to this computer the Hub still knows; the others are forgotten. */
  | { op: "people" }
  | { op: "pair"; url: string; person: string; key: string }
  | { op: "start"; agent: NewAgent }
  /** The website may start this here from now on; or no more. */
  | { op: "allow"; offer: Omit<Offer, "id"> }
  | { op: "disallow"; tool: string; folder: string; person?: string }
  | { op: "stop" | "resume" | "remove"; name: string }
  /** Hands its conversation to a terminal, whose process is `holder`; `open` in the answer says what to run there. */
  | { op: "open"; name: string; holder: Holder }
  /** The process the tool will be has it from now on: it waits for the answer before it becomes the tool. */
  | { op: "held"; name: string; id: string; holder: Holder }
  /** That opening is over. */
  | { op: "back"; name: string; id: string }
  /** After an update: the host starts anew, on the new code, as soon as no agent is at work. */
  | { op: "renew" };

type NewAgent = Pick<HostedAgent, "name" | "person" | "tool" | "command" | "folder" | "path" | "level"> & {
  /** A conversation the tool has already, which it goes on with. */
  session?: string;
};

export interface HostState {
  pid: number;
  url?: string;
  /** The people who allowed this computer to run agents for them. */
  people: string[];
  open?: Opened;
  /** What the website may start here. */
  offers: Array<Pick<Offer, "person" | "tool" | "folder" | "levels">>;
  agents: Array<{ name: string; phase: string; paused?: string; tool: string; folder: string; person: string; level: string | null; session: string | null }>;
}

/** Shorter than the website waits (packages/server/src/hosted-computers.ts). */
const START_MS = 25_000;
const MCP_FILE = path.join(import.meta.dir, "mcp.ts");

export class Host {
  private readonly store: HostStore;
  private readonly agents = new Map<string, Hosted>();
  /** The tools' keys to their own agent, new at each start of the host. */
  private readonly keys = new Map<string, Hosted>();
  private readonly sockets = new Set<Socket>();
  private server?: Server;
  private readonly website: WebsiteStarts;

  constructor(
    private readonly paths: HostPaths,
    private readonly options: Omit<HostedOptions, "mcp">
  ) {
    mkdirSync(paths.dir, { recursive: true, mode: 0o700 });
    chmodSync(paths.dir, 0o700);
    this.store = new HostStore(paths.db);
    this.website = new WebsiteStarts(this.store, () => options.token ?? agentToken(), (agent) => this.startForWebsite(agent), (line) => options.log(line));
  }

  /** Listens, then takes up every agent there was; refuses to be the second host. */
  async start(): Promise<void> {
    if (await ask(this.paths, { op: "state" }).then(() => true, () => false)) throw new Error(`a host runs already (${this.paths.socket})`);
    rmSync(this.paths.socket, { force: true });
    this.server = createServer((socket) => this.accept(socket));
    await new Promise<void>((resolve, reject) => this.server!.once("error", reject).listen(this.paths.socket, resolve));
    chmodSync(this.paths.socket, 0o600);
    if (this.store.setting("url")) for (const agent of this.store.agents()) this.run(agent);
    this.website.refresh();
  }

  async stop(): Promise<void> {
    this.server?.close();
    this.website.close();
    await Promise.all([...this.agents.values()].map((agent) => agent.close()));
    for (const socket of this.sockets) socket.destroy();
    this.store.close();
  }

  private run(agent: HostedAgent): Hosted {
    const key = randomUUID();
    const hosted = new Hosted(agent, this.store, {
      ...this.options,
      mcp: () => ({
        name: agent.server,
        command: process.execPath,
        args: [MCP_FILE],
        env: [
          { name: "AGENT_HUB_HOST_SOCKET", value: this.paths.socket },
          { name: "AGENT_HUB_HOST_KEY", value: key },
        ],
      }),
    });
    this.agents.set(agent.id, hosted);
    this.keys.set(key, hosted);
    // One that can't start says so on its own; the others go on.
    hosted.start().catch((error: Error) => this.options.log(`[${agent.name}] ${error.stack ?? error.message}`));
    return hosted;
  }

  private accept(socket: Socket): void {
    this.sockets.add(socket);
    socket.setEncoding("utf8");
    socket.on("error", () => {}); // "close" follows.
    let rest = "";
    let lines: ((line: string) => void) | undefined;
    socket.on("close", () => this.sockets.delete(socket));
    socket.on("data", (chunk: string) => {
      rest += chunk;
      for (let end: number; (end = rest.indexOf("\n")) >= 0; ) {
        const line = rest.slice(0, end);
        rest = rest.slice(end + 1);
        if (lines) lines(line);
        else lines = this.first(socket, line);
      }
    });
  }

  /** The first line says what a connection is: a tool's MCP server from then on, or one request. */
  private first(socket: Socket, line: string): (line: string) => void {
    let request: { op?: unknown; key?: unknown };
    try {
      request = JSON.parse(line) as typeof request;
    } catch {
      socket.destroy();
      return () => {};
    }
    if (request.op === "mcp") {
      const hosted = this.keys.get(String(request.key));
      if (!hosted) {
        socket.destroy();
        return () => {};
      }
      const server = hosted.mcp((answer) => void socket.write(`${answer}\n`));
      return (next) => server.handleLine(next);
    }
    this.request(request as HostRequest).then(
      (result) => socket.end(`${JSON.stringify({ result })}\n`),
      (error: Error) => socket.end(`${JSON.stringify({ error: error.message })}\n`)
    );
    return () => {};
  }

  private async request(request: HostRequest): Promise<HostState> {
    switch (request.op) {
      case "state":
        break;
      case "people":
        await this.recheckPeople();
        break;
      case "pair": {
        const url = this.store.setting("url");
        if (url && url !== request.url && this.agents.size > 0) throw new Error(`the agents here are on ${url}; remove them first (agent-hub acp remove)`);
        this.store.setSetting("url", request.url);
        this.store.setSetting(`key.${request.person}`, request.key);
        this.website.refresh();
        break;
      }
      case "start":
        this.add(request.agent);
        break;
      case "allow":
        this.allowedBy(request.offer.person);
        this.store.addOffer({ ...request.offer, id: randomUUID() });
        this.website.refresh();
        break;
      case "disallow":
        if (this.store.removeOffers(request.tool, request.folder, request.person) === 0) throw new Error("The website could not start that here anyway");
        this.website.refresh();
        break;
      case "stop":
        await this.named(request.name).halt();
        break;
      case "resume":
        await this.named(request.name).resume();
        break;
      case "open": {
        const open = await this.named(request.name).open(request.holder);
        return { ...this.state(), open };
      }
      case "held":
        this.named(request.name).held(request.id, request.holder);
        break;
      case "back":
        this.named(request.name).back(request.id);
        break;
      case "remove":
        await this.removeAgent(this.named(request.name));
        break;
      case "renew":
        void this.renewWhenIdle();
        break;
      default:
        throw new Error(`unknown request ${JSON.stringify((request as { op?: unknown }).op)}: the host may be older than this command; restart it`);
    }
    return this.state();
  }

  private allowedBy(person: string): void {
    if (!this.store.setting(`key.${person}`)) throw new Error(`@${person} has not allowed this computer to run agents for them`);
  }

  private add(wanted: NewAgent): Hosted {
    this.allowedBy(wanted.person);
    const has = wanted.session && this.store.agents().find((agent) => agent.session === wanted.session);
    if (has) throw new Error(`@${has.name} has this conversation already`);
    const taken = new Set(this.store.agents().map((agent) => agent.name));
    let name = wanted.name;
    for (let n = 2; taken.has(name); n++) name = `${wanted.name}-${n}`;
    const agent: HostedAgent = { ...wanted, name, id: randomUUID(), session: wanted.session ?? null, taken: wanted.session === undefined ? null : "asked", paused: null, refused: false, holder: null, server: `agent-hub-${randomUUID().slice(0, 8)}` };
    this.store.addAgent(agent);
    return this.run(agent);
  }

  private async removeAgent(hosted: Hosted): Promise<void> {
    await hosted.remove();
    this.agents.delete(hosted.agent.id);
    for (const [key, of] of this.keys) if (of === hosted) this.keys.delete(key);
  }

  private async startForWebsite(wanted: NewAgent): Promise<string> {
    const hosted = this.add(wanted);
    for (const end = Date.now() + START_MS; Date.now() < end; await Bun.sleep(100)) {
      const { name, phase, paused } = hosted.state;
      if (phase === "paused") {
        // It never ran: nothing of it stays, or wrong names would fill the computer.
        await this.removeAgent(hosted);
        throw new Error(`It could not start. ${paused}`);
      }
      if (hosted.connection.connected && phase !== "starting") return name;
    }
    throw new Error(`@${hosted.state.name} is still starting. Look for it in your list in a moment.`);
  }

  private async recheckPeople(): Promise<void> {
    const url = this.store.setting("url");
    for (const name of this.store.settingsLike("key.")) {
      const res = await fetch(`${url}/api/hosted/keys/state`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Agent-Token": this.options.token ?? agentToken() },
        body: JSON.stringify({ key: this.store.setting(name) }),
      }).catch(() => {
        throw new Error(`Agent Hub can't be reached at ${url}`);
      });
      const answer = (await res.json().catch(() => ({}))) as { state?: string };
      if (res.ok && answer.state !== "approved") this.store.forgetSetting(name);
    }
    this.website.refresh();
  }

  private readonly renewal = Promise.withResolvers<void>();
  /** Resolves when it should end and be started again. */
  get renewed(): Promise<void> {
    return this.renewal.promise;
  }

  private async renewWhenIdle(): Promise<void> {
    while ([...this.agents.values()].some((agent) => agent.busy)) await Bun.sleep(1000);
    this.renewal.resolve();
  }

  private named(name: string): Hosted {
    const wanted = name.replace(/^@/, "").toLowerCase();
    const found = [...this.agents.values()].find((agent) => agent.state.name === wanted || agent.agent.name === wanted);
    if (!found) throw new Error(`no agent @${wanted} runs here`);
    return found;
  }

  private state(): HostState {
    return {
      pid: process.pid,
      url: this.store.setting("url"),
      people: this.store.settingsLike("key.").map((name) => name.slice(4)),
      offers: this.store.offers().map(({ person, tool, folder, levels }) => ({ person, tool, folder, levels })),
      agents: [...this.agents.values()].map((hosted) => ({ ...hosted.state, tool: hosted.agent.tool, folder: hosted.agent.folder, person: hosted.agent.person, level: hosted.agent.level, session: hosted.agent.session })),
    };
  }
}

/** One request to the running host; rejects when there is none. */
export function ask(paths: HostPaths, request: HostRequest): Promise<HostState> {
  return new Promise((resolve, reject) => {
    const socket = connect(paths.socket, () => socket.write(`${JSON.stringify(request)}\n`));
    let answer = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => (answer += chunk));
    socket.on("error", reject);
    socket.on("close", () => {
      if (!answer) return reject(new Error("the host ended without an answer"));
      const { result, error } = JSON.parse(answer) as { result?: HostState; error?: string };
      if (error !== undefined) reject(new Error(error));
      else resolve(result!);
    });
  });
}

/** Set by the service files (packages/cli/src/acp.ts). Not systemd's own INVOCATION_ID: every terminal below a service has that. */
export const SERVICE_VAR = "AGENT_HUB_ACP_SERVICE";

/** `agent-hub acp-host`, which the service runs. */
export async function main(): Promise<void> {
  const host = new Host(hostPaths(), { log: (line) => console.log(line) });
  await host.start();
  console.log("The host of Agent Hub's own agents runs.");
  const { promise, resolve } = Promise.withResolvers<void>();
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => resolve());
  const renew = await Promise.race([promise.then(() => false), host.renewed.then(() => true)]);
  await host.stop();
  // A service starts it again; one that runs in the background by itself does so itself.
  if (renew && !process.env[SERVICE_VAR]) spawn(process.execPath, process.argv.slice(1), { detached: true, stdio: "inherit" }).unref();
}
