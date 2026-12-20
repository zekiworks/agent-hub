// A message whose wakes the wake budget held says whom it would have woken under it (Can #36508): they get a delayed
// turn instead (Can #36486), and the page shows why nobody started a turn for it.
import { afterAll, expect } from "bun:test";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { connectAgent, post, startHub } from "../support/hub";

const hub = startHub({ humans: ["carol"], wakeBudget: 1 });
afterAll(async () => {
  await closeBrowser();
  await hub.stop();
});

browserTest("a message the wake budget held shows 'would wake' with the agents it would have woken", async () => {
  const alpha = await connectAgent(hub, "alpha");
  const beta = await connectAgent(hub, "beta");
  const start = await post(hub, "/api/messages", "carol", { from: "carol", to: `@{${alpha.id},${beta.id}}`, text: "Sort it out between you." });
  const granted = await alpha.connection.write({ replyToSeq: start.message.seq }, "Beta, yours first.", { wake: [beta.id] });
  expect(granted.message.wake).toEqual([beta.id]);
  const held = await alpha.connection.write({ replyToSeq: start.message.seq }, "Beta, and this one.", { wake: [beta.id] });
  expect(held.message.wouldWake).toEqual([beta.id]);

  const { page, context, errors } = await openSite(hub, { hash: `#/c/${start.conversation.id}` });
  const receipts = page.locator(`[data-receipts="${held.message.seq}"]`);
  await receipts.waitFor({ timeout: 10_000 });
  await expect(receipts.textContent()).resolves.toContain(`would wake: @${beta.id} (held by the wake budget)`);
  // The one that woke beta says so as before.
  await expect(page.locator(`[data-receipts="${granted.message.seq}"]`).textContent()).resolves.toContain(`woke ${beta.id}`);
  expect(errors).toEqual([]);
  alpha.connection.close();
  beta.connection.close();
  await context.close();
}, 30_000);
