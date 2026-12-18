// An agent writing a person by name, not as @id, is told so in its send's warnings (Ümit #33561, #33663: "Can isn't
// needed", "Can decides" left @can unnotified). The verb "Can you…", code and @ids are not names.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { PostMessageResponse } from "@agent-bus/protocol";
import type { BusServerHandle } from "@agent-bus/server";
import { BusConnection } from "../packages/client/src/connection";
import { postJson, startBus } from "./helpers";

let dataDir = "";
let bus: BusServerHandle;
let conn: BusConnection;
let me = "";

beforeAll(async () => {
  dataDir = mkdtempSync(path.join(tmpdir(), "mb-bare-names-"));
  bus = startBus({ host: "127.0.0.1", port: 0, dataDir, humans: ["can", "umit"] });
  const joined = Promise.withResolvers<string>();
  conn = new BusConnection({ url: bus.url, host: "h1", harness: "omp", path: "/work/names/jack", onJoined: (id) => joined.resolve(id), onDeliver: async () => {} });
  conn.connect();
  me = await joined.promise;
});

afterAll(async () => {
  conn?.close();
  await bus?.stop();
  rmSync(dataDir, { recursive: true, force: true });
});

const say = async (text: string): Promise<string[] | undefined> => {
  const res = await postJson(bus, "/api/messages", { from: me, to: "@umit", text });
  expect(res.status).toBe(200);
  return ((await res.json()) as PostMessageResponse).warnings;
};

test("a person written by name is a warning, once per name; with or without accents", async () => {
  expect(await say("@umit For the release: no, Can isn't needed. Only Can decides. Umit approves, and Ümit too.")).toEqual([
    `"Can" names a person: write @can (people and agents always as @id; that is how they are told of it)`,
    `"Umit" names a person: write @umit (people and agents always as @id; that is how they are told of it)`,
    `"Ümit" names a person: write @umit (people and agents always as @id; that is how they are told of it)`,
  ]);
});

test("a name alone in its sentence, after another capitalized word, or before a pronoun is found", async () => {
  const names = async (text: string) => (await say(text))?.map((warning) => warning.split(" names")[0]);
  expect(await names("Only Can decides.")).toEqual([`"Can"`]);
  expect(await names("Ask Ümit.")).toEqual([`"Ümit"`]);
  expect(await names("Thanks Can!")).toEqual([`"Can"`]);
  expect(await names("Umit I agree.")).toEqual([`"Umit"`]);
});

test("not a name: an @id, the verb Can, lowercase can, code, a path, a file or a link", async () => {
  expect(
    await say("@umit @can asked. Can you check it? Can I go ahead? It can wait. Run `Can` here, see ~/Can/notes, Can/notes, Can.ts and https://x.dev/Can.\n```\nCan decides\n```")
  ).toBeUndefined();
});
