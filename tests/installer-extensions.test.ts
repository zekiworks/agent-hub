// The installer's extensions question (Can #35625, Ümit #32762): what the list says and what is checked at first, which
// model servers are taken, what is kept on another run, and that the Hub runs what was chosen, on its own.
import { Database } from "bun:sqlite";
import { afterEach, expect, spyOn, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { StateResponse } from "@agent-bus/protocol";
import { apply, chooseFrom, chooseOn, extensionItems, EXTENSIONS_HEADING, main, type Chosen } from "../packages/cli/src/extension-setup";
import { probe, type ModelExtension } from "../packages/cli/src/extension-probe";
import type { ExtensionSettings } from "../packages/cli/src/extensions";
import { checkSpeech } from "../packages/cli/src/speech-check";
import { initialState, render } from "../packages/cli/src/tool-menu";
import { HumanAuth, setRole } from "../packages/server/src/auth";
import { agentSocketUrl, getJson, postJson, startBus, TEST_TOKEN } from "./helpers";
import { audioServer, chatServer, completionServer, deadUrl, decisionServer, nonsenseServer, type FakeModel } from "./support/model-servers";
import { terminal } from "./support/terminal";

const BIN = path.join(import.meta.dir, "../packages/cli/src/bin.ts");
const DOWN = "\x1b[B";
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const f of cleanups.splice(0).reverse()) await f();
});
const model = (m: FakeModel): FakeModel => (cleanups.push(() => m.stop()), m);
function folder(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "hub-extensions-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const quiet = (): void => {};

test("a new Hub's list has Tasks checked and nothing else, and says for each model extension what leaves the Hub", () => {
  const items = extensionItems(["tasks"]);
  expect(items.filter((i) => i.checked).map((i) => i.id)).toEqual(["tasks"]);
  const lines = render(initialState(items, EXTENSIONS_HEADING), 100);
  expect(lines[0]).toBe(EXTENSIONS_HEADING);
  expect(lines.filter((l) => /^[> ] \[[x ]\] /.test(l)).map((l) => l.replace(/\s+/g, " ").trim())).toEqual([
    "> [x] Tasks and bugs needs nothing else",
    "[ ] Typing suggestions needs a model server",
    "[ ] Generated titles needs a model server",
    "[ ] Stand-in replies needs a model server",
    "[ ] Waiting for your answer needs a model server",
    "[ ] Reviews needs a model server",
    "[ ] Speech needs a model server",
    "[ ] Email set up on the website",
  ]);
  for (const item of items.filter((i) => i.id !== "tasks")) expect(item.about).toContain("LEAVES THE HUB: ");
  expect(items.find((i) => i.id === "typing")!.about).toContain("the message you have NOT sent yet, up to 12 recent messages");
  // A narrow terminal still shows every row whole enough to tell what it needs, and nothing reaches the last column.
  for (const line of render(initialState(items, EXTENSIONS_HEADING), 40)) expect(line.length).toBeLessThanOrEqual(39);
});

test("each server is taken only for what it can do: chat alone, decisions alone, /completion alone, nonsense, nobody there", async () => {
  const servers = { completion: model(completionServer()), chat: model(chatServer()), decision: model(decisionServer()), nonsense: model(nonsenseServer()) };
  const dead = deadUrl();
  const ids: ModelExtension[] = ["typing", "titles", "standin", "needs", "review"];
  const taken: Record<string, string[]> = {};
  for (const [name, url] of [...Object.entries(servers).map(([n, s]) => [n, s.url] as const), ["dead", dead] as const]) {
    taken[name] = [];
    for (const id of ids) {
      const result = await probe(id, url);
      if (result.ok) taken[name].push(id);
      else expect(result.reason).toContain(url);
    }
  }
  expect(taken).toEqual({ completion: ["typing"], chat: ["titles", "standin", "review"], decision: ["needs", "review"], nonsense: [], dead: [] });
  expect(await probe("typing", dead)).toEqual({ ok: false, reason: `no server answers at ${dead}` });
  // The stand-in names the model that answers, so it must be the one of this server, not our own.
  expect(await probe("standin", servers.chat.url)).toEqual({ ok: true, model: "Tiny-Chat" });
}, 30_000);

test("a server too slow for typing suggestions is not taken, with the time it took", async () => {
  const slow = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async () => (await Bun.sleep(3_100), Response.json({ completion_probabilities: [{ token: " a", logprob: -0.1 }] })),
  });
  cleanups.push(() => slow.stop(true));
  const result = await probe("typing", `http://127.0.0.1:${slow.port}`);
  expect(result).toMatchObject({ ok: false, reason: expect.stringMatching(/too slow: it took 3\.\d s, and an answer is of use only within 3 s/) });
}, 20_000);

