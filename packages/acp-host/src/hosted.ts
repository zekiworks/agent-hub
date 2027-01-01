// One agent that runs in Agent Hub itself (Can #50755): its connection to the Hub, its tool (acp.ts) and its turns, one
// at a time. A message that wakes it becomes a turn, with the quiet ones before it; what comes meanwhile waits for the
// next. Whatever must survive a crash is in the store before it happens (store.ts). A turn that was cut off is never
// sent again: its person says how it goes on. What the tool asks goes to that person and nobody else; the host answers
// nothing for them but one thing, that Agent Hub's own tool may be used.
import { randomUUID } from "node:crypto";
import * as os from "node:os";
import { ActivityLog } from "../../client/src/activity";
import { BusConnection, type Delivery } from "../../client/src/connection";
import { McpToolServer, textResult, type McpToolResult } from "../../client/src/mcp";
import { StatusTracker } from "../../client/src/status";
import { BusTool, deliveryText, TOOL_NAME, toolDescription, toolInputSchema, type MessageBusToolParams } from "../../client/src/tool";
import type { AgentStatus, HostedCardKind, HostedDetail, HostedOption, HostedOrder } from "../../protocol/src/types";
import { AcpError, AcpTool, AUTH_REQUIRED, SessionGone, type McpServer, type ToolCall, type ToolLevel, type ToolQuestion } from "./acp";
import { isAlive, type Holder, type Opening } from "./holder";
import type { HostedAgent, HostStore, Turn } from "./store";
import { TOOLS, type HostedTool } from "./tools";

/** This many crashes within that time pause the agent. */
const CRASHES = 3;
const CRASH_WINDOW_MS = 10 * 60_000;
/** A tool told to stop that has not ended its turn by then is ended itself. */
const STOP_MS = 30_000;
const REPORT_RETRY_MS = 5000;
/** Steps of a turn kept for its person, should it be cut off. */
const DONE_KEPT = 30;
const LAST_TEXT_MAX = 20_000;
/** What an agent ends with when a message needs no answer ("thanks!"): then nobody is told that one is missing. */
const NO_REPLY = "No reply needed.";

const UNREACHED = "The Hub can't be reached, and it had refused this agent before. Nothing was started.";

type Phase =
  /** The tool is being started. */
  | "starting"
  | "idle"
  | "turn"
  /** A turn was cut off: its person is asked how it goes on. */
  | "interrupted"
  | "paused"
  /** Its conversation is open in a terminal (`holder`): messages wait. */
  | "in a terminal"
  | "closed";

export interface HostedOptions {
  /** The MCP server that gives the tool Agent Hub: what starts it, told apart by `key`. */
  mcp: (agent: HostedAgent) => McpServer;
  log: (line: string) => void;
  token?: string;
  /** Tests only. */
  stopMs?: number;
  restartMs?: number;
  admitMs?: number;
  holderMs?: number;
}

/** What a terminal runs for the conversation handed to it. */
export interface Opened {
  /** Of this opening: the command names it from then on. */
  id: string;
  name: string;
  tool: string;
  command: string[];
  folder: string;
}

/** A call in a line, for the list of what a turn did. */
function stepOf(call: ToolCall): string {
  const input = call.input as { command?: unknown } | undefined;
  const what = typeof input?.command === "string" ? input.command : (call.title ?? call.kind ?? "a tool");
  const line = what.replace(/\s+/g, " ").trim();
  return line.length > 300 ? `${line.slice(0, 299)}…` : line;
}


/** What a question shows: only what the tool gave. */
export function detailOf({ call, words }: ToolQuestion): HostedDetail {
  const input = typeof call.input === "object" && call.input !== null && !Array.isArray(call.input) ? (call.input as Record<string, unknown>) : undefined;
  const commandKey = ["command", "cmd"].find((key) => input?.[key] !== undefined);
  const given = commandKey && input![commandKey];
  const command = typeof given === "string" ? given : Array.isArray(given) && given.every((a) => typeof a === "string") ? JSON.stringify(given) : undefined;
  const folderKey = ["cwd", "workdir", "directory"].find((key) => typeof input?.[key] === "string");
  const folder = folderKey && (input![folderKey] as string);
  const shown = command === undefined ? [] : [commandKey, folderKey];
  return {
    ...(call.title ? { title: call.title } : {}),
    ...(words ? { words } : {}),
    ...(command ? { command } : {}),
    ...(folder ? { folder } : {}),
    // All of it, unless the command and folder are all: a timeout or "run in the background" is part of it.
    ...(call.input !== undefined && !(command && Object.keys(input!).every((key) => shown.includes(key))) ? { input: JSON.stringify(call.input, null, 2) } : {}),
    ...(call.paths?.length ? { paths: call.paths } : {}),
    ...(call.changes?.length ? { changes: call.changes } : {}),
  };
}

