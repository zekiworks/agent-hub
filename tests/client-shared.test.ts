// The client modules the plugins share whose behaviour their own tests do not pin down: the held-message budget, the
// plugin bus URL, the hook socket between hook processes and their server, how held deliveries read, and the installers'
// owned-file writer.
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { HeldQueue, UnseenSeqs } from "../packages/client/src/held";
import { serveHookSocket } from "../packages/client/src/hook-socket";
import { writeOwnedFile } from "../packages/client/src/install";
import { pluginBusUrl, realFolder } from "../packages/client/src/runtime";
import { deliveryText, formatDelivery } from "../packages/client/src/tool";

let dir = "";

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "mb-client-test-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

test("a delivery held while the agent was offline says how old it is; a fresh one does not", () => {
  const conversation = { id: "g_1", kind: "group", addressed: ["alpha", "carol"], members: ["alpha", "carol"] } as never;
  const at = (minutesAgo: number) => ({ seq: 3, id: "m", conversationId: "g_1", from: "carol", fromKind: "human", text: "stop the run", files: [], createdAt: Date.now() - minutesAgo * 60_000, expiresAt: Date.now() + 60_000, receipts: [] });
  const text = (minutesAgo: number, held: boolean) =>
    formatDelivery({ type: "deliver", message: at(minutesAgo), conversation, replyTo: "@carol", wake: true, ...(held ? { held } : {}) } as never, []);
  expect(text(40, true).split("\n")[1]).toBe("(Held while you were offline: written 40 min ago, it may be out of date.)");
  expect(text(40, false)).not.toContain("Held while");
  // Held only across a short reconnect: nothing to warn about.
  expect(text(0, true)).not.toContain("Held while");
});

test("a woken delivery names the agents not woken, so the woken one decides who acts next; others keep the plain footer", () => {
  const conversation = { id: "g_1", kind: "group", addressed: [], members: ["alpha", "beta", "carol", "gamma"] } as never;
  const message = (wake?: string[]) => ({
    seq: 9, id: "m", conversationId: "g_1", from: "carol", fromKind: "human", text: "plan?", files: [], createdAt: Date.now(),
    expiresAt: Date.now() + 60_000, receipts: [{ to: "alpha" }, { to: "beta" }, { to: "gamma" }], ...(wake ? { wake } : {}),
  });
  const footer = (wake: string[] | undefined, woken: boolean) =>
    formatDelivery({ type: "deliver", message: message(wake), conversation, replyTo: "@{beta,carol,gamma}", wake: woken } as never, []).split("\n").at(-1);
  expect(footer(["alpha"], true)).toBe(
    "(You were woken for this; @beta, @gamma here were not. If it is for one of them rather than you, message-bus op=handoff, message_id 9, " +
      "`wake` naming them passes it on without a message (then leave it to them); if one of them should act on what you write, reply with `wake` naming them; " +
      "otherwise reply only if needed. message-bus reply, message_id 9 → @{beta,carol,gamma}.)"
  );
  const plain = "(Reply only if they need something from you: message-bus reply, message_id 9 → @{beta,carol,gamma}.)";
  expect(footer(["alpha", "beta", "gamma"], true)).toBe(plain); // nobody left to wake
  expect(footer(["beta"], false)).toBe(plain); // not woken: no routing duty
  expect(footer(undefined, true)).toBe(plain); // the old rule: everyone was woken
});

test("held texts go out oldest first within the budget, each delivery seen once; a long one is cut", () => {
  const seen: number[] = [];
  const unseen = new UnseenSeqs((seq) => seen.push(seq));
  const held = new HeldQueue(unseen);
  expect(held.take()).toBeUndefined();
  for (const seq of [1, 2, 3]) unseen.add(seq);
  held.push({ text: "a".repeat(5000), seq: 1, wake: true });
  held.push({ text: "b".repeat(5000), seq: 2, wake: false });
  held.push({ text: "receipt notice", wake: false });
  held.unshift({ text: "c".repeat(20_000), seq: 3, wake: true });

  const first = held.take() ?? "";
  expect(first).toStartWith("ccc");
  expect(first).toContain("(cut here; message-bus op=show message_id 3 for all of it)");
  expect(first.length).toBeLessThanOrEqual(9_500);
  expect(seen).toEqual([3]);
  expect(held.take()).toBe("a".repeat(5000)); // a and b together are over the budget
  expect(held.take()).toBe(`${"b".repeat(5000)}\n\nreceipt notice`);
  expect(held.take()).toBeUndefined();
  expect(seen).toEqual([3, 1, 2]);
  expect(unseen.seen(1)).toBe(false);
});