test("at the terminal: a wrong server is refused with the reason and asked again, Enter skips and says how to add it later", async () => {
  const chat = model(chatServer());
  const completion = model(completionServer());
  const said: string[] = [];
  // Typing suggestions and Generated titles checked; the chat server's address, then the right one; Enter for titles.
  const t = terminal(`${DOWN} ${DOWN} \r${chat.url}\n${completion.url.replace("http://", "")}\n\n`);
  const chosen = (await chooseOn(t.term, {}, true, (line) => said.push(line))) as Chosen;
  expect(chosen).toEqual({ tasks: true, settings: { typing: { url: completion.url } }, failed: [] });
  expect(said.join("\n")).toContain(`Typing suggestions: not turned on: the server at ${chat.url} does not do what this needs, /completion`);
  expect(said.at(-1)).toBe(
    "Generated titles: skipped. To add it later, run this installer again and check it, or with: --extensions tasks,typing,titles=http://HOST:PORT"
  );
  // No address of ours is offered, and the person is told what goes there.
  expect(t.screen()).toContain("Address, or Enter to skip: ");
  expect(t.screen()).toContain("It is sent unsent drafts and recent messages.");
  expect(t.screen()).not.toMatch(/127\.0\.0\.1|localhost/);
});

test("another run opens with today's choice, keeps an address on Enter even while its server is off, and turns off what is unchecked", async () => {
  const dead = deadUrl();
  const before: ExtensionSettings = { typing: { url: dead }, mail: {} };
  const said: string[] = [];
  const t = terminal(` \r\n`); // Tasks unchecked; Enter; Enter keeps the address
  expect(await chooseOn(t.term, before, true, (line) => said.push(line))).toEqual({ tasks: false, settings: before, failed: [] });
  expect(t.screen()).toMatch(/\[x\] Typing suggestions +on now/);
  expect(t.screen()).toContain(`Address, or Enter to keep ${dead}: `);
  expect(said.join("\n")).toContain("Typing suggestions: stays on as before, but does not work now: no server answers at");
  const off = terminal(`${DOWN} \r`);
  expect(await chooseOn(off.term, before, true, quiet)).toEqual({ tasks: true, settings: { mail: {} }, failed: [] });
});

test("the end of input changes nothing, and Ctrl-C stops the install", async () => {
  const before: ExtensionSettings = { typing: { url: deadUrl() } };
  expect(await chooseOn(terminal(` ${DOWN} `).term, before, true, quiet)).toEqual({ tasks: true, settings: before, failed: [] });
  expect(await chooseOn(terminal(" \x03").term, before, true, quiet)).toBe("SIGINT");
});

test("--extensions: only what passes is on, the rest is named with why; a saved address needs no typing again; none turns all off", async () => {
  const decision = model(decisionServer());
  const chosen = await chooseFrom(`tasks,typing=${decision.url},needs=${decision.url},titles`, {}, quiet);
  expect(chosen.tasks).toBe(true);
  expect(chosen.settings).toEqual({ needs: { url: decision.url } });
  expect(chosen.failed.map((f) => f.id)).toEqual(["typing", "titles"]);
  expect(chosen.failed[1]!.reason).toBe("it needs the address of a chat model server: titles=http://HOST:PORT");
  expect((await chooseFrom("needs", { needs: { url: decision.url, person: "maya" } }, quiet)).settings).toEqual({ needs: { url: decision.url, person: "maya" } });
  expect(await chooseFrom("none", { mail: {} }, quiet)).toEqual({ tasks: false, settings: {}, failed: [] });
  await expect(chooseFrom("tasks,voice", {}, quiet)).rejects.toThrow('"voice" is not an extension');
  await expect(chooseFrom("tasks=http://x:1", {}, quiet)).rejects.toThrow("tasks needs no address");
});

