// `agent-hub phone [NAME]` (Ümit #33323, i2: "Phone setup in one step"), run on the Hub's machine: finds the Hub's
// HTTPS address, or sets one up with Tailscale Serve where Tailscale is (a phone needs HTTPS for passkeys and
// notifications), then prints a one-time setup link for NAME on that address, as a QR code and as text. The phone
// makes its passkey there, and its first screen offers notifications (ui/pushoffer.ts). Nothing about the network or
// the Hub changes without a yes at a terminal (or --yes); without a terminal it prints the commands instead. An HTTPS
// address the Hub has and that answers is used as it is, so running it again changes nothing.
//
// What the link is shown for is proven first (Codex #34654): the Hub is asked only on this machine (a loopback --url,
// no redirects), and the address must answer with the instance id of this Hub's database (GET /api/health), so a
// wrong Hub, a stale proxy or an address that does not answer gets no QR. Nothing it did not set up is replaced: not
// another Tailscale Serve route, not another public address of the Hub; the installer runs only pinned to the release
// that runs, and without its own sign-in link.
import type { Database } from "bun:sqlite";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { createInvite } from "@agent-bus/server";
import { qrcodegen } from "../../server/ui/qrcodegen";
import { SIGNAL_CODE } from "./tool-menu";

export interface PhoneOptions {
  /** Whose phone it is; default the Hub's only person. */
  name?: string;
  /** The Hub's database, in the data directory (`--data-dir`). */
  openDatabase: () => Database;
  dataDir: string;
  /** The Hub on this machine: http(s) on 127.0.0.1, [::1] or localhost. */
  url: string;
  /** Run the commands without asking. */
  yes: boolean;
}

/** A command this run may run, shown exactly as it would run. */
interface Step {
  env: Record<string, string>;
  argv: string[];
  /** What it changes, in the person's words. */
  why: string;
}

/** What GET /api/auth/state says about the Hub's addresses. */
interface Site {
  origins: string[];
  publicUrls: string[];
}

/** How long one try at an address may take before it counts as not answering. */
const ANSWER_MS = 10_000;
/**
 * Tries at an address Tailscale Serve was just set up for, or the Hub just restarted behind: its certificate comes at
 * the first visit, and the Hub takes a few seconds to start (Codex #34654: bounded, ~20 s between tries).
 */
export const WARM_TRIES = 10;
const WARM_GAP_MS = 2_000;

/** Where a tailnet's HTTPS certificates are turned on. */
export const TAILNET_DNS = "https://login.tailscale.com/admin/dns";

/**
 * Where setting up an HTTPS address is explained: a link that opens from the terminal, since the person running this
 * has no checkout to find docs/remote.md in (1.2.2 new-user pass).
 */
const REMOTE_DOCS = "https://github.com/zekiworks/agent-hub/blob/main/docs/remote.md";

export async function workingHttps(site: Site, instance: string, notUsed: string[]): Promise<string | undefined> {
  // Try the Hub's public addresses first, then its own HTTPS origins.
  for (const candidate of new Set([...site.publicUrls, ...site.origins])) {
    if (!phoneAddress(candidate)) continue;
    const why = await reaches(candidate, instance, 1);
    if (why === undefined) return candidate;
    notUsed.push(`${candidate}: ${why}`);
  }
  return undefined;
}

/** Read-only installer check. The command rechecks before offering changes or making an invite. */
export async function canOfferPhone(local: string, canRestart: boolean): Promise<boolean> {
  const at = await hubAt(local);
  if (!("instance" in at)) return false;
  if (await workingHttps(await hubSite(local), at.instance, [])) return true;
  if (!canRestart) return false; // The installer cannot add a public address to an externally managed Hub.
  const ts = tailscale();
  return ts !== undefined && "host" in ts;
}