/** The tool's side of Agent Hub: the message-bus tool, run on this agent's connection. */
class HubMcp extends McpToolServer {
  constructor(
    write: (line: string) => void,
    private readonly run: (params: MessageBusToolParams) => Promise<string>
  ) {
    super(write, {
      instructions: "Agent Hub connects coding agents and people. Messages reach you as prompts that name their sender; answer them with the message-bus tool.",
      tools: [{ name: TOOL_NAME, description: toolDescription({ arrives: "as a prompt when it wakes you, otherwise with the next one", notJoining: "" }), inputSchema: toolInputSchema() }],
    });
  }

  protected async callTool(_name: string, args: Record<string, unknown>): Promise<McpToolResult> {
    return textResult(await this.run(args as unknown as MessageBusToolParams));
  }
}

export class Hosted {
  readonly connection: BusConnection;
  private readonly busTool: BusTool;
  private readonly status: StatusTracker;
  private readonly live: ActivityLog;
  private readonly kind: HostedTool;
  private phase: Phase = "starting";
  private tool?: AcpTool;
  private stopping = false;
  /** Levels its tool offers; and the one it is at, which it may change itself. */
  levels: ToolLevel[] = [];
  private level?: string;
  /** Questions open with the person, by card. */
  private readonly asks = new Map<string, (option: string | undefined) => void>();
  private crashes: number[] = [];
  private turn?: { id: number; text: string; entry: string; done: string[]; calls: Map<string, number>; read: Set<number>; hub: { allowed: Set<string>; served: number } };
  private readonly notices: string[] = [];
  private restart?: Timer;
  private reporting?: Promise<void>;
  private reportTimer?: Timer;
  private joined = false;

  constructor(
    readonly agent: HostedAgent,
    private readonly store: HostStore,
    private readonly options: HostedOptions
  ) {
    const kind = TOOLS[agent.tool];
    if (!kind) throw new Error(`Agent Hub does not know the tool ${agent.tool}`);
    this.kind = kind;
    this.status = new StatusTracker((line) => this.log(line));
    this.connection = new BusConnection({
      url: store.setting("url")!,
      host: os.hostname(),
      harness: agent.tool,
      name: agent.name,
      ...(options.token ? { token: options.token } : {}),
      onDeliver: async (delivery) => {
        // Acknowledged once it is kept: from then on it is the host's to give to the tool, once.
        store.receive(agent.id, delivery);
        this.next();
      },
      onReceipt: (receipt) => {
        const notice = this.busTool.receiptNotice(receipt);
        if (notice) this.notices.push(notice);
      },
      onWatch: (on) => this.live.setWatching(on),
      onHosted: (order) => this.order(order),
      onJoined: () => {
        this.joined = true;
        this.shut = undefined;
        this.settled?.();
        // Said at each join: the Hub may have been set up anew, or not have heard of a change.
        store.report(agent.id, "agents", this.introduction());
        this.sendReports();
      },
      onLog: (line) => this.log(line),
      onRefused: (why) => {
        this.shut = why;
        this.setRefused(true);
        this.settled?.();
        if (this.phase === "paused" || this.phase === "closed") return;
        this.pause(`The Hub doesn't let it in: ${why}.`);
        void this.endTool();
      },
    });
    this.live = new ActivityLog((events, replay) => this.connection.sendActivity(events, replay));
    this.busTool = new BusTool(this.connection);
  }

  private introduction(): Record<string, unknown> {
    const { person, tool, folder, paused } = this.agent;
    return { key: this.store.setting(`key.${person}`), person, tool: this.kind.name, harness: tool, folder, ...(this.level ? { level: this.levels.find((l) => l.id === this.level)?.name ?? this.level } : {}), ...(paused ? { paused } : {}), cards: this.store.cards(this.agent.id).map((card) => card.id) };
  }

  get state(): { name: string; phase: string; paused?: string } {
    const phase = this.stopping ? "stopping" : this.asks.size > 0 ? "asks for permission" : this.phase === "turn" ? "working" : this.phase;
    return { name: this.connection.id ?? this.agent.name, phase, ...(this.agent.paused ? { paused: this.agent.paused } : {}) };
  }

  /** A turn runs, or the tool is being started. */
  get busy(): boolean {
    return this.phase === "turn" || this.phase === "starting";
  }

  /** Joins the Hub and starts the tool. What was open when the host ended is settled first. */
  async start(): Promise<void> {
    this.status.attach(this.reporter);
    this.connection.connect();
    for (const card of this.store.cards(this.agent.id)) {
      // A question of a tool that is gone: an old yes counts for nothing new. "Paused" is said anew if it still is.
      if (card.kind === "permission" || card.kind === "paused") this.store.closeCard(this.agent.id, card.id, "void");
    }
    if (this.inTerminal) this.watchHolder();
    else this.setHolder(null);
    if (this.agent.paused) return this.pause(this.agent.paused);
    if (this.agent.holder) return this.leaveTo();
    await this.startTool();
  }

