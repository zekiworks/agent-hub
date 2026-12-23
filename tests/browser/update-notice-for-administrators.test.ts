// A newer release on the website (Can #39267): the Hub looks once a day while that is on, an administrator sees one card
// per release with what is new and what to do, and Settings has the rest. Nobody else sees or changes any of it.
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { UpdatesResponse } from "@agent-bus/protocol";
import { setRole } from "../../packages/server/src/auth";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { startHub, type TestHub } from "../support/hub";
import { releaseServer } from "../support/release-server";

let dir = "";
let latest = "v1.4.0";
let asked = 0;
let site: ReturnType<typeof releaseServer>;
const hubs: TestHub[] = [];
const stateHome = process.env.XDG_STATE_HOME;

beforeAll(() => {
  dir = mkdtempSync(path.join(tmpdir(), "update-notice-"));
  process.env.XDG_STATE_HOME = path.join(dir, "state");
  for (const tag of ["v1.4.0", "v1.5.0"]) {
    mkdirSync(path.join(dir, tag));
    writeFileSync(path.join(dir, tag, "notes.md"), `## New\n\n- **Copy any file.** Every video too.\n- **News of ${tag}.** Yes.\n`);
  }
  site = releaseServer(dir, () => (asked++, latest));
});
afterEach(async () => {
  await Promise.all(hubs.splice(0).map((hub) => hub.stop()));
  rmSync(path.join(dir, "state"), { recursive: true, force: true });
  latest = "v1.4.0";
});
afterAll(async () => {
  await closeBrowser();
  await site.stop(true);
  rmSync(dir, { recursive: true, force: true });
  if (stateHome === undefined) delete process.env.XDG_STATE_HOME;
  else process.env.XDG_STATE_HOME = stateHome;
});

/** A Hub on 1.3.0 whose administrator is carol; `everyMs`: how often it sees whether a daily look is due. */
function hubWith(everyMs = 3_600_000, options: Record<string, unknown> = {}): TestHub {
  const source = { site: site.url.origin, raw: `${site.url.origin}/raw` };
  const hub = startHub({ humans: ["carol", "dave"], updates: { source, version: "1.3.0", everyMs }, ...options });
  hubs.push(hub);
  const db = new Database(path.join(hub.dataDir, "message-bus.sqlite"));
  setRole(db, "carol", "admin", true);
  db.close();
  return hub;
}
/** As the installer's record of the Hub it set up: this checkout. */
function installedHere(): void {
  mkdirSync(path.join(dir, "state/agent-hub"), { recursive: true });
  writeFileSync(path.join(dir, "state/agent-hub/checkout"), `${realpathSync(path.join(import.meta.dir, "../.."))}\n`);
}
const call = (hub: TestHub, who: string, body?: unknown): Promise<Response> =>
  fetch(`${hub.url}/api/updates`, { headers: { ...hub.as(who), "Content-Type": "application/json" }, ...(body ? { method: "POST", body: JSON.stringify(body) } : {}) });
const updates = async (hub: TestHub, body?: unknown): Promise<UpdatesResponse> => (await call(hub, "carol", body)).json() as Promise<UpdatesResponse>;

test("only an administrator reads or changes it", async () => {
  const hub = hubWith();
  expect((await call(hub, "dave")).status).toBe(403);
  expect((await call(hub, "dave", { daily: false })).status).toBe(403);
  expect((await fetch(`${hub.url}/api/updates`)).status).toBe(401);
  expect((await call(hub, "carol", { daily: "no" })).status).toBe(400);
  expect(await updates(hub)).toEqual({ version: "1.3.0", daily: true });
});

test("it looks once a day by itself, and not at all once that is off, also after a restart", async () => {
  asked = 0;
  const hub = hubWith(20);
  for (let i = 0; i < 100 && !(await updates(hub)).newer; i++) await Bun.sleep(20);
  await Bun.sleep(200);
  expect(asked).toBe(1);
  expect((await updates(hub)).newer).toEqual({
    version: "1.4.0",
    news: ["Copy any file", "News of v1.4.0"],
    page: "https://github.com/zekiworks/agent-hub/releases/tag/v1.4.0",
  });

  const off = hubWith(3_600_000);
  expect((await updates(off, { daily: false })).daily).toBe(false);
  asked = 0;
  const again = hubWith(20, { dataDir: off.dataDir });
  await Bun.sleep(300);
  expect(asked).toBe(0);
  expect((await updates(again)).daily).toBe(false);
  // Asked for, it looks all the same.
  expect((await updates(again, { look: true })).newer?.version).toBe("1.4.0");
});

