// The installer's HTTPS steps (Can #35625), run by install.sh with the parts `agent-hub phone` is made of (phone.ts):
//
//   bun packages/cli/src/install-https.ts prepare --port 7800 [--ask] [--name NAME]
//       Tailscale for this computer: installed, signed in, with HTTPS certificates, and nothing else served at its
//       address. Prints that address. Nothing is served yet: the Hub does not run at this point.
//   … serve --url http://127.0.0.1:7800 --data-dir DIR --address https://HOST [--name NAME]
//       Once the Hub runs: Tailscale Serve switched on for it, and the address checked. Prints the address. When it
//       does not work, or the run is stopped, the route this run added is removed again, and no other one.
//   … address --url http://127.0.0.1:7800
//       Prints the HTTPS address of the Hub that works, if it has one.
//   … qr TEXT
//       TEXT as a QR code.
//
// Only the address goes to stdout: everything for the person goes to stderr, and answers come from /dev/tty (stdin is
// the installer itself under `curl | sh`). Exit codes: 0 done; 1 not, with the reason said; 2 the question got no
// answer (the terminal ended); 128 + the signal's number when stopped.
import { Database } from "bun:sqlite";
import { mkdtempSync, openSync, read, readFileSync, rmSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import path from "node:path";
import { TAILNET_DNS, WARM_TRIES, hubAt, hubSite, instanceIn, localHub, qrText, reaches, sameData, serveRoute, tailscaleCommand, tailscaleStatus, workingHttps, type ServeRoute } from "./phone";

/** How long a run without a terminal waits for someone to open the sign-in link: nobody can skip that wait. */
const UNATTENDED_WAIT_MS = 180_000;
/** How long a tailscale command may be silent before the person is told that it is being waited for. */
const QUIET_MS = 10_000;
const POLL_MS = 2_000;

const TAILSCALE_INSTALLER = "https://tailscale.com/install.sh";
const MAC_APP_STORE = "https://apps.apple.com/app/tailscale/id1475387142?mt=12";
const SKIP_HINT = "Press Enter to go on without it.";

/** Why HTTPS is not set up, in the person's words. The install goes on without it. */
class NotSetUp extends Error {}
/** The terminal ended at the question. */
class NoAnswer extends Error {}

// (Not console.error, which colours it as an error.)
const tell = (text: string): void => void process.stderr.write(`${text}\n`);

/** The person's terminal, read a line at a time. */
class Terminal {
  private skipped: Promise<void> | undefined;
  private constructor(private readonly fd: number) {}

  static open(): Terminal | undefined {
    try {
      return new Terminal(openSync("/dev/tty", "r"));
    } catch {
      return undefined;
    }
  }

  /** The next line typed, or undefined at the end of input. A byte per read: what follows is the next question's. */
  async line(): Promise<string | undefined> {
    const byte = Buffer.alloc(1);
    const bytes: number[] = [];
    for (;;) {
      const { promise, resolve, reject } = Promise.withResolvers<number>();
      read(this.fd, byte, 0, 1, null, (error, n) => (error ? reject(error) : resolve(n)));
      if ((await promise) === 0) return undefined;
      if (byte[0] === 0x0a) return Buffer.from(bytes).toString("utf8");
      bytes.push(byte[0]!);
    }
  }

  /** Enter (or the end of input), to skip a wait. One read serves every wait of a run: it cannot be taken back. */
  enter(): Promise<void> {
    return (this.skipped ??= this.line().then(() => undefined));
  }
}

/** Runs `argv` for the person to see; its exit code. */
const run = (argv: string[], stdin: "ignore" | "inherit" = "ignore"): Promise<number> => Bun.spawn(argv, { stdin, stdout: 2, stderr: 2 }).exited;

/** Waits for a person's step elsewhere: `check`'s first result, or undefined once they press Enter or time is up. */
async function waitFor<T>(check: () => T | undefined, terminal: Terminal | undefined): Promise<T | undefined> {
  let over = false;
  const end = (terminal ? terminal.enter() : Bun.sleep(UNATTENDED_WAIT_MS)).then(() => (over = true));
  for (;;) {
    const found = check();
    if (found !== undefined || over) return found;
    await Promise.race([Bun.sleep(POLL_MS), end]);
  }
}

/** Whether this account can run commands as the administrator (sudo asks for the password on the terminal). */
async function canSudo(terminal: Terminal | undefined): Promise<boolean> {
  if (process.getuid?.() === 0) return true;
  if (!Bun.which("sudo")) return false;
  if ((await Bun.spawn(["sudo", "-n", "true"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" }).exited) === 0) return true;
  return terminal !== undefined && (await run(["sudo", "-v"])) === 0;
}

/** Whether this is Linux inside Windows, where Tailscale belongs in Windows. */
function inWsl(): boolean {
  if (process.platform !== "linux") return false;
  try {
    return /microsoft/i.test(readFileSync("/proc/version", "utf8"));
  } catch {
    return false;
  }
}

async function installOnMac(terminal: Terminal | undefined): Promise<string> {
  if (Bun.which("brew")) {
    tell("Installing Tailscale with Homebrew: brew install --cask tailscale (it may ask for your password)");
    if ((await run(["brew", "install", "--cask", "tailscale"])) !== 0) throw new NotSetUp("brew install --cask tailscale failed, see above");
  } else {
    if (!terminal) throw new NotSetUp(`Tailscale is not installed, and there is no Homebrew here to install it; get it at ${MAC_APP_STORE}`);
    tell(`Install Tailscale from the App Store: ${MAC_APP_STORE}\nWaiting until it is installed. ${SKIP_HINT}`);
  }
  const command = await waitFor(tailscaleCommand, terminal);
  if (command === undefined) throw new NotSetUp("Tailscale is not installed yet");
  return command;
}

async function installOnLinux(port: string, terminal: Terminal | undefined): Promise<string> {
  if (inWsl()) {
    tell(
      "This is Linux inside Windows (WSL): Tailscale goes into Windows itself.\n" +
        "  1. In Windows, install Tailscale and sign in: https://tailscale.com/download/windows\n" +
        `  2. In Windows PowerShell, run: tailscale serve --bg ${port}   (it prints an https:// address)\n` +
        "  3. Here, run this installer again with: --public-url and that address"
    );
    throw new NotSetUp("Tailscale has to be installed in Windows, see the steps above");
  }
  tell(`Installing Tailscale with its own installer: curl -fsSL ${TAILSCALE_INSTALLER} | sh (it uses sudo, which may ask for your password)`);
  // Only the normal install, by an administrator: no variant without the right to one (Can #35625, narrowed on purpose).
  if (!(await canSudo(terminal))) {
    throw new NotSetUp(
      `installing Tailscale needs an administrator of this computer; ask one to run: curl -fsSL ${TAILSCALE_INSTALLER} | sh && ` +
        `sudo tailscale up --operator=${userInfo().username}`
    );
  }
  // Downloaded whole before it runs, like Bun's installer.
  const dir = mkdtempSync(path.join(tmpdir(), "tailscale-install-"));
  try {
    const script = path.join(dir, "install.sh");
    if ((await run(["curl", "-fsSL", TAILSCALE_INSTALLER, "-o", script])) !== 0) throw new NotSetUp(`could not download ${TAILSCALE_INSTALLER}`);
    if ((await run(["sh", script])) !== 0) throw new NotSetUp("Tailscale's installer failed, see above");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  const command = tailscaleCommand();
  if (command === undefined) throw new NotSetUp("Tailscale's installer finished, but the tailscale command is not there");
  return command;
}

/** The tailscale command that runs now, for a stopped run to end before it looks at what was changed. */
let running: Bun.Subprocess | undefined;

/**
 * Runs `tailscale ARGS`, which may wait until the person opened a link it prints ("To authenticate, visit: …"): the
 * link is shown, as a QR code too, and Enter (without a terminal, time) ends the wait. On Linux an account that
 * Tailscale does not let change it is allowed to once, with sudo, as docs/remote.md says.
 */
async function tailscaleRun(command: string, args: string[], terminal: Terminal | undefined, granted = false): Promise<void> {
  const name = `tailscale ${args.join(" ")}`;
  const child = Bun.spawn([command, ...args], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  running = child;
  const links = new Set<string>();
  const { promise: linkShown, resolve: linked } = Promise.withResolvers<void>();
  const collect = async (stream: ReadableStream<Uint8Array>): Promise<string> => {
    let out = "";
    const decoder = new TextDecoder();
    const reader = stream.getReader();
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
      out += decoder.decode(chunk.value, { stream: true });
      for (const [, link] of out.matchAll(/visit[^\n:]*:\s+(https?:\/\/\S+)\s/g)) {
        if (links.has(link!)) continue;
        links.add(link!);
        tell(`\nTAILSCALE: open this link, on this computer or on your phone: ${link}\n\n${qrText(link!, process.stderr.isTTY === true)}\n\nWaiting for you there. ${terminal ? SKIP_HINT : ""}`);
        linked();
      }
    }
    return out;
  };
  const ended = Promise.all([collect(child.stdout), collect(child.stderr), child.exited]);
  // The terminal is read only once there is something to wait for: until then sudo may still need it (below).
  let done = await Promise.race([ended, linkShown, Bun.sleep(QUIET_MS)]);
  if (!done) {
    if (links.size === 0) tell(`Waiting for ${name}. ${terminal ? SKIP_HINT : ""}`);
    done = await Promise.race([ended, terminal ? terminal.enter() : Bun.sleep(UNATTENDED_WAIT_MS)]);
  }
  if (!done) {
    child.kill();
    await child.exited;
    throw new NotSetUp(links.size > 0 ? "nobody opened Tailscale's link yet" : `${name} did not finish`);
  }
  const [out, err, code] = done;
  if (code === 0) return;
  if (!granted && process.platform === "linux" && /access denied|sudo tailscale/i.test(out + err) && links.size === 0) {
    const user = userInfo().username;
    tell(`Tailscale lets only an administrator change it here. To allow your account from now on: sudo tailscale set --operator=${user}`);
    if ((await canSudo(terminal)) && (await run(["sudo", Bun.which(command) ?? command, "set", `--operator=${user}`])) === 0) {
      return tailscaleRun(command, args, terminal, true);
    }
    throw new NotSetUp(`Tailscale needs an administrator of this computer to run once: sudo tailscale set --operator=${user}`);
  }
  tell((out + err).trim());
  throw new NotSetUp(`${name} failed, see above`);
}

/** Installed, connected, with certificates, and its address free or already this port's: the address. */
async function prepare(port: string, ask: boolean, terminal: Terminal | undefined): Promise<string> {
  let command = tailscaleCommand();
  if (ask) {
    if (!terminal) throw new NoAnswer();
    process.stderr.write(
      `${command === undefined ? "Install" : "Use"} Tailscale? Needed to use the Hub from your phone or other computers, at home or away; ` +
        "not needed on this computer alone. [Y/n] "
    );
    const answer = await terminal.line();
    if (answer === undefined) throw new NoAnswer();
    if (!/^(y(es)?)?$/i.test(answer.trim())) throw new NotSetUp("you said no");
  }
  const fresh = command === undefined;
  command ??= process.platform === "darwin" ? await installOnMac(terminal) : await installOnLinux(port, terminal);
  let status = tailscaleStatus(command);
  if (process.platform === "darwin" && status.state === undefined) {
    // The Mac app must run, and be allowed to by its person, before its command answers.
    if (fresh) await run(["open", "-a", "Tailscale"]);
    tell(`Open the Tailscale app and follow its steps. Waiting for it. ${terminal ? SKIP_HINT : ""}`);
    const here = command;
    if ((await waitFor(() => tailscaleStatus(here).state, terminal)) === undefined) throw new NotSetUp("the Tailscale app does not run yet");
    status = tailscaleStatus(command);
  }
  if (status.state !== "Running") {
    tell("Connecting this computer to Tailscale: tailscale up");
    await tailscaleRun(command, ["up"], terminal);
    status = tailscaleStatus(command);
    if (status.state !== "Running") throw new NotSetUp(`Tailscale is not connected (${status.state ?? "no status"})`);
  }
  let host = status.host;
  if (!host) {
    const why = `HTTPS certificates are off in your Tailscale network. An admin of it turns on MagicDNS and HTTPS Certificates at ${TAILNET_DNS}`;
    if (!terminal) throw new NotSetUp(why);
    tell(`${why}\nWaiting for that. ${SKIP_HINT}`);
    const here = command;
    host = await waitFor(() => tailscaleStatus(here).host || undefined, terminal);
    if (!host) throw new NotSetUp(`HTTPS certificates are still off in your Tailscale network (${TAILNET_DNS})`);
  }
  freeRoute(command, host, port);
  return `https://${host}`;
}

/** Whether Tailscale Serve sends HOST to this Hub's port already; not when it serves something else, which stays. */
function freeRoute(command: string, host: string, port: string): boolean {
  const route = serveRoute(command, host, port);
  if (typeof route === "object") throw new NotSetUp(`Tailscale Serve already serves something else at https://${host} (${route.other}); it was left as it is`);
  return route === "hub";
}

const SIGNAL_CODE = { SIGHUP: 129, SIGINT: 130, SIGTERM: 143 } as const;
type StopSignal = keyof typeof SIGNAL_CODE;

/** Tailscale Serve on for the Hub at `local`, and the address checked: undefined, or the signal that stopped it. */
async function serve(local: string, dataDir: string, address: string, terminal: Terminal | undefined): Promise<StopSignal | undefined> {
  const host = new URL(address).hostname;
  const at = new URL(local);
  const port = at.port || (at.protocol === "https:" ? "443" : "80");
  const command = tailscaleCommand();
  if (command === undefined) throw new NotSetUp("the tailscale command is gone");
  // Never for another Hub or program on that port: what answers must run on this Hub's data.
  const db = new Database(path.join(dataDir, "message-bus.sqlite"), { readonly: true });
  let saved: string | undefined;
  try {
    saved = instanceIn(db);
  } finally {
    db.close();
  }
  const instance = await sameData(local, saved, dataDir);

  const { promise: stopped, resolve: stop } = Promise.withResolvers<StopSignal>();
  for (const signal of Object.keys(SIGNAL_CODE) as StopSignal[]) process.on(signal, () => stop(signal));
  const ours = freeRoute(command, host, port);
  const removeRoute = async (): Promise<void> => {
    // Taken away only when it was not there before and is this Hub's: another one made meanwhile is somebody else's.
    if (ours) return;
    const off = ["serve", "--https=443", "--set-path=/", "off"];
    let now: ServeRoute;
    try {
      now = serveRoute(command, host, port);
    } catch {
      tell(`Could not read what Tailscale Serve serves now, so nothing was switched off. If ${address} is still served: tailscale ${off.join(" ")}`);
      return;
    }
    if (now !== "hub") return;
    // In a session of its own: a second Ctrl-C at the terminal must not stop the undoing.
    const undo = Bun.spawn([command, ...off], { stdin: "ignore", stdout: "ignore", stderr: "ignore", detached: true });
    if ((await undo.exited) !== 0) tell(`Could not switch Tailscale Serve off again. Do it yourself: tailscale ${off.join(" ")}`);
  };
  const work = async (): Promise<undefined> => {
    if (!ours) {
      tell(`Switching on Tailscale Serve, for your Tailscale devices only: tailscale serve --bg ${port}`);
      await tailscaleRun(command, ["serve", "--bg", port], terminal);
    }
    tell(`Checking ${address} (its certificate comes at the first visit, which can take a moment)`);
    const why = await reaches(address, instance, WARM_TRIES);
    if (why !== undefined) throw new NotSetUp(`${address} does not reach this Hub from here (${why})`);
    return undefined;
  };
  try {
    const signal = await Promise.race([work(), stopped]);
    if (signal === undefined) return undefined;
    running?.kill();
    await running?.exited;
    await removeRoute();
    return signal;
  } catch (error) {
    await removeRoute();
    throw error;
  }
}

/** The step install.sh asks for; its exit code. */
export async function main(argv: string[]): Promise<number> {
  const [step, ...args] = argv;
  if (step === "qr") {
    console.log(qrText(args[0] ?? "", process.stdout.isTTY === true));
    return 0;
  }
  const value = (flag: string): string => {
    const v = args[args.indexOf(flag) + 1];
    if (!args.includes(flag) || v === undefined) throw new Error(`${step ?? "a step"} needs ${flag}`);
    return v;
  };
  if (step === "address") {
    const local = localHub(value("--url"));
    const at = await hubAt(local);
    if (!("instance" in at)) return 1;
    const notUsed: string[] = [];
    const address = await workingHttps(await hubSite(local), at.instance, notUsed);
    for (const line of notUsed) tell(`Not reached from here: ${line}`);
    if (address === undefined) return 1;
    console.log(address);
    return 0;
  }
  const terminal = Terminal.open();
  try {
    if (step === "prepare") {
      console.log(await prepare(value("--port"), args.includes("--ask"), terminal));
      return 0;
    }
    if (step === "serve") {
      const address = value("--address");
      const signal = await serve(localHub(value("--url")), value("--data-dir"), address, terminal);
      if (signal) return SIGNAL_CODE[signal];
      console.log(address);
      return 0;
    }
    throw new Error(`unknown step "${step ?? ""}"`);
  } catch (error) {
    if (error instanceof NoAnswer) {
      tell("");
      return 2;
    }
    // One line, whatever went wrong: the install goes on, on this computer.
    const why = (error instanceof Error ? error.message : String(error)).replace(/\.$/, "");
    const name = args.includes("--name") ? value("--name") : "";
    tell(`Going on without ${step === "prepare" ? "Tailscale" : "an HTTPS address"}: ${why}. To set up your phone later: agent-hub phone${name && ` ${name}`}`);
    return 1;
  }
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