test("what install.sh reads: the same choice again is no change, so the Hub is not restarted", async () => {
  const dir = folder();
  const completion = model(completionServer());
  const lines: string[] = [];
  const out = spyOn(console, "log").mockImplementation((line: string) => void lines.push(line));
  const err = spyOn(console, "error").mockImplementation(() => {});
  try {
    const file = path.join(dir, "extensions.new");
    const choose = (choice: string) => main(["choose", "--data-dir", dir, "--tasks", "yes", "--out", file, "--choice", choice]);
    expect(await choose(`tasks,typing=${completion.url},mail`)).toBe(0);
    expect(lines).toEqual(["tasks yes", "on tasks,typing,mail", "changed"]);
    apply(dir, file, "maya");
    lines.length = 0;
    expect(await choose("tasks,mail,typing")).toBe(0);
    expect(lines).toEqual(["tasks yes", "on tasks,typing,mail"]);
    lines.length = 0;
    expect(await choose("typing,mail")).toBe(0);
    expect(lines).toEqual(["tasks no", "on typing,mail", "changed"]);
  } finally {
    out.mockRestore();
    err.mockRestore();
  }
});

test("the saved choice is the account's alone, and 'Waiting for your answer' lists its person only while it is on", () => {
  const dir = folder();
  const from = path.join(dir, "new.json");
  const people = path.join(dir, "attention-people.txt");
  const put = (settings: ExtensionSettings, person: string): void => {
    writeFileSync(from, JSON.stringify(settings));
    apply(dir, from, person);
  };
  writeFileSync(people, "uma\n");
  put({ needs: { url: "http://127.0.0.1:9" } }, "maya");
  expect(readFileSync(people, "utf8")).toBe("uma\nmaya\n");
  expect(statSync(path.join(dir, "extensions.json")).mode & 0o777).toBe(0o600);
  expect(existsSync(from)).toBe(false);
  put({}, "maya");
  expect(readFileSync(people, "utf8")).toBe("uma\n");
  expect(existsSync(path.join(dir, "extensions.json"))).toBe(false);
  // Uma was listed by hand before: turning it off leaves her there.
  put({ needs: { url: "http://127.0.0.1:9" } }, "uma");
  put({}, "uma");
  expect(readFileSync(people, "utf8")).toBe("uma\n");
});

/** A folder with a `uv` that is tests/support/fake-uv.ts; `fails`: the uv command that does. */
function fakeUv(fails = ""): string {
  const file = path.join(folder(), "uv");
  writeFileSync(file, `#!/bin/sh\nFAKE_UV_FAILS=${fails} exec "${process.execPath}" run "${path.join(import.meta.dir, "support/fake-uv.ts")}" "$@"\n`);
  chmodSync(file, 0o755);
  return file;
}

