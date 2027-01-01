// `agent-hub acp` as a person runs it (packages/cli/src/acp.ts; Can #50755): the real command, with a program named kimi
// that speaks the protocol (support/fake-acp.ts), its own home folder and the host in the background.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { launchdPlist, systemdUnit } from "../packages/cli/src/acp";
import { ask, hostPaths } from "../packages/acp-host/src/host";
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
  writeFileSync(kimi, `#!/bin/sh\nexec "${process.execPath}" "${path.join(import.meta.dir, "support/fake-acp.ts")}" "${path.join(home, "kimi.log")}"\n`);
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
  for (const { name } of (await ask(paths(), { op: "state" }).catch(() => ({ agents: [] }))).agents) await ask(paths(), { op: "remove", name }).catch(() => undefined);
  Bun.spawnSync(["pkill", "-f", `${BIN} acp-host`]);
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

test("after an update the host starts anew with its agents, once none is at work", async () => {
  const resumed = (): number => readFileSync(path.join(home, "kimi.log"), "utf8").split("\n").filter((line) => line.startsWith("resume ")).length;
  await post(hub, "/api/messages", "umit", { from: "umit", to: "@shop-kimi", text: "do: run true" });
  await until("its question", async () => (await ask(paths(), { op: "state" })).agents.some((a) => a.phase === "asks for permission"));
  await ask(paths(), { op: "renew" });
  await Bun.sleep(1500);
  expect(resumed()).toBe(0);
  await post(hub, "/api/hosted/stop", "umit", { agent: "shop-kimi" });
  await until("both back", async () => resumed() === 2 && (await ask(paths(), { op: "state" }).catch(() => undefined))?.agents.every((a) => a.phase === "idle"), 20_000);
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