test("held wake deliveries can be taken alone; quiet ones and notices stay", () => {
  const unseen = new UnseenSeqs(() => {});
  const held = new HeldQueue(unseen);
  held.push({ text: "quiet", seq: 1, wake: false });
  held.push({ text: "wake", seq: 2, wake: true });
  held.push({ text: "notice", wake: false });
  expect(held.hasWake()).toBe(true);
  expect(held.takeWake().map((item) => item.text)).toEqual(["wake"]);
  expect(held.hasWake()).toBe(false);
  expect(held.takeWake()).toEqual([]);
  expect(held.take()).toBe("quiet\n\nnotice");
});

test("a plugin's bus URL: AGENT_HUB_URL (or the older AGENT_BUS_URL), else its config.json, else the local bus; folders resolve symlinks", () => {
  try {
    expect(pluginBusUrl(dir)).toBe("http://127.0.0.1:7800");
    writeFileSync(path.join(dir, "config.json"), JSON.stringify({ busUrl: " http://bus:7800// " }));
    expect(pluginBusUrl(dir)).toBe("http://bus:7800");
    process.env.AGENT_BUS_URL = "http://legacy:7800/";
    expect(pluginBusUrl(dir)).toBe("http://legacy:7800");
    process.env.AGENT_HUB_URL = "http://env:7800/";
    expect(pluginBusUrl(dir)).toBe("http://env:7800");
  } finally {
    delete process.env.AGENT_HUB_URL;
    delete process.env.AGENT_BUS_URL;
  }
  mkdirSync(path.join(dir, "real"));
  symlinkSync(path.join(dir, "real"), path.join(dir, "link"));
  expect(realFolder(path.join(dir, "link"))).toBe(realFolder(path.join(dir, "real")));
  expect(realFolder(path.join(dir, "missing"))).toBe(path.join(dir, "missing"));
});

/** Runs a hook process that relays its stdin to `socketPath` as is; returns what it prints. */
async function runHook(socketPath: string, input: string): Promise<string> {
  const module = path.join(import.meta.dir, "..", "packages", "client", "src", "hook-socket.ts");
  const code =
    `import { relayHook } from ${JSON.stringify(module)};\n` +
    `await relayHook('{"fallback":true}', (input) => ({ socketPath: ${JSON.stringify(socketPath)}, body: input }));\n`;
  const proc = Bun.spawn([process.execPath, "-e", code], { stdin: new TextEncoder().encode(input), stdout: "pipe" });
  return (await new Response(proc.stdout).text()).trim();
}

test("a hook relays its input to the server's socket and prints the answer; without the server, its fallback", async () => {
  const socketPath = path.join(dir, "hooks", "server.sock");
  expect(await runHook(socketPath, '{"event":"Stop"}')).toBe('{"fallback":true}');

  // A socket file left by a server that did not shut down cleanly is replaced.
  mkdirSync(path.dirname(socketPath));
  writeFileSync(socketPath, "");
  expect(await runHook(socketPath, '{"event":"Stop"}')).toBe('{"fallback":true}');

  const bodies: string[] = [];
  const hooks = serveHookSocket(socketPath, async (body) => {
    bodies.push(body);
    return { answer: JSON.parse(body).event };
  });
  try {
    expect(await runHook(socketPath, '{"event":"Stop"}')).toBe('{"answer":"Stop"}');
    expect(bodies).toEqual(['{"event":"Stop"}']);
  } finally {
    hooks.close();
  }
  expect(existsSync(socketPath)).toBe(false);
});

