// A page left open (a Home Screen app) moves to the new website, or offers to reload, once the Hub was upgraded to a
// new website and restarted and the page comes back in front.
import { afterAll, expect } from "bun:test";
import { appendFileSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Subprocess } from "bun";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import type { TestHub } from "../support/hub";

// The Hub runs from a copy of this checkout, so its website can be upgraded without touching the checkout itself.
const checkout = path.resolve(import.meta.dir, "../..");
const scratch = mkdtempSync(path.join(tmpdir(), "stale-website-"));
const install = path.join(scratch, "hub");
const dataDir = path.join(scratch, "data");

/**
 * Copies what the Hub's server and website run from (the server package and the protocol it imports, without installed
 * or generated folders; the checkout's installed modules, its own and each package's, are linked) into `install`.
 */
function installHub(): void {
  for (const pkg of ["server", "protocol"]) {
    const from = path.join(checkout, "packages", pkg);
    const to = path.join(install, "packages", pkg);
    cpSync(from, to, {
      recursive: true,
      filter: (src) => !["node_modules", ".venv", "__pycache__"].includes(path.basename(src)),
    });
    if (existsSync(path.join(from, "node_modules"))) symlinkSync(path.join(from, "node_modules"), path.join(to, "node_modules"));
  }
  for (const file of ["package.json", "tsconfig.json", "tsconfig.base.json"]) {
    if (existsSync(path.join(checkout, file))) copyFileSync(path.join(checkout, file), path.join(install, file));
  }
  symlinkSync(path.join(checkout, "node_modules"), path.join(install, "node_modules"));
  mkdirSync(dataDir);
}

let hubProcess: Subprocess<"pipe", "pipe", "inherit"> | undefined;

/** Starts the installed Hub on `port` (0: any free one) with carol as its person; resolves with its address. */
async function startHubProcess(port: number): Promise<{ url: string; session: string | null }> {
  const server = path.join(install, "packages/server/src/server.ts");
  const code = `
    const { createBusServer } = await import(${JSON.stringify(server)});
    const base = { host: "127.0.0.1", port: ${port}, dataDir: ${JSON.stringify(dataDir)}, humans: ["carol"] };
    let hub;
    try {
      hub = createBusServer(base);
    } catch {
      hub = createBusServer({ ...base, auth: { mode: "off" } });
    }
    const session = typeof hub.signIn === "function" ? hub.signIn("carol") : null;
    console.log(JSON.stringify({ url: hub.url, session }));
    for await (const _ of Bun.stdin.stream()) {}
    await hub.stop();
    process.exit(0);
  `;
  const child = Bun.spawn(["bun", "-e", code], { cwd: install, stdin: "pipe", stdout: "pipe", stderr: "inherit" });
  hubProcess = child;
  const reader = child.stdout.getReader();
  let out = "";
  while (!out.includes("\n")) {
    const { value, done } = await reader.read();
    if (done) throw new Error(`the Hub process ended before it started: ${out}`);
    out += new TextDecoder().decode(value);
  }
  // Whatever it prints later is read and dropped, so a full pipe never stops it.
  void (async () => {
    while (!(await reader.read()).done);
  })();
  return JSON.parse(out.slice(0, out.indexOf("\n")));
}

/** Stops the running Hub process and waits until it has let go of its port and data. */
async function stopHubProcess(): Promise<void> {
  const child = hubProcess;
  hubProcess = undefined;
  if (!child) return;
  child.stdin.end();
  await child.exited;
}

afterAll(async () => {
  await closeBrowser();
  await stopHubProcess();
  rmSync(scratch, { recursive: true, force: true });
});

browserTest("an open page leaves the old website after an upgrade and restart_case273", async () => {
  installHub();
  const started = await startHubProcess(0);
  const hub: TestHub = {
    url: started.url,
    dataDir,
    session: () => started.session ?? undefined,
    as: (): Record<string, string> => (started.session ? { Authorization: `Bearer ${started.session}` } : {}),
    approveAgent() {},
    stop: stopHubProcess,
  };
  const port = Number(new URL(hub.url).port);
  const { page, context } = await openSite(hub, { phone: true, hash: "#/c/all" });
  try {
    // Count page loads in this tab, as a person would notice the app starting again.
    await context.addInitScript(() => {
      sessionStorage.setItem("loads", String(Number(sessionStorage.getItem("loads") ?? "0") + 1));
    });
    await page.reload();
    await page.getByRole("textbox").first().waitFor({ timeout: 10_000 });
    // The page has fetched everything it starts with (its state among it) before the upgrade.
    await page.waitForLoadState("networkidle", { timeout: 10_000 });
    const loads = () => page.evaluate(() => Number(sessionStorage.getItem("loads"))).catch(() => 0);
    expect(await loads()).toBe(1);

    // The Hub stops, its website changes and it starts again on the same address and data, as an upgrade does.
    await hub.stop();
    appendFileSync(path.join(install, "packages/server/ui/styles.css"), `\n/* upgraded ${Date.now()} */\n`);
    await startHubProcess(port);

    // The app goes to the background and comes back in front (headless Chrome keeps tabs visible, so the
    // document's visibility is set as the browser would).
    const backAndFront = async () => {
      for (const state of ["hidden", "visible"]) {
        await page
          .evaluate((s) => {
            Object.defineProperty(document, "visibilityState", { get: () => s, configurable: true });
            Object.defineProperty(document, "hidden", { get: () => s === "hidden", configurable: true });
            document.dispatchEvent(new Event("visibilitychange"));
          }, state)
          .catch(() => undefined);
      }
    };
    const reloadOffered = page
      .getByRole("button", { name: /reload/i })
      .or(page.getByRole("link", { name: /reload/i }))
      .first();

    let moved = false;
    const deadline = Date.now() + 20_000;
    while (!moved && Date.now() < deadline) {
      await page.waitForTimeout(1_000);
      await backAndFront();
      await page.waitForTimeout(500);
      moved = (await loads()) > 1 || (await reloadOffered.isVisible().catch(() => false));
    }
    expect(moved).toBe(true);
  } finally {
    await context.close();
    await stopHubProcess();
  }
}, 30_000);
