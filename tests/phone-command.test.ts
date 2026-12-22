// `agent-hub phone` (Ümit #33323, i2: "Phone setup in one step"): it uses an HTTPS address the Hub has, or sets one up
// with Tailscale Serve, asking first, and prints a one-time setup link for that address. A stand-in for the tailscale
// CLI records each call and answers `status --json` as a connected machine with HTTPS certificates and `serve status
// --json` with what serve.json says; one for the installer records how it was run and restarts the Hub with the
// address, as the real one does. The command's HTTPS requests go through a proxy here that plays the network: it
// connects a host name to the server the test says (Codex #34654: an address must reach this Hub, not just answer),
// and refuses every other name.
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { createBusServer, type BusServerHandle } from "@agent-bus/server";

const BIN = path.join(import.meta.dir, "../packages/cli/src/bin.ts");
// A tailnet name that never resolves: the address answers only where the test connects it.
const TS_HOST = "hub.tailnet.invalid";
const TS_URL = `https://${TS_HOST}`;
// The Hub's own HTTPS host name, which a phone could open.
const HUB_HOST = "hub.example.invalid";
const HUB_URL = `https://${HUB_HOST}`;

let root = "";
let bin = "";
let env: Record<string, string | undefined> = {};
const hubs: BusServerHandle[] = [];
const servers: ReturnType<typeof Bun.serve>[] = [];
let hubProcess = "";
let cert = { certFile: "", keyFile: "" };
/** Where the network sends a host name's HTTPS: a port on this machine, or nowhere (undefined). */
const routes = new Map<string, () => number | undefined>();
let proxy: net.Server | undefined;
let proxyUrl = "";

beforeAll(async () => {
  // A certificate for localhost, so a Hub here serves HTTPS the way a public address does.
  const dir = mkdtempSync(path.join(tmpdir(), "phone-cert-"));
  cert = { certFile: path.join(dir, "cert.pem"), keyFile: path.join(dir, "key.pem") };
  const made = Bun.spawnSync(
    ["openssl", "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "1", "-subj", "/CN=localhost",
      "-addext", "subjectAltName=DNS:localhost", "-keyout", cert.keyFile, "-out", cert.certFile],
    { stdout: "pipe", stderr: "pipe" }
  );
  if (made.exitCode !== 0) throw new Error(`openssl: ${made.stderr.toString()}`);
  // The network: CONNECT HOST:443 reaches the port `routes` gives HOST; anything else gets no connection.
  proxy = net.createServer((client) => {
    client.on("error", () => client.destroy());
    client.once("data", (head) => {
      const host = /^CONNECT ([^:\s]+):\d+ /.exec(head.toString("latin1"))?.[1];
      const port = host === undefined ? undefined : routes.get(host)?.();
      if (port === undefined) {
        client.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
        return;
      }
      const upstream = net.connect(port, "127.0.0.1", () => {
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        client.pipe(upstream);
        upstream.pipe(client);
      });
      upstream.on("error", () => client.destroy());
    });
  });
  await new Promise<void>((resolve) => proxy!.listen(0, "127.0.0.1", resolve));
  proxyUrl = `http://127.0.0.1:${(proxy.address() as net.AddressInfo).port}`;
});

afterAll(() => {
  proxy?.close();
});

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "phone-command-"));
  bin = path.join(root, "bin");
  mkdirSync(bin);
  // Only what the command and the stand-ins run is on the PATH (this machine's own tailscale is not).
  for (const tool of ["sh", "cat", "sleep"]) symlinkSync(Bun.which(tool)!, path.join(bin, tool));
  writeFileSync(path.join(root, "status.json"), JSON.stringify({ BackendState: "Running", Self: { DNSName: `${TS_HOST}.` }, CertDomains: [TS_HOST] }));
  writeFileSync(path.join(root, "serve.json"), "{}\n");
  env = {
    PATH: bin,
    HOME: root,
    XDG_STATE_HOME: path.join(root, "state"),
    // The test Hubs' certificate is their own, not one a browser trusts.
    NODE_TLS_REJECT_UNAUTHORIZED: "0",
    // Host names go through the test's network; the Hub on this machine is reached directly.
    HTTPS_PROXY: proxyUrl,
    HTTP_PROXY: proxyUrl,
    NO_PROXY: "127.0.0.1,localhost",
  };
});

afterEach(async () => {
  routes.clear();
  for (const server of servers.splice(0)) await server.stop(true);
  for (const hub of hubs.splice(0)) await hub.stop();
  const pid = existsSync(hubProcess) ? Number(readFileSync(hubProcess, "utf8")) : 0;
  if (pid) {
    try {
      process.kill(pid);
    } catch {
      // Gone already.
    }
  }
  hubProcess = "";
  rmSync(root, { recursive: true, force: true });
});

