// Words taken from a typing suggestion are spaced right around punctuation: the next sentence taken after a taken
// sentence end is not glued to it ("pass!Thanks"), and a mark typed right after taken words sits next to the word.
import { afterAll, beforeAll, expect } from "bun:test";
import path from "node:path";
import type { Locator, Page } from "playwright-core";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { connectAgent, post, startHub, type TestHub } from "../support/hub";

const SERVICE = path.join(import.meta.dir, "../../packages/complete-ext/src/server.ts");

/**
 * What the stand-in model writes after a draft, by how the draft ends (trailing spaces aside, so every Hub gets the
 * same model). After a finished sentence it starts the next one without a space, as small models do.
 */
const WRITES: [string, string][] = [
  ["Looks good to me,", " and the tests pass!"],
  ["and the tests pass!", "Thanks for the quick fix."],
  ["Before we merge,", " please rerun the tests"],
];

let hub: TestHub;
let llama: Bun.Server<undefined>;
let service: Bun.Subprocess<"ignore", "pipe", "inherit">;
let conversation: string;
const agents: { connection: { close(): void } }[] = [];

/** A port nothing listens on right now. */
function freePort(): number {
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = probe.port as number;
  probe.stop(true);
  return port;
}

beforeAll(async () => {
  // llama-server's /completion: the draft is the end of the prompt; each word sure.
  llama = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const { prompt } = (await req.json()) as { prompt: string };
      const writes = WRITES.find(([end]) => prompt.trimEnd().endsWith(end))?.[1] ?? "";
      return Response.json({
        content: writes,
        completion_probabilities: (writes.match(/\s*\S+/g) ?? []).map((token) => ({ token, logprob: -0.1 })),
      });
    },
  });
  const port = freePort();
  service = Bun.spawn(["bun", SERVICE], {
    env: { ...process.env, COMPLETE_PORT: String(port), COMPLETE_LLAMA_URL: `http://127.0.0.1:${llama.port}`, COMPLETE_HEAL: "0" },
    stdout: "pipe",
    stderr: "inherit",
  });
  const reader = service.stdout.getReader();
  let said = "";
  while (!said.includes("complete extension on")) {
    const { value, done } = await reader.read();
    if (done) throw new Error(`the suggestion service exited: ${said}`);
    said += new TextDecoder().decode(value);
  }
  reader.releaseLock();

  hub = startHub({ humans: ["carol"], boxes: { complete: { url: `http://127.0.0.1:${port}`, role: "complete" } } });
  agents.push(await connectAgent(hub, "alpha"));
  const r = await post(hub, "/api/messages", "carol", { from: "carol", to: "@alpha", text: "The release branch is ready for review." });
  conversation = (r.conversation?.id ?? r.message?.conversationId ?? r.conversationId) as string;
}, 20_000);

afterAll(async () => {
  for (const a of agents) a.connection.close();
  await closeBrowser();
  await hub?.stop();
  service?.kill();
  await service?.exited;
  llama?.stop(true);
});

/** carol's conversation with typing suggestions turned on, the message box focused and empty. */
async function messageBox(): Promise<{ page: Page; box: Locator; close: () => Promise<void> }> {
  const { page, context } = await openSite(hub, { hash: `#/c/${conversation}`, width: 1100, height: 800 });
  // Typing suggestions ticked in Settings.
  await page.evaluate(() => localStorage.setItem("agent-bus.suggestions", "1"));
  // The conversation is open once its message shows.
  await page.getByText("The release branch is ready for review.").first().waitFor({ timeout: 10_000 });
  const box = page.getByRole("textbox", { name: /^Message/ });
  await box.click();
  await box.fill("");
  return { page, box, close: () => context.close() };
}

/** Waits until `words` are suggested in grey after the cursor, then takes them with Tab. */
async function take(page: Page, words: string): Promise<void> {
  await page.getByText(words).first().waitFor({ timeout: 10_000 });
  await page.keyboard.press("Tab");
}

browserTest("a sentence taken after a taken sentence end gets one space after the mark_case113", async () => {
  const { page, box, close } = await messageBox();
  try {
    await box.pressSequentially("Looks good to me,");
    await take(page, "and the tests pass!");
    await take(page, "Thanks for the quick fix.");
    expect((await box.inputValue()).trimEnd()).toBe("Looks good to me, and the tests pass! Thanks for the quick fix.");
  } finally {
    await close();
  }
}, 30_000);

browserTest("a mark typed right after taken words sits next to the word, and a typed space is single_case113", async () => {
  for (const [typed, expected] of [
    [".", "Before we merge, please rerun the tests."],
    ["?", "Before we merge, please rerun the tests?"],
    [" today", "Before we merge, please rerun the tests today"],
  ] as const) {
    const { page, box, close } = await messageBox();
    try {
      await box.pressSequentially("Before we merge,");
      await take(page, "please rerun the tests");
      await page.keyboard.type(typed);
      expect({ typed, value: await box.inputValue() }).toEqual({ typed, value: expected });
    } finally {
      await close();
    }
  }
}, 30_000);
