// The host of Agent Hub's own agents (packages/acp-host) for tests, with a tool that speaks the protocol as Kimi Code
// does (fake-acp.ts).
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ask, Host, hostPaths, type HostPaths, type HostState } from "../../packages/acp-host/src/host";
import { post, type TestHub } from "./hub";

const FAKE = path.join(import.meta.dir, "fake-acp.ts");

export class TestHost {
  readonly token = `acp-host-test-${crypto.randomUUID()}`;
  readonly key = `key-${crypto.randomUUID()}`;
  readonly dir = mkdtempSync(path.join(tmpdir(), "acp-host-"));
  readonly paths: HostPaths = hostPaths(this.dir);
  private host?: Host;

  async start(): Promise<void> {
    this.host = new Host(this.paths, { log: () => {}, token: this.token, restartMs: 10, stopMs: 400, admitMs: 1500, holderMs: 30 });
    await this.host.start();
  }

  async stop(): Promise<void> {
    await this.host?.stop();
    this.host = undefined;
  }

  async dispose(): Promise<void> {
    await this.stop();
    rmSync(this.dir, { recursive: true, force: true });
  }

  /** A request to the Hub with the computer's agent token. */
  toHub(hub: TestHub, route: string, body: object): Promise<Response> {
    return fetch(`${hub.url}/api/hosted/${route}`, { method: "POST", headers: { "Content-Type": "application/json", "X-Agent-Token": this.token }, body: JSON.stringify(body) });
  }

  /** The code a person confirms, as `agent-hub acp` asks for it. */
  async code(hub: TestHub, key = this.key): Promise<string> {
    return ((await (await this.toHub(hub, "keys", { key, machine: "bariton" })).json()) as { code: string }).code;
  }

  /** The host works for `human` from now on, who allows it unless they did already. */
  async pair(hub: TestHub, human: string, allow = true): Promise<void> {
    if (allow) await post(hub, `/api/hosted/keys/${await this.code(hub)}`, human, { allow: true });
    await ask(this.paths, { op: "pair", url: hub.url, person: human, key: this.key });
  }

  async agent(name: string, { level = "default", flags = [] as string[], person = "umit" } = {}): Promise<void> {
    const folder = path.join(this.dir, `folder-${name}`);
    mkdirSync(folder, { recursive: true });
    await ask(this.paths, { op: "start", agent: { name, person, tool: "kimi", command: this.command(name, flags), folder, path: process.env.PATH!, level } });
    await this.phase(name, "idle");
  }

  /** What starts the tool that writes its log under `name`. */
  command(name: string, flags: string[] = []): string[] {
    return [process.execPath, FAKE, this.log(name), ...flags];
  }

  log(name: string): string {
    return path.join(this.dir, `${name}.log`);
  }

  logged(name: string): string[] {
    return existsSync(this.log(name)) ? readFileSync(this.log(name), "utf8").trim().split("\n") : [];
  }

  prompts(name: string): string[] {
    return this.logged(name).flatMap((line) => (line.startsWith("prompt ") ? [JSON.parse(line.slice(7)) as string] : []));
  }

  async phase(name: string, wanted: string): Promise<HostState["agents"][number]> {
    return until(`${name} ${wanted}`, async () => (await ask(this.paths, { op: "state" })).agents.find((a) => a.name === name && a.phase === wanted));
  }
}

export async function until<T>(what: string, look: () => T | undefined | false | Promise<T | undefined | false>, ms = 8000): Promise<T> {
  for (const end = Date.now() + ms; ; ) {
    const found = await look();
    if (found) return found;
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await Bun.sleep(15);
  }
}