/** The tailscale CLI, here: records its arguments, one call per line; `status --json` answers as a connected machine. */
function fakeTailscale(): void {
  writeFileSync(
    path.join(bin, "tailscale"),
    `#!/bin/sh
printf '%s\\n' "$*" >> "${root}/calls"
case "$1" in
  status) cat "${root}/status.json" ;;
  serve) if [ "$2" = status ]; then cat "${root}/serve.json"; fi ;;
esac
`
  );
  chmodSync(path.join(bin, "tailscale"), 0o755);
}
const calls = (): string[] => (existsSync(path.join(root, "calls")) ? readFileSync(path.join(root, "calls"), "utf8").trim().split("\n") : []);

/**
 * The state the one-line installer keeps for the Hub it runs on `dataDir`, with an installer that records how it was run
 * and restarts that Hub (the process in hub.pid) on `port` with the --public-url it was given. `commit`: the release
 * that runs, as the installer records it (null: not recorded).
 */
function installedBy(dataDir: string, port: number, commit: string | null = "c0ffee"): void {
  const checkout = path.join(root, "checkout");
  mkdirSync(checkout);
  writeFileSync(
    path.join(checkout, "install.sh"),
    `#!/bin/sh
printf 'AGENT_HUB_REF=%s AGENT_HUB_NO_SIGNIN_LINK=%s %s\\n' "$AGENT_HUB_REF" "$AGENT_HUB_NO_SIGNIN_LINK" "$*" >> "${root}/installer"
while [ $# -gt 0 ]; do case "$1" in --public-url) PUBLIC="$2"; shift ;; esac; shift; done
if [ -L "$XDG_STATE_HOME/agent-hub/install.lock" ]; then echo "outer installer still locked"; exit 1; fi
old=$(cat "${root}/hub.pid")
kill "$old"
while kill -0 "$old" 2>/dev/null; do sleep 0.1; done
# A service outlives the terminal the installer ran in.
trap '' HUP
"${process.execPath}" run "${BIN}" serve --host 127.0.0.1 --port ${port} --data-dir "${dataDir}" --humans maya --public-url "$PUBLIC" < /dev/null > "${root}/hub.log" 2>&1 &
echo $! > "${root}/hub.pid"
`
  );
  const state = path.join(root, "state", "agent-hub");
  mkdirSync(state, { recursive: true });
  writeFileSync(path.join(state, "checkout"), `${checkout}\n`);
  writeFileSync(path.join(state, "data-dir"), `${dataDir}\n`);
  if (commit !== null) writeFileSync(path.join(state, "hub-commit"), `${commit}\n`);
  else rmSync(path.join(state, "hub-commit"), { force: true });
}

async function freePort(): Promise<number> {
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = probe.port!;
  await probe.stop(true);
  return port;
}

/** A Hub in this process, with maya its only person. */
function startHub(options: { publicUrls?: string[]; httpsPort?: number; dataDir?: string } = {}): BusServerHandle {
  const hub = createBusServer({
    host: "127.0.0.1",
    port: 0,
    dataDir: options.dataDir ?? path.join(root, "data"),
    humans: ["maya"],
    publicUrls: options.publicUrls,
    ...(options.httpsPort ? { https: { port: options.httpsPort, ...cert } } : {}),
  });
  hubs.push(hub);
  return hub;
}

/** An HTTPS server on this machine (the test certificate) answering with `handler`; its port. */
function httpsServer(handler: (req: Request) => Response | Promise<Response>): number {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    tls: { cert: Bun.file(cert.certFile), key: Bun.file(cert.keyFile) },
    fetch: handler,
  });
  servers.push(server);
  return server.port!;
}

/** What Tailscale Serve does for a Hub on this machine: HTTPS in front of `target`, a Hub's plain HTTP address. */
function serveFront(target: string): number {
  return httpsServer(async (req) => {
    const url = new URL(req.url);
    try {
      const res = await fetch(`${target}${url.pathname}${url.search}`, { method: req.method, body: req.body, redirect: "manual" });
      return new Response(await res.arrayBuffer(), { status: res.status, headers: { "Content-Type": res.headers.get("content-type") ?? "" } });
    } catch {
      return new Response("Bad gateway", { status: 502 });
    }
  });
}

/** `agent-hub phone …` without a terminal; resolves with its exit code and everything it printed. */
async function phone(...args: string[]): Promise<{ code: number; out: string }> {
  const run = Bun.spawn([process.execPath, "run", BIN, "phone", ...args], { env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text(), run.exited]);
  return { code, out: out + err };
}

