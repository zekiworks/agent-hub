// In place of uv, which would get Python and the packages: `uv sync` succeeds, and `uv run … server.py` is a small
// stand-in for packages/stt with its settings and its two answers. It writes what the server at STT_LIQUID_URL hears.
const { STT_PORT, STT_LIQUID_URL, STT_ENGLISH_ONLY, STT_LANGUAGES, AGENT_HUB_PARENT_PID, FAKE_UV_FAILS } = process.env;
if (process.argv[2] === FAKE_UV_FAILS) {
  console.error("error: No space left on device");
  process.exit(2);
}
if (process.argv[2] === "run") {
  Bun.serve({
    hostname: "127.0.0.1",
    port: Number(STT_PORT),
    async fetch(req) {
      if (new URL(req.url).pathname === "/health") return Response.json({ ok: true, english: STT_ENGLISH_ONLY === "1", spoken: STT_LANGUAGES });
      const res = await fetch(`${STT_LIQUID_URL}/v1/chat/completions`, { method: "POST", body: JSON.stringify({ messages: [] }) });
      if (!res.ok) return Response.json({ error: "the LFM3-Audio server does not answer" }, { status: 503 });
      const { choices } = (await res.json()) as { choices: { message: { content: string } }[] };
      return Response.json({ text: choices[0]!.message.content, language: "en", duration: 1, engine: "liquid" });
    },
  });
  console.log(`stt on http://127.0.0.1:${STT_PORT}/`);
  setInterval(() => {
    try {
      process.kill(Number(AGENT_HUB_PARENT_PID), 0);
    } catch {
      process.exit(0);
    }
  }, 200);
}