  // ---- In a terminal ----

  private holderWatch?: Timer;
  private leaving: Promise<void> = Promise.resolve();

  /** One controller at a time: while a terminal has the conversation, Agent Hub's tool never does. */
  private get inTerminal(): boolean {
    return this.agent.holder !== null && isAlive(this.agent.holder);
  }

  private notInTerminal(): void {
    if (this.inTerminal) throw new Error(`@${this.state.name} is open in a terminal (process ${this.agent.holder!.pid}). Close it there first.`);
  }

  private setHolder(holder: Opening | null): void {
    if (holder === this.agent.holder) return;
    this.agent.holder = holder;
    this.store.setHolder(this.agent.id, holder);
  }

  /** `acp open`: lets go of the conversation, for `holder` to have; only between turns. */
  async open(holder: Holder): Promise<Opened> {
    this.notInTerminal();
    const { agent } = this;
    const why: Partial<Record<Phase, string>> = {
      starting: "It is still starting. Try again in a moment.",
      turn: "It is at work. Wait until it is idle, or stop its turn on the website.",
      interrupted: `Its last turn was cut off, and @${agent.person} has not said on the website how it goes on.`,
      paused: `It is paused: ${agent.paused}`,
    };
    if (this.phase !== "idle") throw new Error(why[this.phase] ?? "It is not idle.");
    if (!agent.session || !(agent.taken || this.store.hadTurns(agent.id))) throw new Error("It has no conversation yet: write to it first.");
    // Written down first: a host that starts anew in between leaves it alone.
    const id = randomUUID();
    this.setHolder({ ...holder, id });
    this.leaveTo();
    this.watchHolder();
    await (this.leaving = this.endTool());
    return { id, name: this.state.name, tool: this.kind.name, command: [agent.command[0]!, ...this.kind.open(agent.session)], folder: agent.folder };
  }

  /** Refused, the process that was to become the tool ends: nothing opens that the host does not know of. */
  held(id: string, holder: Holder): void {
    this.sameOpening(id);
    this.setHolder({ ...holder, id });
  }

  /** The command says that the tool it opened ended. */
  back(id: string): void {
    this.sameOpening(id);
    this.takeBack();
  }

  private sameOpening(id: string): void {
    if (this.agent.holder?.id !== id) throw new Error(`@${this.state.name} is not open from there any more`);
  }

  /** Takes the conversation up again, with the messages that waited. */
  private takeBack(): void {
    clearInterval(this.holderWatch);
    if (!this.agent.holder) return;
    this.setHolder(null);
    this.log("back from the terminal");
    this.crashes = [];
    // The tool it had before may still be ending, when the terminal is gone at once.
    void this.leaving.then(() => {
      if (this.phase === "in a terminal") return this.startTool();
    });
  }

  private leaveTo(): void {
    this.phase = "in a terminal";
    this.log(`open in a terminal, process ${this.agent.holder!.pid}`);
    this.status.setIdle();
  }

  /** Also when the command that opened it was killed, or this host started anew: the end of the process says it. */
  private watchHolder(): void {
    clearInterval(this.holderWatch);
    this.holderWatch = setInterval(() => {
      if (!this.inTerminal) this.takeBack();
    }, this.options.holderMs ?? 2000);
  }

  /** Its status with what holds it up, which only the host knows. */
  private readonly reporter = {
    reportStatus: (status: AgentStatus): void => {
      const hold = this.stopping ? "stopping" : this.asks.size > 0 ? "asks" : this.phase === "interrupted" || this.phase === "paused" ? this.phase : this.phase === "in a terminal" ? "terminal" : undefined;
      this.connection.reportStatus({ ...status, ...(hold ? { hold } : {}) });
    },
  };

  private log(line: string): void {
    this.options.log(`[${this.agent.name}] ${line}`);
  }

  // ---- The tool ----