/** `agent-hub phone …` at a terminal, answering `answer` (a function first does something) to its question; resolves with its exit code and output. */
async function phoneAtTerminal(answer: string | (() => string | Promise<string>), ...args: string[]): Promise<{ code: number; out: string; asked: string[] }> {
  let out = "";
  let asked: string[] = [];
  let answered = false;
  const decoder = new TextDecoder();
  const run = Bun.spawn([process.execPath, "run", BIN, "phone", ...args], {
    env,
    terminal: {
      cols: 200,
      data(terminal, data) {
        out += decoder.decode(data);
        if (!answered && out.includes("[y/N]")) {
          answered = true;
          // What had run by the time it asked.
          asked = calls();
          void Promise.resolve(typeof answer === "string" ? answer : answer()).then((text) => terminal.write(`${text}\r`));
        }
      },
    },
  });
  const code = await run.exited;
  run.terminal?.close();
  return { code, out, asked };
}

/** What the Hub at `url` would make a passkey for, for the setup link `link` opened on the phone. */
async function passkeyFor(url: string, link: string): Promise<{ status: number; rp?: string; human?: string }> {
  const address = new URL(link);
  const res = await fetch(`${url}/api/auth/register/options`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: address.origin },
    body: JSON.stringify({ invite: new URLSearchParams(address.hash.slice(1)).get("invite") }),
  });
  const body = (await res.json()) as { rp?: { id: string }; user?: { name: string } };
  return { status: res.status, rp: body.rp?.id, human: body.user?.name };
}

/** How many setup links the Hub's database holds: none is made for an address that is not proven. */
function invitesIn(hub: BusServerHandle): number {
  const db = new Database(hub.dbPath, { readonly: true });
  try {
    return db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM auth_invites").get()?.n ?? 0;
  } finally {
    db.close();
  }
}

async function instanceAt(url: string): Promise<string | undefined> {
  return ((await (await fetch(`${url}/api/health`)).json()) as { instance?: string }).instance;
}

const linkIn = (out: string, address: string): string | undefined =>
  new RegExp(`${address.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/auth#invite=[A-Za-z0-9_-]+`).exec(out)?.[0];

const offer = "Set up your phone now? [Y/n]";
const hint = "PHONE: ";

// Pipe the real sign-in and summary sections through sh. The Hub is already running in the fixture;
// no clone, service manager, user's PATH or real Tailscale. Hold the same PID lock as the outer installer.
async function installEnd(hub: { url: string; dataDir: string }, answer?: string | null, consent = "n", tty = "/dev/tty") {
  const source = readFileSync(path.join(import.meta.dir, "../install.sh"), "utf8").replaceAll("/dev/tty", tty);
  const main = source.indexOf("\nmain() {");
  const end = source.indexOf("  # 8. The sign-in link", main);
  if (main < 0 || end < 0) throw new Error("installer sections moved");
  const script = path.join(root, "end.sh");
  writeFileSync(script, `${source.slice(0, main)}
main() {
  PORT="$TEST_PORT" TOOL_URL="$TEST_URL"
  NAME=maya MODE="$TEST_MODE" NOHUP_LOG="$XDG_STATE_HOME/agent-hub/hub.log" CMD_NAME=agent-hub AB='~/.local/bin/agent-hub'
  STATE_DIR="$XDG_STATE_HOME/agent-hub" INSTALL_LOCK="$XDG_STATE_HOME/agent-hub/install.lock"
  ln -s "$$" "$INSTALL_LOCK"
  HUB_URL="http://localhost:$PORT" HUB_PUBLIC="$TEST_PUBLIC" TAILSCALE='' TAILSCALE_URL='' FIRST_INSTALL=0 cmd_shadow='' done_tools='' failed_tools='' failed_off=''
  after_start_steps
${source.slice(end)}`);
  mkdirSync(path.join(root, "state/agent-hub"), { recursive: true });
  for (const tool of ["curl", "sed", "grep", "head", "rm", "ln", "readlink"]) {
    symlinkSync(Bun.which(tool)!, path.join(bin, tool));
  }
  const args = ["sh", "-c", 'curl -qfsS "$SCRIPT" | sh'];
  const { publicUrls } = (await (await fetch(`${hub.url}/api/auth/state`)).json()) as { publicUrls: string[] };
  const vars = { ...env, TEST_PUBLIC: publicUrls[0] ?? "", SCRIPT: Bun.pathToFileURL(script).href, DIR: path.resolve(import.meta.dir, ".."),
    BUN: process.execPath, TEST_MODE: env.TEST_MODE ?? "nohup", TEST_URL: hub.url, TEST_PORT: new URL(hub.url).port, HUB_DATA: hub.dataDir };
  if (answer === null) {
    const run = Bun.spawn(args, { env: vars, detached: true, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text(), run.exited]);
    expect(code).toBe(0);
    return out + err;
  }
  let out = "";
  const decoder = new TextDecoder();
  let answered = false;
  let confirmed = false;
  const run = Bun.spawn(args, {
    env: vars,
    terminal: {
      cols: 200,
      data(tty, bytes) {
        out += decoder.decode(bytes, { stream: true });
        if (!answered && out.includes(offer)) {
          answered = true;
          tty.write(answer === undefined ? "\x04" : `${answer}\r`);
        }
        if (!confirmed && out.includes("Go ahead? [y/N]")) {
          confirmed = true;
          tty.write(`${consent}\r`);
        }
      },
    },
  });
  const code = await run.exited;
  run.terminal?.close();
  expect(code).toBe(0);
  return out.replaceAll("\r", "");
}

