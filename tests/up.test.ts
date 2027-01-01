import { expect, test } from "bun:test";
import type { Participant } from "@agent-bus/protocol";
import { planUp } from "../packages/cli/src/up";

const NOW = Date.parse("2026-11-15T09:00:00Z");
const DAY = 86_400_000;

function agent(id: string, extra: Partial<Participant> = {}): Participant {
  return {
    id,
    kind: "agent",
    harness: "omp",
    host: "bariton",
    path: `/home/x/code/${id}`,
    online: false,
    connections: 0,
    lastSeenAt: NOW - DAY,
    settings: {},
    ...extra,
  };
}

test("agent-bus up: this machine's resumable agents, each in its folder, once; the rest named with the reason", () => {
  const participants: Participant[] = [
    agent("logic"),
    agent("personal-assistant", { harness: "pi" }),
    agent("compactor", { host: "Bariton.lan" }), // same machine, other spelling
    agent("hilde"), // already has a window
    agent("old-test", { lastSeenAt: NOW - 30 * DAY, quitAt: NOW - 30 * DAY }), // its session was quit on purpose
    agent("holiday", { lastSeenAt: NOW - 20 * DAY }), // lost to a shutdown 20 days ago: still to restore
    agent("busy", { online: true, connections: 1 }), // running now, wherever its window is
    agent("gone"), // folder deleted
    agent("agent-hub@bariton", { harness: "opencode" }),
    agent("mac-agent", { host: "macbook-pro-2.home" }), // other machine: not listed at all
    agent("hosted", { harness: "kimi", path: undefined, hosted: { person: "can", tool: "Kimi Code" } }), // agent-hub acp
    agent("grading", { harness: "hermes", path: undefined, host: "bariton" }),
    { id: "can", kind: "human", online: false, connections: 0, lastSeenAt: NOW, settings: {} },
  ];
  const plan = planUp(participants, [{ name: "hd", path: "/home/x/code/hilde" }], {
    host: "bariton",
    now: NOW,
    exists: (p) => !p.endsWith("/gone"),
    real: (p) => p,
  });
  expect(plan.start).toEqual([
    { id: "compactor", path: "/home/x/code/compactor", command: "omp -c" },
    { id: "holiday", path: "/home/x/code/holiday", command: "omp -c" },
    { id: "logic", path: "/home/x/code/logic", command: "omp -c" },
    { id: "personal-assistant", path: "/home/x/code/personal-assistant", command: "pi -c" },
  ]);
  expect(Object.fromEntries(plan.skipped.map((s) => [s.id, s.why]))).toEqual({
    "agent-hub@bariton": "opencode harness: start it yourself",
    busy: "running now",
    gone: "/home/x/code/gone is missing",
    grading: "no folder",
    hilde: "already has a window in its folder",
    hosted: "runs in Agent Hub, which brings it back by itself (agent-hub acp list)",
    "old-test": "closed on purpose 30 days ago",
  });
});

test("agent-bus up: a window in the same folder through a symlink counts as there", () => {
  const plan = planUp([agent("turkce", { path: "/home/x/T7/turkce" })], [{ name: "tr", path: "/mnt/t7/turkce" }], {
    host: "bariton",
    now: NOW,
    exists: () => true,
    real: (p) => p.replace("/home/x/T7", "/mnt/t7"),
  });
  expect(plan.start).toEqual([]);
});
