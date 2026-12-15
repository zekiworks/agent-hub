// A table in a message, copied with the website's Copy, reaches the clipboard as a real table (rich text with its header
// and rows), so it keeps its structure when pasted into a document, a mail or a spreadsheet.
import { afterAll, beforeAll, expect } from "bun:test";
import type { Locator, Page } from "playwright-core";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { connectAgent, post, startHub, type TestHub } from "../support/hub";

let hub: TestHub;
let agent: { id: string; connection: { close(): void } };
let conversation: string;

const BEFORE = "Results so far:";
const MESSAGE = `${BEFORE}\n\n| Name | Age |\n|------|-----|\n| Alice | 30 |\n| Bob | 25 |\n\nMore soon.`;
const ROWS = [["Name", "Age"], ["Alice", "30"], ["Bob", "25"]];
const NOTHING = "(nothing copied)";

beforeAll(async () => {
  hub = startHub({ humans: ["carol"] });
  agent = await connectAgent(hub, "alpha");
  const sent = await post<{ conversation: { id: string } }>(hub, "/api/messages", "carol", { from: "carol", to: `@${agent.id}`, text: MESSAGE });
  conversation = sent.conversation.id;
});
afterAll(async () => {
  agent?.connection.close();
  await closeBrowser();
  await hub.stop();
});

/** Centres of the copy controls a person can reach on `message` (hovered, and its table hovered), in page order. */
async function copyControls(page: Page, message: Locator): Promise<{ x: number; y: number }[]> {
  await message.hover();
  await message.getByRole("table").hover();
  return message.getByRole("button").evaluateAll((buttons) =>
    buttons
      .filter((b) => {
        const name = `${b.getAttribute("title") ?? ""} ${b.getAttribute("aria-label") ?? ""} ${b.textContent ?? ""}`;
        const r = b.getBoundingClientRect();
        // Copy controls, not the ones copying the message's number or a link to it.
        return /cop(y|ied)/i.test(name) && !/number|link|#\d/i.test(name) && r.width > 0 && r.height > 0;
      })
      .map((b) => {
        const r = b.getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
      }),
  );
}

browserTest("a copied message table pastes elsewhere as the same table_case248", async () => {
  const { page, context } = await openSite(hub, { hash: `#/c/${encodeURIComponent(conversation)}`, width: 1200, height: 800 });
  try {
    await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: hub.url });
    const message = page.getByRole("listitem").filter({ has: page.getByText(BEFORE, { exact: true }) }).last();
    await message.getByRole("table").waitFor({ timeout: 10_000 });

    const count = (await copyControls(page, message)).length;
    expect(count).toBeGreaterThan(0);
    // Every copy control on the message, as a person would try them; one of them must carry the table.
    const copied: (string[][] | null)[] = [];
    for (let i = 0; i < count; i++) {
      await page.evaluate((nothing) => navigator.clipboard.writeText(nothing), NOTHING);
      const point = (await copyControls(page, message))[i];
      expect(point).toBeDefined();
      await page.mouse.click(point!.x, point!.y);
      // Once the click's copy has landed on the real clipboard, the table in its rich text, read the way a document or
      // mail app reads a pasted table. (A page gets no event when the clipboard changes, so it is polled.)
      const rows = await page.evaluate(async (nothing) => {
        const deadline = Date.now() + 5000;
        while ((await navigator.clipboard.readText()) === nothing) {
          if (Date.now() > deadline) throw new Error("the click copied nothing");
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        const html = (await navigator.clipboard.read()).find((item) => item.types.includes("text/html"));
        if (!html) return null;
        const doc = new DOMParser().parseFromString(await (await html.getType("text/html")).text(), "text/html");
        const table = doc.querySelector("table");
        return table && [...table.rows].map((row) => [...row.cells].map((cell) => cell.textContent!.trim()));
      }, NOTHING);
      copied.push(rows);
    }
    expect(copied).toContainEqual(ROWS);
  } finally {
    await context.close();
  }
}, 30_000);