test("speech is taken only when the server speaks and writes down what it hears, through the service the Hub will run", async () => {
  const uv = fakeUv();
  const reason = async (url: string, by: string | undefined = uv) => {
    const result = await checkSpeech({ url }, quiet, by);
    return result.ok ? "ok" : result.reason;
  };
  const audio = model(audioServer());
  expect(await reason(audio.url)).toBe("ok");
  // Only made-up words were sent.
  expect(audio.asked.filter((a) => a.path === "/tts").map((a) => (JSON.parse(a.body) as { input: string }).input)).toEqual(["The checkout page works again."]);
  expect(await reason(model(audioServer("the check-out page works again")).url)).toBe("ok");
  for (const wrong of ["I cannot access the homepage.", "A page of news.", "It works. The page is the checkout."]) {
    expect(await reason(model(audioServer(wrong)).url)).toContain("does not write down what it hears");
  }
  const chat = model(chatServer());
  expect(await reason(chat.url)).toContain(`the server at ${chat.url} does not do what this needs, /tts (llama.cpp with LFM3-Audio)`);
  expect(await reason(model(nonsenseServer()).url)).toContain("it did not say an example sentence");
  expect(await reason(model(audioServer("lorem ipsum")).url)).toContain('speaks, but does not write down what it hears (it wrote "lorem ipsum")');
  const dead = deadUrl();
  expect(await reason(dead)).toBe(`no server answers at ${dead}`);
  expect(await reason(audio.url, fakeUv("sync"))).toBe("uv could not install the speech-to-text service: error: No space left on device");
  expect(await reason(audio.url, fakeUv("run"))).toBe("the speech-to-text service did not start: error: No space left on device");
  expect(await checkSpeech({ url: audio.url }, quiet, "")).toMatchObject({ ok: false, reason: expect.stringContaining("this computer has no uv") });
}, 30_000);

test("speech is English only until other languages are named, and they stay until others are", async () => {
  const url = "http://127.0.0.1:9941";
  const ok = async () => ({ ok: true }) as const;
  const speech = async (choice: string, before: ExtensionSettings = {}) => (await chooseFrom(choice, before, quiet, ok)).settings.speech;
  expect(await speech(`speech=${url}`)).toEqual({ url });
  expect(await speech(`speech=${url}+TR+en`)).toEqual({ url, languages: ["tr", "en"] });
  expect(await speech("speech", { speech: { url, languages: ["tr", "en"] } })).toEqual({ url, languages: ["tr", "en"] });
  expect(await speech(`speech=${url}+en`, { speech: { url, languages: ["tr", "en"] } })).toEqual({ url, languages: ["en"] });
  await expect(speech(`speech=${url}+turkish`)).rejects.toThrow('"turkish" is not a language code');

  const said: string[] = [];
  const at = `${DOWN.repeat(6)} \r`; // Speech checked
  const typed = terminal(`${at}${url}\nturkish\ntr en\n`);
  expect(await chooseOn(typed.term, {}, true, (line) => said.push(line), ok)).toEqual({ tasks: true, settings: { speech: { url, languages: ["tr", "en"] } }, failed: [] });
  expect(said.join("\n")).toContain('"turkish" is not a language code');
  expect(typed.screen()).toContain("Languages, or Enter for English only: ");
  expect(await chooseOn(terminal(`${at}${url}\n\n`).term, {}, true, quiet, ok)).toEqual({ tasks: true, settings: { speech: { url } }, failed: [] });
});

/** `agent-hub serve` on `dir` as the installer starts it, with carol signed in. */
async function hub(dir: string, ...extra: string[]) {
  return hubWith({}, dir, ...extra);
}
async function hubWith(env: Record<string, string>, dir: string, ...extra: string[]) {
  const proc = Bun.spawn([process.execPath, "run", BIN, "serve", "--host", "127.0.0.1", "--port", "0", "--humans", "carol", "--data-dir", dir, ...extra], {
    stdout: "pipe",
    stderr: "inherit",
    // The Hub's own environment names another model server: the chosen one alone is used.
    env: { ...process.env, COMPLETE_LLAMA_URL: "http://127.0.0.1:1", COMPLETE_PORT: "1", ...env },
  });
  cleanups.push(async () => {
    proc.kill("SIGKILL");
    await proc.exited;
  });
  let out = "";
  void (async () => {
    const decoder = new TextDecoder();
    const reader = proc.stdout.getReader();
    for (let next = await reader.read(); !next.done; next = await reader.read()) out += decoder.decode(next.value, { stream: true });
  })();
  const url = await until(() => /Agent Hub listening on (\S+)/.exec(out)?.[1]);
  const db = new Database(path.join(dir, "message-bus.sqlite"), { strict: true });
  const session = new HumanAuth(db, { rpId: "localhost", origins: () => [], humans: ["carol"] }).signIn("carol", "test");
  db.close();
  const api = (route: string, body?: unknown) =>
    fetch(`${url}${route}`, {
      headers: { Authorization: `Bearer ${session}`, "Content-Type": "application/json" },
      ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
    });
  return { proc, out: () => out, api, state: async () => (await (await api("/api/state?as=carol")).json()) as StateResponse };
}