test("an attachment that cannot be downloaded still delivers the message, naming the file and the reason", async () => {
  const conversation = { id: "g_1", kind: "group", addressed: ["alpha", "carol"], members: ["alpha", "carol"] } as never;
  const file = { id: "f_1", name: "report.tar.gz", size: 10, mimeType: "application/gzip", sha256: "ab".repeat(32) };
  const message = { seq: 7, id: "m", conversationId: "g_1", from: "carol", fromKind: "human", text: "see the file", files: [file], createdAt: Date.now(), expiresAt: Date.now() + 60_000, receipts: [] };
  const conn = { id: "alpha", downloadFile: async () => Promise.reject(new Error("Download of report.tar.gz failed: HTTP 401")) } as never;
  const text = await deliveryText(conn, { type: "deliver", message, conversation, replyTo: "@carol", wake: true } as never);
  expect(text).toContain("see the file");
  expect(text).toContain("File: report.tar.gz not downloaded (Download of report.tar.gz failed: HTTP 401); message-bus op=show message_id 7 tries again");
});

test("--force moves a file aside without replacing an earlier backup, and says where it went", () => {
  const file = path.join(dir, "agent-bus");
  writeFileSync(`${file}.before-agent-bus`, "first backup\n");
  writeFileSync(file, "the person's own agent-bus\n");
  const log = spyOn(console, "log").mockImplementation(() => {});
  try {
    expect(() => writeOwnedFile(file, "# agent-bus install\n")).toThrow("not touching it");
    writeOwnedFile(file, "# agent-bus install\n", true);
    expect(log).toHaveBeenCalledWith(`Moved the existing ${file} to ${file}.before-agent-bus.1.`);
    // Ours now: replaced in place, no new backup.
    writeOwnedFile(file, "# agent-bus install again\n", true);
  } finally {
    log.mockRestore();
  }
  expect(readFileSync(`${file}.before-agent-bus`, "utf8")).toBe("first backup\n");
  expect(readFileSync(`${file}.before-agent-bus.1`, "utf8")).toBe("the person's own agent-bus\n");
  expect(existsSync(`${file}.before-agent-bus.2`)).toBe(false);
  expect(readFileSync(file, "utf8")).toBe("# agent-bus install again\n");
});

test("overlapping --force installs of one file take turns, also over a lock left by a killed run", async () => {
  for (const left of [undefined, "", "2147483646"]) {
    // No lock; an empty one (killed before its id was written); one whose process is gone.
    const folder = path.join(dir, `lock-${left === undefined ? "none" : left || "empty"}`);
    mkdirSync(folder);
    const file = path.join(folder, "agent-bus");
    const go = path.join(folder, "go");
    writeFileSync(`${file}.before-agent-bus`, "first backup\n");
    writeFileSync(file, "the person's own agent-bus\n");
    if (left !== undefined) writeFileSync(`${file}.agent-bus-lock`, left);
    const script = path.join(folder, "force.ts");
    writeFileSync(script, [
      `import { existsSync } from "node:fs";`,
      `import { writeOwnedFile } from ${JSON.stringify(path.resolve(import.meta.dir, "../packages/client/src/install"))};`,
      `const [file, go, n] = process.argv.slice(2);`,
      `process.stdout.write("ready\\n");`,
      `while (!existsSync(go)) Bun.sleepSync(1);`,
      `writeOwnedFile(file, "# agent-bus install " + n + "\\n", true);`,
    ].join("\n"));
    const children = Array.from({ length: 6 }, (_, n) =>
      Bun.spawn([process.execPath, script, file, go, String(n)], { stdout: "pipe", stderr: "pipe" }),
    );
    // All started and waiting, then released together.
    await Promise.all(children.map((child) => child.stdout.getReader().read()));
    writeFileSync(go, "");
    expect(await Promise.all(children.map((child) => child.exited))).toEqual([0, 0, 0, 0, 0, 0]);
    const backups = readdirSync(folder).filter((name) => name.startsWith("agent-bus.before-agent-bus")).sort();
    expect(backups.map((name) => readFileSync(path.join(folder, name), "utf8"))).toEqual(["first backup\n", "the person's own agent-bus\n"]);
    expect(readFileSync(file, "utf8")).toStartWith("# agent-bus install ");
    // No lock, takeover guard or half-published id left behind.
    expect(readdirSync(folder).filter((name) => name.includes("lock"))).toEqual([]);
  }
});
