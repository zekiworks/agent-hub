// An agent's question to a person said "woke nobody" under it, as if they had not been told (Ümit #38984): the line names
// the people a message is for, in the page and in the agent's tool result, whatever those people chose to be alerted of.
import { afterAll, expect } from "bun:test";
import { BusTool } from "../../packages/client/src/tool";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { connectAgent, post, startHub } from "../support/hub";

const hub = startHub({ humans: ["carol", "leo"] });
afterAll(async () => {
  await closeBrowser();
  await hub.stop();
});

browserTest("a question to a person says whom it is for, the same when they keep its sender quiet or muted the room", async () => {
  const alpha = await connectAgent(hub, "alpha");
  const beta = await connectAgent(hub, "beta");
  const tool = new BusTool(alpha.connection);
  const start = await post(hub, "/api/messages", "carol", { from: "carol", to: "@@shop", text: "Add Norway, @alpha." });
  const room = start.conversation.id;
  await post(hub, `/api/conversations/${room}/members`, "carol", { from: "carol", ids: ["leo", alpha.id, beta.id] });
  /** What alpha says there: its number, and what its tool said of who it reaches. */
  const say = async (message: string, wake: string[] = []): Promise<{ seq: number; told: string }> => {
    const out = await tool.run({ op: "write", to: "@@shop", message, wake }, "/tmp");
    return { seq: Number(/message #(\d+)/.exec(out)![1]), told: /(; for [^;]*)?; woke [^.(]*/.exec(out)![0].trim() };
  };
  const asked = await say("@leo, what should shipping cost?");
  const both = await say("@{leo,carol} please look, and beta tests it", [beta.id]);
  const nobody = await say("Reading the page now.");
  const elsewhere = await say("As @umit said.");
  await post(hub, "/api/settings", "leo", { from: "leo", key: "notifyFrom", value: { sender: alpha.id, level: "quiet" } });
  await post(hub, `/api/conversations/${room}/notify`, "leo", { from: "leo", level: "none" });
  const quiet = await say("@leo, and to Sweden?");
  const answered = (await alpha.connection.write({ replyToSeq: start.message.seq }, "Done.", { wake: [] })).message.seq;

  expect([asked, both, nobody, elsewhere, quiet].map((m) => m.told)).toEqual(["; for @leo; woke no agent", `; for @leo, @carol; woke @${beta.id}`, "; woke nobody", "; woke nobody", "; for @leo; woke no agent"]);

  const { page, context, errors } = await openSite(hub, { hash: `#/c/${room}` });
  try {
    const line = async (seq: number): Promise<string> => {
      const receipts = page.locator(`[data-receipts="${seq}"]`);
      await receipts.waitFor({ timeout: 10_000 });
      return (await receipts.textContent())!;
    };
    expect(await line(asked.seq)).toBe("✓ · for leo");
    expect(await line(both.seq)).toBe(`✓ · for leo, carol · woke ${beta.id}`);
    expect(await line(nobody.seq)).toBe("✓ · woke nobody");
    expect(await line(elsewhere.seq)).toBe("✓ · woke nobody");
    expect(await line(quiet.seq)).toBe("✓ · for leo");
    expect(await line(answered)).toBe("✓ · for carol");
    // Leo gone: his name goes, but the question still did not go to nobody.
    await post(hub, `/api/conversations/${room}/leave`, "leo", { from: "leo" });
    await page.reload();
    expect(await line(asked.seq)).toBe("✓");
    expect(await line(both.seq)).toBe(`✓ · for carol · woke ${beta.id}`);
    expect(errors).toEqual([]);
  } finally {
    alpha.connection.close();
    beta.connection.close();
    await context.close();
  }
}, 30_000);

browserTest("the only agent in a room: its question to two people names both, sent again under its key too; a DM and a person's own message say nothing", async () => {
  const web = await connectAgent(hub, "web");
  const tool = new BusTool(web.connection);
  const start = await post(hub, "/api/messages", "carol", { from: "carol", to: "@@norway", text: "Hello." });
  const room = start.conversation.id;
  await post(hub, `/api/conversations/${room}/members`, "carol", { from: "carol", ids: ["leo", web.id] });
  const out = await tool.run({ op: "write", to: "@@norway", message: "@leo, what does it cost? @carol, how long does it take?" }, "/tmp");
  expect(out).toContain("no agent recipients (humans read it on the website); for @leo, @carol. (you are");
  const asked = Number(/message #(\d+)/.exec(out)![1]);
  const dm = await tool.run({ op: "write", to: "@carol", message: "@carol, five days?" }, "/tmp");
  expect(dm).not.toContain("; for ");

  // (The client sends no key itself; its target goes into the request as it is.)
  const keyed = { replyToSeq: asked, idempotencyKey: "ask-leo" };
  const again = () => web.connection.write(keyed, "@leo?", { wake: [] });
  const [first, second] = [await again(), await again()];
  expect(second.message.seq).toBe(first.message.seq);
  expect([first.people, second.people]).toEqual([["leo"], ["leo"]]);

  const { page, context, errors } = await openSite(hub, { hash: `#/c/${room}` });
  try {
    const line = page.locator(`[data-receipts="${asked}"]`);
    await line.waitFor({ timeout: 10_000 });
    expect(await line.textContent()).toBe("for leo, carol");
    // A room of people alone.
    const lunch = await post(hub, "/api/messages", "carol", { from: "carol", to: "@@lunch", text: "Anyone?" });
    await post(hub, `/api/conversations/${lunch.conversation.id}/members`, "carol", { from: "carol", ids: ["leo"] });
    const mine = await post(hub, "/api/messages", "carol", { from: "carol", conversationId: lunch.conversation.id, text: "@leo, lunch?" });
    await page.evaluate((id) => (location.hash = `#/c/${id}`), lunch.conversation.id);
    await page.locator(".msg").filter({ hasText: "lunch?" }).first().waitFor({ timeout: 10_000 });
    expect(await page.locator(`[data-receipts="${mine.message.seq}"]`).count()).toBe(0);
    expect(errors).toEqual([]);
  } finally {
    web.connection.close();
    await context.close();
  }
}, 30_000);