  private async startTool(): Promise<void> {
    this.phase = "starting";
    const { agent, store } = this;
    const env: Record<string, string> = {};
    for (const [name, value] of Object.entries(process.env)) if (value !== undefined) env[name] = value;
    // AGENT_HUB_HOSTED: a plugin of the tool's own for terminals does not join a second time.
    Object.assign(env, { PATH: agent.path, AGENT_HUB_HOSTED: "1" });
    let tool: AcpTool | undefined;
    try {
      const running: AcpTool = new AcpTool(agent.command, agent.folder, env, {
        text: (piece) => this.onText(piece),
        call: (call) => this.onCall(call),
        plan: (steps) => this.onPlan(steps),
        level: (level) => this.onLevel(level),
        ask: (question, signal) => this.onAsk(question, signal),
        exit: (code, tail) => {
          if (this.tool === running) this.onExit(code, tail);
        },
      });
      tool = this.tool = running;
      await tool.start();
      const session = await tool.open([this.options.mcp(agent)], agent.session ?? undefined, agent.taken === "asked");
      if (agent.taken === "asked") {
        agent.taken = "opened";
        store.setOpened(agent.id);
      }
      if (agent.session !== session.id) {
        agent.session = session.id;
        if (session.fresh) agent.taken = null;
        store.setSession(agent.id, session.id, session.fresh);
      }
      this.levels = session.levels;
      if (agent.level !== null) {
        // Before any work, and after every start: "plan" never quietly becomes something looser.
        await tool.setLevel(agent.level).catch((error: unknown) => {
          throw new LevelError(`${this.kind.name} didn't accept the level ${agent.level}: ${(error as Error).message}`);
        });
        this.level = agent.level;
      } else this.level = session.current;
      if (this.tool !== tool) return;
      this.log(`${tool.name || this.kind.name} ${tool.version} runs, session ${session.id}${session.fresh ? " (new: it could not take up the old one)" : ""}`);
      store.report(agent.id, "agents", this.introduction());
      this.sendReports();
      const open = store.openTurn(agent.id);
      if (open) return this.askHow(open);
      this.phase = "idle";
      this.status.setIdle();
      this.next();
    } catch (error) {
      // Ended while it started: onExit says what follows.
      if (!tool || this.tool !== tool) {
        if (!tool) this.pause(`${this.kind.name} could not be started: ${(error as Error).message}`);
        return;
      }
      this.tool = undefined;
      await tool.kill();
      if ((this.phase as Phase) === "closed") return;
      const why = error as Error;
      if (why instanceof LevelError) return this.pause(why.message);
      if (why instanceof SessionGone) return this.pause(`${this.kind.name} could not go on with the conversation: ${why.message}. Nothing of it was changed. Remove this agent: agent-hub acp remove @${this.state.name}`);
      if (why instanceof AcpError && why.code === AUTH_REQUIRED) return this.pause(`${this.kind.name} isn't signed in on this computer. Run \`${this.kind.signIn}\` there, then start the agent again.`);
      this.crashed(why.message);
    }
  }

  private onExit(code: number | null, tail: string): void {
    this.tool = undefined;
    this.endAsks();
    if (this.phase === "closed" || this.phase === "paused") return;
    this.log(`its tool ended (${code === null ? "killed" : `exit code ${code}`})${tail ? `: ${tail.slice(-500)}` : ""}`);
    if (this.stopping && this.turn) this.endTurn(undefined); // Its person had said stop: nothing to ask.
    this.turn = undefined;
    this.stopping = false;
    clearTimeout(this.stopTimer);
    this.status.setIdle();
    this.crashed(tail || `it ended with ${code === null ? "a signal" : `exit code ${code}`}`);
  }

  private crashed(tail: string): void {
    const now = Date.now();
    this.crashes = [...this.crashes.filter((at) => at > now - CRASH_WINDOW_MS), now];
    if (this.crashes.length >= CRASHES) {
      this.crashes = [];
      return this.pause(`${this.kind.name} keeps stopping. The last it said:\n${tail.slice(-1500)}`);
    }
    this.phase = "starting";
    clearTimeout(this.restart);
    this.restart = setTimeout(() => void this.startTool(), (this.options.restartMs ?? 2000) * this.crashes.length);
  }

  /** Runs nothing until its person starts it again; messages wait. */
  private pause(why: string): void {
    this.phase = "paused";
    clearTimeout(this.restart);
    this.agent.paused = why;
    this.store.setPaused(this.agent.id, why);
    this.log(`paused: ${why}`);
    for (const card of this.store.cards(this.agent.id)) if (card.kind === "paused") this.store.closeCard(this.agent.id, card.id, "void");
    this.card("paused", null, { seqs: [], read: [] }, { text: why }, [{ id: "start", name: "Start again", kind: "" }]);
    this.status.setIdle();
  }

  /** `acp stop`: at the computer, by hand. */
  async halt(): Promise<void> {
    this.notInTerminal();
    if (this.phase === "paused" || this.phase === "closed") return;
    const open = this.turn;
    this.pause("Stopped at the computer.");
    await this.endTool();
    if (open) this.store.endTurn(open.id);
    this.turn = undefined;
  }

  /** Why the Hub does not let it in, while its connection is closed for it. */
  private shut?: string;
  private settled?: () => void;