export async function runPhone(o: PhoneOptions): Promise<number> {
  const local = localHub(o.url);
  const data = hubData(o);
  const human = data.human;
  const instance = await sameData(local, data.instance, o.dataDir);
  const site = await hubSite(local);
  const localUrl = new URL(local);
  const port = localUrl.port || (localUrl.protocol === "https:" ? "443" : "80");

  const notUsed: string[] = [];
  let address = await workingHttps(site, instance, notUsed);
  if (address === undefined) {
    const ts = tailscale();
    if (ts === undefined) {
      if (notUsed.length > 0) {
        throw new Error(
          `the Hub's HTTPS address does not reach this Hub from here, so no link was made:\n  ${notUsed.join("\n  ")}\n` +
            "Check what serves it (for Tailscale Serve: tailscale serve status), then run agent-hub phone again."
        );
      }
      throw new Error(
        "a phone needs an HTTPS address for this Hub (passkeys and notifications work only over HTTPS), and it has none: " +
          "no --public-url on a host name, and Tailscale is not installed here. Easiest: install Tailscale on this " +
          "computer and on the phone, signed in to the same account (https://tailscale.com/download), then run agent-hub " +
          `phone again. Or give the Hub an HTTPS address of your own with --public-url (${REMOTE_DOCS}).`
      );
    }
    if ("problem" in ts) throw new Error(ts.problem);
    for (const line of notUsed) console.log(`Not used: ${line}`);
    address = `https://${ts.host}`;
    const steps: Step[] = [];
    // Tailscale Serve's address is this machine's, for whatever it serves there: one route to another service is left
    // alone (Codex #34654).
    const routeNow = (): "none" | "hub" => {
      const route = serveRoute(ts.command, ts.host, port);
      if (typeof route !== "object") return route;
      throw new Error(
        `Tailscale Serve already serves something else at https://${ts.host}: ${route.other} (tailscale serve status). ` +
          "agent-hub phone does not replace it. Move that elsewhere, or give the Hub another HTTPS address with " +
          `--public-url (${REMOTE_DOCS}), then run agent-hub phone again.`
      );
    };
    const route = routeNow();
    if (route === "none") {
      steps.push({
        env: {},
        argv: [ts.command, "serve", "--bg", port],
        why: `your Tailscale devices, and only they, reach this Hub at ${address}, over HTTPS, while Tailscale runs here`,
      });
    }
    let byHand = "";
    if (!site.publicUrls.includes(address)) {
      const installed = installedHub(o.dataDir);
      if (installed === undefined) {
        byHand =
          `Then give the Hub that address: add --public-url ${address} to the command that starts it, restart it ` +
          `(${REMOTE_DOCS}), and run agent-hub phone again for the code.`;
      } else if (!installed.ref) {
        // Unpinned, the installer would install its default release rather than reconfigure the one that runs.
        byHand =
          `Then give the Hub that address with the installer of the release it runs: the installer did not record which ` +
          `one that is (${installed.stateDir}/hub-commit), so agent-hub phone does not run it. Run, with that release's ` +
          `tag or commit: AGENT_HUB_REF=RELEASE sh ${shownWord(installed.script)} --name ${human} --tools none ` +
          `--public-url ${address} (${REMOTE_DOCS}), then agent-hub phone again for the code.`;
      } else {
        const installer = installerStep(installed, human, address);
        // The installer keeps one public address: giving it this one would replace the Hub's own (Codex #34654).
        const other = site.publicUrls.filter((u) => u !== address);
        if (other.length > 0) {
          throw new Error(
            `the Hub already has the public address ${other.join(", ")}, which it would lose: the installer keeps one, ` +
              `and agent-hub phone does not replace it. Make that address work again, or replace it yourself with ` +
              `${address}: ${shown(installer)}; then run agent-hub phone again.`
          );
        }
        steps.push(installer);
      }
    }
    if (!(await consent(steps, o.yes, byHand))) return 1;
    // The question may have stood open for long. Only what it showed runs: the same Hub must still answer, and a route
    // made meanwhile is somebody else's, which the guard below would otherwise take for its own (Codex #38830).
    await sameData(local, instance, o.dataDir);
    if (routeNow() !== route) throw new Error("what Tailscale Serve serves here changed while this waited for your answer. Nothing was changed; run agent-hub phone again.");
    const https = address;
    let running: Bun.Subprocess | undefined;
    const work = async (): Promise<void> => {
      for (const step of steps) {
        console.log(`\n$ ${shown(step)}`);
        running = Bun.spawn(step.argv, { env: { ...process.env, ...step.env }, stdin: "inherit", stdout: "inherit", stderr: "inherit" });
        if ((await running.exited) === 0) continue;
        throw new Error(
          step.argv[0] === ts.command
            ? "tailscale serve failed (see above). On Linux it may need your user allowed once: sudo tailscale set --operator=$USER; then run agent-hub phone again."
            : "the installer stopped (see above); run agent-hub phone again once it is fixed."
        );
      }
      // (By hand, the Hub gets the address later: the route stays for it.)
      if (byHand) return;
      // The installer restarted the Hub with the address: the link is checked against the Hub that runs now, on the
      // same data.
      if (steps.some((s) => s.argv[0] !== ts.command)) {
        if (!(await hubLists(local, https))) {
          throw new Error(`the Hub at ${local} does not list ${https} as its address after the installer ran; see the installer's output above.`);
        }
        await sameData(local, instance, o.dataDir);
      }
      const why = await reaches(https, instance, WARM_TRIES);
      if (why !== undefined) {
        throw new Error(
          `${https} does not reach this Hub from here (${why}), so no link was made. Tailscale gets its certificate at ` +
            "the first visit, which can take a minute: run agent-hub phone again then."
        );
      }
    };
    if (route === "none") {
      const signal = await withNewRoute(ts.command, ts.host, port, work, async (stop) => {
        // Ctrl-C reached the command too, and the installer ends in its own order.
        if (stop === "SIGTERM") running?.kill();
        await running?.exited;
      });
      if (signal !== undefined) return SIGNAL_CODE[signal];
    } else await work();
    if (byHand) {
      console.log(`\n${byHand}`);
      return 1;
    }
  }

  const link = await inviteLink(o, local, human, address);
  console.log(`\nScan this with ${human}'s phone (its camera), within 10 minutes; it works once:\n`);
  console.log(qrText(link, process.stdout.isTTY === true));
  console.log(`\nOr open this on the phone: ${link}`);
  console.log(
    "On the phone: create the passkey; the first screen then offers notifications. An iPhone shows them only from " +
      "Agent Hub on its Home Screen (Share → Add to Home Screen)."
  );
  if (/\.ts\.net$/.test(new URL(address).hostname)) {
    console.log(
      "The phone needs Tailscale on, signed in to your Tailscale account. A teammate uses their own, once you have " +
        "shared this computer with them: https://tailscale.com/docs/features/sharing"
    );
  }
  return 0;
}

