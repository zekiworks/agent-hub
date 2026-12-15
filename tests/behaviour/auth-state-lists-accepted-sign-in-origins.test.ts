// The Hub tells an installer, over its signed-out auth state, exactly which origins passkey sign-in accepts.
import { afterEach, expect, test } from "bun:test";
import { startHub, type TestHub } from "../support/hub";

let hub: TestHub | undefined;
afterEach(async () => {
  await hub?.stop();
  hub = undefined;
});

/** Every top-level array-of-strings field of the signed-out `/api/auth/state`, as sorted lists. */
async function stringLists(h: TestHub): Promise<string[][]> {
  const res = await fetch(`${h.url}/api/auth/state`);
  expect(res.status).toBe(200);
  const body = (await res.json()) as Record<string, unknown>;
  return Object.values(body)
    .filter((v): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string"))
    .map((v) => [...v].sort());
}

test("auth state names the configured sign-in origin behind a proxy_case217", async () => {
  hub = startHub({ humans: ["maya"], auth: { rpId: "hub.example.test", origins: ["https://hub.example.test"] } });
  expect(await stringLists(hub)).toContainEqual(["https://hub.example.test"]);
});

test("auth state names the origin of the port the Hub actually bound_case217", async () => {
  hub = startHub({ humans: ["maya"] });
  const port = new URL(hub.url).port;
  expect(port).not.toBe("0");
  expect(await stringLists(hub)).toContainEqual([`http://localhost:${port}`]);
});
