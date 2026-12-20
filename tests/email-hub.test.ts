// Who may mail whom through the Hub (Can #36773, design #36776): only agents, through `message-bus op=email`, only to
// the Hub's people by @id (the mail bridge has their addresses; an agent never gives one), and only where the Hub has a
// mail service (`--ext NAME=URL,box=mail`). Each refusal is plain, before anything reaches the mail service.
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { BusServerHandle } from "@agent-bus/server";
import { BusConnection } from "../packages/client/src/connection";
import { BusTool } from "../packages/client/src/tool";
import { postJson, startBus, TEST_TOKEN } from "./helpers";

const cleanups: Array<() => unknown> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** A Hub with Can and agent @alpha; `box`: a mail service that must never be asked (nothing listens there). */
async function hub(box: boolean): Promise<{ bus: BusServerHandle; alpha: BusTool }> {
  const dataDir = mkdtempSync(path.join(tmpdir(), "email-hub-"));
  cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }));
  const bus = startBus({ host: "127.0.0.1", port: 0, dataDir, humans: ["can"], ...(box ? { boxes: { mail: { url: "http://127.0.0.1:9", role: "mail" } } } : {}) });
  cleanups.push(() => bus.stop());
  const joined = Promise.withResolvers<string>();
  const conn = new BusConnection({ url: bus.url, host: "test-host", harness: "omp", name: "alpha", token: TEST_TOKEN, onDeliver: async () => {}, onJoined: (id) => joined.resolve(id) });
  conn.connect();
  cleanups.push(() => conn.close());
  await joined.promise;
  return { bus, alpha: new BusTool(conn) };
}

const mail = (alpha: BusTool, to: string): Promise<string> => alpha.run({ op: "email", to, subject: "Numbers", message: "Up." } as never, tmpdir());

test("An agent's mail goes only to the Hub's people by @id: a mail address or an agent is refused", async () => {
  const { alpha } = await hub(true);
  await expect(mail(alpha, "can@example.com")).rejects.toThrow(
    'Mail goes only to the Hub\'s people, by @id, never to a mail address or an agent: "can@example.com" is not one. Nothing was sent.'
  );
  await expect(mail(alpha, "@{can,alpha}")).rejects.toThrow('"alpha" is not one');
});

test("A person cannot send mail through the Hub; only agents can", async () => {
  const { bus } = await hub(true);
  const res = await postJson(bus, "/api/email", { from: "can", to: ["can"], subject: "Numbers", text: "Up." });
  expect(res.status).toBe(403);
  expect(await res.json()).toMatchObject({ error: "Only agents send mail through the Hub. Nothing was sent." });
});

test("Without a mail service on the Hub, op=email is refused saying so", async () => {
  const { alpha } = await hub(false);
  await expect(mail(alpha, "@can")).rejects.toThrow("No mail service on this Hub (it needs --ext NAME=URL,box=mail). Nothing was sent.");
});
