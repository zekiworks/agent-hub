// The passkey mark beside a signed-in person's name does not show a tick, so it cannot be read as the delivered tick
// of the receipt line under the same message.
import { afterAll, beforeAll, expect } from "bun:test";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { connectAgent, post, startHub, type TestHub } from "../support/hub";

const TEXT = "The release notes are ready for review.";
/** Characters that read as a tick or check mark. */
const TICKS = /[✓✔☑✅√]/u;

let hub: TestHub;
const agents: { connection: { close(): void } }[] = [];
let conversation: string;

beforeAll(async () => {
  hub = startHub({ humans: ["carol"] });
  // An online agent takes the message in at once, so the receipt line shows its delivered tick.
  agents.push(await connectAgent(hub, "alpha"));
  // Written by carol signed in with her passkey, the way every message from the website is.
  const r = await post(hub, "/api/messages", "carol", { from: "carol", to: "@alpha", text: TEXT });
  conversation = (r.conversation?.id ?? r.message?.conversationId ?? r.conversationId) as string;
});
afterAll(async () => {
  for (const a of agents) a.connection.close();
  await closeBrowser();
  await hub.stop();
});

browserTest("passkey mark beside the name shows no tick next to the delivered receipt tick_case243", async () => {
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${conversation}` });
  try {
    const item = page.getByRole("listitem").filter({ hasText: TEXT }).first();
    await item.waitFor({ timeout: 10_000 });
    // The passkey mark, found by its tooltip or spoken label.
    const mark = item.getByTitle(/passkey/i).or(item.getByLabel(/passkey/i)).first();
    await mark.waitFor({ timeout: 5_000 });

    // What the message shows, line by line: the line the passkey mark sits on (the sender's line), and the lines
    // below it (the receipt line). Waits until the agent's delivered tick shows below.
    const handle = await item.elementHandle();
    const markHandle = await mark.elementHandle();
    if (!handle || !markHandle) throw new Error("message or passkey mark gone");
    const seen = await page.waitForFunction(
      ([li, badge]) => {
        const b = badge.getBoundingClientRect();
        let markLine = "";
        let below = "";
        const walker = document.createTreeWalker(li, NodeFilter.SHOW_TEXT);
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          const text = node.textContent ?? "";
          if (!text.trim()) continue;
          const range = document.createRange();
          range.selectNodeContents(node);
          const rects = [...range.getClientRects()].filter((r) => r.width > 0 && r.height > 0);
          if (rects.some((r) => r.bottom > b.top + 1 && r.top < b.bottom - 1)) markLine += text;
          else if (rects.some((r) => r.top >= b.bottom - 1)) below += text;
        }
        // A tick drawn by the mark's style, not its text.
        const drawn = [badge, ...badge.querySelectorAll("*")]
          .flatMap((el) => ["::before", "::after"].map((p) => getComputedStyle(el, p).content))
          .filter((c) => c && c !== "none" && c !== "normal")
          .join("");
        if (!/✓/.test(below)) return null;
        return { markLine, drawn, below, width: b.width, height: b.height, visible: badge.checkVisibility() };
      },
      [handle, markHandle] as const,
      { timeout: 10_000 },
    );
    const line = (await seen.jsonValue())!;

    // The mark is there to see beside the name…
    expect(line.visible).toBe(true);
    expect(line.width).toBeGreaterThan(0);
    expect(line.height).toBeGreaterThan(0);
    expect(line.markLine).toContain("carol");
    // …and neither it nor anything else on the sender's line looks like a tick…
    expect(line.markLine).not.toMatch(TICKS);
    expect(line.drawn).not.toMatch(TICKS);
    // …while the receipt line still shows the delivered tick.
    expect(line.below).toContain("✓");
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 30_000);
