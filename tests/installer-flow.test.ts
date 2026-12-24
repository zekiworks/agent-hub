// The installer's Tailscale, administrator, summary and phone steps (Can #35625): the whole install.sh, as `curl | sh`
// runs it, on a real terminal or without one, against a checkout that is built already. The Hub it starts is a real one,
// under nohup, on a free port instead of 7800. The tailscale, sudo and curl for tailscale.com it finds are stand-ins that
// keep Tailscale's state in files; this machine's own Tailscale and services are not on its PATH. HTTPS goes through a
// proxy that plays the network: the tailnet name leads to the Hub only while the stand-in serves the Hub's port.
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";

const REPO = path.join(import.meta.dir, "..");
const TS_HOST = "hub.tailnet.ts.net";
const TS_URL = `https://${TS_HOST}`;
const OWN_HOST = "hub.example.invalid";
const PASSWORD = 'correct "horse" \\ $battery';
const LINK = "https://login.tailscale.com/a/abc123";
const ENABLE = "https://login.tailscale.com/f/serve?node=n1";

let shared = ""; // One built checkout and the repo it came from, for every test.
let checkout = "";
let root = "";
let bin = "";
let port = 0;
let env: Record<string, string> = {};
let front: ReturnType<typeof Bun.serve>;
let proxy: net.Server;
/** Host names the network knows, and whether each leads to the front now. */
const routes = new Map<string, () => boolean>();

const git = (cwd: string, ...args: string[]): void => {
  const run = Bun.spawnSync(["git", "-c", "user.name=test", "-c", "user.email=test@localhost", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  if (run.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${run.stderr.toString()}`);
};

beforeAll(async () => {
  shared = realpathSync(mkdtempSync(path.join(tmpdir(), "installer-flow-")));
  // This working tree as a repo of its own: nothing is written to the real one.
  const source = path.join(shared, "source");
  mkdirSync(source);
  const files = Bun.spawnSync(["git", "ls-files", "-co", "--exclude-standard"], { cwd: REPO }).stdout.toString().trim().split("\n");
  for (const file of files) {
    if (!/^(package\.json|install\.sh|packages\/)/.test(file) || !existsSync(path.join(REPO, file))) continue;
    cpSync(path.join(REPO, file), path.join(source, file));
  }
  // One free port for every test, in the checkout's installer too: `agent-hub phone` runs that one, and on 7800 it would
  // meet this machine's own Hub.
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  port = probe.port!;
  await probe.stop(true);
  const installer = readFileSync(path.join(source, "install.sh"), "utf8").replace("\nPORT=7800\n", `\nPORT=${port}\n`);
  if (!installer.includes(`\nPORT=${port}\n`)) throw new Error("install.sh no longer sets PORT=7800");
  writeFileSync(path.join(source, "install.sh"), installer);
  git(source, "init", "-q", "-b", "main");
  git(source, "add", "-A");
  git(source, "commit", "-qm", "this tree");
  checkout = path.join(shared, "agent hub");
  git(shared, "clone", "-q", source, checkout);
  const links = ["node_modules", ...readdirSync(path.join(REPO, "packages")).map((p) => `packages/${p}/node_modules`)];
  for (const link of links) {
    if (existsSync(path.join(REPO, link)) && existsSync(path.dirname(path.join(checkout, link)))) symlinkSync(path.join(REPO, link), path.join(checkout, link));
  }
  writeFileSync(path.join(checkout, ".git/info/exclude"), "node_modules\n/packages/server/public\n");
  // Built already: the installer says so and starts it.
  const build = Bun.spawnSync([process.execPath, "run", "build:ui"], { cwd: checkout, stdout: "pipe", stderr: "pipe" });
  if (build.exitCode !== 0) throw new Error(`build:ui: ${build.stderr.toString()}`);
  const head = Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: checkout }).stdout.toString();
  writeFileSync(path.join(checkout, "packages/server/public/.installed-commit"), head);

  const cert = path.join(shared, "cert.pem");
  const key = path.join(shared, "key.pem");
  const made = Bun.spawnSync(["openssl", "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "1", "-subj", "/CN=localhost", "-keyout", key, "-out", cert], { stderr: "pipe" });
  if (made.exitCode !== 0) throw new Error(made.stderr.toString());
  // What an HTTPS address in front of the Hub does (Tailscale Serve, or a proxy of the person's own).
  front = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    tls: { cert: Bun.file(cert), key: Bun.file(key) },
    async fetch(req) {
      const url = new URL(req.url);
      try {
        const res = await fetch(`http://127.0.0.1:${port}${url.pathname}${url.search}`, { redirect: "manual" });
        return new Response(await res.arrayBuffer(), { status: res.status, headers: { "Content-Type": res.headers.get("content-type") ?? "" } });
      } catch {
        return new Response("Bad gateway", { status: 502 });
      }
    },
  });
  proxy = net.createServer((client) => {
    client.on("error", () => client.destroy());
    client.once("data", (head) => {
      const host = /^CONNECT ([^:\s]+):\d+ /.exec(head.toString("latin1"))?.[1] ?? "";
      if (!routes.get(host)?.()) return void client.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
      const upstream = net.connect(front.port!, "127.0.0.1", () => {
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        client.pipe(upstream);
        upstream.pipe(client);
      });
      upstream.on("error", () => client.destroy());
    });
  });
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
}, 60_000);

afterAll(async () => {
  proxy?.close();
  await front?.stop(true);
  rmSync(shared, { recursive: true, force: true });
});

const at = (file: string): string => path.join(root, file);
const executable = (name: string, script: string): void => {
  rmSync(path.join(bin, name), { force: true });
  writeFileSync(path.join(bin, name), script);
  chmodSync(path.join(bin, name), 0o755);
};
const RUNNING = { BackendState: "Running", CertDomains: [TS_HOST] };
const served = (target: string, mount = "/"): object => ({ TCP: { "443": { HTTPS: true } }, Web: { [`${TS_HOST}:443`]: { Handlers: { [mount]: { Proxy: target } } } } });
const calls = (): string[] => (existsSync(at("calls")) ? readFileSync(at("calls"), "utf8").trim().split("\n") : []);
const changes = (): string[] => calls().filter((c) => !c.endsWith("status --json"));