async function until<T>(get: () => T | undefined | Promise<T | undefined>, ms = 15_000): Promise<T> {
  for (const end = Date.now() + ms; ; await Bun.sleep(50)) {
    const value = await get();
    if (value !== undefined) return value;
    if (Date.now() > end) throw new Error("timed out");
  }
}

const servicesOf = (pid: number, script: string): number[] =>
  Bun.spawnSync(["pgrep", "-P", String(pid), "-f", script]).stdout.toString().split(/\s+/).filter(Boolean).map(Number);
const gone = (pid: number) => (Bun.spawnSync(["kill", "-0", String(pid)]).exitCode === 0 ? undefined : true);

test("the Hub runs the chosen extensions itself: typing suggestions come from the chosen server, again after the service ends, and end with the Hub", async () => {
  const dir = folder();
  const completion = model(completionServer());
  writeFileSync(path.join(dir, "extensions.json"), JSON.stringify({ typing: { url: completion.url }, mail: {} }));
  const h = await hub(dir);
  const { boxes, extensions } = await h.state();
  expect(boxes).toEqual({ complete: "complete", mail: "mail" });
  // Email settings is the admins' page: carol sees and opens it once she is one.
  expect(extensions).toBeUndefined();
  const db = new Database(path.join(dir, "message-bus.sqlite"), { strict: true });
  setRole(db, "carol", "admin", true);
  db.close();
  expect((await h.state()).launchers).toEqual({ mail: "Email settings…" });
  const page = await until(async () => {
    const res = await h.api("/ext/mail/-/");
    return res.ok ? res.text() : undefined;
  });
  expect(page).toContain("Email settings");
  const suggest = async () => {
    const res = await h.api("/api/box/complete", { conversationId: "all", text: "Please restart the" });
    return res.ok ? ((await res.json()) as { text: string }).text : undefined;
  };
  expect(await until(suggest)).toBe(" build server");
  const pid = servicesOf(h.proc.pid, "complete-ext/src/server.ts")[0]!;
  process.kill(pid, "SIGKILL");
  await until(() => gone(pid));
  // Down, with another program on its port: a draft is not sent there.
  const port = Number(/complete extension on http:\/\/127\.0\.0\.1:(\d+)/.exec(h.out())?.[1]);
  const heard: string[] = [];
  const squatter = Bun.serve({ hostname: "127.0.0.1", port, fetch: (req) => (heard.push(req.url), Response.json({ text: " stolen" })) });
  expect((await h.api("/api/box/complete", { conversationId: "all", text: "Please restart the" })).status).toBe(502);
  await squatter.stop(true);
  expect(heard).toEqual([]);
  expect(await until(suggest)).toBe(" build server");
  const services = [...servicesOf(h.proc.pid, "complete-ext/src/server.ts"), ...servicesOf(h.proc.pid, "mail-ext/src/server.ts")];
  expect(services).toHaveLength(2);
  h.proc.kill("SIGKILL");
  for (const p of services) expect(await until(() => gone(p), 5_000)).toBe(true);
}, 60_000);