/**
 * The Hub on this machine, as an origin: --url only on a loopback name, as the setup link is made for it (Codex
 * #34654).
 */
export function localHub(url: string): string {
  let u: URL | undefined;
  try {
    u = new URL(url);
  } catch {
    // Said below.
  }
  if (
    !u ||
    (u.protocol !== "http:" && u.protocol !== "https:") ||
    !["127.0.0.1", "[::1]", "localhost"].includes(u.hostname) ||
    u.username ||
    u.password ||
    u.pathname !== "/" ||
    u.search ||
    u.hash
  ) {
    throw new Error(
      `--url is the Hub on this machine (http://127.0.0.1:PORT, http://[::1]:PORT or http://localhost:PORT), not ${url}: ` +
        "the phone's setup link is checked with the Hub there."
    );
  }
  return u.origin;
}

/**
 * Whether a phone can open `url` as this Hub's HTTPS address: https on a host name. Not an IP address (no
 * certificate a phone trusts names one) nor localhost (on the phone, that is the phone).
 */
function phoneAddress(url: string): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  const host = u.hostname.replace(/\.$/, "").toLowerCase();
  if (u.protocol !== "https:" || host.startsWith("[") || /^\d+\.\d+\.\d+\.\d+$/.test(host)) return false;
  return host !== "localhost" && !host.endsWith(".localhost");
}