/**
 * The tailscale command: its state is status.json and serve.json. Until `signin` is gone, `up` prints a link and waits;
 * with `unreadable`, what it serves cannot be read once `serve --bg` ran; while `denied` is there, it changes nothing, as for an account Tailscale does not know (sudo … set --operator ends it).
 */
function fakeTailscale(status: object = RUNNING, serve: object = {}): void {
  writeFileSync(at("status.json"), JSON.stringify(status));
  writeFileSync(at("serve.json"), JSON.stringify(serve));
  executable("tailscale", `#!/bin/sh
R='${root}'
printf '%s\\n' "$*" >>"$R/calls"
denied() { if [ -e "$R/denied" ]; then printf 'Access denied: %s access denied\\n\\nUse '"'"'sudo tailscale %s'"'"'.\\n' "$1" "$1" >&2; exit 1; fi; }
case "$*" in
  "status --json") cat "$R/status.json" ;;
  "serve status --json") if [ -e "$R/unreadable" ] && [ -e "$R/served" ]; then echo garbage; else cat "$R/serve.json"; fi ;;
  up) denied up
    if [ -e "$R/signin" ]; then
      printf '\\nTo authenticate, visit:\\n\\n\\t${LINK}\\n\\n' >&2
      while [ -e "$R/signin" ]; do sleep 0.1; done
    fi
    cp "$R/running.json" "$R/status.json" ;;
  "serve --bg "*) denied serve
    if [ -e "$R/disabled" ]; then printf '\\nServe is not enabled on your tailnet.\\nTo enable, visit:\\n\\n         ${ENABLE}\\n\\n'; sleep 60; fi
    cp "$R/served.json" "$R/serve.json"
    : >"$R/served"
    if [ -e "$R/hang" ]; then echo "the route is on"; sleep 60; fi ;;
  "serve --https=443 --set-path=/ off") echo '{}' >"$R/serve.json" ;;
  "set --operator="*) rm -f "$R/denied" ;;
  *) echo "unexpected: tailscale $*" >&2; exit 64 ;;
esac
`);
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "installer-home-")));
  bin = at("bin");
  mkdirSync(bin);
  const tools = "sh cat sleep cp mv rm mkdir rmdir ln ls readlink basename dirname mktemp chmod touch date id uname git curl sed grep awk tr cut head tail sort uniq wc dd find xargs cmp cksum tar ps pgrep kill nohup setsid stty env openssl lsof".split(" ");
  for (const tool of tools) {
    const real = Bun.which(tool);
    if (real) symlinkSync(real, path.join(bin, tool));
  }
  symlinkSync(process.execPath, path.join(bin, "bun"));
  // Runs between the two password questions, and keeps the environment it was given: leaked() looks there too.
  executable("stty", `#!/bin/sh\nenv >>'${root}/env'\nexec ${Bun.which("stty")} "$@"\n`);
  // As published, with its release and repository built in: --update takes no other.
  const published = readFileSync(path.join(checkout, "install.sh"), "utf8")
    .replace(/^REF_DEFAULT=.*$/m, 'REF_DEFAULT="main"')
    .replace(/^REPO_DEFAULT=.*$/m, () => `REPO_DEFAULT="${path.join(shared, "source")}"`);
  writeFileSync(at("install.sh"), published);
  writeFileSync(at("running.json"), JSON.stringify(RUNNING));
  writeFileSync(at("served.json"), JSON.stringify(served(`http://127.0.0.1:${port}`)));
  routes.set(TS_HOST, () => existsSync(at("serve.json")) && readFileSync(at("serve.json"), "utf8").includes(`127.0.0.1:${port}`));
  const proxyUrl = `http://127.0.0.1:${(proxy.address() as net.AddressInfo).port}`;
  env = {
    PATH: bin,
    HOME: root,
    USER: "maya",
    TERM: "xterm",
    AGENT_HUB_DIR: checkout,
    AGENT_HUB_REPO: path.join(shared, "source"),
    AGENT_HUB_REF: "main",
    NODE_TLS_REJECT_UNAUTHORIZED: "0",
    HTTPS_PROXY: proxyUrl,
    HTTP_PROXY: proxyUrl,
    NO_PROXY: "127.0.0.1,localhost",
    // Variables of the caller's with the installer's names: a password must not follow them into every child.
    answer: "exported",
    password: "exported",
  };
});

afterEach(async () => {
  routes.clear();
  const pid = existsSync(at(".local/state/agent-hub/hub.pid")) ? Number(readFileSync(at(".local/state/agent-hub/hub.pid"), "utf8")) : 0;
  if (pid) {
    try {
      process.kill(pid);
      while (process.kill(pid, 0)) await Bun.sleep(50);
    } catch {
      // Gone.
    }
  }
  rmSync(root, { recursive: true, force: true });
});

interface Run {
  code: number;
  out: string;
  /** What was asked, in order: the parts of the output the answers went to. */
  asked: string[];
}

/** An answer: what to type once `when` shows (after the answer before it), or something to do then. */
type Answer = [when: string, type: string | (() => void)];

/** `cat install.sh | sh -s -- ARGS` at a terminal, a session of its own, as `curl | sh` there. */
async function atTerminal(answers: Answer[], ...args: string[]): Promise<Run> {
  let out = "";
  let from = 0;
  const asked: string[] = [];
  const left = [...answers];
  const decoder = new TextDecoder();
  // The installer must leave the terminal as it found it, looked at also after Ctrl-C, which this shell gets too.
  const run = Bun.spawn(["sh", "-c", 'trap : INT; before=$(stty -g); cat "$HOME/install.sh" | sh -s -- "$@"; rc=$?; [ "$(stty -g)" = "$before" ] || echo TERMINAL-CHANGED; exit $rc', "sh", ...args], {
    env,
    terminal: {
      cols: 300,
      rows: 60,
      data(terminal, data) {
        out += decoder.decode(data, { stream: true });
        while (left.length > 0) {
          const [when, type] = left[0]!;
          const seen = out.indexOf(when, from);
          if (seen < 0) return;
          from = seen + when.length;
          asked.push(when);
          left.shift();
          if (typeof type === "function") type();
          else terminal.write(type);
        }
      },
    },
  });
  const code = await run.exited;
  run.terminal?.close();
  out = out.replaceAll("\r", "");
  expect(left.map(([when]) => when), out).toEqual([]);
  expect(out).not.toContain("TERMINAL-CHANGED");
  return { code, out, asked };
}

