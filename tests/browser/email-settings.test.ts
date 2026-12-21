// Email settings in Tools (Can #37896): the Hub's owner has Tools → Email settings…, the mail bridge's own page in the
// Workspace; anyone else has no such item. Until keys scoped to one page exist (Codex #37956, #37465.20), the Hub opens
// that page only with an owner's own session, which a frame cannot send: the owner sees why it is not there yet, and
// the bridge never hears of the frame's request.
import { afterAll, beforeAll, expect } from "bun:test";
import { Database } from "bun:sqlite";
import path from "node:path";
import { setRole } from "../../packages/server/src/auth";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { startHub, type TestHub } from "../support/hub";

const SHOTS = process.env.EMAIL_SETTINGS_SHOTS;
let hub: TestHub;
let bridge: ReturnType<typeof Bun.serve>;
const heard: string[] = [];

beforeAll(() => {
  bridge = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (req) => {
      heard.push(new URL(req.url).pathname);
      return new Response("<h1>Email settings</h1>", { headers: { "Content-Type": "text/html" } });
    },
  });
  const url = `http://127.0.0.1:${bridge.port}`;
  hub = startHub({
    humans: ["can", "carol"],
    boxes: { mail: { url, role: "mail" } },
    extensions: { mail: url },
    launchers: { mail: "Email settings…" },
    extensionPosts: ["mail"],
    extensionOwners: ["mail"],
  });
  const roles = new Database(path.join(hub.dataDir, "message-bus.sqlite"));
  setRole(roles, "can", "owner", true);
  roles.close();
});

afterAll(async () => {
  await closeBrowser();
  await hub.stop();
  bridge.stop(true);
});

browserTest("The Hub's owner finds Email settings in Tools, which says it opens once keys scoped to one page exist; anyone else has no such item", async () => {
  const owner = await openSite(hub, { human: "can", width: 1280 });
  try {
    await owner.page.getByRole("button", { name: "Tools" }).click();
    await owner.page.getByRole("menuitem", { name: "Email settings…" }).click();
    const frame = owner.page.frameLocator("iframe[title='Email settings…']");
    await frame.getByText("does not open here yet: it will once keys scoped to one page exist").waitFor({ timeout: 15_000 });
    expect(await frame.getByRole("heading", { name: "Email settings" }).count()).toBe(0);
    expect(heard).toEqual([]);
    if (SHOTS) await owner.page.screenshot({ path: path.join(SHOTS, "email-settings-1280.png") });
  } finally {
    await owner.context.close();
  }

  const other = await openSite(hub, { human: "carol", width: 1280 });
  try {
    await other.page.getByRole("button", { name: "Tools" }).click();
    await other.page.getByRole("menu").waitFor();
    expect(await other.page.getByRole("menuitem", { name: "Email settings…" }).count()).toBe(0);
  } finally {
    await other.context.close();
  }
}, 60_000);
