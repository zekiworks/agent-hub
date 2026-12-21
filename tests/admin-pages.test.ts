// Pages only the Hub's admins see and open (Can #37896, Codex #37901): `--ext mail=URL,box=mail,launcher=Email
// settings…,posts,admin` lists the page, serves it and signs its POSTs only for a person with the admin role; for
// anyone else the Hub refuses, on the server, and the page's service never hears of them.
import { afterAll, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHmac } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { StateResponse } from "@agent-bus/protocol";
import { setRole } from "../packages/server/src/auth";
import { linkKey, type LinkSigner } from "../packages/server/link-keys";
import { busFetch, getJson, startBus } from "./helpers";

const heard: Array<{ method: string; path: string; viewer: string | null; signature: string | null; body: string }> = [];
const page = Bun.serve({
  port: 0,
  async fetch(req) {
    heard.push({ method: req.method, path: new URL(req.url).pathname, viewer: req.headers.get("x-bus-viewer"), signature: req.headers.get("x-bus-signature"), body: await req.text() });
    return new Response("<p>Email settings</p>", { headers: { "Content-Type": "text/html" } });
  },
});
const dir = mkdtempSync(path.join(tmpdir(), "admin-pages-"));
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
  extensionAdmins: ["mail"],
});
const db = new Database(path.join(dir, "message-bus.sqlite"));
setRole(db, "can", "admin", true);
db.close();
afterAll(() => {
  bus.stop();
  page.stop(true);
  rmSync(dir, { recursive: true, force: true });
});

test("An admin page accepts its own admin frame key and session only, checking the role again on each request", async () => {
  const forCan = await getJson<StateResponse>(bus, "/api/state", "can");
  expect(forCan.extensions).toEqual(["mail", "demos"]);
  expect(forCan.launchers).toEqual({ mail: "Email settings…", demos: "Demos" });
  const forCarol = await getJson<StateResponse>(bus, "/api/state", "carol");
  expect(forCarol.extensions).toEqual(["demos"]);
  expect(forCarol.launchers).toEqual({ demos: "Demos" });
  // An agent's token reads no admin's page either.
  expect((await getJson<StateResponse>(bus, "/api/state")).extensions).toEqual(["demos"]);

  const body = JSON.stringify({ settings: {} });
  const admin = (await getJson<{ linkSigner: LinkSigner }>(bus, "/api/auth/state", "can")).linkSigner;
  const user = (await getJson<{ linkSigner: LinkSigner }>(bus, "/api/auth/state", "carol")).linkSigner;
  const can = admin.adminKeys!.mail!;
  expect(user.adminKeys).toBeUndefined();
  for (const key of [linkKey(admin, "file", "mail"), linkKey(admin, "extension", "demos"), linkKey(admin, "extension", "mail"), linkKey(user, "extension", "mail")]) {
    expect((await fetch(`${bus.url}/ext/mail/${key}/`)).status).toBe(403);
    expect((await fetch(`${bus.url}/ext/mail/${key}/api/settings`, { method: "POST", body })).status).toBe(403);
  }
  for (const actor of [undefined, "carol"]) {
    expect((await busFetch(bus, `/ext/mail/${can}/`, {}, actor)).status).toBe(403);
    expect((await busFetch(bus, "/ext/mail/-/api/settings", { method: "POST", body }, actor)).status).toBe(403);
  }
  expect(heard).toEqual([]);

  // Can's own session opens it and signs Can's changes; the bridge checks that signature as before.
  expect(await (await busFetch(bus, "/ext/mail/-/", {}, "can")).text()).toBe("<p>Email settings</p>");
  expect((await busFetch(bus, `/ext/mail/-/api/settings`, { method: "POST", body }, "can")).status).toBe(200);
  const secret = readFileSync(path.join(dir, "mail-extension.secret"), "utf8").trim();
  expect(heard.at(-1)).toEqual({ method: "POST", path: "/api/settings", viewer: "can", signature: createHmac("sha256", secret).update(`can\n${body}`).digest("base64url"), body });
  const frame = `${bus.url}/ext/mail/${can}/`;
  expect(await (await fetch(frame)).text()).toBe("<p>Email settings</p>");
  expect((await fetch(`${frame}api/settings`, { method: "POST", body })).status).toBe(200);
  expect(heard.at(-1)).toEqual(heard.at(-3));
  const before = heard.length;
  const roles = new Database(path.join(dir, "message-bus.sqlite"));
  setRole(roles, "can", "admin", false);
  roles.close();
  expect((await fetch(frame)).status).toBe(403);
  expect((await fetch(`${frame}api/settings`, { method: "POST", body })).status).toBe(403);
  expect(heard.length).toBe(before);
});