test("installer: an external Hub without working HTTPS gets only a hint even when Tailscale is ready", async () => {
  env.TEST_MODE = "other";
  fakeTailscale();
  const hub = startHub();
  const out = await installEnd(hub, "n");
  expect(out.includes(offer)).toBe(false);
  expect(out.split(hint).length).toBe(2);
  expect(calls()).toEqual([]);
  expect(invitesIn(hub)).toBe(1);
});

test("installer: an external Hub's working HTTPS address gives the QR code without a question or Tailscale (Can #35625)", async () => {
  env.TEST_MODE = "other";
  const httpsPort = await freePort();
  const hub = startHub({ publicUrls: [HUB_URL], httpsPort });
  routes.set(HUB_HOST, () => httpsPort);
  const out = await installEnd(hub, "");
  expect(out).toContain(`\nFrom your devices: ${HUB_URL}\n`);
  expect(out.indexOf("Scan this with")).toBeGreaterThan(out.indexOf("SIGN-IN LINK:"));
  expect(out.indexOf("SIGN-IN LINK:")).toBeGreaterThan(-1);
  expect(out.includes(offer)).toBe(false);
  expect(out.includes(hint)).toBe(false);
  expect(await passkeyFor(hub.url, linkIn(out, HUB_URL)!)).toEqual({ status: 200, rp: HUB_HOST, human: "maya" });
}, 15_000);

test("installer: no controlling terminal prints the named command once and never probes Tailscale", async () => {
  fakeTailscale();
  const out = await installEnd(startHub(), null);
  expect(out.includes(offer)).toBe(false);
  expect(out.split(hint).length).toBe(2);
  expect(calls()).toEqual([]);
});

