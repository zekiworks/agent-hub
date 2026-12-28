// When a person counts as online, away or offline (Ümit #47189), and that who does not show it is told of nowhere.
import { afterAll, expect, test } from "bun:test";
import type { Participant, ViewerServerFrame } from "@agent-bus/protocol";
import type { BusContext } from "../packages/server/src/context";
import { Presence } from "../packages/server/src/presence";
import { post, startHub } from "./support/hub";

const MINUTE = 60_000;
const hub = startHub({ humans: ["maya", "bob"] });
afterAll(() => hub.stop());

test("in front in the last 5 minutes or in a call is online, in the last hour away; after a call the time counts from its end", () => {
  const last: Record<string, number | undefined> = { maya: 1_000_000 * MINUTE };
  const talking = new Set<string>();
  const ctx = {
    summary: { lastPresent: (person: string) => last[person] },
    hub: { people: () => ["maya", "bob"], tellPeople() {} },
    db: { getParticipant: () => ({ settings: {} }) },
  } as unknown as BusContext;
  const presence = new Presence(ctx, (person) => talking.has(person));
  const start = last.maya!;
  const at = (minutes: number) => (JSON.parse(presence.frame("bob", (presence as unknown as { people(now: number): object }).people(start + minutes * MINUTE) as never)) as Extract<ViewerServerFrame, { type: "presence" }>).people;
  try {
    expect(at(4.9)).toEqual({ maya: { state: "online" }, bob: { state: "offline" } });
    expect(at(5).maya).toEqual({ state: "away", since: start });
    expect(at(59).maya).toEqual({ state: "away", since: start });
    expect(at(60).maya).toEqual({ state: "offline", since: start });
    talking.add("maya");
    expect(at(200).maya).toEqual({ state: "online" });
    talking.clear();
    expect(at(204).maya).toEqual({ state: "online" });
    expect(at(206).maya).toEqual({ state: "away", since: start + 200 * MINUTE });
  } finally {
    presence.stop();
  }
});

test("whoever switches it off is left out for others, also as when they last wrote", async () => {
  const frames: ViewerServerFrame[] = [];
  const ws = new WebSocket(`${hub.url.replace("http", "ws")}/ws/viewer`);
  ws.onopen = () => ws.send(JSON.stringify({ type: "auth", session: hub.session("maya") }));
  ws.onmessage = ({ data }) => void frames.push(JSON.parse(String(data)));
  const last = () => frames.filter((f) => f.type === "presence").at(-1);
  const people = () => last()?.people;
  const until = async (done: () => boolean) => {
    for (const end = Date.now() + 5000; !done(); await Bun.sleep(10)) if (Date.now() > end) throw new Error(JSON.stringify(frames.slice(-3)));
  };
  const bob = async () => {
    const { participants } = (await (await fetch(`${hub.url}/api/state`, { headers: hub.as("maya") })).json()) as { participants: Participant[] };
    return participants.find((p) => p.id === "bob")!;
  };
  await post(hub, "/api/messages", "bob", { from: "bob", to: "@maya", text: "hello" });
  await until(() => people()?.bob !== undefined);
  expect((await bob()).lastSeenAt).toBeGreaterThan(0);
  const told = frames.length;
  await post(hub, "/api/settings", "bob", { from: "bob", key: "showPresence", value: false });
  await until(() => people() !== undefined && !("bob" in people()!));
  expect(people()!.maya).toBeDefined();
  expect(last()!.shown).toBe(true);
  // Nor does anything else say that he switched something just now (antigravity-benchmark #47260).
  expect(frames.slice(told).map((f) => f.type)).toEqual(["presence"]);
  expect((await bob()).lastSeenAt).toBe(0);
  expect((await bob()).settings).not.toHaveProperty("showPresence");
  // His own pages are told what it stands on, each time they connect too (Codex #47259).
  const own = new WebSocket(`${hub.url.replace("http", "ws")}/ws/viewer`);
  own.onopen = () => own.send(JSON.stringify({ type: "auth", session: hub.session("bob") }));
  own.onmessage = ({ data }) => void frames.push(JSON.parse(String(data)));
  await until(() => last()!.shown === false);
  own.close();
  ws.close();
});