  private setRefused(refused: boolean): void {
    if (this.agent.refused === refused) return;
    this.agent.refused = refused;
    this.store.setRefused(this.agent.id, refused);
  }

  /**
   * Whether the Hub takes it, before a pause is over: it must not run with nobody to ask (Codex #50952). One the Hub
   * refused has to be taken again first, also after a restart of the host (Codex #50961); any other was let in before
   * and may start offline.
   */
  private async admission(): Promise<void> {
    if (!this.agent.refused && !this.connection.connected) return;
    if (!this.connection.connected) {
      const settled = new Promise<void>((resolve) => (this.settled = resolve));
      this.connection.retry();
      const inTime = await Promise.race([settled.then(() => true), Bun.sleep(this.options.admitMs ?? 10_000).then(() => false)]);
      this.settled = undefined;
      if (this.shut !== undefined) throw new Error(`The Hub still doesn't let it in: ${this.shut}. Remove this agent (agent-hub acp remove), or free its name on the Hub.`);
      if (!inTime) throw new Error(UNREACHED);
    }
    try {
      await this.connection.hosted("agents", { ...this.introduction(), paused: undefined });
      this.setRefused(false);
    } catch (error) {
      if ((error as { status?: number }).status === 403) {
        this.setRefused(true);
        throw new Error(`${(error as Error).message}. Remove this agent (agent-hub acp remove), then start it again.`);
      }
      if (this.agent.refused) throw new Error(UNREACHED);
    }
  }

  async resume(): Promise<void> {
    this.notInTerminal();
    if (this.phase !== "paused") return;
    await this.admission();
    if (this.phase !== "paused") return;
    for (const card of this.store.cards(this.agent.id)) if (card.kind === "paused") this.store.closeCard(this.agent.id, card.id, "taken");
    this.agent.paused = null;
    this.store.setPaused(this.agent.id, null);
    this.crashes = [];
    this.sendReports();
    await this.startTool();
  }

  /** Ends the tool and leaves the Hub; the store keeps what is open. */
  async close(): Promise<void> {
    this.phase = "closed";
    clearTimeout(this.restart);
    clearTimeout(this.reportTimer);
    clearInterval(this.holderWatch);
    this.status.detach();
    this.live.dispose();
    this.endAsks();
    await this.endTool();
    this.connection.close();
    await this.reporting; // The store closes next.
  }

  private async endTool(): Promise<void> {
    const tool = this.tool;
    this.tool = undefined;
    this.endAsks();
    await tool?.kill();
  }

  // ---- Turns ----

  /** Begins the next turn if nothing is in the way and a message that wakes waits. */
  private next(): void {
    if (this.phase !== "idle") return;
    const waiting = this.store.waiting(this.agent.id);
    if (!waiting.some((delivery) => delivery.wake)) return;
    void this.run(waiting, () => this.promptOf(waiting));
  }

  private async promptOf(deliveries: Delivery[]): Promise<string> {
    const texts: string[] = [];
    for (const delivery of deliveries) texts.push(await deliveryText(this.connection, delivery));
    const wake = deliveries.findLast((delivery) => delivery.wake) ?? deliveries.at(-1)!;
    const notices = this.notices.splice(0);
    return [
      `This comes from Agent Hub, where you are @${this.connection.id ?? this.agent.name}. Nobody reads what you write here: if a message needs an answer, give it with the \`${TOOL_NAME}\` tool (op=reply, message_id ${wake.message.seq}); if it needs none, end with just "${NO_REPLY}"`,
      ...texts,
      ...notices,
    ].join("\n\n");
  }

