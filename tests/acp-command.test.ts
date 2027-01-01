// `agent-hub acp` as a person runs it (packages/cli/src/acp.ts; Can #50755): the real command, with a program named kimi
// that speaks the protocol (support/fake-acp.ts), its own home folder and the host in the background.
import { Database } from "bun:sqlite";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { launchdPlist, systemdUnit } from "../packages/cli/src/acp";
import { isAlive, type Holder } from "../packages/acp-host/src/holder";
import { ask, hostPaths, type HostRequest } from "../packages/acp-host/src/host";
import { until } from "./support/acp";
import { post, startHub, type TestHub } from "./support/hub";

const BIN = path.resolve(import.meta.dir, "../packages/cli/src/bin.ts");
let hub: TestHub;
let home: string;
let shop: string;

beforeAll(() => {
  hub = startHub({ humans: ["umit", "can"] });
  // Not below the system's temporary folder by name: sockets have short paths, and the folder is the agent's.
  home = realpathSync(mkdtempSync(path.join(tmpdir(), "acp-")));
  shop = path.join(home, "shop");
  mkdirSync(shop);
  mkdirSync(path.join(home, "bin"));
  const kimi = path.join(home, "bin", "kimi");
  writeFileSync(kimi, `#!/bin/sh\n[ "$1" = session ] && exec cat "${path.join(home, "past.json")}"\n[ "$1" = --session ] && { echo "window of $2 in $(pwd) hosted=$AGENT_HUB_HOSTED"; [ -e "${path.join(home, "deaf")}" ] && { trap "" HUP; while :; do sleep 0.1; done; }; read line; echo "typed $line"; exit 3; }\nexec "${process.execPath}" "${path.join(import.meta.dir, "support/fake-acp.ts")}" "${path.join(home, "kimi.log")}"\n`);
  chmodSync(kimi, 0o755);
});