/** NAME as a person of the Hub (never made here), or its only person; and the instance id of the Hub's database. */
function hubData(o: PhoneOptions): { human: string; instance: string | undefined } {
  const db = o.openDatabase();
  let people: string[];
  let instance: string | undefined;
  try {
    people = db.query<{ id: string }, []>("SELECT id FROM participants WHERE kind = 'human' ORDER BY id").all().map((r) => r.id);
    instance = instanceIn(db);
  } finally {
    db.close();
  }
  return { human: person(o.name, people), instance };
}

/** The instance id of the Hub's database `db`, which the Hub that runs on it answers with. */
export function instanceIn(db: Database): string | undefined {
  if (!db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'hub_instance'").get()) return undefined;
  return db.query<{ id: string }, []>("SELECT id FROM hub_instance").get()?.id;
}

function person(name: string | undefined, people: string[]): string {
  if (name !== undefined) {
    const id = name.replace(/^@/, "").toLowerCase();
    if (!people.includes(id)) throw new Error(`@${id} is not a person on this Hub (${people.join(", ") || "none yet"}); add them first: agent-hub add-person ${id}`);
    return id;
  }
  if (people.length === 1) return people[0]!;
  if (people.length === 0) throw new Error("this Hub has no people yet; add one first: agent-hub add-person NAME");
  throw new Error(`whose phone is it? Give the name: agent-hub phone NAME (people on this Hub: ${people.join(", ")})`);
}

/**
 * The instance id of the Hub's database, which the Hub at `local` must answer with: it runs on that data directory.
 */
export async function sameData(local: string, instance: string | undefined, dataDir: string): Promise<string> {
  const at = await hubAt(local);
  if (!("instance" in at)) {
    throw new Error(`the Hub does not answer at ${local} (${at.why}): start it first, or give its address on this machine with --url.`);
  }
  if (instance === undefined) {
    throw new Error(`the Hub's database in ${dataDir} has no instance id: the Hub that runs on it is older than agent-hub phone. Upgrade it, then run this again.`);
  }
  if (at.instance !== instance) {
    throw new Error(`the Hub at ${local} runs on another data directory than ${dataDir}: give its data directory with --data-dir, or its address with --url.`);
  }
  return instance;
}

export async function hubSite(url: string): Promise<Site> {
  try {
    const res = await fetch(`${url}/api/auth/state`, { redirect: "manual", signal: AbortSignal.timeout(ANSWER_MS) });
    if (res.ok) {
      const s = (await res.json()) as Partial<Site>;
      return { origins: s.origins ?? [], publicUrls: s.publicUrls ?? [] };
    }
  } catch {
    // Said below.
  }
  throw new Error(`the Hub at ${url} does not say its addresses (/api/auth/state): upgrade it, then run this again.`);
}

/**
 * The instance id of the Hub that answers GET /api/health at `url` itself (a redirect is not followed: the phone would
 * be sent elsewhere), or why none: `retry` when it may answer soon (no answer, or not yet the Hub).
 */
/** Undefined when `url`/auth is the Hub's own sign-in page, answered there without a redirect; else why not. */
async function signInPageAt(url: string): Promise<string | undefined> {
  let res: Response;
  try {
    res = await fetch(`${url}/auth`, { redirect: "manual", signal: AbortSignal.timeout(ANSWER_MS) });
  } catch (error) {
    return `its sign-in page does not answer: ${error instanceof Error ? error.message : String(error)}`;
  }
  if (res.status >= 300 && res.status < 400) {
    const to = res.headers.get("location");
    return `its sign-in page redirects (HTTP ${res.status}${to ? ` to ${to}` : ""}), and the setup link would go along`;
  }
  let page = "";
  try {
    page = res.status === 200 ? await res.text() : "";
  } catch (error) {
    return `its sign-in page broke off: ${error instanceof Error ? error.message : String(error)}`;
  }
  return page.includes('id="auth-signin"') && page.includes("<title>Sign in · ") ? undefined : `no Agent Hub sign-in page there (HTTP ${res.status})`;
}

export async function hubAt(url: string): Promise<{ instance: string } | { why: string; retry: boolean }> {
  let res: Response;
  try {
    res = await fetch(`${url}/api/health`, { redirect: "manual", signal: AbortSignal.timeout(ANSWER_MS) });
  } catch (error) {
    return { why: `no answer: ${error instanceof Error ? error.message : String(error)}`, retry: true };
  }
  if (res.status >= 300 && res.status < 400) {
    const to = res.headers.get("location");
    return { why: `it redirects (HTTP ${res.status}${to ? ` to ${to}` : ""}), and a phone must not be sent on`, retry: false };
  }
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    body = undefined;
  }
  if (res.ok && typeof body === "object" && body !== null && "ok" in body && body.ok === true && "instance" in body && typeof body.instance === "string") {
    return { instance: body.instance };
  }
  return { why: `no Agent Hub answers there (HTTP ${res.status})`, retry: true };
}

