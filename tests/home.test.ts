// hubHome and hubEnv: the Hub's folder and settings after the rename from agent-bus to agent-hub (1.0.1, Ümit #18182).
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { hubEnv } from "../packages/protocol/src/home";

let home = "";

beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "mb-home-test-"));
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
  delete process.env.AGENT_HUB_TEST_X;
  delete process.env.AGENT_BUS_TEST_X;
});

/** hubHome() in a process whose HOME is the temp folder (Bun reads the home folder once per process). */
function hubHomeIn(home: string): string {
  const module = path.join(import.meta.dir, "..", "packages", "protocol", "src", "home.ts");
  const res = Bun.spawnSync([process.execPath, "-e", `import { hubHome } from ${JSON.stringify(module)}; console.log(hubHome());`], {
    env: { ...process.env, HOME: home },
  });
  expect(res.exitCode).toBe(0);
  return res.stdout.toString().trim();
}

test("a new machine gets ~/.agent-hub", () => {
  expect(hubHomeIn(home)).toBe(path.join(home, ".agent-hub"));
});

test("a machine with only ~/.agent-bus keeps using it", () => {
  mkdirSync(path.join(home, ".agent-bus"));
  expect(hubHomeIn(home)).toBe(path.join(home, ".agent-bus"));
});

test("with both folders, ~/.agent-bus wins: a machine set up before 1.0.1 is never split across two", () => {
  mkdirSync(path.join(home, ".agent-bus"));
  mkdirSync(path.join(home, ".agent-hub"));
  expect(hubHomeIn(home)).toBe(path.join(home, ".agent-bus"));
});

test("AGENT_HUB_X wins over AGENT_BUS_X, which still works alone", () => {
  expect(hubEnv("TEST_X")).toBeUndefined();
  process.env.AGENT_BUS_TEST_X = "bus";
  expect(hubEnv("TEST_X")).toBe("bus");
  process.env.AGENT_HUB_TEST_X = "hub";
  expect(hubEnv("TEST_X")).toBe("hub");
  // Set but empty counts as set, as before the rename: the older name does not fill it in.
  process.env.AGENT_HUB_TEST_X = "";
  expect(hubEnv("TEST_X")).toBe("");
});
