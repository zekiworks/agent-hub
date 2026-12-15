// After a person's draft ends in a finished sentence, the typing suggestion never starts someone else's line ("@agent:",
// "@agent.", "@agent I'm …"); the writer's own next sentence and a mention inside an unfinished draft are still offered.
import { afterAll, beforeAll, expect, test } from "bun:test";
import path from "node:path";
import { connectAgent, post, startHub, type TestHub } from "../support/hub";

const SERVICE = path.join(import.meta.dir, "../../packages/complete-ext/src/server.ts");
/** The person's draft, ending in a finished sentence. */
const FINISHED = "What are we sending with the new prefix-matching behavior? I'm using it now, but also want to complete your answer.";

let hub: TestHub;
let agent: { id: string; connection: { close(): void } };
let llama: Bun.Server<undefined>;
let service: Bun.Subprocess<"ignore", "pipe", "inherit">;
let conversationId: string;
/** What the stand-in model writes next, word by word, each word sure. */
let modelWrites = "";

/** A port nothing listens on right now. */
function freePort(): number {
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = probe.port as number;
  probe.stop(true);
  return port;
}

beforeAll(async () => {
  // llama-server's /completion, answering with `modelWrites`: as text, and as tokens with their log-probabilities.
  llama = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () =>
      Response.json({
        content: modelWrites,
        completion_probabilities: (modelWrites.match(/\s*\S+/g) ?? []).map((token) => ({ token, logprob: -0.1 })),
      }),
  });
  const port = freePort();
  service = Bun.spawn(["bun", SERVICE], {
    env: { ...process.env, COMPLETE_PORT: String(port), COMPLETE_LLAMA_URL: `http://127.0.0.1:${llama.port}`, COMPLETE_HEAL: "0" },
    stdout: "pipe",
    stderr: "inherit",
  });
  // Ready once it says where it listens.
  const reader = service.stdout.getReader();
  let said = "";
  while (!said.includes("complete extension on")) {
    const { value, done } = await reader.read();
    if (done) throw new Error(`the suggestion service exited: ${said}`);
    said += new TextDecoder().decode(value);
  }
  reader.releaseLock();

  hub = startHub({ humans: ["can"], boxes: { complete: { url: `http://127.0.0.1:${port}`, role: "complete" } } });
  agent = await connectAgent(hub, "codex-ui");
  const sent = await post<{ conversation: { id: string } }>(hub, "/api/messages", "can", {
    from: "can",
    to: `@${agent.id}`,
    text: "Please review the new prefix matching.",
  });
  conversationId = sent.conversation.id;
}, 20_000);

afterAll(async () => {
  agent?.connection.close();
  await hub?.stop();
  service?.kill();
  await service?.exited;
  llama?.stop(true);
});

/** The grey words the website would show after `draft` when the model writes `writes` next. */
async function suggestion(draft: string, writes: string): Promise<string> {
  modelWrites = writes;
  const { text } = await post<{ text: string }>(hub, "/api/box/complete", "can", { from: "can", conversationId, text: draft });
  return text;
}

test("after a finished sentence, no line that opens with the agent's name is suggested_case104", async () => {
  const name = `@${agent.id}`;
  for (const writes of [` ${name}:`, ` ${name}.`, ` ${name}: I'm reviewing the matching`, ` ${name} I'm reviewing the matching`, ` ${name}, I'm reviewing the matching`]) {
    expect({ writes, offered: await suggestion(FINISHED, writes) }).toEqual({ writes, offered: "" });
  }
}, 15_000);

test("the writer's own next sentence, and a mention inside an unfinished draft, are still suggested_case104", async () => {
  expect(await suggestion(FINISHED, " Thanks!")).toBe(" Thanks!");
  expect(await suggestion("Can you ask", ` @${agent.id} about the tests`)).toBe(` @${agent.id} about the tests`);
}, 15_000);
