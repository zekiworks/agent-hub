// An agent whose connection keeps dropping gets a lasting error state in the website's agent list, instead of its row
// blinking between online and offline with every drop.
import { afterAll, beforeAll, expect } from "bun:test";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { connectAgent, post, startHub, type TestHub } from "../support/hub";

interface Agent {
  id: string;
  connection: { close(): void };
}

let hub: TestHub;
const agents: Agent[] = [];
beforeAll(() => {
  hub = startHub({ humans: ["carol"] });
});
afterAll(async () => {
  for (const a of agents) a.connection.close();
  await closeBrowser();
  await hub.stop();
});

async function connect(name: string): Promise<Agent> {
  const agent = await connectAgent(hub, name);
  agents.push(agent);
  return agent;
}

/** How many connections the Hub counts for `id` right now. */
async function connections(id: string): Promise<number> {
  const res = await fetch(`${hub.url}/api/state`, { headers: hub.as("carol") });
  const state = (await res.json()) as { participants: { id: string; connections?: number }[] };
  return state.participants.find((p) => p.id === id)?.connections ?? 0;
}

browserTest("an agent whose connection keeps dropping shows a lasting error instead of blinking_case011", async () => {
  // bravo takes part in a conversation, so the Hub keeps it listed while it is disconnected.
  let bravo = await connect("bravo");
  await post(hub, "/api/messages", "carol", { from: "carol", to: "@bravo", text: "hello" });
  const { page, context, errors } = await openSite(hub);
  await page.getByRole("button", { name: /^bravo\b.*test-host/ }).first().waitFor();

  // Records each distinct look of bravo's row in the agent list: whether it shows an error (in its text or tooltip),
  // and its colours and opacity (dimmed or bright, dot colour). Text that only says when it was last seen is ignored.
  await page.evaluate(() => {
    const w = window as unknown as { looks: string[] };
    w.looks = [];
    const look = (): string => {
      // Its row: a button that names it and says where it runs (connectAgent's default host).
      const row = [...document.querySelectorAll("button")].find((b) => {
        const texts = document.createTreeWalker(b, NodeFilter.SHOW_TEXT);
        let named = false;
        while (texts.nextNode()) if (texts.currentNode.textContent?.trim() === "bravo") named = true;
        return named && (b.textContent ?? "").includes("test-host");
      });
      if (!row) return JSON.stringify({ error: false, listed: false });
      const words = [row, ...row.querySelectorAll("*")].map((el) => `${el.textContent} ${el.getAttribute("title") ?? ""}`).join(" ");
      const error = /\berr|unstable|flap|reconnect|dropp/i.test(words);
      const colours = [row, ...row.querySelectorAll("*")].map((el) => {
        const s = getComputedStyle(el);
        return [s.color, s.backgroundColor, s.borderColor, s.opacity, s.visibility].join(",");
      });
      return JSON.stringify({ error, colours });
    };
    const note = () => {
      const l = look();
      if (l !== w.looks.at(-1)) w.looks.push(l);
    };
    note();
    new MutationObserver(note).observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true });
  });
  const looks = () =>
    page.evaluate(() => {
      const w = window as unknown as { looks: string[] };
      return w.looks.map((l) => JSON.parse(l) as { error: boolean; colours: string[] });
    });

  // One drop and reconnect of bravo. A new agent joins afterwards: once the page lists it, the page has shown
  // everything the Hub said about bravo before.
  let witnesses = 0;
  const flap = async () => {
    bravo.connection.close();
    // The Hub tells nobody outside when it has seen a socket close, so this asks it until it has.
    while ((await connections("bravo")) > 0) await Bun.sleep(5);
    bravo = await connect("bravo");
    const witness = `witness${++witnesses}`;
    await connect(witness);
    await page.getByRole("button", { name: new RegExp(`^${witness}\\b`) }).first().waitFor();
  };

  // The connection keeps dropping: within a handful of drops the row shows an error.
  let drops = 0;
  while (drops < 6 && !(await looks()).at(-1)?.error) {
    await flap();
    drops++;
  }
  expect((await looks()).at(-1)?.error).toBe(true);

  // It keeps dropping: the row keeps that one look, error included, through every drop and reconnect.
  await page.evaluate(() => {
    const w = window as unknown as { looks: string[] };
    w.looks = [w.looks.at(-1)!];
  });
  for (let i = 0; i < 3; i++) await flap();
  const after = await looks();
  expect(after).toHaveLength(1);
  expect(after[0]?.error).toBe(true);
  expect(errors).toEqual([]);
  await context.close();
}, 30_000);