const paths = () => hostPaths(path.join(home, ".agent-hub"));
function run(args: string[], cwd = shop): { out: () => string; code: Promise<number> } {
  const child = Bun.spawn([process.execPath, BIN, "acp", ...args], {
    cwd,
    env: { ...process.env, HOME: home, PATH: `${path.join(home, "bin")}:${process.env.PATH}`, AGENT_HUB_URL: hub.url, AGENT_HUB_TOKEN_FILE: path.join(home, "token"), AGENT_HUB_ACP_NO_SERVICE: "1", INVOCATION_ID: "a terminal below some other service" } as Record<string, string>,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  let out = "";
  const read = async (stream: ReadableStream<Uint8Array>): Promise<void> => {
    const reader = stream.getReader();
    for (let got; !(got = await reader.read()).done; ) out += new TextDecoder().decode(got.value);
  };
  const both = Promise.all([read(child.stdout), read(child.stderr)]);
  return { out: () => out, code: child.exited.then(async (code) => (await both, code)) };
}

afterAll(async () => {
  // This host and no other: this checkout may run one for real.
  const host = await ask(paths(), { op: "state" }).catch(() => undefined);
  for (const { name } of host?.agents ?? []) await ask(paths(), { op: "remove", name }).catch(() => undefined);
  if (host) process.kill(host.pid);
  await hub.stop();
  rmSync(home, { recursive: true, force: true });
});

test("it starts an agent that stays when the command is over, after its person allowed the computer", async () => {
  // Nothing is started on a guess.
  for (const [args, says] of [
    [["kimi"], "--level default|plan|yolo"],
    [["kimi", "--level", "wild"], 'no level "wild"'],
    [["kimi", "--level", "yolo"], "Add --yes"],
    [["goose"], "can't run \"goose\""],
    [["stop", "@shop-kimi"], "nothing runs in Agent Hub on this computer"],
  ] as const) {
    const refused = run([...args]);
    expect([await refused.code, refused.out()]).toEqual([1, expect.stringContaining(says)]);
  }
  const inHome = run(["kimi", "--level", "default"], home);
  expect([await inHome.code, inHome.out()]).toEqual([1, expect.stringContaining("Start it in the project's folder")]);

  const first = run(["kimi", "--level", "default"]);
  const code = await until("its address", () => /#\/host\/([A-Z0-9-]+)/.exec(first.out())?.[1]);
  await post(hub, `/api/hosted/keys/${code}`, "umit", { allow: true });
  expect([await first.code, first.out()]).toEqual([0, expect.stringContaining("@shop-kimi is on Agent Hub. You can close this terminal.")]);
  // The command is over; the agent answers.
  const { seq } = (await post(hub, "/api/messages", "umit", { from: "umit", to: "@shop-kimi", text: "Hello.\ndo: reply still here" })).message;
  await until("its answer", async () => {
    const { conversation } = (await (await fetch(`${hub.url}/api/messages/${seq}`, { headers: hub.as("umit") })).json()) as { conversation: { id: string } };
    const { messages } = (await (await fetch(`${hub.url}/api/conversations/${conversation.id}/messages?limit=10`, { headers: hub.as("umit") })).json()) as { messages: Array<{ text: string }> };
    return messages.some((m) => m.text === "still here");
  });

  // A second one in the folder: no second question to her, a name of its own, and a warning.
  const second = run(["kimi", "--level", "plan"]);
  expect(await second.code).toBe(0);
  expect(second.out()).toContain("@shop-kimi also works in this folder. They can overwrite each other's changes.");
  expect(second.out()).toContain("@shop-kimi-2 is on Agent Hub.");
  const list = run(["list"]);
  await list.code;
  expect(list.out()).toBe(`@shop-kimi  idle  Kimi Code, default, in ${shop}, for @umit\n@shop-kimi-2  idle  Kimi Code, plan, in ${shop}, for @umit\n`);
}, 60_000);

test("open: the tool's own window with its conversation in this terminal; messages wait until it is closed", async () => {
  const blind = run(["open", "@shop-kimi"]);
  expect([await blind.code, blind.out()]).toEqual([1, expect.stringContaining("It opens in a terminal")]);
  let shown = "";
  const open = () =>
    Bun.spawn([process.execPath, BIN, "acp", "open", "@shop-kimi"], {
      cwd: home,
      env: { ...process.env, HOME: home, AGENT_HUB_TOKEN_FILE: path.join(home, "token") } as Record<string, string>,
      terminal: { cols: 200, rows: 40, data: (_terminal: unknown, data: Uint8Array) => void (shown += new TextDecoder().decode(data)) },
    });
  const phase = async () => (await ask(paths(), { op: "state" })).agents.find((a) => a.name === "shop-kimi")!.phase;
  const child = open();
  await until("its window", () => /window of \S+ in (\S+) hosted=1/.exec(shown)?.[1] === shop);
  const { seq } = (await post(hub, "/api/messages", "umit", { from: "umit", to: "@shop-kimi", text: "do: reply after the window" })).message;
  await Bun.sleep(300);
  expect(await phase()).toBe("in a terminal");
  child.terminal!.write("bye\n");
  expect(await child.exited).toBe(3);
  expect(shown).toContain("typed bye");
  expect(shown).toContain("@shop-kimi is back in Agent Hub.");
  await until("its answer", async () => {
    const { conversation } = (await (await fetch(`${hub.url}/api/messages/${seq}`, { headers: hub.as("umit") })).json()) as { conversation: { id: string } };
    const { messages } = (await (await fetch(`${hub.url}/api/conversations/${conversation.id}/messages?limit=10`, { headers: hub.as("umit") })).json()) as { messages: Array<{ text: string }> };
    return messages.some((m) => m.text === "after the window");
  });
  // The command stopped while its tool ended and another window opened: its late word takes nothing from that one.
  const agents = new Database(paths().db, { readonly: true });
  const holder = () => JSON.parse(agents.query<{ holder: string | null }, []>("SELECT holder FROM agents WHERE name = 'shop-kimi'").get()!.holder ?? "null") as { pid: number } | null;
  const windows = () => shown.match(/window of/g)?.length ?? 0;
  shown = "";
  const first = open();
  await until("the first window", () => windows() === 1);
  process.kill(first.pid, "SIGSTOP");
  process.kill(holder()!.pid, "SIGKILL");
  await until("it back by itself", async () => (await phase()) === "idle", 15_000);
  const other = open();
  await until("the other window", () => windows() === 2);
  const tool = holder()!.pid;
  process.kill(first.pid, "SIGCONT");
  await first.exited;
  expect([await phase(), holder()!.pid]).toEqual(["in a terminal", tool]);
  expect(shown).toContain("Agent Hub takes @shop-kimi back by itself.");
  other.terminal!.write("bye\n");
  await other.exited;
  agents.close();

  // The window closed, and a tool that goes on without one: ended, or the agent would never come back.
  writeFileSync(path.join(home, "deaf"), "");
  shown = "";
  const closed = open();
  await until("its window again", () => shown.includes("window of"));
  process.kill(closed.pid, "SIGHUP");
  await until("it back", async () => (await phase()) === "idle");
  await closed.exited;
}, 60_000);

test("open: nothing opens that the host has not written down, when it refuses or the command is killed first (Codex #50987)", async () => {
  const dir = path.join(home, "stub");
  const stub = hostPaths(path.join(dir, ".agent-hub"));
  mkdirSync(stub.dir, { recursive: true });
  const held: Holder[] = [];
  let answer: string | undefined = JSON.stringify({ error: "no" });
  const server = createServer((socket) => {
    socket.once("data", (data) => {
      const request = JSON.parse(String(data)) as HostRequest;
      if (request.op === "open") return void socket.end(JSON.stringify({ result: { open: { id: "1", name: "shop", tool: "Kimi Code", command: ["/bin/echo", "it", "opened"], folder: home } } }));
      if (request.op === "held") held.push(request.holder);
      if (request.op !== "held" || answer) socket.end(answer ?? "");
    });
    socket.on("error", () => {});
  });
  await new Promise<void>((resolve) => server.listen(stub.socket, resolve));
  let shown = "";
  const open = () =>
    Bun.spawn([process.execPath, BIN, "acp", "open", "@shop"], {
      env: { ...process.env, HOME: dir } as Record<string, string>,
      terminal: { cols: 200, rows: 40, data: (_terminal: unknown, data: Uint8Array) => void (shown += new TextDecoder().decode(data)) },
    });
  try {
    expect(await open().exited).toBe(1);
    expect(shown).toContain("Kimi Code was not opened: no");
    answer = undefined;
    const killed = open();
    await until("it waits", () => held.length === 2);
    expect(isAlive(held[1]!)).toBe(true);
    killed.kill("SIGKILL");
    await until("the process gone", () => !isAlive(held[1]!));
    expect(shown).not.toContain("it opened");
  } finally {
    server.close();
  }
}, 20_000);

test("allow: what the website may start, fixed at the computer; what asks nobody only when named, with an extra yes", async () => {
  const list = async () => {
    const shown = run(["list"]);
    await shown.code;
    return shown.out().split("\n").filter((line) => line.startsWith("The website"));
  };
  const silent = run(["allow", "kimi", "--level", "plan,yolo"]);
  expect([await silent.code, silent.out()]).toEqual([1, expect.stringContaining("Add --yes")]);
  expect(await list()).toEqual([]);
  const usual = run(["allow", "kimi"]);
  expect([await usual.code, usual.out()]).toEqual([0, expect.stringContaining(`@umit can now start Kimi Code in ${shop} from the website, at default or plan`)]);
  expect(await list()).toEqual([`The website may start Kimi Code in ${shop} (default, plan), for @umit`]);
  expect(await run(["allow", "kimi", "--level", "plan,yolo", "--yes"]).code).toBe(0);
  expect(await list()).toEqual([`The website may start Kimi Code in ${shop} (plan, yolo), for @umit`]);
  expect(await run(["disallow", "kimi"]).code).toBe(0);
  expect(await list()).toEqual([]);
}, 40_000);

test("allow: a tool that offers only what asks nobody, or does not say what it offers, is not allowed on a guess (Codex #51006)", async () => {
  for (const [levels, says] of [["yolo", "Every level of Kimi Code may act without asking anybody"], ["", "did not say which levels it has"]] as const) {
    writeFileSync(path.join(home, "kimi.log.levels"), levels);
    const refused = run(["allow", "kimi"]);
    expect([await refused.code, refused.out()]).toEqual([1, expect.stringContaining(says)]);
  }
  rmSync(path.join(home, "kimi.log.levels"));
  expect((await ask(paths(), { op: "state" })).offers).toEqual([]);
}, 20_000);

test("--continue, --session: an agent goes on with a conversation from a terminal, which only one agent has (Can #51000)", async () => {
  const log = path.join(home, "kimi.log");
  const lines = (word: string) => readFileSync(log, "utf8").split("\n").filter((line) => line.startsWith(word));
  const mine = (await ask(paths(), { op: "state" })).agents.find((a) => a.name === "shop-kimi")!.session!;
  const past = [
    { id: "elsewhere", title: "Another folder", workDir: home, updatedAt: 9000 },
    { id: mine, title: "An agent's", workDir: shop, updatedAt: 8000 },
    { id: "older", title: "Fix the cart", workDir: shop, updatedAt: 1000 },
    { id: "newer", title: "Fix the checkout", workDir: shop, updatedAt: 2000 },
  ];
  writeFileSync(path.join(home, "past.json"), JSON.stringify(past));
  const sessions = `${log}.sessions`;
  writeFileSync(sessions, JSON.stringify([...(JSON.parse(readFileSync(sessions, "utf8")) as string[]), "older", "newer"]));
  const made = lines("new ").length;

  const last = run(["kimi", "--level", "plan", "--name", "goes-on", "--continue"]);
  expect([await last.code, last.out()]).toEqual([0, expect.stringContaining("@goes-on is on Agent Hub.")]);
  expect(last.out()).toContain("It goes on with “Fix the checkout”");
  expect(last.out()).toContain("close it there first");
  expect(lines("resume newer").length).toBeGreaterThan(0);
  const named = run(["kimi", "--level", "plan", "--name", "and-on", "--session", "older"]);
  expect(await named.code).toBe(0);
  // Neither made a new conversation, nor lost the old one.
  expect([lines("new ").length, (await ask(paths(), { op: "state" })).agents.filter((a) => a.name.endsWith("on")).map((a) => a.session)]).toEqual([made, ["newer", "older"]]);

  for (const [args, says] of [
    [["--continue"], "has no conversation in"],
    [["--session", mine], "@shop-kimi has this conversation already."],
    [["--session", "nowhere"], "it knows no conversation nowhere here"],
  ] as const) {
    const refused = run(["kimi", "--level", "plan", ...args]);
    expect([await refused.code, refused.out()]).toEqual([1, expect.stringContaining(says)]);
  }
  // Refused, it made no conversation in its place either.
  expect(lines("new ").length).toBe(made);
  const two = run(["kimi", "--level", "plan", "--session", "older", "--continue"]);
  expect([await two.code, two.out()]).toEqual([1, expect.stringContaining("Name one conversation")]);
  for (const name of ["goes-on", "and-on"]) await ask(paths(), { op: "remove", name });
}, 60_000);

test("after an update the host starts anew with its agents, once none is at work", async () => {
  const resumed = (): number => readFileSync(path.join(home, "kimi.log"), "utf8").split("\n").filter((line) => line.startsWith("resume ")).length;
  const before = resumed();
  await post(hub, "/api/messages", "umit", { from: "umit", to: "@shop-kimi", text: "do: run true" });
  await until("its question", async () => (await ask(paths(), { op: "state" })).agents.some((a) => a.phase === "asks for permission"));
  await ask(paths(), { op: "renew" });
  await Bun.sleep(1500);
  expect(resumed()).toBe(before);
  await post(hub, "/api/hosted/stop", "umit", { agent: "shop-kimi" });
  await until("both back", async () => resumed() === before + 2 && (await ask(paths(), { op: "state" }).catch(() => undefined))?.agents.every((a) => a.phase === "idle"), 20_000);
}, 40_000);

test("signed out, the command says what to run, and starts nothing", async () => {
  writeFileSync(path.join(home, "kimi.log.signed-out"), "");
  const refused = run(["kimi", "--level", "default", "--name", "other"]);
  expect([await refused.code, refused.out()]).toEqual([1, expect.stringContaining("Kimi Code isn't signed in on this computer. Run `kimi login`")]);
  rmSync(path.join(home, "kimi.log.signed-out"));
  expect((await ask(paths(), { op: "state" })).agents).toHaveLength(2);
});

test("the service files name the program and survive odd folders", () => {
  const unit = systemdUnit(["/opt/my bun/bun", "/home/a 100%/$x/bin.ts", "acp-host"], "/tmp/host.log");
  expect(unit).toContain('ExecStart="/opt/my bun/bun" "/home/a 100%%/$$x/bin.ts" "acp-host"\n');
  if (existsSync("/usr/bin/systemd-analyze")) {
    const file = path.join(home, "agent-hub-acp.service");
    writeFileSync(file, systemdUnit([process.execPath, BIN, "acp-host"], path.join(home, "host.log")));
    const checked = Bun.spawnSync(["systemd-analyze", "--user", "verify", file], { stderr: "pipe" });
    expect(checked.stderr.toString().split("\n").filter((line) => line.includes("agent-hub-acp"))).toEqual([]);
  }
  expect(launchdPlist("a.b", ["/a & b/bun", "acp-host"], "/tmp/<log>")).toContain("<string>/a &amp; b/bun</string><string>acp-host</string>");
});
