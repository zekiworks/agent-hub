// On the account page, a machine whose agent joined before machine approval existed lists that agent's folder once,
// also after the agent comes back to the upgraded Hub.
import { afterAll, expect } from "bun:test";
import { Database } from "bun:sqlite";
import path from "node:path";
import { BusConnection } from "../../packages/client/src/connection";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { startHub, type TestHub } from "../support/hub";

const token = `machine-${crypto.randomUUID()}`;
const hubs: TestHub[] = [];
const connections: BusConnection[] = [];
afterAll(async () => {
  for (const c of connections) c.close();
  await closeBrowser();
  for (const h of hubs) await h.stop();
});

/** The folder agent on machine "devbox", connected with this machine account's token; resolves once it joined. */
async function joinFolderAgent(hub: TestHub): Promise<{ id: string; connection: BusConnection }> {
  const joined = Promise.withResolvers<string>();
  const connection = new BusConnection({
    url: hub.url,
    host: "devbox",
    harness: "test",
    path: "/srv/work/zebrafolder",
    token,
    onDeliver: async () => {},
    onJoined: (id: string) => joined.resolve(id),
  } as never);
  connections.push(connection);
  connection.connect();
  return { id: await joined.promise, connection };
}

browserTest("a machine lists its agent folder once on the account page_case008", async () => {
  // A data folder from before machines needed a person's OK: the agent joined, but no machine approval is on record.
  const old = startHub({ humans: ["carol"] });
  hubs.push(old);
  old.approveAgent(token);
  const first = await joinFolderAgent(old);
  // An agent that wrote something stays on the Hub.
  const wrote = await fetch(`${old.url}/api/messages`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Agent-Token": token },
    body: JSON.stringify({ from: first.id, to: "carol", text: "hello" }),
  });
  expect(wrote.ok).toBe(true);
  first.connection.close();
  await old.stop();
  const db = new Database(path.join(old.dataDir, "message-bus.sqlite"));
  db.exec("DELETE FROM agent_tokens");
  db.close();

  // The upgraded Hub on that folder; the agent comes back.
  const hub = startHub({ humans: ["carol"], dataDir: old.dataDir });
  hubs.push(hub);
  await joinFolderAgent(hub);

  const { page, context } = await openSite(hub);
  await page.goto(`${hub.url}/auth`);
  const row = page.getByRole("listitem").filter({ hasText: "devbox" });
  await row.getByRole("button", { name: "Revoke" }).waitFor();
  const text = (await row.textContent()) ?? "";
  expect(text.split("zebrafolder").length - 1).toBe(1);
  await context.close();
}, 30_000);