test("installer: the relayed phone command works before PATH setup with custom Hub settings", async () => {
  const source = readFileSync(path.join(import.meta.dir, "../install.sh"), "utf8");
  const hub = startHub({ dataDir: path.join(root, "Maya's Hub $HOME") });
  const out = await installEnd(hub, null);
  const command = out.split("\n").find(line => line.startsWith(hint))?.slice(hint.length);
  expect(command?.startsWith("~/.local/bin/agent-hub phone maya ")).toBe(true);
  const docs = source.match(/^DOCS="(.+)"$/m)?.[1];
  expect(docs).toMatch(/^https:\/\//);
  expect(out.includes(`${hint}${command}\n       (needs Tailscale or an HTTPS address: ${docs}/docs/remote.md)\n`)).toBe(true);
  expect(source.slice(0, source.indexOf("\nset -")).includes('"PHONE:"')).toBe(true);
  const local = path.join(root, ".local/bin");
  mkdirSync(local, { recursive: true });
  writeFileSync(path.join(local, "agent-hub"), `#!/bin/sh
printf '%s\\n' "$@"
`, { mode: 0o755 });
  const pasted = Bun.spawnSync(["sh", "-c", command!], { env });
  expect(pasted.exitCode).toBe(0);
  expect(pasted.stdout.toString().trim().split("\n")).toEqual(["phone", "maya", "--url", hub.url, "--data-dir", hub.dataDir]);
});

test("installer: signed-out Tailscale and an HTTPS address serving a different Hub only get a hint", async () => {
  fakeTailscale();
  writeFileSync(path.join(root, "status.json"), JSON.stringify({ BackendState: "NeedsLogin" }));
  const httpsPort = await freePort();
  startHub({ dataDir: path.join(root, "other"), httpsPort });
  routes.set(HUB_HOST, () => httpsPort);
  const out = await installEnd(startHub({ publicUrls: [HUB_URL] }), "n");
  expect(out.includes(offer)).toBe(false);
  expect(out.includes(hint)).toBe(true);
});

for (const answer of ["n", "yep", undefined]) {
  test(`installer: ${answer ?? "terminal EOF"} skips phone without starting the command`, async () => {
    fakeTailscale();
    const hub = startHub();
    const out = await installEnd(hub, answer);
    expect(out.includes(offer)).toBe(true);
    expect(out.includes(hint)).toBe(true);
    expect(calls()).toEqual(["status --json"]);
    expect(invitesIn(hub)).toBe(1);
  });
}

test("installer: nested run omits the offer and hint", async () => {
  env.AGENT_HUB_NO_SIGNIN_LINK = "1";
  fakeTailscale();
  const hub = startHub();
  const out = await installEnd(hub, "n");
  expect(out.includes(offer) || out.includes(hint)).toBe(false);
  expect(calls()).toEqual([]);
  expect(invitesIn(hub)).toBe(0);
});

test("installer: declining the CLI's own consent changes nothing", async () => {
  fakeTailscale();
  const out = await installEnd(startHub(), "y", "n");
  expect(out.includes("Nothing was changed")).toBe(true);
  expect(calls()).toEqual(["status --json", "status --json", "serve status --json"]);
});

test("installer: a phone command error leaves the install successful", async () => {
  fakeTailscale();
  writeFileSync(path.join(root, "serve.json"), "invalid");
  const hub = startHub();
  const out = await installEnd(hub, "Y");
  expect(out.includes(hint)).toBe(true);
  expect(out.includes("could not read what Tailscale Serve serves")).toBe(true);
  expect(calls()).toEqual(["status --json", "status --json", "serve status --json"]);
  expect(invitesIn(hub)).toBe(1);
});

test("installer: a device that opens but is not a terminal cannot accept the offer", async () => {
  fakeTailscale();
  const out = await installEnd(startHub(), "y", "n", "/dev/null");
  expect(out.includes(hint)).toBe(true);
  expect(calls()).toEqual([]);
});

test("a Hub whose HTTPS public address answers gets the phone's setup link there, and nothing is changed", async () => {
  fakeTailscale();
  const httpsPort = await freePort();
  const hub = startHub({ publicUrls: [HUB_URL], httpsPort });
  routes.set(HUB_HOST, () => httpsPort);
  const { code, out } = await phone("--url", hub.url, "--data-dir", hub.dataDir);
  expect(code).toBe(0);
  const link = linkIn(out, HUB_URL);
  expect(link).toBeDefined();
  // As a QR code too, in half blocks.
  expect(out).toMatch(/[▀▄█]{7}/);
  expect(await passkeyFor(hub.url, link!)).toEqual({ status: 200, rp: HUB_HOST, human: "maya" });
  // Neither Tailscale nor the Hub was touched.
  expect(calls()).toEqual([]);
  expect(out).not.toContain("tailscale serve");
}, 30_000);

async function installedFixture() {
  fakeTailscale();
  const port = await freePort();
  const dataDir = path.join(root, "data");
  const url = `http://127.0.0.1:${port}`;
  // A Hub the installer runs, as its own process (the installer restarts it).
  const first = Bun.spawn([process.execPath, "run", BIN, "serve", "--host", "127.0.0.1", "--port", String(port), "--data-dir", dataDir, "--humans", "maya"], {
    stdout: "ignore",
    stderr: "ignore",
  });
  hubProcess = path.join(root, "hub.pid");
  writeFileSync(hubProcess, String(first.pid));
  for (let i = 0; i < 100 && !(await fetch(`${url}/api/health`).then((r) => r.ok, () => false)); i++) await Bun.sleep(100);
  installedBy(dataDir, port);
  // The tailnet name reaches the Hub once Tailscale Serve serves its port.
  const front = serveFront(url);
  routes.set(TS_HOST, () => (calls().includes(`serve --bg ${port}`) ? front : undefined));
  return { url, port, dataDir };
}

test("installer: one offer and one QR; both invites work after the nested restart", async () => {
  const hub = await installedFixture();
  const out = await installEnd(hub, "yes", "y");
  expect(out.split(offer).length).toBe(2);
  expect(out.split("Go ahead? [y/N]").length).toBe(2);
  expect(out.includes("outer installer still locked")).toBe(false);
  expect(out.includes(hint)).toBe(false);
  expect(out.split("Scan this with").length).toBe(2);
  expect(out.split("Or open this on the phone:").length).toBe(2);
  expect(out.split("\n").filter((line, i, lines) => line.includes("▀") && !lines[i - 1]?.includes("▀")).length).toBe(1);
  expect(readFileSync(path.join(root, "installer"), "utf8").includes("AGENT_HUB_NO_SIGNIN_LINK=1")).toBe(true);
  const desktop = linkIn(out, `http://localhost:${hub.port}`);
  const phoneLink = linkIn(out, TS_URL);
  expect(desktop !== undefined && phoneLink !== undefined).toBe(true);
  expect(await passkeyFor(hub.url, desktop!)).toEqual({ status: 200, rp: "localhost", human: "maya" });
  expect(await passkeyFor(hub.url, phoneLink!)).toEqual({ status: 200, rp: TS_HOST, human: "maya" });
}, 60_000);

test("with Tailscale here, it says what it will run and asks; no runs nothing, yes serves the Hub's port and gives the Hub the address", async () => {
  const { url, port, dataDir } = await installedFixture();

  const no = await phoneAtTerminal("n", "--url", url, "--data-dir", dataDir);
  expect(no.code).toBe(1);
  expect(no.out).toContain(`tailscale serve --bg ${port}`);
  expect(no.out).toContain(`--public-url ${TS_URL}`);
  expect(no.out).toContain("Nothing was changed");
  expect(calls()).toEqual(["status --json", "serve status --json"]);
  expect(existsSync(path.join(root, "installer"))).toBe(false);
  expect(linkIn(no.out, TS_URL)).toBeUndefined();

  const yes = await phoneAtTerminal("y", "--url", url, "--data-dir", dataDir);
  expect(yes.code).toBe(0);
  // Nothing ran before the answer; then Tailscale serves the Hub's port, and the installer of the release that runs
  // gives the Hub the address, without a sign-in link of its own (Codex #34654).
  expect(yes.asked).toEqual(["status --json", "serve status --json", "status --json", "serve status --json"]);
  expect(calls()).toEqual([...yes.asked, "serve status --json", `serve --bg ${port}`]);
  expect(readFileSync(path.join(root, "installer"), "utf8").trim()).toBe(
    `AGENT_HUB_REF=c0ffee AGENT_HUB_NO_SIGNIN_LINK=1 --name maya --tools none --public-url ${TS_URL}`
  );
  const state = (await (await fetch(`${url}/api/auth/state`)).json()) as { publicUrls: string[] };
  expect(state.publicUrls).toEqual([TS_URL]);
  // The link is for that address, and the phone makes its passkey for that host.
  const link = linkIn(yes.out, TS_URL);
  expect(link).toBeDefined();
  expect(await passkeyFor(url, link!)).toEqual({ status: 200, rp: TS_HOST, human: "maya" });
}, 60_000);

test("without Tailscale and without an HTTPS address, it says what to do, with a docs link that opens, and fails, making no link", async () => {
  const hub = startHub();
  const { code, out } = await phone("--url", hub.url, "--data-dir", hub.dataDir);
  expect(code).toBe(1);
  expect(out).toContain("HTTPS");
  expect(out).toContain("Tailscale");
  expect(out).toContain("--public-url");
  // The whole address, not "docs/remote.md": whoever runs this has no checkout to look in (1.2.2 new-user pass).
  expect(out).toContain("(https://github.com/zekiworks/agent-hub/blob/main/docs/remote.md)");
  expect(out).not.toContain("#invite=");
}, 30_000);

test("without a terminal and without --yes, it prints the commands and runs none of them", async () => {
  fakeTailscale();
  const hub = startHub();
  installedBy(hub.dataDir, Number(new URL(hub.url).port));
  const { code, out } = await phone("maya", "--url", hub.url, "--data-dir", hub.dataDir);
  expect(code).toBe(1);
  expect(out).toContain(`tailscale serve --bg ${new URL(hub.url).port}`);
  expect(out).toContain(
    `AGENT_HUB_REF=c0ffee AGENT_HUB_NO_SIGNIN_LINK=1 sh ${path.join(root, "checkout", "install.sh")} --name maya --tools none --public-url ${TS_URL}`
  );
  expect(calls()).toEqual(["status --json", "serve status --json"]);
  expect(existsSync(path.join(root, "installer"))).toBe(false);
  expect(out).not.toContain("#invite=");
}, 30_000);

test("an HTTPS address where another Hub answers gets no QR code, and no setup link is made (Codex #34654)", async () => {
  const hub = startHub({ publicUrls: [HUB_URL] });
  const otherPort = await freePort();
  const other = startHub({ dataDir: path.join(root, "other"), httpsPort: otherPort });
  expect(await instanceAt(other.url)).not.toBe(await instanceAt(hub.url));
  routes.set(HUB_HOST, () => otherPort);
  const { code, out } = await phone("--url", hub.url, "--data-dir", hub.dataDir);
  expect(code).toBe(1);
  expect(out).toContain(`${HUB_URL}: another Hub answers there`);
  expect(out).not.toContain("#invite=");
  expect(out).not.toMatch(/[▀▄█]{7}/);
  expect(invitesIn(hub)).toBe(0);
}, 30_000);

test("an HTTPS address that redirects, even to this Hub, gets no QR code (Codex #34654)", async () => {
  const httpsPort = await freePort();
  const hub = startHub({ publicUrls: [HUB_URL], httpsPort });
  const redirector = httpsServer((req) => Response.redirect(`https://127.0.0.1:${httpsPort}${new URL(req.url).pathname}`, 302));
  routes.set(HUB_HOST, () => redirector);
  const { code, out } = await phone("--url", hub.url, "--data-dir", hub.dataDir);
  expect(code).toBe(1);
  expect(out).toContain(`${HUB_URL}: it redirects (HTTP 302`);
  expect(out).not.toContain("#invite=");
  expect(invitesIn(hub)).toBe(0);
}, 30_000);

test("an HTTPS address whose health is this Hub's but whose sign-in page redirects gets no QR code (Codex #34738)", async () => {
  const httpsPort = await freePort();
  const hub = startHub({ publicUrls: [HUB_URL], httpsPort });
  const split = httpsServer(async (req) => {
    const url = new URL(req.url);
    if (url.pathname === "/auth") return Response.redirect("https://elsewhere.example.invalid/auth", 302);
    const res = await fetch(`https://127.0.0.1:${httpsPort}${url.pathname}${url.search}`, { redirect: "manual", tls: { rejectUnauthorized: false } } as RequestInit);
    return new Response(await res.arrayBuffer(), { status: res.status, headers: { "Content-Type": res.headers.get("content-type") ?? "" } });
  });
  routes.set(HUB_HOST, () => split);
  const { code, out } = await phone("--url", hub.url, "--data-dir", hub.dataDir);
  expect(code).toBe(1);
  expect(out).toContain(`${HUB_URL}: its sign-in page redirects (HTTP 302`);
  expect(out).not.toContain("#invite=");
  expect(invitesIn(hub)).toBe(0);
}, 30_000);

test("a Tailscale address that never answers after tailscale serve gets no QR code, after trying for a while (Codex #34654)", async () => {
  fakeTailscale();
  // The Hub has the tailnet address already, but nothing reaches the Hub there.
  const hub = startHub({ publicUrls: [TS_URL] });
  const { code, out } = await phone("--yes", "--url", hub.url, "--data-dir", hub.dataDir);
  expect(code).toBe(1);
  expect(calls()).toContain(`serve --bg ${new URL(hub.url).port}`);
  expect(out).toContain(`${TS_URL} does not reach this Hub from here`);
  expect(out).not.toContain("#invite=");
  expect(out).not.toMatch(/[▀▄█]{7}/);
  expect(invitesIn(hub)).toBe(0);
}, 60_000);

test("public addresses a phone cannot use (an IP address, localhost, one that does not answer) are skipped for the next one", async () => {
  const httpsPort = await freePort();
  const hub = startHub({
    publicUrls: [`https://127.0.0.1:${httpsPort}`, `https://localhost:${httpsPort}`, "https://gone.example.invalid", HUB_URL],
    httpsPort,
  });
  routes.set(HUB_HOST, () => httpsPort);
  const { code, out } = await phone("--url", hub.url, "--data-dir", hub.dataDir);
  expect(code).toBe(0);
  const link = linkIn(out, HUB_URL);
  expect(link).toBeDefined();
  expect(out).not.toContain(`https://127.0.0.1:${httpsPort}/auth`);
  expect(out).not.toContain(`https://localhost:${httpsPort}/auth`);
  expect(await passkeyFor(hub.url, link!)).toEqual({ status: 200, rp: HUB_HOST, human: "maya" });
}, 30_000);

test("a --url that is not this machine's loopback is refused before anything is made (Codex #34654)", async () => {
  const hub = startHub({ publicUrls: [HUB_URL] });
  for (const url of ["http://192.0.2.1:7800", `http://${HUB_HOST}:7800`]) {
    const { code, out } = await phone("--url", url, "--data-dir", hub.dataDir);
    expect(code).toBe(1);
    expect(out).toContain(`--url is the Hub on this machine (http://127.0.0.1:PORT, http://[::1]:PORT or http://localhost:PORT), not ${url}`);
  }
  expect(invitesIn(hub)).toBe(0);
}, 30_000);

test("NAME must already be a person of the Hub: another name is refused with the people there, and nobody is added", async () => {
  const hub = startHub({ publicUrls: [HUB_URL] });
  const { code, out } = await phone("nobody", "--url", hub.url, "--data-dir", hub.dataDir);
  expect(code).toBe(1);
  expect(out).toContain("@nobody is not a person on this Hub (maya)");
  const db = new Database(hub.dbPath, { readonly: true });
  try {
    expect(db.query<{ id: string }, []>("SELECT id FROM participants WHERE kind = 'human'").all().map((r) => r.id)).toEqual(["maya"]);
  } finally {
    db.close();
  }
}, 30_000);

test("Tailscale Serve's route to another service is left alone; one to this Hub's port is not set up again (Codex #34654)", async () => {
  fakeTailscale();
  const hub = startHub();
  const port = new URL(hub.url).port;
  writeFileSync(
    path.join(root, "serve.json"),
    JSON.stringify({ TCP: { "443": { HTTPS: true } }, Web: { [`${TS_HOST}:443`]: { Handlers: { "/": { Proxy: "http://127.0.0.1:3000" } } } } })
  );
  const foreign = await phone("--yes", "--url", hub.url, "--data-dir", hub.dataDir);
  expect(foreign.code).toBe(1);
  expect(foreign.out).toContain(`Tailscale Serve already serves something else at ${TS_URL}: / → http://127.0.0.1:3000`);
  expect(calls()).toEqual(["status --json", "serve status --json"]);

  writeFileSync(
    path.join(root, "serve.json"),
    JSON.stringify({ TCP: { "443": { HTTPS: true } }, Web: { [`${TS_HOST}:443`]: { Handlers: { "/": { Proxy: `http://127.0.0.1:${port}` } } } } })
  );
  const ours = await phone("--yes", "--url", hub.url, "--data-dir", hub.dataDir);
  // A Hub started by hand: the address is served already, and the Hub gets it from its owner.
  expect(ours.code).toBe(1);
  expect(ours.out).toContain(`add --public-url ${TS_URL} to the command that starts it`);
  expect(calls()).not.toContain(`serve --bg ${port}`);
  expect(invitesIn(hub)).toBe(0);
}, 30_000);

test("a route made while the question is open stays: neither serve nor off runs, for this Hub's port or another (Codex #38830)", async () => {
  fakeTailscale();
  const { url, port, dataDir } = await installedFixture();
  for (const [target, said] of [
    [port, "changed while this waited for your answer. Nothing was changed; run agent-hub phone again."],
    [3000, "Tailscale Serve already serves something else"],
  ] as const) {
    writeFileSync(path.join(root, "serve.json"), "{}\n");
    const route = JSON.stringify({ TCP: { "443": { HTTPS: true } }, Web: { [`${TS_HOST}:443`]: { Handlers: { "/": { Proxy: `http://127.0.0.1:${target}` } } } } });
    const run = await phoneAtTerminal(() => {
      writeFileSync(path.join(root, "serve.json"), route);
      return "y";
    }, "--url", url, "--data-dir", dataDir);
    expect(run.code, run.out).toBe(1);
    expect(run.out).toContain(said);
    expect(readFileSync(path.join(root, "serve.json"), "utf8")).toBe(route);
  }
  expect(calls().filter((c) => !c.endsWith("status --json"))).toEqual([]);
  expect(existsSync(path.join(root, "installer"))).toBe(false);
}, 60_000);

test("another Hub that answers on the port by the time of the yes: nothing runs (Codex #38830)", async () => {
  fakeTailscale();
  const hub = startHub({ publicUrls: [TS_URL] });
  const run = await phoneAtTerminal(async () => {
    const port = Number(new URL(hub.url).port);
    hubs.splice(hubs.indexOf(hub), 1);
    await hub.stop();
    hubs.push(createBusServer({ host: "127.0.0.1", port, dataDir: path.join(root, "other"), humans: ["maya"] }));
    return "y";
  }, "--url", hub.url, "--data-dir", hub.dataDir);
  expect(run.code, run.out).toBe(1);
  expect(run.out).toContain("[y/N]");
  expect(calls().filter((c) => !c.endsWith("status --json"))).toEqual([]);
}, 60_000);

test("the installer is not run over the Hub's other public address, nor unpinned (Codex #34654)", async () => {
  fakeTailscale();
  hubProcess = path.join(root, "hub.pid");
  const old = "https://old.example.invalid";
  const hub = startHub({ publicUrls: [old] });
  const port = Number(new URL(hub.url).port);
  installedBy(hub.dataDir, port);
  const replaced = await phone("--yes", "--url", hub.url, "--data-dir", hub.dataDir);
  expect(replaced.code).toBe(1);
  expect(replaced.out).toContain(`the Hub already has the public address ${old}, which it would lose`);
  // Nothing ran: neither Tailscale Serve nor the installer.
  expect(calls()).toEqual(["status --json", "serve status --json"]);
  expect(existsSync(path.join(root, "installer"))).toBe(false);
  await hubs.pop()!.stop();

  // The installer of an unknown release would install another one: it is not run, and the way by hand is said.
  rmSync(path.join(root, "checkout"), { recursive: true });
  rmSync(path.join(root, "calls"));
  const fresh = startHub();
  installedBy(fresh.dataDir, Number(new URL(fresh.url).port), null);
  const unpinned = await phone("--yes", "--url", fresh.url, "--data-dir", fresh.dataDir);
  expect(unpinned.code).toBe(1);
  expect(unpinned.out).toContain("so agent-hub phone does not run it");
  expect(unpinned.out).toContain(`AGENT_HUB_REF=RELEASE sh ${path.join(root, "checkout", "install.sh")} --name maya --tools none --public-url ${TS_URL}`);
  expect(existsSync(path.join(root, "installer"))).toBe(false);
  expect(unpinned.out).not.toContain("#invite=");
}, 30_000);

test("a Hub's instance id is the same on its HTTP and HTTPS ports and after a restart, and another Hub's differs (Codex #34654)", async () => {
  const httpsPort = await freePort();
  const hub = startHub({ httpsPort });
  const id = await instanceAt(hub.url);
  expect(id).toMatch(/^[0-9a-f-]{36}$/);
  const https = await fetch(`https://127.0.0.1:${httpsPort}/api/health`, { tls: { rejectUnauthorized: false } });
  expect(((await https.json()) as { instance?: string }).instance).toBe(id);
  await hubs.pop()!.stop();
  const again = startHub();
  expect(await instanceAt(again.url)).toBe(id);
  const other = startHub({ dataDir: path.join(root, "other") });
  expect(await instanceAt(other.url)).not.toBe(id);
}, 30_000);
