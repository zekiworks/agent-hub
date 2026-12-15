// An agent's message that every decision model said could wait is still offered to the person in their Inbox decisions,
// so they can label it, and that label reaches the Inbox training data.
import { afterEach, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { connectAgent, startHub, type TestHub } from "../support/hub";

const NEEDED = "Which port do you want?";
const CAN_WAIT = "Merged and deployed.";

let hub: TestHub | undefined;
let box: Bun.Server<undefined> | undefined;
const closers: Array<() => void> = [];

afterEach(async () => {
  for (const close of closers.splice(0)) close();
  await hub?.stop();
  hub = undefined;
  box?.stop(true);
  box = undefined;
});

/** A decision-model box: both models say a question needs the person, anything else can wait. */
function startBox(): Bun.Server<undefined> {
  return Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      if (new URL(req.url).pathname !== "/needs") return new Response("no", { status: 404 });
      const body = (await req.json()) as { message: { text: string } };
      const needs = body.message.text.includes("?");
      return Response.json({ verdicts: { d1: { needs, p: needs ? 0.8 : 0.1 }, glide: { needs, p: needs ? 0.7 : 0.2 } } });
    },
  });
}

/** The Inbox training data: one JSON object per line. */
function trainingData(dataDir: string): Array<Record<string, unknown>> {
  const file = path.join(dataDir, "finetune", "needs-you", "live-verdicts.jsonl");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

async function until(check: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out");
    await Bun.sleep(20);
  }
}

type Listed = { message: { seq: number; text: string } };

/** Every listed message in the person's decisions, whatever list of the reply it is in. */
function listedMessages(reply: unknown): Listed[] {
  const found: Listed[] = [];
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) value.forEach(walk);
    else if (value && typeof value === "object") {
      const message = "message" in value ? value.message : undefined;
      if (message && typeof message === "object" && "seq" in message && typeof message.seq === "number" && "text" in message && typeof message.text === "string") {
        found.push({ message: { seq: message.seq, text: message.text } });
      } else Object.values(value).forEach(walk);
    }
  };
  walk(reply);
  return found;
}

test("a message no model marked is offered for a label, and the label lands in the training data_case182", async () => {
  box = startBox();
  hub = startHub({ humans: ["carol"], boxes: { needs: { url: `http://127.0.0.1:${box.port}`, role: "needs" } } });
  const h = hub;
  writeFileSync(path.join(h.dataDir, "attention-people.txt"), "carol\n");
  const agent = await connectAgent(h, "webapp");
  closers.push(() => agent.connection.close());

  const needed = await agent.connection.write({ to: "@carol" }, NEEDED, { wake: [] });
  const canWait = await agent.connection.write({ to: "@carol" }, CAN_WAIT, { wake: [] });
  // Both models have judged both messages.
  const judged = (seq: number) => trainingData(h.dataDir).filter((line) => line.seq === seq && typeof line.needs === "boolean").length === 2;
  await until(() => judged(needed.message.seq) && judged(canWait.message.seq));

  const res = await fetch(`${h.url}/api/needs?from=carol`, { headers: h.as("carol") });
  expect(res.status).toBe(200);
  const listed = listedMessages(await res.json());
  expect(listed.map((item) => item.message.text)).toContain(NEEDED);
  // The message the models said could wait is offered too, so the person can tell whether they were right.
  expect(listed.map((item) => item.message.text)).toContain(CAN_WAIT);
  const seq = listed.find((item) => item.message.text === CAN_WAIT)!.message.seq;

  // Hubs that ask people to opt in to training labels first get the opt-in; older ones have no such setting.
  await fetch(`${h.url}/api/settings`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...h.as("carol") },
    body: JSON.stringify({ from: "carol", key: "needsTraining", value: true }),
  });
  const labelled = await fetch(`${h.url}/api/needs/dismiss`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...h.as("carol") },
    body: JSON.stringify({ from: "carol", seq, reason: "not-needed" }),
  });
  expect(labelled.status).toBe(200);
  const labels = trainingData(h.dataDir).filter((line) => line.person === "carol" && line.seq === seq && line.needs === undefined);
  expect(labels.map((line) => line.label ?? line.reason)).toEqual(["not-needed"]);
}, 20_000);