test("a look that fails says why, keeps what was known, and waits a day too", async () => {
  const hub = hubWith(20);
  for (let i = 0; i < 100 && !(await updates(hub)).newer; i++) await Bun.sleep(20);
  latest = "nowhere";
  const failed = await updates(hub, { look: true });
  expect(failed.error).toContain("did not lead to a release");
  expect(failed.newer?.version).toBe("1.4.0");
  asked = 0;
  await Bun.sleep(200);
  expect(asked).toBe(0);
});

test("the command is given only for a Hub the installer set up here, and nothing when this is the newest", async () => {
  const hub = hubWith();
  expect((await updates(hub, { look: true })).newer?.command).toBeUndefined();
  installedHere();
  expect((await updates(hub)).newer?.command).toBe("agent-hub update");
  latest = "v1.3.0";
  expect((await updates(hub, { look: true })).newer).toBeUndefined();
});

for (const phone of [false, true]) {
  browserTest(`an administrator sees the card once per release, with the command to copy (${phone ? "phone" : "desktop"})`, async () => {
    installedHere();
    const hub = hubWith();
    await updates(hub, { look: true });
    const { page, context, errors } = await openSite(hub, { phone });
    try {
      await context.grantPermissions(["clipboard-read", "clipboard-write"]);
      const card = page.getByRole("dialog", { name: "Agent Hub 1.4.0 is out" });
      await card.waitFor({ timeout: 10_000 });
      expect(await card.getByRole("listitem").allTextContents()).toEqual(["Copy any file", "News of v1.4.0"]);
      if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/card-${phone ? "phone" : "desktop"}.png` });
      await card.getByRole("button", { name: "Copy command" }).click();
      await card.getByRole("button", { name: "Copied" }).waitFor();
      expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("agent-hub update");
      await card.getByRole("button", { name: "Close" }).click();
      expect(await card.count()).toBe(0);

      const answered = () => page.waitForResponse((r) => r.url().endsWith("/api/updates"));
      let known = answered();
      await page.reload();
      await known;
      await page.waitForTimeout(300);
      expect(await page.locator(".push-offer").count()).toBe(0);
      latest = "v1.5.0";
      await updates(hub, { look: true });
      known = answered();
      await page.reload();
      await known;
      await page.getByRole("dialog", { name: "Agent Hub 1.5.0 is out" }).waitFor({ timeout: 10_000 });
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  }, 60_000);
}

browserTest("Settings: administrators look now and turn the daily look off; others have no Updates there", async () => {
  const hub = hubWith();
  const { page, context, errors } = await openSite(hub, {});
  try {
    await page.locator("#settings-btn").click();
    const part = page.locator(".updates-setting");
    await part.getByText("Not looked yet.").waitFor({ timeout: 10_000 });
    await part.getByRole("button", { name: "Look now" }).click();
    await part.getByText("Agent Hub 1.4.0 is out.").waitFor({ timeout: 10_000 });
    // Not the installer's Hub: no command that would refuse.
    expect(await part.getByRole("link", { name: "how to update it by hand" }).count()).toBe(1);
    expect(await part.getByRole("button", { name: "Copy command" }).count()).toBe(0);
    if (process.env.SHOTS) await part.screenshot({ path: `${process.env.SHOTS}/settings.png` });
    const saved = page.waitForResponse((r) => r.url().endsWith("/api/updates") && r.request().method() === "POST");
    await part.getByRole("checkbox").uncheck();
    await saved;
    expect((await updates(hub)).daily).toBe(false);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
  const other = await openSite(hub, { human: "dave" });
  try {
    await other.page.locator("#settings-btn").click();
    await other.page.getByRole("heading", { name: "Signing in" }).waitFor({ timeout: 10_000 });
    expect(await other.page.locator(".updates-setting").count()).toBe(0);
  } finally {
    await other.context.close();
  }
}, 60_000);
