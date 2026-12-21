// Pages only the Hub's owners see and open (Can #37896, Codex #37901): `--ext mail=URL,box=mail,launcher=Email
// settings…,posts,owner` lists the page, serves it and signs its POSTs only for a person with the owner role; for
// anyone else the Hub refuses, on the server, and the page's service never hears of them.
import { afterAll, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHmac } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { StateResponse } from "@agent-bus/protocol";
import { setRole } from "../packages/server/src/auth";
import { busFetch, getJson, startBus } from "./helpers";

const heard: Array<{ method: string; path: string; viewer: string | null; signature: string | null; body: string }> = [];
const page = Bun.serve({
  port: 0,
  async fetch(req) {
    heard.push({ method: req.method, path: new URL(req.url).pathname, viewer: req.headers.get("x-bus-viewer"), signature: req.headers.get("x-bus-signature"), body: await req.text() });
    return new Response("<p>Email settings</p>", { headers: { "Content-Type": "text/html" } });
  },
});
const dir = mkdtempSync(path.join(tmpdir(), "owner-pages-"));
const url = `http://127.0.0.1:${page.port}`;
const bus = startBus({
  host: "127.0.0.1",
  port: 0,
  dataDir: dir,
  humans: ["can", "carol"],
  boxes: { mail: { url, role: "mail" } },
  extensions: { mail: url, demos: url },
  launchers: { mail: "Email settings…", demos: "Demos" },
  extensionPosts: ["mail"],
  extensionOwners: ["mail"],
});
const db = new Database(path.join(dir, "message-bus.sqlite"));
setRole(db, "can", "owner", true);
db.close();
afterAll(() => {
  bus.stop();
  page.stop(true);
  rmSync(dir, { recursive: true, force: true });
});
const keyOf = async (human: string): Promise<string> => ((await (await busFetch(bus, "/api/auth/state", {}, human)).json()) as { fileKey: string }).fileKey;

test("An owner-only page is listed for the Hub's owners alone, and opens and takes changes only with an owner's own session: never with a file key or an agent's token (Codex #37956, antigravity-benchmark #37955)", async () => {
  const forCan = await getJson<StateResponse>(bus, "/api/state", "can");
  expect(forCan.extensions).toEqual(["mail", "demos"]);
  expect(forCan.launchers).toEqual({ mail: "Email settings…", demos: "Demos" });
  const forCarol = await getJson<StateResponse>(bus, "/api/state", "carol");
  expect(forCarol.extensions).toEqual(["demos"]);
  expect(forCarol.launchers).toEqual({ demos: "Demos" });
  // An agent's token reads no owner's page either.
  expect((await getJson<StateResponse>(bus, "/api/state")).extensions).toEqual(["demos"]);

  const body = JSON.stringify({ settings: {} });
  const carol = encodeURIComponent(await keyOf("carol"));
  // The owner's own file key is the website's general one, in every file link: it opens nothing of theirs here, and
  // the page says why (until keys scoped to one page exist, Codex #37465.20).
  const can = encodeURIComponent(await keyOf("can"));
  const notice = await fetch(`${bus.url}/ext/mail/${can}/`);
  expect(notice.status).toBe(403);
  expect(await notice.text()).toContain("does not open here yet: it will once keys scoped to one page exist");
  for (const refused of [
    fetch(`${bus.url}/ext/mail/${can}/api/settings`, { method: "POST", body }),
    fetch(`${bus.url}/ext/mail/${carol}/`),
    fetch(`${bus.url}/ext/mail/${carol}/api/settings`, { method: "POST", body }),
    // An agent's token, with or without an owner's key, and a person's session who is no owner.
    busFetch(bus, `/ext/mail/${can}/api/settings`, { method: "POST", body }),
    busFetch(bus, `/ext/mail/${can}/`, {}, "carol"),
    busFetch(bus, `/ext/mail/${can}/api/settings`, { method: "POST", body }, "carol"),
  ]) {
    expect((await refused).status).toBe(403);
  }
  expect(heard).toEqual([]);

  // Can's own session opens it and signs Can's changes; the bridge checks that signature as before.
  expect(await (await busFetch(bus, `/ext/mail/${can}/`, {}, "can")).text()).toBe("<p>Email settings</p>");
  expect((await busFetch(bus, `/ext/mail/-/api/settings`, { method: "POST", body }, "can")).status).toBe(200);
  const secret = readFileSync(path.join(dir, "mail-extension.secret"), "utf8").trim();
  expect(heard.at(-1)).toEqual({ method: "POST", path: "/api/settings", viewer: "can", signature: createHmac("sha256", secret).update(`can\n${body}`).digest("base64url"), body });
  // A page that is no owner's opens with the file key, as always.
  expect(await (await fetch(`${bus.url}/ext/demos/${carol}/`)).text()).toBe("<p>Email settings</p>");
});