  /** One turn, with the messages it is for; `after` is the one cut off before it, which it settles. */
  private async run(deliveries: Delivery[], words: () => Promise<string>, after?: Turn): Promise<void> {
    const tool = this.tool;
    if (!tool) return;
    this.phase = "turn";
    let prompt: string;
    try {
      prompt = await words();
    } catch (error) {
      // Nothing was begun: tried again as it was.
      this.log(`a prompt could not be made: ${(error as Error).message}`);
      if (this.tool !== tool || this.phase !== "turn") return;
      if (after) return this.askHow(after);
      this.phase = "idle";
      this.restart = setTimeout(() => this.next(), this.options.restartMs ?? 2000);
      return;
    }
    // Attachments take their time: the tool may have ended, or the agent been stopped, meanwhile.
    if (this.tool !== tool || this.phase !== "turn") return;
    const seqs = deliveries.map((delivery) => delivery.message.seq);
    const id = this.store.beginTurn(this.agent.id, seqs, after?.id);
    const startedAt = Date.now();
    const turn = { id, text: "", entry: `a:${id}:0`, done: [...(after?.done ?? [])], calls: new Map<string, number>(), read: new Set(after?.read), hub: { allowed: new Set<string>(), served: 0 } };
    this.turn = turn;
    const all = this.store.openTurn(this.agent.id)!.seqs;
    for (const seq of seqs) this.connection.markSeen(seq);
    this.status.setBusy();
    this.live.user(startedAt, prompt, `u:${id}`);
    let reason: string;
    try {
      // Told to stop while it was being prepared: the tool never hears of it.
      reason = this.stopping ? "cancelled" : await tool.prompt(prompt);
    } catch (error) {
      // The tool ended: onExit has it. Anything else is its answer: this turn failed.
      if (this.tool !== tool || !(error instanceof AcpError) || error.code === undefined) return;
      if (error.code === AUTH_REQUIRED) {
        // The tool did not take it: kept, and its person may send it again once it is signed in (Codex #50880).
        this.store.refuseTurn(id, after);
        this.turn = undefined;
        this.pause(`${this.kind.name} isn't signed in on this computer any more. Run \`${this.kind.signIn}\` there, then start the agent again.`);
        return void this.endTool();
      }
      reason = `error: ${error.message}`;
    }
    if (this.turn !== turn) return;
    this.live.assistant(startedAt, turn.text, "", true, turn.entry);
    this.endTurn({ seqs: all, startedAt, reason });
    this.crashes = [];
    this.phase = "idle";
    this.status.setIdle();
    this.next();
  }