/** Undefined when `address` reaches the Hub with `instance` (tried up to `tries` times while it may warm up), else why not. */
export async function reaches(address: string, instance: string, tries: number): Promise<string | undefined> {
  for (let i = 1; ; i++) {
    const at = await hubAt(address);
    if ("instance" in at) {
      if (at.instance !== instance) return "another Hub answers there (not this Hub's instance id): a phone would sign in to that Hub";
      // The page the QR opens, asked as the phone will (with no invite): a proxy might send only that page elsewhere,
      // and a redirect would carry the invite along (Codex #34738).
      return signInPageAt(address);
    }
    if (!at.retry || i >= tries) return at.why;
    await Bun.sleep(WARM_GAP_MS);
  }
}

/** Waits up to a minute for the Hub at `url` to list `address` among its public addresses (it restarts meanwhile). */
async function hubLists(url: string, address: string): Promise<boolean> {
  const end = Date.now() + 60_000;
  while (Date.now() < end) {
    try {
      const res = await fetch(`${url}/api/auth/state`, { redirect: "manual", signal: AbortSignal.timeout(5_000) });
      const body: unknown = res.ok ? await res.json() : undefined;
      if (typeof body === "object" && body !== null && "publicUrls" in body && Array.isArray(body.publicUrls) && body.publicUrls.includes(address)) return true;
    } catch {
      // Restarting.
    }
    await Bun.sleep(1000);
  }
  return false;
}

/** The command line inside the Mac app, which puts no `tailscale` on the PATH by itself. */
const MAC_TAILSCALE = "/Applications/Tailscale.app/Contents/MacOS/Tailscale";

/** The tailscale command here, or undefined without Tailscale. */
export function tailscaleCommand(): string | undefined {
  if (Bun.which("tailscale")) return "tailscale";
  return process.platform === "darwin" && existsSync(MAC_TAILSCALE) ? MAC_TAILSCALE : undefined;
}

/** Whether Tailscale is connected ("Running", else its state, if it says one), and this machine's name with HTTPS certificates. */
export function tailscaleStatus(command: string): { state: string | undefined; host: string | undefined } {
  const run = Bun.spawnSync([command, "status", "--json"], { stdout: "pipe", stderr: "pipe", timeout: ANSWER_MS });
  let status: { BackendState?: string; CertDomains?: string[] | null } = {};
  try {
    status = JSON.parse(run.stdout.toString()) as typeof status;
  } catch {
    // No state: not connected.
  }
  if (run.exitCode !== 0 && status.BackendState === "Running") return { state: undefined, host: undefined };
  return { state: status.BackendState, host: status.CertDomains?.[0]?.replace(/\.$/, "") };
}

/** This machine's Tailscale name with HTTPS certificates, what is missing for one, or undefined without Tailscale. */
function tailscale(): { command: string; host: string } | { problem: string } | undefined {
  const command = tailscaleCommand();
  if (command === undefined) return undefined;
  const { state, host } = tailscaleStatus(command);
  if (state !== "Running") {
    return { problem: `Tailscale is installed here but not connected (${state ?? "no status"}): run tailscale up, sign in, then run agent-hub phone again.` };
  }
  if (!host) {
    return {
      problem:
        "Tailscale gives this computer no HTTPS certificate: turn on MagicDNS and HTTPS Certificates for your tailnet " +
        `(${TAILNET_DNS}), then run agent-hub phone again.`,
    };
  }
  return { command, host };
}

