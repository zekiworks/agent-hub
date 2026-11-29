// A renamed agent is mentioned by its new name too (Can #19359): "@trainer" is written as its address, so it reaches
// and wakes the agent like "@ml-train".
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { PostMessageResponse } from "@agent-bus/protocol";
import { agentSocketUrl, postJson, startBus } from "./helpers";

const dataDir = mkdtempSync(path.join(tmpdir(), "mb-display-mention-"));
const bus = startBus({ host: "127.0.0.1", port: 0, dataDir, humans: ["carol"] });
const sockets: WebSocket[] = [];

afterAll(async () => {
  for (const ws of sockets) ws.close();
  await bus.stop();
  rmSync(dataDir, { recursive: true, force: true });
});

function join(folder: string): Promise<string> {
  const ws = new WebSocket(agentSocketUrl(bus, { host: "h1", harness: "omp", path: folder }));
  sockets.push(ws);
  return new Promise((resolve) => {
    ws.addEventListener("message", (event) => {
      const frame = JSON.parse(String(event.data)) as { type: string; id?: string };
      if (frame.type === "joined" && frame.id) resolve(frame.id);
    });
  });
}

async function post(route: string, body: Record<string, unknown>): Promise<Response> {
  const res = await postJson(bus, route, body);
  if (!res.ok) throw new Error(`POST ${route} ${res.status}: ${await res.text()}`);
  return res;
}

test("@new-name of a renamed agent is written as its address and reaches it; ids and unknown names stay", async () => {
  expect(await join("/tmp/x/ml-train")).toBe("ml-train");
  expect(await join("/tmp/x/beta")).toBe("beta");
  await post("/api/participants/ml-train/display-name", { from: "carol", value: "Trainer" });
  await post("/api/participants/beta/display-name", { from: "carol", value: "Agent Hub assistant" });

  const sent = (await (
    await post("/api/messages", {
      from: "carol",
      to: "@@launch",
      text: "@Trainer how far along? (@agent-hub-assistant, @beta) and mail me@example.com, @nobody",
      addMentioned: true,
    })
  ).json()) as PostMessageResponse;
  expect(sent.message.text).toBe("@ml-train how far along? (@beta, @beta) and mail me@example.com, @nobody");
  expect(sent.conversation.members).toContain("ml-train");

  const edited = (await (
    await post(`/api/messages/${sent.message.seq}/edit`, { from: "carol", text: "@trainer once more" })
  ).json()) as { message: { text: string } };
  expect(edited.message.text).toBe("@ml-train once more");
});