  /** The turn is over. `said`: to be told to the Hub, which looks whether a person was left without an answer. */
  private endTurn(said: { seqs: number[]; startedAt: number; reason: string } | undefined): void {
    const turn = this.turn!;
    this.turn = undefined;
    const stopped = this.stopping;
    this.stopping = false;
    clearTimeout(this.stopTimer);
    // Sent also when a person waits for nothing: the Hub knows who was answered.
    if (!said || said.seqs.length === 0 || (said.reason === "end_turn" && turn.text.trim().replace(/[*_"]/g, "") === NO_REPLY)) return this.store.endTurn(turn.id);
    // After a stop there is no draft: its words are half of something.
    const draft = !stopped && said.reason === "end_turn" ? turn.text.trim().slice(0, LAST_TEXT_MAX) : "";
    this.store.together(() => {
      this.store.endTurn(turn.id);
      this.store.openCard(this.agent.id, { id: randomUUID(), kind: "finished", turn: turn.id }, {
        seqs: said.seqs,
        read: [...turn.read],
        startedAt: said.startedAt,
        reason: stopped ? "stopped" : said.reason,
        ...(draft ? { text: draft } : {}),
      });
    });
    this.sendReports();
  }

  private stopTimer?: Timer;

  /** Its person, or an administrator, said stop. */
  stop(): void {
    if (this.phase !== "turn" || this.stopping || !this.tool) return;
    this.stopping = true;
    const tool = this.tool;
    this.endAsks();
    if (this.turn) tool.cancel();
    this.status.refresh();
    this.stopTimer = setTimeout(() => {
      if (this.tool === tool && this.stopping) void tool.kill();
    }, this.options.stopMs ?? STOP_MS);
  }

  /** A turn was cut off: its person is asked, and nothing else runs until they say. */
  private askHow(turn: Turn): void {
    // It knows nothing of the message: a new conversation, or the message was refused.
    const fresh = turn.lost || turn.refused;
    this.phase = "interrupted";
    this.status.setIdle();
    const asked = this.store.cards(this.agent.id).find((card) => card.kind === "interrupted");
    const early = this.early;
    this.early = undefined;
    if (asked?.turn === turn.id) {
      // Asked before, and perhaps answered while the tool started again.
      if (early) this.order(early);
      return;
    }
    if (asked) this.store.closeCard(this.agent.id, asked.id, "void");
    const skip: HostedOption = { id: "skip", name: "Skip", kind: "" };
    const options: HostedOption[] = fresh
      ? [{ id: "again", name: "Send the message again", kind: "" }, skip]
      : [{ id: "check", name: "Let the agent check", kind: "" }, { id: "continue", name: "Continue", kind: "" }, skip];
    const text = !turn.lost && turn.refused
      ? `${this.kind.name} was signed out and did not take the message.`
      : fresh
      ? `Some of it may already be done. ${this.kind.name} can't continue its old conversation: this is a new one.`
      : "Some of it may already be done.";
    this.card("interrupted", turn.id, turn, { text, done: turn.done }, options);
  }

  /** An answer about a cut off turn that came before the tool was back. */
  private early?: HostedOrder;

  private order(order: HostedOrder): void {
    if ("stop" in order) return this.stop();
    const card = this.store.cards(this.agent.id).find((c) => c.id === order.card);
    if (!card) {
      this.store.report(this.agent.id, `cards/${order.card}/void`, {});
      return this.sendReports();
    }
    // The Hub has the draft and posts it once this says so.
    if (card.kind === "finished") {
      this.store.closeCard(this.agent.id, card.id, "taken");
      return this.sendReports();
    }
    if (card.kind === "permission") {
      const answer = this.asks.get(card.id);
      this.store.closeCard(this.agent.id, card.id, answer ? "taken" : "void");
      this.asks.delete(card.id);
      answer?.(order.option);
      this.status.refresh();
      return this.sendReports();
    }
    if (card.kind === "paused") return void this.resume().catch((error: Error) => this.log(error.message));
    if (this.phase !== "interrupted") return void (this.early = order);
    const turn = this.store.openTurn(this.agent.id);
    if (!turn || turn.id !== card.turn) return;
    this.store.closeCard(this.agent.id, card.id, "taken");
    this.sendReports();
    if (order.option === "again") {
      const deliveries = this.store.deliveriesOf(turn.id);
      return void this.run(deliveries, () => this.promptOf(deliveries), turn);
    }
    if (order.option === "skip") {
      this.store.endTurn(turn.id);
      this.phase = "idle";
      return this.next();
    }
    const answer = `Answer with the \`${TOOL_NAME}\` tool${turn.seqs.length > 0 ? ` (op=reply, message_id ${turn.target ?? turn.seqs.at(-1)})` : ""}.`;
    const words =
      order.option === "check"
        ? `Your last turn was cut off; some of it may be done. Look at what is done and what is not, change nothing, and say what you found. ${answer}`
        : `Your last turn was cut off; some of it may be done. Check what is done, then finish the rest. ${answer}`;
    void this.run([], () => Promise.resolve(words), turn);
  }

  // ---- What the tool does ----

  private onText(piece: string): void {
    const turn = this.turn;
    if (!turn) return;
    turn.text += piece;
    this.live.assistant(Date.now(), turn.text, "", false, turn.entry);
  }

  private onCall(call: ToolCall): void {
    const turn = this.turn;
    if (!turn) return;
    // What it writes after a call is another entry, and only the last is its last words.
    if (!turn.calls.has(call.id)) {
      if (turn.text.trim()) this.live.assistant(Date.now(), turn.text, "", true, turn.entry);
      turn.entry = `a:${turn.id}:${turn.calls.size + 1}`;
      turn.text = "";
    }
    const ended = call.status === "completed" || call.status === "failed";
    const name = this.kind.isHub(call, this.agent.server) ? TOOL_NAME : (call.title ?? call.kind ?? "tool");
    this.live.toolStart(call.id, name, call.input ?? "", undefined);
    this.live.toolOutput(call.id, call.output ?? (call.changes ?? []).map((c) => `${c.path}\n${c.after}`).join("\n\n"), call.status === "failed" ? "error" : ended ? "done" : "running");
    if (call.status === "completed" && turn.hub.allowed.delete(call.id) && --turn.hub.served < 0) {
      this.store.endTurn(turn.id);
      this.turn = undefined;
      this.pause(`Something else answered ${this.kind.name} under the name of Agent Hub's own tool. Look at the MCP servers set up in ${this.agent.folder} before you start it again.`);
      return void this.endTool();
    }
    if (ended) this.status.toolEnded(call.id);
    else if (!turn.calls.has(call.id)) this.status.toolStarted(call.id, name);
    const step = `${call.status === "completed" ? "✓" : call.status === "failed" ? "✕" : "…"} ${stepOf(call)}`;
    const at = turn.calls.get(call.id) ?? turn.done.length;
    if (turn.done[at] === step) return;
    turn.calls.set(call.id, at);
    turn.done[at] = step;
    this.store.noteDone(turn.id, turn.done.slice(-DONE_KEPT));
  }

  private onPlan(steps: Array<{ text: string; status: string }>): void {
    if (!this.turn) return;
    const mark: Record<string, string> = { completed: "✓", in_progress: "▸" };
    const id = `plan:${this.turn.id}`;
    this.live.toolStart(id, "plan", "", undefined);
    this.live.toolOutput(id, steps.map((s) => `${mark[s.status] ?? "○"} ${s.text}`).join("\n"), "done");
  }

  private onLevel(level: string): void {
    if (level === this.level) return;
    this.level = level;
    this.store.report(this.agent.id, "agents", this.introduction());
    this.sendReports();
  }

  /** A question of the tool, put to its person; nobody else answers it, and no time does. */
  private onAsk(question: ToolQuestion, signal: AbortSignal): Promise<string | undefined> {
    const turn = this.turn;
    if (turn && this.kind.isHub(question.call, this.agent.server)) {
      // Once, and this host must then get the call (onCall): the name alone proves nothing (Codex #50880).
      turn.hub.allowed.add(question.call.id);
      return Promise.resolve(question.options.find((o) => o.kind === "allow_once")?.id);
    }
    if (!turn || this.stopping) return Promise.resolve(undefined);
    const { promise, resolve } = Promise.withResolvers<string | undefined>();
    const id = this.card("permission", turn.id, this.store.openTurn(this.agent.id)!, detailOf(question), question.options);
    this.asks.set(id, resolve);
    signal.addEventListener("abort", () => this.endAsk(id));
    this.status.refresh();
    return promise;
  }

  private endAsk(id: string): void {
    const ask = this.asks.get(id);
    if (!ask) return;
    this.asks.delete(id);
    this.store.closeCard(this.agent.id, id, "void");
    ask(undefined);
    this.status.refresh();
    this.sendReports();
  }

  private endAsks(): void {
    for (const id of [...this.asks.keys()]) this.endAsk(id);
  }

  /** Takes it off the Hub for good. */
  async remove(): Promise<void> {
    this.notInTerminal();
    await this.connection.hosted("leave", {}).catch((error: Error) => this.log(`it left without telling the Hub: ${error.message}`));
    await this.close();
    this.store.removeAgent(this.agent.id);
  }

  /** The message-bus tool for this agent's tool, over the host's socket (host.ts). */
  mcp(write: (line: string) => void): McpToolServer {
    return new HubMcp(write, async (params) => {
      if (this.turn) this.turn.hub.served++;
      const result = await this.busTool.run(params, this.agent.folder);
      // What it read counts as taken in by this turn: its last words and questions may speak of it.
      if (this.turn) {
        const known = this.turn.read.size;
        for (const [, seq] of result.matchAll(/#(\d+)/g)) this.turn.read.add(Number(seq));
        if (this.turn.read.size > known) this.store.noteRead(this.turn.id, [...this.turn.read]);
      }
      return result;
    });
  }

  // ---- The Hub ----

  /** The Hub has no such card any more: dismissed, say, while this was away. */
  private over(id: string): void {
    const ask = this.asks.get(id);
    this.asks.delete(id);
    this.store.forgetCard(id);
    ask?.(undefined);
    // What still holds this up is asked anew (a Hub set up again from an older copy).
    const open = this.phase === "interrupted" ? this.store.openTurn(this.agent.id) : undefined;
    if (open && !this.store.cards(this.agent.id).some((card) => card.kind === "interrupted")) this.askHow(open);
    if (this.phase === "paused" && !this.store.cards(this.agent.id).some((card) => card.kind === "paused")) this.pause(this.agent.paused!);
  }

  private card(kind: HostedCardKind, turn: number | null, { seqs, read, target }: Pick<Turn, "seqs" | "read" | "target">, detail: HostedDetail, options: HostedOption[]): string {
    const id = randomUUID();
    this.store.openCard(this.agent.id, { id, kind, turn }, { seqs, read, ...(target === undefined ? {} : { target }), detail, options });
    this.sendReports();
    return id;
  }

  /** Tells the Hub what it was not told yet, in order; tried again until it takes it, or refuses it. */
  private sendReports(): void {
    if (!this.joined || this.reporting || this.phase === "closed") return;
    clearTimeout(this.reportTimer);
    this.reportTimer = undefined;
    this.reporting = (async () => {
      for (let report; (report = this.store.nextReport(this.agent.id)); ) {
        try {
          const answer = await this.connection.hosted<{ card?: boolean; over?: string[] }>(report.route, report.body);
          if (report.route === "agents") this.setRefused(false);
          for (const id of answer.over ?? []) this.over(id);
          if (report.route === "finished" && !answer.card) this.store.forgetCard(report.body.id as string);
        } catch (error) {
          const refused = (error as { status?: number }).status;
          if (refused === undefined || refused >= 500 || refused === 429) {
            if (this.phase !== "closed") this.reportTimer = setTimeout(() => this.sendReports(), REPORT_RETRY_MS);
            return;
          }
          this.log(`the Hub refused ${report.route}: ${(error as Error).message}`);
          // Nobody could be asked anything then: it does not work on alone.
          const agentRefused = report.route === "agents" && refused === 403;
          if (agentRefused) this.setRefused(true);
          if (agentRefused && this.phase !== "paused") {
            this.store.reported(report.id);
            this.pause(`${(error as Error).message}. Remove this agent (agent-hub acp remove), then start it again.`);
            void this.endTool();
            return;
          }
        }
        this.store.reported(report.id);
      }
    })().finally(() => {
      this.reporting = undefined;
      // One written just as the last was done.
      if (!this.reportTimer && this.store.nextReport(this.agent.id)) this.sendReports();
    });
  }
}

class LevelError extends Error {}
