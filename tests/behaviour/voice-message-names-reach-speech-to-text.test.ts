// When a person asks for the words of a voice message, the Hub tells its speech-to-text service the names of the Hub's
// agents, so a spoken "message bus" can come out as the agent "message-bus" instead of look-alike words.
import { afterEach, expect, test } from "bun:test";
import { connectAgent, startHub, type TestHub } from "../support/hub";

let hub: TestHub | undefined;
let stt: Bun.Server<undefined> | undefined;
const closers: (() => void)[] = [];

afterEach(async () => {
  for (const close of closers.splice(0)) close();
  await hub?.stop();
  hub = undefined;
  await stt?.stop(true);
  stt = undefined;
});

/** What reached the speech-to-text service with the audio: its URL and headers, decoded, lowercased. */
function sentAlong(req: Request): string {
  const url = new URL(req.url);
  let text = decodeURIComponent(`${url.pathname}${url.search}`.replaceAll("+", " "));
  for (const [key, value] of req.headers) text += `\n${key}: ${value}`;
  return text.toLowerCase();
}

test("the speech-to-text service is told the Hub's agent names when a voice message is written out_case019", async () => {
  const requests: string[] = [];
  stt = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      await req.arrayBuffer();
      requests.push(sentAlong(req));
      return Response.json({ text: "Meseç bas dedim", language: "tr", duration: 2 });
    },
  });
  hub = startHub({ humans: ["umit"], sttUrl: `http://127.0.0.1:${stt.port}` });
  for (const name of ["message-bus", "compactor"]) {
    const { connection } = await connectAgent(hub, name);
    closers.push(() => connection.close());
  }

  // umit records a voice message and asks for its words, as the website does.
  const upload = await fetch(`${hub.url}/api/files?from=umit&name=voice.webm`, {
    method: "POST",
    headers: { "Content-Type": "audio/webm", ...hub.as("umit") },
    body: new Uint8Array(2048).fill(7),
  });
  expect(upload.status).toBe(200);
  const uploaded: { file: { id: string } } = await upload.json();
  const res = await fetch(`${hub.url}/api/files/${encodeURIComponent(uploaded.file.id)}/transcript`, { method: "POST", headers: hub.as("umit") });
  expect(res.status).toBe(200);
  const transcript: { text: string } = await res.json();
  expect(transcript.text).toBe("Meseç bas dedim");

  expect(requests).toHaveLength(1);
  expect(requests[0]).toContain("message-bus");
  expect(requests[0]).toContain("compactor");
}, 20_000);
