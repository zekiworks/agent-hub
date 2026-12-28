// Whether a person is there is seen before writing to or calling them (Ümit #47189): a dot before their name in the People
// list, among members, in the @ menu and over their DM, where it is said in words too. Who does not show it has none.
import { afterAll, expect } from "bun:test";
import type { ViewerServerFrame } from "@agent-bus/protocol";
import type { WebSocketRoute } from "playwright-core";
import { browserTest, openSite } from "../support/browser";
import { post, startHub } from "../support/hub";

// 3 s after they left somebody is away, 7 s after it offline: a page in front says so every 30 s only.
const hub = startHub({ humans: ["maya", "bob", "cem"], presence: { onlineMs: 3000, awayMs: 7000, checkMs: 100 } });
afterAll(() => hub.stop());

browserTest("people's dots follow as they come, leave and stay away, in words over their DM; switched off they are gone at once, and no frame tells", async () => {
  const room = (await post(hub, "/api/messages", "maya", { from: "maya", to: "#harbour", text: "the harbour room" })).conversation.id;
  await post(hub, `/api/conversations/${room}/members`, "maya", { from: "maya", ids: ["bob"] });
  const dm = (await post(hub, "/api/messages", "maya", { from: "maya", to: "@bob", text: "hello" })).conversation.id;

  const { page, context, errors } = await openSite(hub, { human: "maya", hash: `#/c/${encodeURIComponent(dm)}` });
  const frames: string[] = [];
  const ws = new WebSocket(`${hub.url.replace("http", "ws")}/ws/viewer`);
  ws.onopen = () => ws.send(JSON.stringify({ type: "auth", session: hub.session("cem") }));
  ws.onmessage = ({ data }) => (JSON.parse(String(data)) as ViewerServerFrame).type === "presence" && void frames.push(String(data));
  const shot = async (name: string) => void (process.env.SHOTS && (await page.screenshot({ path: `${process.env.SHOTS}/presence-${name}.png` })));
  try {
    const inList = page.locator("#people-list .person-row", { hasText: "bob" }).locator(".person-dot");
    const overDm = page.locator("#conv-menu-btn > .person-dot");
    const words = page.locator("#conv-presence");
    // In the list and over the DM: a closed dialog keeps its rows, out of sight.
    const says = (label: string) =>
      page.waitForFunction(
        (label) => {
          const dots = [...document.querySelectorAll<HTMLElement>('[data-presence="bob"]')].filter((dot) => dot.offsetParent);
          return dots.length === 2 && dots.every((dot) => (dot.getAttribute("aria-label") ?? "").startsWith(label));
        },
        label,
        { timeout: 12_000 },
      );

    // Never here: offline, with no time to tell.
    await says("Offline");
    expect(await inList.getAttribute("class")).toContain("dot-off");

    const bob = await openSite(hub, { human: "bob" });
    await says("Online");
    expect(await words.innerText()).toBe("Online");
    expect(await overDm.getAttribute("class")).toContain("dot-on");
    await shot("online");
    // On a phone too, where the bar over the messages is low.
    const size = page.viewportSize()!;
    await page.setViewportSize({ width: 390, height: 780 });
    await words.waitFor();
    await shot("phone");
    await page.setViewportSize(size);
    await bob.context.close();
    await says("Away for 1 minute");
    expect(await words.innerText()).toBe("Away for 1 minute");
    expect(await inList.getAttribute("class")).toContain("dot-away");
    await shot("away");
    await says("Last seen at ");
    expect(await words.innerText()).toMatch(/^Last seen at \d\d:\d\d/);
    await shot("offline");

    // The @ menu, and the room's members.
    await page.evaluate((id) => void (location.hash = `#/c/${encodeURIComponent(id)}`), room);
    await page.getByText("the harbour room").first().waitFor();
    expect(await words.isVisible()).toBe(false);
    expect(await overDm.count()).toBe(0);
    await page.locator("#message-input, #compose-input, textarea").filter({ visible: true }).first().pressSequentially("@bo");
    await page.locator(".mention-item", { hasText: "@bob" }).locator(".person-dot.dot-off").waitFor({ timeout: 5_000 });
    await shot("mention");
    await page.keyboard.press("Escape");
    await page.locator("#conv-more-btn").click();
    await page.getByRole("menuitem", { name: "People and agents, settings…" }).click();
    await page.locator("#conv-dialog .member-chip", { hasText: "bob" }).locator(".person-dot.dot-off").waitFor({ timeout: 5_000 });
    await shot("members");
    await page.keyboard.press("Escape");
    await page.evaluate((id) => void (location.hash = `#/c/${encodeURIComponent(id)}`), dm);

    // Bob comes back and switches it off: gone from the page already open, though he is here.
    const again = await openSite(hub, { human: "bob" });
    await says("Online");
    await again.page.locator("#settings-btn").click();
    const other = await openSite(hub, { human: "bob" });
    const links: WebSocketRoute[] = [];
    let cut = false;
    await other.page.routeWebSocket(/\/ws\/viewer/, (ws) => {
      if (cut) return void ws.close();
      ws.connectToServer();
      links.push(ws);
    });
    await other.page.reload();
    await other.page.locator("#settings-btn").click();
    const switchThere = other.page.getByRole("checkbox", { name: "Show others when I'm online" });
    expect(await switchThere.isChecked()).toBe(true);
    await again.page.getByRole("checkbox", { name: "Show others when I'm online" }).uncheck();
    await page.waitForFunction(() => document.querySelector("#conv-presence")!.textContent === "" && [...document.querySelectorAll('[data-presence="bob"]')].every((d) => d.classList.contains("dot-hidden") && !d.getAttribute("aria-label")), undefined, { timeout: 5_000 });
    await shot("hidden");
    // Settings open on his other device follow, and say so after a reconnect as well (Codex #47259).
    await other.page.waitForFunction(() => !document.querySelector<HTMLInputElement>("#show-presence")!.checked, undefined, { timeout: 5_000 });
    // Without a connection nobody is said to be here.
    const maya = other.page.locator('#people-list [data-presence="maya"]');
    await maya.and(other.page.locator(".dot-on, .dot-away, .dot-off")).waitFor({ timeout: 5_000 });
    cut = true;
    await links.at(-1)!.close();
    await maya.and(other.page.locator(".dot-hidden")).waitFor({ state: "attached", timeout: 5_000 });
    const told = frames.length;
    expect(frames.at(-1)).not.toContain("bob");
    await again.page.mouse.move(200, 200);
    await Bun.sleep(4000);
    expect(frames.slice(told - 1).some((f) => f.includes("bob"))).toBe(false);
    await again.page.getByRole("checkbox", { name: "Show others when I'm online" }).check();
    await page.waitForFunction(() => document.querySelector("#conv-presence")!.textContent !== "", undefined, { timeout: 5_000 });
    cut = false;
    await other.page.waitForFunction(() => document.querySelector<HTMLInputElement>("#show-presence")!.checked, undefined, { timeout: 20_000 });
    expect(await maya.getAttribute("class")).not.toContain("dot-hidden");
    expect([...errors, ...again.errors, ...other.errors]).toEqual([]);
    await again.context.close();
    await other.context.close();
  } finally {
    ws.close();
    await context.close();
  }
}, 90_000);
