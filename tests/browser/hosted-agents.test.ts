// An agent that runs in Agent Hub itself, as its person sees it (packages/server/ui/hosted.ts; Can #50755): she allows
// the computer, sees in full what the tool asks and decides it on her phone, in the room and in the Inbox; the others
// read only that it waits for her.
import { Database } from "bun:sqlite";
import { afterAll, beforeAll, expect } from "bun:test";
import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import type { Page } from "playwright-core";
import { holderOf } from "../../packages/acp-host/src/holder";
import { ask } from "../../packages/acp-host/src/host";
import { setRole } from "../../packages/server/src/auth";
import { TestHost, until } from "../support/acp";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { post, startHub, type TestHub } from "../support/hub";

let hub: TestHub;
let host: TestHost;
let room: string;
const SHOTS = process.env.SHOTS;
const shot = async (page: Page, name: string): Promise<void> => void (SHOTS && (await page.screenshot({ path: path.join(SHOTS, `${name}.png`) })));

beforeAll(async () => {
  hub = startHub({ humans: ["umit", "can"] });
  host = new TestHost();
  hub.approveAgent(host.token);
  await host.start();
});

afterAll(async () => {
  await closeBrowser();
  await host.dispose();
  await hub.stop();
});

const write = async (text: string, human = "umit"): Promise<number> => (await post(hub, "/api/messages", human, { from: human, to: "#counter", text: `@shop\n${text}` })).message.seq;
const under = (page: Page, seq: number) => page.locator(`#message-list > .msg[data-seq="${seq}"] .hosted-box`);

browserTest("the address the command prints asks once, with the computer's name and code", async () => {
  const code = await host.code(hub);
  const { page, context, errors } = await openSite(hub, { human: "umit", hash: `#/host/${code}` });
  try {
    const asks = page.locator(".agent-request", { hasText: "Run agents on bariton for you, @umit?" });
    await asks.getByText(code).waitFor({ timeout: 10_000 });
    await shot(page, "pair");
    await asks.getByRole("button", { name: "Allow", exact: true }).click();
    await asks.waitFor({ state: "detached", timeout: 5000 });
    expect(await (await host.toHub(hub, "keys/state", { key: host.key })).json()).toEqual({ state: "approved", person: "umit" });
    // The same address again, or an old one.
    await page.evaluate((used) => void (location.hash = `#/host/${used}`), code);
    await page.getByText("This code is not valid any more").waitFor({ timeout: 5000 });
    await page.getByRole("button", { name: "Close", exact: true }).click();
    expect(errors.filter((e) => !e.includes("404"))).toEqual([]);
  } finally {
    await context.close();
  }
  await host.pair(hub, "umit", false);
  await host.agent("shop");
  room = (await post(hub, "/api/messages", "umit", { from: "umit", to: "#counter", text: "Here we are." })).message.conversationId;
  await post(hub, `/api/conversations/${room}/members`, "umit", { from: "umit", ids: ["shop", "can"] });
  await post(hub, "/api/messages", "can", { from: "can", to: "#counter", text: "Good morning, @umit." });
}, 60_000);

for (const phone of [false, true]) {
  browserTest(`what the tool asks is decided under the message or in the Inbox, by its person alone (${phone ? "phone" : "desktop"})`, async () => {
    const file = path.join(host.dir, `made-${phone}.txt`);
    // A long command, with a character that would turn the text round.
    const command = `touch ${file} && echo '${"a long way to go ".repeat(20)}' && echo "safe\u202e txt <b>bold</b>" | cat`;
    const umit = await openSite(hub, { human: "umit", phone, hash: `#/c/${room}` });
    const can = await openSite(hub, { human: "can", hash: `#/c/${room}` });
    try {
      const seq = await write(`do: run ${command}`, "can");
      const card = under(umit.page, seq).locator(".hosted-permission");
      await card.getByText("@shop asks for your yes").waitFor({ timeout: 10_000 });
      expect(await card.locator(".task-command").first().textContent()).toBe(command.replace("\u202e", "\\u{202e}"));
      expect(await card.getByText("Folder not given; the agent was started in").count()).toBe(1);
      expect(await card.getByRole("button").allTextContents()).toEqual(["Approve once", "Approve for this session", "Reject", "■ Stop its turn"]);
      // Nothing of it is cut or wider than the page.
      expect(await card.evaluate((el) => [...el.querySelectorAll("*")].some((c) => c.scrollWidth > c.clientWidth + 1 && getComputedStyle(c).display !== "inline"))).toBe(false);
      await card.scrollIntoViewIfNeeded();
      await shot(umit.page, `ask-${phone ? "phone" : "desktop"}`);
      await under(can.page, seq).getByText("@shop waits for @umit's yes").waitFor({ timeout: 5000 });
      expect(await can.page.locator(".hosted-card").count()).toBe(0);
      await shot(can.page, "ask-others");

      if (phone) await umit.page.locator("#back-btn").click();
      await umit.page.getByRole("button", { name: /^Your inbox/ }).locator("visible=true").first().click({ timeout: 5000 });
      const listed = umit.page.locator(".inbox .hosted-permission");
      await listed.waitFor({ timeout: 5000 });
      await listed.getByText(`#${seq}`).waitFor({ timeout: 5000 });
      await shot(umit.page, `inbox-${phone ? "phone" : "desktop"}`);
      await listed.getByRole("button", { name: "Approve once" }).click();
      await until("the file", () => existsSync(file));
      await listed.waitFor({ state: "detached", timeout: 5000 });
      // Its line goes for the others too, and it ends without a reply: said to all, its last words to nobody (it had none).
      await under(can.page, seq).getByText("@shop finished without a reply").waitFor({ timeout: 5000 });
      expect([umit.errors, can.errors]).toEqual([[], []]);
    } finally {
      await umit.context.close();
      await can.context.close();
    }
  }, 60_000);
}

