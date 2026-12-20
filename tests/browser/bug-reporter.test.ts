// A bug's Reporter on its page (Can #35929): who filed it, in a box after Verifier and ETA that lists the room's
// members, has no "nobody" and saves only a member, its bottom on one line with the boxes beside it (Can #35720); and a
// person reporter is told of the assignee's comments as of a mention: the banner and the red dots.
import { afterAll, beforeAll, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { BugsResponse, Message, PostMessageResponse } from "@agent-bus/protocol";
import type { Page } from "playwright-core";
import type { BusConnection } from "../../packages/client/src/connection";
import { startTaskExtension, type TaskExtension } from "../helpers";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { connectAgent, post, startHub, type TestHub } from "../support/hub";

let dataDir: string;
let taskExt: TaskExtension;
let hub: TestHub;
let shop: string;
let lobby: string;
let alpha: { id: string; connection: BusConnection };
let beta: { id: string; connection: BusConnection };

const bugs = async (query: string): Promise<Message[]> =>
  ((await (await fetch(`${hub.url}/api/bugs?${query}`, { headers: hub.as("carol") })).json()) as BugsResponse).messages;

beforeAll(async () => {
  dataDir = mkdtempSync(path.join(tmpdir(), "bug-reporter-ui-"));
  taskExt = await startTaskExtension(dataDir);
  hub = startHub({ humans: ["carol", "uma"], dataDir, taskExtension: taskExt.url });
  alpha = await connectAgent(hub, "alpha");
  beta = await connectAgent(hub, "beta");
  shop = (await post<PostMessageResponse>(hub, "/api/messages", "carol", { from: "carol", to: "@@shop", text: "the shop" })).conversation.id;
  await post(hub, `/api/conversations/${shop}/members`, "carol", { from: "carol", ids: ["uma", alpha.id, beta.id] });
  lobby = (await post<PostMessageResponse>(hub, "/api/messages", "carol", { from: "carol", to: "@@lobby", text: "the lobby" })).conversation.id;
});

afterAll(async () => {
  alpha?.connection.close();
  beta?.connection.close();
  await closeBrowser();
  await hub?.stop();
  await taskExt?.stop();
  rmSync(dataDir, { recursive: true, force: true });
});

/** Bug `title`, filed by carol for alpha, on its page. */
async function bugPage(page: Page, title: string): Promise<number> {
  const seq = (await post<PostMessageResponse>(hub, "/api/messages", "carol", { from: "carol", conversationId: shop, text: title, task: { type: "bug", title, assignees: [alpha.id], verifier: "uma" } })).message.seq;
  await page.getByRole("button", { name: "Bugs", exact: true }).locator("visible=true").first().click({ timeout: 10_000 });
  await page.locator(".bug-title", { hasText: title }).click({ timeout: 10_000 });
  await page.getByRole("heading", { name: title }).waitFor({ timeout: 10_000 });
  return seq;
}

/** The boxes, choices and buttons of a bug's fields, line by line (those that overlap from top to bottom). */
async function lines(page: Page): Promise<Array<Array<{ name: string; bottom: number; height: number }>>> {
  return page.evaluate(() => {
    const boxes = [...document.querySelectorAll(".bug-controls")].flatMap((row) => [...row.querySelectorAll("input, select, button")])
      .filter((box) => box.getClientRects().length > 0)
      .map((box) => ({ name: box.getAttribute("aria-label") || box.textContent!.trim(), ...box.getBoundingClientRect().toJSON() }) as { name: string; top: number; bottom: number; height: number })
      .sort((a, b) => a.top - b.top);
    const groups: Array<typeof boxes> = [];
    for (const box of boxes) {
      const line = groups.find((group) => box.top < group[0]!.bottom && box.bottom > group[0]!.top);
      if (line) line.push(box);
      else groups.push([box]);
    }
    return groups.map((group) => group.map(({ name, bottom, height }) => ({ name, bottom, height })));
  });
}

for (const phone of [false, true]) {
  browserTest(`on a ${phone ? "phone" : "computer"}, Reporter shows who filed the bug after Verifier, lists only members, never nobody, and saves a member picked; its box lines up with those beside it`, async () => {
    const { page, context, errors } = await openSite(hub, phone ? { phone: true } : { hash: `#/c/${shop}`, width: 1280 });
    try {
      const title = `Receipt prints twice ${phone ? "phone" : "computer"}`;
      await bugPage(page, title);
      const reporter = page.getByLabel("Reporter", { exact: true });
      const verifier = page.getByLabel("Verifier", { exact: true });
      expect(await reporter.inputValue()).toBe("carol");
      const [v, r] = [(await verifier.boundingBox())!, (await reporter.boundingBox())!];
      expect(r.y > v.y || (r.y === v.y && r.x > v.x)).toBe(true);
      // One height with the boxes beside it, its bottom on their line (Can #35720).
      const line = (await lines(page)).find((boxes) => boxes.some((box) => box.name === "Reporter"))!;
      expect(Math.max(...line.map((box) => box.height)) - Math.min(...line.map((box) => box.height))).toBeLessThanOrEqual(1);
      expect(Math.max(...line.map((box) => box.bottom)) - Math.min(...line.map((box) => box.bottom))).toBeLessThanOrEqual(1);

      // The room's members, A–Z, and no "nobody": a bug's comments are always for someone.
      await (phone ? reporter.tap() : reporter.click());
      expect(await page.locator("[role=listbox]:visible [role=option]").allTextContents()).toEqual([alpha.id, beta.id, "carol", "uma"]);
      // Emptied, or given someone not in the room: it keeps its reporter.
      await reporter.fill("");
      await reporter.press("Tab");
      expect(await reporter.inputValue()).toBe("carol");
      await reporter.fill("zed");
      await reporter.press("Tab");
      await page.getByText("@zed is not a member here: pick one from the list.").waitFor();
      expect(await reporter.inputValue()).toBe("carol");
      expect((await bugs(`conversation=${shop}&q=${encodeURIComponent(title)}`))[0]?.task?.bug?.reporter).toBe("carol");

      await (phone ? reporter.tap() : reporter.click());
      const uma = page.getByRole("option", { name: "uma", exact: true });
      await (phone ? uma.tap() : uma.click());
      await page.getByText("✓ Saved: @uma reports it").waitFor({ timeout: 10_000 });
      expect((await bugs(`conversation=${shop}&q=${encodeURIComponent(title)}`))[0]?.task?.bug?.reporter).toBe("uma");
      await page.getByText("Reporter: @uma (was @carol), by @carol.").first().waitFor({ timeout: 10_000 });
      expect(await reporter.inputValue()).toBe("uma");
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  }, 60_000);
}

browserTest("a person reporter elsewhere gets a banner and the red dots when the bug's assignee comments, also on another's comment", async () => {
  const title = "Totals lag behind the cart";
  const seq = (await post<PostMessageResponse>(hub, "/api/messages", "carol", { from: "carol", conversationId: shop, text: title, task: { type: "bug", title, assignees: [alpha.id] } })).message.seq;
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${lobby}`, width: 1280 });
  try {
    await page.locator(".msg", { hasText: "the lobby" }).first().waitFor({ timeout: 10_000 });
    const aside = await beta.connection.write({ replyToSeq: seq }, "Seen on mobile too.", { wake: [] });
    await alpha.connection.write({ replyToSeq: aside.message.seq }, "Found the cause: a stale cache.", { wake: [] });
    await page.locator(".answer-toast", { hasText: "Found the cause: a stale cache." }).first().waitFor({ timeout: 10_000 });
    await page.locator(".attention-dots").first().waitFor({ timeout: 10_000 });
    // The other agent's comment is not for her.
    expect(await page.locator(".answer-toast", { hasText: "Seen on mobile too." }).count()).toBe(0);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);