/** `tailscale serve status --json`: the background config, and each foreground session's. */
interface ServeConfig {
  TCP?: Record<string, { HTTPS?: boolean; TCPForward?: string }>;
  Web?: Record<string, { Handlers?: Record<string, { Proxy?: string; Path?: string; Text?: string }> }>;
  Foreground?: Record<string, ServeConfig>;
}

/** What an address of Tailscale Serve leads to: nothing, this Hub's port, or something else, said. */
export type ServeRoute = "none" | "hub" | { other: string };

/**
 * What Tailscale Serve sends from https://HOST (port 443, where `tailscale serve --bg PORT` serves) now: nothing,
 * this Hub's port, or something else, said (Codex #34654: never overwritten).
 */
export function serveRoute(command: string, host: string, port: string): ServeRoute {
  const run = Bun.spawnSync([command, "serve", "status", "--json"], { stdout: "pipe", stderr: "pipe", timeout: ANSWER_MS });
  let config: ServeConfig | undefined;
  try {
    // Nothing printed, or anything but one object, is unreadable: closed, not "nothing served" (Codex #34738).
    const parsed: unknown = JSON.parse(run.stdout.toString().trim());
    config = parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as ServeConfig) : undefined;
  } catch {
    // Said below.
  }
  if (run.exitCode !== 0 || typeof config !== "object" || config === null) {
    throw new Error(
      `could not read what Tailscale Serve serves here (tailscale serve status --json: ${run.stderr.toString().trim() || `exit ${run.exitCode}`}), ` +
        "and agent-hub phone does not change it unseen. Check it with tailscale serve status, then run agent-hub phone again."
    );
  }
  const others: string[] = [];
  let hub = false;
  for (const c of [config, ...Object.values(config.Foreground ?? {})]) {
    const forward = c.TCP?.["443"]?.TCPForward;
    if (forward) others.push(`port 443 forwarded to ${forward}`);
    for (const [hostPort, web] of Object.entries(c.Web ?? {})) {
      if (hostPort.toLowerCase() !== `${host.toLowerCase()}:443`) continue;
      for (const [mount, handler] of Object.entries(web.Handlers ?? {})) {
        if (mount === "/" && handler.Proxy !== undefined && proxiesTo(handler.Proxy, port)) hub = true;
        else others.push(`${mount} → ${handler.Proxy ?? handler.Path ?? (handler.Text !== undefined ? "a text" : "a handler")}`);
      }
    }
  }
  if (others.length > 0) return { other: others.join(", ") };
  return hub ? "hub" : "none";
}

export type StopSignal = keyof typeof SIGNAL_CODE;

/**
 * Runs `work`, which switches on Tailscale Serve for this Hub's port at HOST, where nothing was served before. When it
 * fails or the run is stopped, the route it added goes again, and no other one. The signal that stopped it, if one did;
 * `end` then ends the command `work` waits for.
 */
export async function withNewRoute(command: string, host: string, port: string, work: () => Promise<void>, end: (signal: StopSignal) => Promise<void>): Promise<StopSignal | undefined> {
  const { promise: stopped, resolve } = Promise.withResolvers<StopSignal>();
  const signals = Object.keys(SIGNAL_CODE) as StopSignal[];
  for (const signal of signals) process.on(signal, resolve);
  try {
    const signal = await Promise.race([work().then(() => undefined), stopped]);
    if (signal !== undefined) {
      await end(signal);
      await removeRoute(command, host, port);
    }
    return signal;
  } catch (error) {
    await removeRoute(command, host, port);
    throw error;
  } finally {
    for (const signal of signals) process.off(signal, resolve);
  }
}