browserTest("her agent's last words, a turn cut off, and Stop on its page", async () => {
  const { page, context, errors } = await openSite(hub, { human: "umit", hash: `#/c/${room}` });
  try {
    const left = await write("do: say The date is **wrong**.");
    const draft = under(page, left).locator(".hosted-finished");
    await draft.getByText("The date is **wrong**.").waitFor({ timeout: 10_000 });
    await shot(page, "finished");
    await draft.getByRole("button", { name: "Send as its reply" }).click();
    await page.locator("#message-list > .msg", { hasText: "The date is wrong." }).last().waitFor({ timeout: 5000 });
    await under(page, left).getByText("finished").waitFor({ state: "detached", timeout: 5000 });

    const cut = await write("do: run echo hello");
    await under(page, cut).getByRole("button", { name: "Approve for this session" }).click({ timeout: 10_000 });
    const crash = await write("do: crash");
    const card = under(page, crash).locator(".hosted-interrupted");
    await card.getByText("Some of it may already be done.").waitFor({ timeout: 10_000 });
    await shot(page, "interrupted");
    await card.getByRole("button", { name: "Skip" }).click();
    await card.waitFor({ state: "detached", timeout: 5000 });

    await write("do: hang");
    await host.phase("shop", "working");
    await page.evaluate(() => void (location.hash = "#/to/shop"));
    await page.getByText("Workspace").first().click({ timeout: 5000 });
    await page.getByText("Live", { exact: true }).last().click();
    await page.getByText("in Agent Hub, started by @umit with Kimi Code, level Default").waitFor({ timeout: 5000 });
    await shot(page, "live");
    await page.getByRole("button", { name: "■ Stop its turn" }).click({ timeout: 5000 });
    await host.phase("shop", "idle");
    // Its conversation opened in a terminal: her list and its page say that messages wait.
    const terminal = Bun.spawn(["sleep", "60"]);
    await ask(host.paths, { op: "open", name: "shop", holder: holderOf(terminal.pid) });
    const waits = page.getByText("open in a terminal; messages wait");
    await until("list and page", async () => (await waits.count()) === 2);
    await shot(page, "terminal");
    terminal.kill();
    await until("neither", async () => (await waits.count()) === 0);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

for (const phone of [false, true]) {
  browserTest(`+ Agent starts one where her computer allows it, at the level she chooses (${phone ? "phone" : "desktop"})`, async () => {
    const name = phone ? "night-owl" : "day-owl";
    const folder = path.join(host.dir, "orchard");
    mkdirSync(folder, { recursive: true });
    const db = new Database(path.join(hub.dataDir, "message-bus.sqlite"), { strict: true });
    db.exec("PRAGMA busy_timeout = 5000;");
    setRole(db, "umit", "admin", true);
    const { page, context, errors } = await openSite(hub, { human: "umit", phone, hash: "#/c/all" });
    try {
      if (phone) await page.locator("#back-btn").first().click({ timeout: 5000 });
      const button = page.getByRole("button", { name: "+ Agent" });
      // Nothing is allowed yet, so there is nothing to press.
      if (!phone) {
        await page.getByText("Agents", { exact: true }).first().waitFor({ timeout: 5000 });
        expect(await button.count()).toBe(0);
      }
      const levels = [{ id: "default", name: "Default", description: "Asks before it changes anything." }, { id: "plan", name: "Plan", description: "Reads and plans, changes nothing." }];
      await ask(host.paths, { op: "allow", offer: { person: "umit", tool: "kimi", command: host.command(name), folder, path: process.env.PATH!, levels } });
      await button.click({ timeout: 5000 });
      const dialog = page.getByRole("dialog", { name: "New agent" });
      expect(await dialog.getByLabel("Where").locator("option").allTextContents()).toEqual(["Kimi Code in orchard, on bariton"]);
      await dialog.getByText(folder).waitFor({ timeout: 2000 });
      await dialog.getByText("Asks before it changes anything.").waitFor({ timeout: 2000 });
      await dialog.getByLabel("What it may do without asking you").selectOption("Plan");
      await dialog.getByText("Reads and plans, changes nothing.").waitFor({ timeout: 2000 });
      await dialog.getByLabel("Name (optional)").fill(name);
      expect(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
      await shot(page, `new-agent-${phone ? "phone" : "desktop"}`);
      // Signed in long ago: it asks who is there, and starts nothing before that.
      db.query("UPDATE auth_sessions SET fresh_at = NULL").run();
      await dialog.getByRole("button", { name: "Start" }).click();
      const confirm = page.getByRole("dialog", { name: "Confirm that it is you" });
      await confirm.getByRole("button", { name: "Cancel" }).click({ timeout: 5000 });
      expect((await ask(host.paths, { op: "state" })).agents.some((agent) => agent.name === name)).toBe(false);
      db.query("UPDATE auth_sessions SET fresh_at = ?1").run(Date.now());
      await dialog.getByRole("button", { name: "Start" }).click();
      await dialog.waitFor({ state: "detached", timeout: 10_000 });
      expect(new URL(page.url()).hash).toBe(`#/to/${name}`);
      expect((await host.phase(name, "idle")).level).toBe("plan");
      await shot(page, `new-agent-there-${phone ? "phone" : "desktop"}`);
      await ask(host.paths, { op: "disallow", tool: "kimi", folder });
      if (!phone) await button.waitFor({ state: "hidden", timeout: 5000 });
      expect(errors).toEqual([]);
    } finally {
      db.close();
      await context.close();
    }
  }, 60_000);
}
