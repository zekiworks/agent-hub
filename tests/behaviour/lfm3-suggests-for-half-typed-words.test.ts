// With LFM3 1.7B behind it, the typing-suggestion extension (started as documented for LFM3) offers a suggestion for a
// draft that ends in a half-typed word, instead of suppressing it because LFM3 spells the forced half word in odd pieces.
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { Server, Subprocess } from "bun";
import { join } from "node:path";

const root = join(import.meta.dir, "..", "..");

type Token = [string, number];
/**
 * LFM3 1.7B's recorded answers (token, log-probability): `healed` to the request that holds back the half word and
 * forces it with a grammar, `plain` to the whole draft as the prompt.
 */
const lfm3: Record<string, { healed: Token[]; plain: Token[] }> = {
  "Can you check whether the tests": {
    healed: [[" test", -6.4], ["set", -8.6], [" has", -2.6], [" been", -1.4], [" updated", -1.0], [" for", -2.2]],
    plain: [[" are", -1.1], [" still", -0.9], [" passing", -1.2], ["?", -0.6]],
  },
  "I'll push the fix after lun": {
    healed: [[" l", -4.1], ["under", -12.2], ["-h", -2.6], ["ub", -0.1], [" and", -3.0], [" see", -1.5]],
    plain: [["cht", -0.8], ["ime", -0.2], [".", -0.9]],
  },
  "Did you see the new scree": {
    healed: [[" s", -7.2], ["creens", -11.6], ["?", -1.8], [" @", -2.3], ["um", -1.0], ["it", -0.0]],
    plain: [["nshot", -0.7], ["s", -1.0], [" I", -1.4], [" posted", -1.3]],
  },
};

let model: Server<undefined>;
let ext: Subprocess;
let extUrl = "";

beforeAll(async () => {
  model = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const { prompt, grammar } = (await req.json()) as { prompt: string; grammar?: string };
      const draft = Object.keys(lfm3).find((d) => prompt.endsWith(`@maya: ${d}`) || prompt.endsWith(`@maya: ${d.replace(/\s+\S+$/, "")}`));
      const tokens = draft ? (grammar ? lfm3[draft]!.healed : lfm3[draft]!.plain) : [];
      return Response.json({ completion_probabilities: tokens.map(([token, logprob]) => ({ token, logprob })) });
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

async function suggest(draft: string): Promise<string> {
  const res = await fetch(`${extUrl}/complete`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      v: 1,
      kind: "complete",
      me: "maya",
      conversation: { id: "g_1", kind: "project", name: "launch", members: ["maya", "leo"] },
      messages: [{ seq: 1, from: "leo", text: "I moved the suggestions back to LFM3 this morning.", createdAt: 0 }],
      draft: { text: draft },
    }),
  });
  expect(res.status).toBe(200);
  return ((await res.json()) as { text: string }).text;
}

for (const draft of Object.keys(lfm3)) {
  test(`LFM3 offers a suggestion after the half-typed word in "${draft}"_case112`, async () => {
    expect((await suggest(draft)).trim().length).toBeGreaterThan(0);
  });
}