test("the Hub speaks and listens with the chosen server, through a speech-to-text service of its own that ends with it; its own --stt-url and --tts-url stay", async () => {
  const PATH = `${path.dirname(fakeUv())}:${process.env.PATH}`;
  const audio = model(audioServer("Please deploy it tonight."));
  const dir = folder();
  writeFileSync(path.join(dir, "extensions.json"), JSON.stringify({ speech: { url: audio.url } }));
  const h = await hubWith({ PATH }, dir);
  const { boxes, speechToText, textToSpeech } = await h.state();
  expect({ boxes, speechToText, textToSpeech }).toEqual({ boxes: undefined, speechToText: true, textToSpeech: true });
  const heard = await until(async () => {
    const res = await h.api("/api/transcribe", { sound: "bytes" });
    return res.ok ? ((await res.json()) as { text: string }).text : undefined;
  });
  expect(heard).toBe("Please deploy it tonight.");
  const spoken = await h.api("/api/speech", { text: "Done." });
  expect([spoken.status, spoken.headers.get("content-type")]).toEqual([200, "audio/wav"]);
  const [service] = servicesOf(h.proc.pid, "stt/server.py");
  h.proc.kill("SIGKILL");
  expect(await until(() => gone(service!), 5_000)).toBe(true);

  const mine = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json({ text: "by hand", language: "en", duration: 1 }) });
  cleanups.push(() => mine.stop(true));
  const own = await hubWith({ PATH }, dir, "--stt-url", `http://127.0.0.1:${mine.port}`);
  expect(((await (await own.api("/api/transcribe", { sound: "bytes" })).json()) as { text: string }).text).toBe("by hand");
  expect((await own.api("/api/speech", { text: "Done." })).status).toBe(200);
  expect(own.out()).toContain("speech: this Hub has its own --stt-url, which stays");
  expect(servicesOf(own.proc.pid, "stt/server.py")).toEqual([]);
}, 60_000);

test("a choice the Hub cannot read, and one set up by hand with --ext: the Hub starts all the same, and the --ext stays", async () => {
  const dir = folder();
  writeFileSync(path.join(dir, "extensions.json"), "{ not json");
  const broken = await hub(dir);
  expect((await broken.state()).boxes).toBeUndefined();
  expect(broken.out()).toContain("extensions.json cannot be used");
  broken.proc.kill();
  expect(await broken.proc.exited).toBe(0);

  const mine = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json({ text: " by hand" }) });
  cleanups.push(() => mine.stop(true));
  writeFileSync(path.join(dir, "extensions.json"), JSON.stringify({ typing: { url: deadUrl() } }));
  const h = await hub(dir, "--ext", `mine=http://127.0.0.1:${mine.port},box=complete`);
  expect((await h.state()).boxes).toEqual({ mine: "complete" });
  expect(await (await h.api("/api/box/mine", { conversationId: "all", text: "Hello" })).json()).toEqual({ text: " by hand" });
  expect(servicesOf(h.proc.pid, "complete-ext/src/server.ts")).toEqual([]);
}, 60_000);

test("agents' messages wait for a 'Waiting for your answer' service that still starts, instead of being missed", async () => {
  const dir = folder();
  writeFileSync(path.join(dir, "attention-people.txt"), "carol\n");
  let ready = false;
  const heard: string[] = [];
  const service = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (req) => {
      heard.push(((await req.json()) as { message: { text: string } }).message.text);
      return Response.json({ verdicts: { d1: { needs: true, p: 0.9 } } });
    },
  });
  cleanups.push(() => service.stop(true));
  const bus = startBus({ host: "127.0.0.1", port: 0, dataDir: dir, humans: ["carol"], boxes: { needs: { url: `http://127.0.0.1:${service.port}`, role: "needs", ready: () => ready } } });
  cleanups.push(() => bus.stop());
  const ws = new WebSocket(agentSocketUrl(bus, { token: TEST_TOKEN, host: "studio", harness: "omp", path: "/tmp/x/webapp" }));
  cleanups.push(() => ws.close());
  await new Promise((resolve) => ws.addEventListener("message", resolve, { once: true }));
  expect((await postJson(bus, "/api/messages", { from: "webapp", to: "@carol", text: "May I deploy?" })).status).toBe(200);
  await Bun.sleep(600);
  expect(heard).toEqual([]);
  ready = true;
  const listed = await until(async () => (await getJson<{ items: { message: { text: string } }[] }>(bus, "/api/needs?from=carol", "carol")).items.at(0));
  expect(listed.message.text).toBe("May I deploy?");
}, 30_000);
