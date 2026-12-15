// A typing suggestion never offers a code (commit, #number, version, path) copied from an earlier message in the
// conversation; ordinary words and @mentions are still suggested.
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { Server, Subprocess } from "bun";
import { join } from "node:path";

const root = join(import.meta.dir, "..", "..");

/** Earlier message, draft, what the model would continue with, the copied code, the start that should still be offered. */
const rows: Array<{ name: string; earlier: string; draft: string; model: string; code?: string; starts: string; exact?: boolean }> = [
  { name: "commit hash", earlier: "Fixed in 2fab192, please pull.", draft: "Thanks, I pulled", model: " 2fab192, the fix works", code: "2fab192", starts: "" },
  { name: "#number", earlier: "See #13108 for the details.", draft: "I tried", model: " the fix in #13108 works", code: "13108", starts: " the fix in" },
  { name: "version", earlier: "We need Bun 1.2 or newer.", draft: "We need to", model: " upgrade to Bun 1.2 or newer", code: "1.2", starts: " upgrade to Bun" },
  { name: "path", earlier: "It lives in packages/server now.", draft: "Look at", model: " the file in packages/server", code: "packages/server", starts: " the file in" },
];

let model: Server<undefined>;
let ext: Subprocess;
let extUrl = "";

beforeAll(async () => {
  const answers: Record<string, string> = { "Can you ask": " @webapp about the tests" };
  for (const r of rows) answers[r.draft] = r.model;
  model = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const { prompt } = (await req.json()) as { prompt: string };
      const draft = Object.keys(answers).find((d) => prompt.trimEnd().endsWith(d));
      const tokens = draft ? (answers[draft]!.match(/\s*\S+/g) ?? []) : [];
      return Response.json({ completion_probabilities: tokens.map((token) => ({ token, logprob: -0.1 })) });
    },
  });
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = probe.port;
  probe.stop(true);
  ext = Bun.spawn(["bun", "run", "packages/complete-ext/src/server.ts"], {
    cwd: root,
    env: { ...process.env, COMPLETE_PORT: String(port), COMPLETE_LLAMA_URL: `http://127.0.0.1:${model.port}`, COMPLETE_HEAL: "0" },
    stdout: "pipe",
    stderr: "inherit",
  });
  const reader = (ext.stdout as ReadableStream<Uint8Array>).getReader();
  let out = "";
  while (!out.includes("complete extension on")) {
    const { value, done } = await reader.read();
    if (done) throw new Error(`extension exited: ${out}`);
    out += new TextDecoder().decode(value);
  }
  reader.releaseLock();
  extUrl = `http://127.0.0.1:${port}`;
}, 20_000);

afterAll(() => {
  ext?.kill();
  model?.stop(true);
});

async function suggest(earlier: string, draft: string): Promise<string> {
  const res = await fetch(`${extUrl}/complete`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      v: 1,
      kind: "complete",
      me: "maya",
      conversation: { id: "g_1", kind: "project", name: "launch", members: ["maya", "leo"] },
      messages: [{ seq: 1, from: "leo", text: earlier, createdAt: 0 }],
      draft: { text: draft },
    }),
  });
  expect(res.status).toBe(200);
  return ((await res.json()) as { text: string }).text;
}

for (const r of rows) {
  test(`suggestion leaves out a ${r.name} copied from an earlier message_case125`, async () => {
    const text = await suggest(r.earlier, r.draft);
    expect(text.toLowerCase()).not.toContain(r.code!.toLowerCase());
    expect(text.startsWith(r.starts)).toBe(true);
  });
}

test("suggestion still offers a mention and ordinary words_case125", async () => {
  expect(await suggest("Can we keep the old export button until 2.1?", "Can you ask")).toBe(" @webapp about the tests");
});