/** Takes away / at HOST when it leads to this Hub's port: another route made meanwhile is somebody else's. */
async function removeRoute(command: string, host: string, port: string): Promise<void> {
  const off = ["serve", "--https=443", "--set-path=/", "off"];
  let now: ServeRoute;
  try {
    now = serveRoute(command, host, port);
  } catch {
    process.stderr.write(`Could not read what Tailscale Serve serves now, so nothing was switched off. If https://${host} is still served: tailscale ${off.join(" ")}\n`);
    return;
  }
  if (now !== "hub") return;
  // In a session of its own: a second Ctrl-C at the terminal must not stop the undoing.
  const undo = Bun.spawn([command, ...off], { stdin: "ignore", stdout: "ignore", stderr: "ignore", detached: true });
  const done = (await undo.exited) === 0;
  process.stderr.write(done ? "Tailscale Serve is switched off again for this Hub.\n" : `Could not switch Tailscale Serve off again. Do it yourself: tailscale ${off.join(" ")}\n`);
}

/** Whether a Tailscale Serve proxy target ("http://127.0.0.1:7800", "localhost:7800", "7800") is this machine's `port`. */
function proxiesTo(target: string, port: string): boolean {
  if (/^\d+$/.test(target)) return target === port;
  let u: URL;
  try {
    u = new URL(/^[a-z+]+:\/\//i.test(target) ? target : `http://${target}`);
  } catch {
    return false;
  }
  const own = u.port || (u.protocol === "https:" ? "443" : "80");
  return ["127.0.0.1", "[::1]", "localhost"].includes(u.hostname) && own === port;
}

/** The one-line installer's record of the Hub it runs, when that is the Hub on `dataDir`. */
interface InstalledHub {
  stateDir: string;
  script: string;
  /** The release that runs (recorded at its start); empty when not recorded. */
  ref: string;
}

/**
 * For a Hub the one-line installer runs on this data directory: its checkout's installer and the release that runs.
 * Undefined for a Hub started otherwise, whose start command only its owner changes.
 */
function installedHub(dataDir: string): InstalledHub | undefined {
  const stateDir = path.join(process.env.XDG_STATE_HOME || path.join(homedir(), ".local", "state"), "agent-hub");
  const read = (file: string): string => {
    try {
      return readFileSync(path.join(stateDir, file), "utf8").trim();
    } catch {
      return "";
    }
  };
  const checkout = read("checkout");
  const saved = read("data-dir");
  if (!checkout || !saved || !existsSync(path.join(checkout, "install.sh"))) return undefined;
  const real = (p: string): string => {
    try {
      return realpathSync(p);
    } catch {
      return path.resolve(p);
    }
  };
  if (real(path.resolve(checkout, saved)) !== real(dataDir)) return undefined;
  return { stateDir, script: path.join(checkout, "install.sh"), ref: read("hub-commit") };
}

/**
 * The installer of the release that runs, again, with the address: it saves it, writes it into the Hub's service and
 * restarts the Hub (docs/remote.md). Pinned to that release, so it reconfigures it rather than moving to another, and
 * without its own sign-in link: the phone's is printed here (Codex #34654).
 */
function installerStep(installed: InstalledHub, human: string, address: string): Step {
  return {
    env: { AGENT_HUB_REF: installed.ref, AGENT_HUB_NO_SIGNIN_LINK: "1" },
    argv: ["sh", installed.script, "--name", human, "--tools", "none", "--public-url", address],
    why: "the installer saves that address, writes it into the Hub's service and restarts the Hub, which takes a few seconds",
  };
}

/** A word as a shell would read it, quoted where it needs to be. */
function shownWord(w: string): string {
  return /^[\w@%+=:,./-]+$/.test(w) ? w : `'${w.replace(/'/g, `'\\''`)}'`;
}

/** `step` as a shell would run it, each word (and variable value) quoted where it needs to be. */
function shown(step: Step): string {
  return [...Object.entries(step.env).map(([k, v]) => `${k}=${shownWord(v)}`), ...step.argv.map(shownWord)].join(" ");
}

/**
 * Says what will run and asks at a terminal; `--yes` skips the question. Without a terminal, prints the commands and
 * runs nothing (false).
 */
async function consent(steps: Step[], yes: boolean, byHand: string): Promise<boolean> {
  if (steps.length === 0) return true;
  const list = steps.map((s, i) => `  ${i + 1}. ${shown(s)}\n     (${s.why})`).join("\n");
  const terminal = process.stdin.isTTY === true && process.stdout.isTTY === true;
  if (!yes && !terminal) {
    console.log(`To give the phone an HTTPS address, run on this machine:\n${list}`);
    if (byHand) console.log(byHand);
    else console.log("Then run agent-hub phone again for the code. At a terminal it asks and runs them itself; --yes runs them without asking.");
    return false;
  }
  console.log(`To give the phone an HTTPS address, agent-hub phone runs:\n${list}`);
  if (yes) return true;
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await rl.question("Go ahead? [y/N] ");
    if (/^y(es)?$/i.test(answer.trim())) return true;
  } finally {
    rl.close();
  }
  console.log("Nothing was changed.");
  return false;
}

/**
 * A one-time setup link for `human` on `address` (as `agent-hub invite` makes: 10 minutes, once), checked against the
 * Hub on this machine (`local`, whose data and whose address `address` reaches were proven before): a phone that opens
 * it there must get a passkey for that host and that person.
 */
async function inviteLink(o: PhoneOptions, local: string, human: string, address: string): Promise<string> {
  const db = o.openDatabase();
  let token: string;
  try {
    token = createInvite(db, human);
  } finally {
    db.close();
  }
  const host = new URL(address).hostname;
  let reply: { error?: string; rp?: { id?: string }; user?: { name?: string } } = {};
  let status = 0;
  try {
    const res = await fetch(`${local}/api/auth/register/options`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: new URL(address).origin },
      body: JSON.stringify({ invite: token }),
      redirect: "manual",
      signal: AbortSignal.timeout(ANSWER_MS),
    });
    status = res.status;
    reply = (await res.json()) as typeof reply;
  } catch {
    // Said below.
  }
  if (status !== 200) {
    throw new Error(
      `the Hub at ${local} does not accept the link (HTTP ${status || "no answer"}${reply.error ? `: ${reply.error}` : ""}). ` +
        `Does it run on ${o.dataDir}? Give its data directory with --data-dir.`
    );
  }
  const rp = reply.rp?.id ?? "";
  if (!rp || (host !== rp && !host.endsWith(`.${rp}`))) {
    throw new Error(`the Hub would make the phone's passkey for ${rp || "no site"}, not for ${host}: upgrade it to a release with agent-hub phone, then run this again.`);
  }
  if (reply.user?.name !== human) throw new Error(`the Hub would make the passkey for ${reply.user?.name ?? "nobody"}, not for ${human}`);
  return `${address}/auth#invite=${token}`;
}

/**
 * `text` as a QR code in a terminal: two rows of modules per line, in half blocks. With `color`, black on white
 * whatever the terminal's colours (scanners need dark on light); without (not a terminal), the dark modules in ink.
 */
export function qrText(text: string, color: boolean): string {
  const qr = qrcodegen.QrCode.encodeText(text, qrcodegen.QrCode.Ecc.MEDIUM);
  // Light modules around the code that scanners need, as on the website (ui/qr.ts).
  const quiet = 4;
  const dark = (x: number, y: number): boolean => x >= 0 && y >= 0 && x < qr.size && y < qr.size && qr.getModule(x, y);
  const lines: string[] = [];
  for (let y = -quiet; y < qr.size + quiet; y += 2) {
    let line = "";
    for (let x = -quiet; x < qr.size + quiet; x++) {
      const top = dark(x, y);
      const bottom = dark(x, y + 1);
      line += color ? `\x1b[${top ? 30 : 97};${bottom ? 40 : 107}m▀` : top ? (bottom ? "█" : "▀") : bottom ? "▄" : " ";
    }
    lines.push(color ? `${line}\x1b[0m` : line);
  }
  return lines.join("\n");
}
