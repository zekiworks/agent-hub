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
  const at = (minutes: number) => (JSON.parse(presence.frame(start + minutes * MINUTE)) as Extract<ViewerServerFrame, { type: "presence" }>).people;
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
  const people = () => frames.filter((f) => f.type === "presence").at(-1)?.people;
  const until = async (done: () => boolean) => {
    for (const end = Date.now() + 5000; !done(); await Bun.sleep(10)) if (Date.now() > end) throw new Error(JSON.stringify(frames.slice(-3)));
  };
  const seen = async () => {
    const { participants } = (await (await fetch(`${hub.url}/api/state`, { headers: hub.as("maya") })).json()) as { participants: Participant[] };
    return participants.find((p) => p.id === "bob")!.lastSeenAt;
  };
  await post(hub, "/api/messages", "bob", { from: "bob", to: "@maya", text: "hello" });
  await until(() => people()?.bob !== undefined);
  expect(await seen()).toBeGreaterThan(0);
  await post(hub, "/api/settings", "bob", { from: "bob", key: "showPresence", value: false });
  await until(() => people() !== undefined && !("bob" in people()!));
  expect(people()!.maya).toBeDefined();
  expect(await seen()).toBe(0);
  ws.close();
});