/** The same without a terminal, as a coding agent runs it. */
async function unattended(...args: string[]): Promise<Run> {
  const run = Bun.spawn(["sh", "-c", 'cat "$HOME/install.sh" | sh -s -- "$@"', "sh", ...args], { env, detached: true, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text(), run.exited]);
  return { code, out: out + err, asked: [] };
}

const TAILSCALE = "Needed to use the Hub from your phone or other computers, at home or away; not needed on this computer alone. [Y/n] ";
const USERNAME: Answer = ["Administrator username: ", "Maya\r"];
const SECRET: Answer[] = [["Password: ", `${PASSWORD}\r`], ["Again: ", `${PASSWORD}\r`]];
const SIGN_UP = "Let people sign up on the website? Each one waits until you let them in. [Y/n] ";
const QUIET = ["--tools", "none", "--extensions", "tasks", "--live", "no", "--sign-up", "no"];

const codes = (out: string): number => out.split("\n").filter((line, i, lines) => /[▀▄█]/.test(line) && !/[▀▄█]/.test(lines[i - 1] ?? "")).length;
const dataDir = (): string => at(".agent-hub");
const hubState = async (): Promise<{ publicUrls: string[]; signUp: boolean }> =>
  (await fetch(`http://127.0.0.1:${port}/api/auth/state`)).json() as Promise<{ publicUrls: string[]; signUp: boolean }>;
const healthy = (): Promise<boolean> => fetch(`http://127.0.0.1:${port}/api/health`).then((r) => r.ok, () => false);
function rows(sql: string): unknown[] {
  const db = new Database(path.join(dataDir(), "message-bus.sqlite"), { readonly: true });
  try {
    return db.query(sql).values().map((r) => r[0]);
  } finally {
    db.close();
  }
}
const people = (): unknown[] => rows("SELECT id FROM participants WHERE kind = 'human' ORDER BY id");
const admins = (): unknown[] => rows("SELECT human FROM auth_roles WHERE role = 'admin'");
const hasPassword = (name: string): boolean =>
  Bun.spawnSync([process.execPath, "run", "packages/cli/src/bin.ts", "admin", "status", name, "--data-dir", dataDir()], { cwd: checkout, env }).stdout.toString().trim() === "person=yes admin=yes password=yes";

/** Where the password can be read after `run`: its output, a child's environment, or any file but the Hub's database. */
function leaked(run: Run): string[] {
  const found = run.out.includes(PASSWORD) ? ["the output"] : [];
  const look = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) look(file);
      else if (entry.isFile() && !entry.name.startsWith("message-bus.sqlite") && readFileSync(file).includes(PASSWORD)) found.push(file);
    }
  };
  look(root);
  return found;
}

