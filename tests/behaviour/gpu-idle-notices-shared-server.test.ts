// A GPU serving shared inference (model loaded, requests with quiet gaps between them) does not tell its subscribers
// it is idle after every gap; a GPU that really became free is still announced.
import { afterEach, expect, jest, test } from "bun:test";
import { post, startHub, type TestHub } from "../support/hub";

const GPU = "GPU-aaaa1111-2222-3333-4444-555566667777";
const LOADED_MIB = 40_000;

/** What runs on the GPU, as gpudash lists it: a model server (with or without the endpoint it answers on), a training job. */
type Process = { command: string; endpoints?: string[] };
const SERVER_WITH_ENDPOINT: Process = { command: "vllm serve Qwen/Qwen3-32B --port 8000", endpoints: ["http://host1:8000"] };
const SERVER: Process = { command: "vllm serve Qwen/Qwen3-32B --port 8000" };
const TRAINING: Process = { command: "python train.py --epochs 3" };

let hub: TestHub | undefined;
afterEach(async () => {
  await hub?.stop();
  hub = undefined;
  jest.useRealTimers();
});

/**
 * A Hub on a simulated clock, fed one gpudash-shaped report of host1's GPU 2 every 30 s (the Hub's own feed
 * interval), with carol subscribed to free GPUs. `run(minutes, …)` lets that much time pass.
 */
async function gpuHub() {
  jest.useFakeTimers({ now: Date.parse("2026-11-10T08:00:00Z") });
  const h = startHub({ humans: ["carol"] });
  hub = h;
  /** One report: utilization in percent, memory in use (MiB) and the process holding it. */
  const report = async (utilization: number, memoryUsed: number, process?: Process) => {
    await post(h, "/api/observations", "carol", {
      host: "host1",
      at: Date.now(),
      gpus: [{ uuid: GPU, index: 2, model: "RTX PRO 6000", memoryTotal: 97_887, memoryUsed, utilization }],
      processes: process ? [{ gpuUuid: GPU, pid: 4242, memory: memoryUsed, ...process }] : [],
    });
  };
  const run = async (minutes: number, utilization: number, memoryUsed: number, process?: Process) => {
    for (let i = 0; i < minutes * 2; i++) {
      await report(utilization, memoryUsed, process);
      jest.advanceTimersByTime(30_000);
    }
  };
  await report(0, 0); // the GPU is known once gpudash reported it
  await post(h, "/api/subscriptions", "carol", { from: "carol" });
  /**
   * What carol has been told about the GPU: the Hub's notices reach her in her conversation with its @system agent
   * (with @resources on older Hubs).
   */
  const notices = async (): Promise<string[]> => {
    const texts: string[] = [];
    for (const sender of ["@system", "@resources"]) {
      const res = await fetch(`${h.url}/api/history?from=carol&to=${encodeURIComponent(sender)}&limit=500`, { headers: h.as("carol") });
      if (!res.ok) continue; // no such agent or no conversation with it: told nothing there
      const { messages } = (await res.json()) as { messages: { text: string }[] };
      texts.push(...messages.map((m) => m.text).filter((t) => /host1 GPU 2/.test(t)));
    }
    return texts;
  };
  return { run, notices };
}

// Ordinary shared inference for four hours: the model stays loaded, and every gap between requests is longer than
// the 15 quiet minutes that make a GPU worth announcing. At most one notice per hour, not one per gap.
const PATTERNS = [
  { name: "a one-minute request every 25 min", compute: 1, quiet: 24, requests: 9 },
  { name: "six minutes of requests every 35 min", compute: 6, quiet: 29, requests: 7 },
];
for (const { name, compute, quiet, requests } of PATTERNS) {
  for (const [listed, server] of [["with its endpoint", SERVER_WITH_ENDPOINT], ["without an endpoint", SERVER]] as const) {
    test(`a loaded model server serving ${name} (listed ${listed}) is not announced idle after every gap_case016`, async () => {
      const { run, notices } = await gpuHub();
      await run(20, 0, LOADED_MIB, server);
      for (let i = 0; i < requests; i++) {
        await run(compute, 70, LOADED_MIB, server);
        await run(quiet, 0, LOADED_MIB, server);
      }
      expect((await notices()).length).toBeLessThanOrEqual(4);
    }, 30_000);
  }
}

test("a GPU left empty after a long training job is announced to its subscribers_case016", async () => {
  const { run, notices } = await gpuHub();
  await run(120, 95, 60_000, TRAINING);
  await run(20, 0, 0);
  expect(await notices()).toHaveLength(1);
}, 30_000);