test("a new Hub at a terminal, Tailscale connected: one run gives the HTTPS address, the administrator and one QR code", async () => {
  fakeTailscale();
  const run = await atTerminal([["Use Tailscale? " + TAILSCALE, "\r"], USERNAME, ...SECRET], ...QUIET);
  expect(run.code, run.out).toBe(0);
  expect(people()).toEqual(["maya"]);
  expect(admins()).toEqual(["maya"]);
  expect(hasPassword("maya")).toBe(true);
  expect(leaked(run)).toEqual([]);
  // Served only once the Hub answered, and it knows the address from its first start: no second start.
  expect(changes()).toEqual([`serve --bg ${port}`]);
  expect(run.out.indexOf(`The Hub answers on http://localhost:${port}`)).toBeLessThan(run.out.indexOf("Switching on Tailscale Serve"));
  expect(run.out.indexOf(`The Hub answers on http://localhost:${port}`)).toBeGreaterThan(-1);
  expect(run.out.split("==> Starting the Hub").length).toBe(2);
  expect((await hubState()).publicUrls).toEqual([TS_URL]);
  expect(run.out).toContain(`\nOn this computer: http://localhost:${port}\nFrom your devices: ${TS_URL}\n`);
  expect(run.out).toContain("\nSign in as maya with your password.\n");
  expect(codes(run.out)).toBe(1);
  expect(run.out).not.toMatch(/SIGN-IN LINK|#invite=|Set up your phone now|PHONE:/);
}, 60_000);

test("Tailscale missing: its installer runs after sudo, the sign-in link shows as text and code, then the account is allowed once", async () => {
  // Not there until its installer ran; signed out, and not this account's to change.
  fakeTailscale({ BackendState: "NeedsLogin" });
  Bun.spawnSync(["mv", path.join(bin, "tailscale"), at("tailscale")]);
  writeFileSync(at("signin"), "");
  writeFileSync(at("denied"), "");
  executable("sudo", `#!/bin/sh\necho "sudo $*" >>'${root}/sudo'\ncase "$1" in -n) shift; [ -e '${root}/sudo-ok' ] || exit 1 ;; -v) : >'${root}/sudo-ok'; exit 0 ;; esac\nexec "$@"\n`);
  symlinkSync(Bun.which("true")!, path.join(bin, "true"));
  executable("curl", `#!/bin/sh
case "$*" in *https://tailscale.com/install.sh*) for f; do :; done; echo "mv '${root}/tailscale' '${bin}/tailscale'" >"$f"; exit 0 ;; esac
exec ${Bun.which("curl")} "$@"
`);
  const run = await atTerminal([
    ["Install Tailscale? " + TAILSCALE, "y\r"],
    [`TAILSCALE: open this link, on this computer or on your phone: ${LINK}`, () => {}],
    ["Press Enter to go on without it.", () => rmSync(at("signin"))],
    USERNAME, ...SECRET,
  ], ...QUIET);
  expect(run.code, run.out).toBe(0);
  expect(run.out.indexOf("curl -fsSL https://tailscale.com/install.sh | sh")).toBeLessThan(run.out.indexOf(LINK));
  expect(readFileSync(at("sudo"), "utf8")).toMatch(/^sudo -n true\nsudo -v\nsudo -n true\nsudo \S*tailscale set --operator=\S+\n$/);
  expect(run.out).toContain(`From your devices: ${TS_URL}`);
  // The sign-in code, and the phone's one at the end.
  expect(codes(run.out)).toBe(2);
}, 60_000);

test("without sudo Tailscale is not installed: one line says who can, and the Hub runs on this computer", async () => {
  const run = await atTerminal([["Install Tailscale? " + TAILSCALE, "\r"], USERNAME, ...SECRET], ...QUIET);
  expect(run.code, run.out).toBe(0);
  expect(run.out).toMatch(/\nGoing on without Tailscale: installing Tailscale needs an administrator of this computer; .*To set up your phone later: agent-hub phone\n/);
  expect(run.out).toContain(`On this computer: http://localhost:${port}`);
  expect(run.out).toContain("Sign in as maya with your password.");
  expect(run.out).toContain("PHONE: ~/.local/bin/agent-hub phone maya");
  expect(run.out).not.toContain("From your devices:");
  expect(codes(run.out)).toBe(0);
  expect((await hubState()).publicUrls).toEqual([]);
}, 60_000);

test("no to Tailscale: nothing of it is changed, and the phone is not asked about again", async () => {
  fakeTailscale();
  const run = await atTerminal([["Use Tailscale? " + TAILSCALE, "n\r"], USERNAME, ...SECRET], ...QUIET);
  expect(run.code, run.out).toBe(0);
  expect(changes()).toEqual([]);
  expect(run.out).not.toContain("Set up your phone now?");
  expect(run.out).toContain("PHONE: ~/.local/bin/agent-hub phone maya");
}, 60_000);

test("certificates off: the admin link is shown; turned on meanwhile it goes on, and Enter goes on without", async () => {
  fakeTailscale({ BackendState: "Running", CertDomains: null });
  const off = "HTTPS certificates are off in your Tailscale network. An admin of it turns on MagicDNS and HTTPS Certificates at https://login.tailscale.com/admin/dns";
  const skipped = await atTerminal([["Use Tailscale? ", "\r"], [off, () => {}], ["Press Enter to go on without it.", "\r"], USERNAME, ...SECRET], ...QUIET);
  expect(skipped.code, skipped.out).toBe(0);
  expect(skipped.out).toContain("Going on without Tailscale: HTTPS certificates are still off");
  expect(changes()).toEqual([]);

  // The same with the certificates turned on while it waits, on the Hub that runs now: phone does the rest.
  const on = await atTerminal([["Use Tailscale? ", "\r"], [off, () => writeFileSync(at("status.json"), JSON.stringify(RUNNING))]], "--name", "maya", ...QUIET);
  expect(on.code, on.out).toBe(0);
  expect(changes()).toEqual([`serve --bg ${port}`]);
  expect((await hubState()).publicUrls).toEqual([TS_URL]);
  expect(on.out).toContain("Scan this with maya's phone");
  expect(codes(on.out)).toBe(1);
}, 90_000);

for (const [where, serve] of [
  ["/", served("http://127.0.0.1:3000")],
  ["/docs", served("http://127.0.0.1:3000", "/docs")],
  ["port 443", { TCP: { "443": { TCPForward: "127.0.0.1:8443" } } }],
] as const) {
  test(`something else served on ${where}: it stays, and the Hub stays on this computer`, async () => {
    fakeTailscale(RUNNING, serve);
    const run = await atTerminal([["Use Tailscale? ", "\r"], USERNAME, ...SECRET], ...QUIET);
    expect(run.code, run.out).toBe(0);
    expect(run.out).toMatch(/Going on without Tailscale: Tailscale Serve already serves something else at .*; it was left as it is\./);
    expect(changes()).toEqual([]);
    expect(JSON.parse(readFileSync(at("serve.json"), "utf8"))).toEqual(serve);
    expect((await hubState()).publicUrls).toEqual([]);
  }, 60_000);
}

test("the HTTPS address does not reach the Hub: only the route this run added goes, and the install ends well", async () => {
  fakeTailscale();
  routes.set(TS_HOST, () => false);
  const run = await atTerminal([["Use Tailscale? ", "\r"], USERNAME, ...SECRET], ...QUIET);
  expect(run.code, run.out).toBe(0);
  expect(changes()).toEqual([`serve --bg ${port}`, "serve --https=443 --set-path=/ off"]);
  expect(run.out).toContain(`Going on without an HTTPS address: ${TS_URL} does not reach this Hub from here`);
  expect(run.out).toContain("PHONE: ~/.local/bin/agent-hub phone maya");
  expect(run.out).not.toContain("From your devices:");
  expect(codes(run.out)).toBe(0);
}, 90_000);

const OFF = "serve --https=443 --set-path=/ off";
const RETRY = ["--name", "maya", "--tailscale", "yes", "--tools", "none"];

test("a first install whose HTTPS did not work: the same command again sets it up", async () => {
  fakeTailscale();
  let works = false;
  const served = routes.get(TS_HOST)!;
  routes.set(TS_HOST, () => works && served());
  const failed = await unattended(...RETRY);
  expect(failed.code, failed.out).toBe(0);
  expect(changes()).toEqual([`serve --bg ${port}`, OFF]);
  expect(codes(failed.out)).toBe(0);
  works = true;
  const again = await unattended(...RETRY);
  expect(again.code, again.out).toBe(0);
  expect(changes()).toEqual([`serve --bg ${port}`, OFF, `serve --bg ${port}`]);
  expect(again.out).toMatch(new RegExp(`\nOr open this on the phone: ${TS_URL}/auth#invite=`));
  expect(codes(again.out)).toBe(1);
}, 120_000);

test("a Hub that runs, without an address: a Serve route whose HTTPS does not work goes again, and the same command later works", async () => {
  fakeTailscale();
  const first = await unattended("--name", "maya", "--tools", "none");
  expect(first.code, first.out).toBe(0);
  let works = false;
  const served = routes.get(TS_HOST)!;
  routes.set(TS_HOST, () => works && served());
  const failed = await unattended(...RETRY);
  expect(failed.code, failed.out).toBe(0);
  expect(failed.out).toContain(`${TS_URL} does not reach this Hub from here`);
  expect(failed.out).toContain("PHONE: ~/.local/bin/agent-hub phone maya");
  expect(changes()).toEqual([`serve --bg ${port}`, OFF]);
  works = true;
  const again = await unattended(...RETRY);
  expect(again.code, again.out).toBe(0);
  expect((await hubState()).publicUrls).toEqual([TS_URL]);
  expect(codes(again.out)).toBe(1);
}, 180_000);

test("a Hub that runs: a route to its port that was there before stays when the address does not work", async () => {
  fakeTailscale(RUNNING, served(`http://127.0.0.1:${port}`));
  routes.set(TS_HOST, () => false);
  expect((await unattended("--name", "maya", "--tools", "none")).code).toBe(0);
  const run = await unattended(...RETRY);
  expect(run.code, run.out).toBe(0);
  expect(run.out).toContain(`${TS_URL} does not reach this Hub from here`);
  expect(changes()).toEqual([]);
}, 120_000);

test("Ctrl-C while agent-hub phone switches Tailscale Serve on for a Hub that runs takes the route away again", async () => {
  fakeTailscale();
  expect((await unattended("--name", "maya", "--tools", "none")).code).toBe(0);
  writeFileSync(at("hang"), "");
  const run = await atTerminal([["the route is on", "\x03"]], "--name", "maya", "--tailscale", "yes", ...QUIET);
  expect(run.code, run.out).toBe(130);
  expect(changes()).toEqual([`serve --bg ${port}`, OFF]);
}, 90_000);

for (const [when, before] of [["a first install", false], ["a Hub that runs", true]] as const) {
  test(`${when}: when what Tailscale serves cannot be read after a failure, nothing is switched off, and the command for it is shown`, async () => {
    fakeTailscale();
    routes.set(TS_HOST, () => false);
    if (before) expect((await unattended("--name", "maya", "--tools", "none")).code).toBe(0);
    writeFileSync(at("unreadable"), "");
    const run = await unattended(...RETRY);
    expect(run.code, run.out).toBe(0);
    expect(changes()).toEqual([`serve --bg ${port}`]);
    expect(run.out).toContain(`Could not read what Tailscale Serve serves now, so nothing was switched off. If ${TS_URL} is still served: tailscale ${OFF}`);
  }, 120_000);
}

test("Tailscale Serve not allowed in the network yet: its link is shown, and Enter goes on with the Hub on this computer", async () => {
  fakeTailscale();
  writeFileSync(at("disabled"), "");
  const run = await atTerminal([["Use Tailscale? ", "\r"], USERNAME, ...SECRET, [`TAILSCALE: open this link, on this computer or on your phone: ${ENABLE}`, () => {}], ["Press Enter", "\r"]], ...QUIET);
  expect(run.code, run.out).toBe(0);
  expect(run.out).toContain("Going on without an HTTPS address: nobody opened Tailscale's link yet. To set up your phone later: agent-hub phone maya");
  expect(changes()).toEqual([`serve --bg ${port}`]);
  expect(run.out).toContain("PHONE: ~/.local/bin/agent-hub phone maya");
}, 60_000);

test("a route to the Hub's port that was there before stays when the address does not work", async () => {
  fakeTailscale(RUNNING, served(`http://127.0.0.1:${port}`));
  routes.set(TS_HOST, () => false);
  const run = await atTerminal([["Use Tailscale? ", "\r"], USERNAME, ...SECRET], ...QUIET);
  expect(run.code, run.out).toBe(0);
  expect(changes()).toEqual([]);
}, 90_000);

test("Ctrl-C while Tailscale Serve is being switched on takes the route away again", async () => {
  fakeTailscale();
  writeFileSync(at("hang"), "");
  const run = await atTerminal([["Use Tailscale? ", "\r"], USERNAME, ...SECRET, ["Waiting for tailscale serve", "\x03"]], ...QUIET);
  expect(run.code, run.out).toBe(130);
  expect(changes()).toEqual([`serve --bg ${port}`, "serve --https=443 --set-path=/ off"]);
  expect(readFileSync(at("serve.json"), "utf8")).toBe("{}\n");
}, 60_000);

test("another program on the Hub's port: the install stops before it asks anything or touches Tailscale", async () => {
  fakeTailscale();
  const other = Bun.serve({ hostname: "127.0.0.1", port, fetch: () => new Response("not a Hub") });
  try {
    const run = await atTerminal([], ...QUIET);
    expect(run.code).toBe(1);
    expect(run.out).toContain(`something that is not an Agent Hub is using port ${port}`);
    expect(run.out).not.toMatch(/Tailscale\?|username/);
    expect(calls()).toEqual([]);
    expect(existsSync(dataDir())).toBe(false);
  } finally {
    await other.stop(true);
  }
}, 60_000);

test("the password: a short one and two different ones are asked again, a bad username too, and nothing typed is shown", async () => {
  const run = await atTerminal([
    ["Install Tailscale? ", "n\r"],
    ["Administrator username: ", "all\r"], ['"all" cannot be a name on the Hub', () => {}], USERNAME,
    ["Password: ", "short-one\r"], ["shorter than 12 characters", () => {}],
    ["Password: ", `${PASSWORD}\r`], ["Again: ", "another-password\r"], ["not the same", () => {}],
    ...SECRET,
  ], ...QUIET);
  expect(run.code, run.out).toBe(0);
  expect(hasPassword("maya")).toBe(true);
  expect(run.out).not.toMatch(/short-one|another-password/);
  expect(leaked(run)).toEqual([]);
}, 60_000);

test("Ctrl-C at the password: the terminal shows typing again and nothing is saved; the next run asks again and finishes", async () => {
  const stopped = await atTerminal([["Install Tailscale? ", "n\r"], USERNAME, ["Password: ", `${PASSWORD}\r`], ["Again: ", "\x03"]], ...QUIET);
  expect(stopped.code).toBe(130);
  expect(existsSync(path.join(dataDir(), "message-bus.sqlite"))).toBe(false);
  expect(await healthy()).toBe(false);
  const again = await atTerminal([["Install Tailscale? ", "n\r"], USERNAME, ...SECRET], ...QUIET);
  expect(again.code, again.out).toBe(0);
  expect(admins()).toEqual(["maya"]);
}, 60_000);

test("stopped after the administrator is saved, before the Hub starts: the next run keeps the account and does not ask for one", async () => {
  // Stops the installer at its first question to the port once the account's database is there.
  executable("curl", `#!/bin/sh
if [ -e '${dataDir()}/message-bus.sqlite' ] && [ ! -e '${root}/stopped' ]; then : >'${root}/stopped'; kill -TERM "$(readlink '${root}/.local/state/agent-hub/install.lock')"; fi
exec ${Bun.which("curl")} "$@"
`);
  const stopped = await atTerminal([["Install Tailscale? ", "n\r"], USERNAME, ...SECRET], ...QUIET);
  expect(stopped.code, stopped.out).toBe(143);
  expect(await healthy()).toBe(false);
  expect(admins()).toEqual(["maya"]);
  const again = await atTerminal([["Install Tailscale? ", "n\r"]], ...QUIET);
  expect(again.code, again.out).toBe(0);
  expect(again.out).not.toMatch(/Password:|username:/);
  expect(again.out).toContain("Sign in as maya with your password.");
  expect(people()).toEqual(["maya"]);
}, 60_000);

test("Ctrl-D at the password: no password, the install goes on and gives the one-time link", async () => {
  const run = await atTerminal([["Install Tailscale? ", "n\r"], USERNAME, ["Password: ", "\x04"]], ...QUIET);
  expect(run.code, run.out).toBe(0);
  expect(run.out).toMatch(new RegExp(`\nSIGN-IN LINK: http://localhost:${port}/auth#invite=`));
  expect(run.out).not.toContain("with your password.");
  expect(people()).toEqual(["maya"]);
  expect(admins()).toEqual([]);
}, 60_000);

test("without a terminal nothing is asked or changed about Tailscale: the one-time link, and no QR code", async () => {
  fakeTailscale();
  const run = await unattended("--name", "maya", "--tools", "none");
  expect(run.code, run.out).toBe(0);
  expect(calls()).toEqual([]);
  expect(run.out).toMatch(/\nSIGN-IN LINK: /);
  expect(run.out).toContain("\nPHONE: ~/.local/bin/agent-hub phone maya");
  expect(run.out).not.toMatch(/Tailscale\?|Password:|username:/);
  expect(admins()).toEqual([]);
  expect(codes(run.out)).toBe(0);
}, 60_000);

test("without a terminal, --tailscale yes and --admin with a password file do the same as the questions", async () => {
  fakeTailscale();
  writeFileSync(at("pw"), `${PASSWORD}\n`, { mode: 0o600 });
  const run = await unattended("--admin", "maya", "--admin-password-file", at("pw"), "--tailscale", "yes", "--tools", "none");
  expect(run.code, run.out).toBe(0);
  expect(hasPassword("maya")).toBe(true);
  expect(run.out).toContain(`\nFrom your devices: ${TS_URL}\n`);
  expect(run.out).toContain("\nSign in as maya with your password.\n");
  expect(run.out).not.toMatch(/SIGN-IN LINK|#invite=/);
  expect(run.out).not.toContain(PASSWORD);
  expect(codes(run.out)).toBe(1);

  // The same command again, as an agent may: nothing about the account or the address changes.
  const again = await unattended("--admin", "maya", "--admin-password-file", at("pw"), "--tailscale", "yes", "--tools", "none");
  expect(again.code, again.out).toBe(0);
  expect(again.out).toContain("--admin changes nothing on it");
  expect(changes()).toEqual([`serve --bg ${port}`]);
  expect(codes(again.out)).toBe(1);
}, 90_000);

test("--tailscale yes without --admin: the phone's one-time link on the HTTPS address is the one QR code", async () => {
  fakeTailscale();
  const run = await unattended("--name", "maya", "--tailscale", "yes", "--tools", "none");
  expect(run.code, run.out).toBe(0);
  expect(run.out).toMatch(new RegExp(`\nSIGN-IN LINK: http://localhost:${port}/auth#invite=`));
  expect(run.out).toMatch(new RegExp(`\nOr open this on the phone: ${TS_URL}/auth#invite=`));
  expect(codes(run.out)).toBe(1);
}, 60_000);

test("bad --admin options stop before anything is changed", async () => {
  writeFileSync(at("open"), `${PASSWORD}\n`);
  chmodSync(at("open"), 0o644);
  for (const [args, why] of [
    [["--admin", "maya"], "--admin needs --admin-password-file"],
    [["--admin", "maya", "--admin-password-file", at("open")], "is not a file of yours that only you can read"],
    [["--admin", "maya", "--admin-password-file", at("none")], "is not a file of yours that only you can read"],
    [["--name", "leo", "--admin", "maya", "--admin-password-file", at("open")], "are two people"],
    [["--name", "leo", "--tailscale", "maybe"], "is not yes or no"],
    [["--name", "leo", "--sign-up", "maybe"], '--sign-up: "maybe" is not yes or no'],
    [["--update", "--sign-up", "yes"], "--update keeps the Hub as it was set up, so it takes no other option"],
  ] as const) {
    const run = await unattended(...args);
    expect(run.code, run.out).toBe(1);
    expect(run.out).toContain(why);
    expect(existsSync(at(".local/state"))).toBe(false);
  }
}, 60_000);

test("a second name on the Hub is added as before: no administrator, no password question, the first one's account unchanged", async () => {
  writeFileSync(at("pw"), `${PASSWORD}\n`, { mode: 0o600 });
  const first = await unattended("--admin", "maya", "--admin-password-file", at("pw"), "--tools", "none");
  expect(first.code, first.out).toBe(0);
  const second = await atTerminal([["Install Tailscale? ", "n\r"]], "--name", "leo", ...QUIET);
  expect(second.code, second.out).toBe(0);
  expect(second.out).toMatch(/\nSIGN-IN LINK: /);
  expect(second.out).not.toMatch(/Password:|username:|with your password\./);
  expect(people()).toEqual(["leo", "maya"]);
  expect(admins()).toEqual(["maya"]);
  expect(hasPassword("maya")).toBe(true);
  // Tailscale is asked about once per Hub.
  const third = await atTerminal([], "--name", "leo", ...QUIET);
  expect(third.code, third.out).toBe(0);
  expect(third.out).not.toContain("Tailscale?");
  // --admin for someone new on this Hub is refused, not turned into a plain person.
  const refused = await unattended("--admin", "eve", "--admin-password-file", at("pw"), "--tools", "none");
  expect(refused.code).toBe(1);
  expect(refused.out).toContain("--admin makes the administrator of a new Hub");
  expect(people()).toEqual(["leo", "maya"]);
}, 120_000);

test("a Hub with an HTTPS address of its own that works: Tailscale is not asked about nor touched, and its QR code shows", async () => {
  fakeTailscale();
  routes.set(OWN_HOST, () => true);
  const url = `https://${OWN_HOST}`;
  const first = await atTerminal([USERNAME, ...SECRET], "--public-url", url, ...QUIET);
  expect(first.code, first.out).toBe(0);
  const again = await atTerminal([], "--name", "maya", ...QUIET);
  expect(again.code, again.out).toBe(0);
  for (const run of [first, again]) {
    expect(run.out).not.toMatch(/Tailscale\?|Set up your phone now/);
    expect(run.out).toContain(`\nFrom your devices: ${url}\n`);
    expect(codes(run.out)).toBe(1);
  }
  expect(calls()).toEqual([]);
}, 90_000);

test("the tools and extensions are chosen before a new Hub starts, the tools connected after it answers; on a Hub that runs, both are asked for once it answers", async () => {
  executable("qwen", "#!/bin/sh\necho qwen 0.28.0\n");
  const menu = "Select the coding tool integrations you want to use:";
  const extensions = "Select Agent Hub extensions you want to include in your installation:";
  const stopped = await atTerminal([[menu, "\r"], [extensions, "\x03"]], "--live", "no");
  expect(stopped.code).toBe(130);
  expect(stopped.out).not.toMatch(/Starting the Hub|username/);
  expect(existsSync(dataDir())).toBe(false);

  const first = await atTerminal([[menu, "\r"], [extensions, "\r"], ["Install Tailscale? ", "n\r"], USERNAME, ...SECRET, [SIGN_UP, "\r"]], "--live", "no");
  expect(first.code, first.out).toBe(0);
  expect(first.out.indexOf("Connecting qwen: agent-hub install qwen")).toBeGreaterThan(first.out.indexOf(`The Hub answers on http://localhost:${port}`));
  expect(readFileSync(at(".qwen/settings.json"), "utf8")).toContain(`http://127.0.0.1:${port}`);

  // Unchecked, connected before: asked whether to disconnect it, and it is.
  const again = await atTerminal([["The Hub already runs", () => {}], [menu, " \r"], ["Disconnect qwen from the Hub (removes its adapter: ~/.local/bin/agent-hub uninstall qwen)? [y/N] ", "y\r"], [extensions, "\r"]], "--name", "maya", "--live", "no", "--tailscale", "no");
  expect(again.code, again.out).toBe(0);
  expect(existsSync(at(".qwen/settings.json"))).toBe(false);
}, 90_000);

const ASKS_SIGN_UP = ["--tools", "none", "--extensions", "tasks", "--live", "no", "--tailscale", "no"];
const hubPid = (): string => readFileSync(at(".local/state/agent-hub/hub.pid"), "utf8").trim();

test("a new Hub at a terminal is asked once whether people may sign up: Enter turns it on, in the Hub's data and not in how it is started", async () => {
  // Stopped at the question: the next run keeps the administrator and asks again.
  const stopped = await atTerminal([USERNAME, ...SECRET, [SIGN_UP, "\x03"]], ...ASKS_SIGN_UP);
  expect(stopped.code, stopped.out).toBe(130);
  expect(admins()).toEqual(["maya"]);
  expect(await healthy()).toBe(false);
  const run = await atTerminal([[SIGN_UP, "\r"]], ...ASKS_SIGN_UP);
  expect(run.code, run.out).toBe(0);
  expect(run.out).toContain("People can sign up on the website; each one waits until an administrator lets them in.");
  expect(run.out).not.toContain("This Hub has no administrator yet");
  expect((await hubState()).signUp).toBe(true);
  const pid = hubPid();
  expect(Bun.spawnSync(["ps", "-ww", "-o", "args=", "-p", pid]).stdout.toString()).toMatch(/ serve (?!.*--sign-up)/);

  // A Hub that runs is not asked, and an update asks nothing: both keep it.
  for (const args of [["--name", "maya", ...ASKS_SIGN_UP], ["--update"]]) {
    const again = await atTerminal([], ...args);
    expect(again.code, again.out).toBe(0);
    expect((await hubState()).signUp).toBe(true);
  }
  expect(hubPid()).toBe(pid);
}, 120_000);

test("signing up: n keeps it off; --sign-up changes it on a Hub that runs, without a restart; without a terminal nothing is asked or changed", async () => {
  const first = await atTerminal([USERNAME, ["Password: ", "\x04"], [SIGN_UP, "n\r"]], ...ASKS_SIGN_UP);
  expect(first.code, first.out).toBe(0);
  expect((await hubState()).signUp).toBe(false);
  const pid = hubPid();
  const on = await unattended("--name", "maya", "--tools", "none", "--sign-up", "yes");
  expect(on.code, on.out).toBe(0);
  expect((await hubState()).signUp).toBe(true);
  // Nobody could decide on the website: it says how to make someone an administrator, or to decide here.
  expect(on.out).toContain("This Hub has no administrator yet. To let people in on the website, run: ~/.local/bin/agent-hub role maya --grant admin.");
  const plain = await unattended("--name", "maya", "--tools", "none");
  expect(plain.code, plain.out).toBe(0);
  expect(plain.out).not.toMatch(/sign up on the website/);
  expect((await hubState()).signUp).toBe(true);
  const off = await unattended("--name", "maya", "--tools", "none", "--sign-up=no");
  expect(off.code, off.out).toBe(0);
  expect((await hubState()).signUp).toBe(false);
  expect(hubPid()).toBe(pid);
}, 120_000);

test("a new Hub without a terminal and without --sign-up: not asked, and off as nobody has set it", async () => {
  const run = await unattended("--name", "maya", "--tools", "none");
  expect(run.code, run.out).toBe(0);
  expect(run.out).not.toMatch(/sign up on the website/);
  expect((await hubState()).signUp).toBe(false);
  expect(existsSync(path.join(dataDir(), "sign-up.json"))).toBe(false);
}, 60_000);

test("one line says that the Hub looks for new versions once a day and what turns it off, and none once it is off (Ümit #40656)", async () => {
  const said = /New versions: once a day the Hub asks GitHub .* To turn that off: Settings → Updates → Look for a new version once a day\./;
  const first = await unattended("--name", "maya", "--tools", "none");
  expect(first.code, first.out).toBe(0);
  expect(first.out).toMatch(said);
  const again = async (setting: string): Promise<string> => {
    writeFileSync(path.join(dataDir(), "update-check.json"), setting);
    const run = await unattended("--name", "maya", "--tools", "none");
    expect(run.code, run.out).toBe(0);
    return run.out;
  };
  expect(await again('{"daily": false}')).not.toContain("New versions:");
  expect(await again('{"daily" : true}')).toMatch(said);
  // Damaged, the Hub looks no more until it is turned on again (Codex #41056).
  expect(await again('{"daily": true,')).not.toContain("New versions:");
  expect(await again('{"daily": true, "checkedAt": "bad"}')).not.toContain("New versions:");
}, 90_000);

test("--update at a terminal: a Hub that runs keeps its people, address and service, and nothing is asked", async () => {
  expect((await atTerminal([[TAILSCALE, "n\r"], USERNAME, ...SECRET], ...QUIET)).code).toBe(0);
  const pid = readFileSync(at(".local/state/agent-hub/hub.pid"), "utf8");
  const again = await atTerminal([], "--update");
  expect(again.code, again.out).toBe(0);
  expect(again.out).toContain("This machine's Hub runs main");
  expect(again.out).not.toContain("SIGN-IN LINK:");
  expect(again.out).not.toContain("ALLOW THIS MACHINE");
  expect(readFileSync(at(".local/state/agent-hub/hub.pid"), "utf8")).toBe(pid);
  expect(readFileSync(at(".local/state/agent-hub/humans"), "utf8").trim()).toBe("maya");
  const other = await unattended("--update", "--name", "leo");
  expect(other.code).toBe(1);
  expect(other.out).toContain("--update keeps the Hub as it was set up, so it takes no other option");
}, 60_000);

test("--update that could not update a coding tool is not done: run again, it does that alone, with the Hub left running", async () => {
  executable("qwen", "#!/bin/sh\necho qwen 0.28.0\n");
  const first = await atTerminal([[TAILSCALE, "n\r"], USERNAME, ...SECRET, [SIGN_UP, "n\r"]], "--tools", "qwen", "--extensions", "tasks", "--live", "no");
  expect(first.code, first.out).toBe(0);
  const pid = readFileSync(at(".local/state/agent-hub/hub.pid"), "utf8");
  const settings = readFileSync(at(".qwen/settings.json"), "utf8");
  const marker = at(".local/state/agent-hub/update-unfinished");
  writeFileSync(at(".qwen/settings.json"), "{ not json");
  const failed = await unattended("--update");
  expect(failed.code, failed.out).toBe(1);
  expect(failed.out).toContain("TOOL FAILED: qwen");
  expect(existsSync(marker)).toBe(true);
  // Another run of this release that leaves the tools alone does not count as done.
  expect((await unattended("--name", "maya", ...QUIET)).code).toBe(0);
  expect(existsSync(marker)).toBe(true);
  // Nor does one where qwen is not found: its adapter is still the old one.
  writeFileSync(at(".qwen/settings.json"), settings);
  rmSync(at("bin/qwen"));
  const absent = await unattended("--update");
  expect(absent.code, absent.out).toBe(0);
  expect(absent.out).toContain("TOOL LEFT: qwen is not on this run's PATH");
  expect(existsSync(marker)).toBe(true);
  executable("qwen", "#!/bin/sh\necho qwen 0.28.0\n");
  // What the caller's shell sets for a new install changes nothing here (`curl … | sh -s -- --update`, as printed).
  Object.assign(env, { AGENT_HUB_REF: "v0.0.1", AGENT_HUB_REPO: "/nowhere", AGENT_HUB_DIR: at("elsewhere"), AGENT_HUB_NAME: "leo", AGENT_HUB_TOOLS: "none", AGENT_HUB_LIVE: "maybe" });
  const again = await unattended("--update");
  expect(again.code, again.out).toBe(0);
  expect(people()).toEqual(["maya"]);
  expect(again.out).toContain("Updating qwen's adapter");
  expect(again.out).toContain("RESTART SESSIONS: sessions of qwen ");
  expect(existsSync(marker)).toBe(false);
  expect(readFileSync(at(".local/state/agent-hub/hub.pid"), "utf8")).toBe(pid);
  expect(readdirSync(at(".")).filter((name) => name.startsWith("agent-bus-backup-"))).toEqual([]);
}, 120_000);

test("--update without a Hub of the installer's stops before anything is changed", async () => {
  const run = await unattended("--update");
  expect(run.code).toBe(1);
  expect(run.out).toContain("this installer set up no Hub on this machine");
  expect(existsSync(at(".local/state/agent-hub"))).toBe(false);
}, 60_000);
