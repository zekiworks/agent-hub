// The room's Call button (Ümit #43517): first in the bar and its only colour, an arrow to choose whom, Join with the
// call's time, and a phone on the room's tab and row while a call runs there.
import { afterAll, beforeAll, expect } from "bun:test";
import { chromium, type Browser, type Locator, type Page } from "playwright-core";
import { browserTest, chromePath } from "../support/browser";
import { connectAgent, post, startHub, type TestHub } from "../support/hub";

const GREEN = "rgb(93, 202, 165)";
let hub: TestHub;
let chrome: Browser;
let room = "";
let elsewhere = "";
let agents: Awaited<ReturnType<typeof connectAgent>>[] = [];
const stt = Bun.serve({ port: 0, fetch: () => Response.json({ text: "", language: "en", duration: 1 }) });
beforeAll(async () => {
  hub = startHub({ humans: ["can", "umit", "zarife"], calls: { lostMs: 1000 }, sttUrl: `http://127.0.0.1:${stt.port}` });
  if (!chromePath) return;
  chrome = await chromium.launch({ executablePath: chromePath, args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", "--autoplay-policy=no-user-gesture-required"] });
  agents = await Promise.all(["jack", "zeki"].map((name) => connectAgent(hub, name)));
  room = (await post(hub, "/api/messages", "can", { from: "can", to: "#decision-models_new", text: "which model decides" })).message.conversationId;
  await post(hub, `/api/conversations/${room}/members`, "can", { from: "can", ids: ["umit", "zarife", ...agents.map(({ id }) => id)] });
  elsewhere = (await post(hub, "/api/messages", "zarife", { from: "zarife", to: "#elsewhere", text: "another room" })).message.conversationId;
  for (const id of [room, elsewhere]) await post(hub, `/api/conversations/${id}/pin`, "zarife", { from: "zarife", pinned: true });
});
afterAll(async () => {
  for (const { connection } of agents) connection.close();
  await chrome?.close();
  await hub.stop();
  stt.stop(true);
});

async function open(person: string, at: string, width = 1280) {
  const phone = width <= 640;
  const context = await chrome.newContext({ viewport: { width, height: 800 }, isMobile: phone, hasTouch: phone, permissions: ["microphone"] });
  await context.addInitScript(
    ([session, me]) => {
      if (window !== window.top) return;
      localStorage.setItem("agent-bus.session", session!);
      localStorage.setItem("agent-bus.profile", me!);
      const ask = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
      const w = window as unknown as { asked: number };
      w.asked = 0;
      navigator.mediaDevices.getUserMedia = (c) => (w.asked++, ask(c));
    },
    [hub.session(person)!, person]
  );
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto(`${hub.url}/#/c/${at}`);
  await page.locator("#message-list .msg").first().waitFor({ timeout: 10_000 });
  return { page, context, errors, asked: () => page.evaluate(() => (window as unknown as { asked: number }).asked) };
}
const background = (el: Locator) => el.evaluate((e) => getComputedStyle(e).backgroundColor);
const callButton = (page: Page) => page.getByRole("button", { name: "Call people in this room", exact: true });
const joinButton = (page: Page) => page.getByRole("button", { name: "Join the call in this room", exact: true });
const arrow = (page: Page) => page.getByRole("button", { name: "Choose who to call" });
const ticks = (dialog: Locator) =>
  dialog.locator("label.new-thread-member").evaluateAll((all) =>
    all.filter((l) => (l as HTMLElement).offsetParent !== null && l.querySelector<HTMLInputElement>("input")!.checked).map((l) => l.textContent)
  );

browserTest("Call stands first in the bar, green and the only coloured button; settings and files are in ⋯", async () => {
  const { page, context, errors } = await open("can", room);
  try {
    await callButton(page).getByText("Call").waitFor({ timeout: 10_000 });
    const bar = page.locator(".conv-title-wrap ~ :not(#pane-btn) , .conv-call > button");
    const shown = await bar.evaluateAll((all) =>
      all
        .filter((el) => el instanceof HTMLButtonElement && el.offsetParent !== null)
        .map((el) => ({ id: el.id, left: el.getBoundingClientRect().left, color: getComputedStyle(el).backgroundColor }))
        .sort((a, b) => a.left - b.left)
    );
    expect(shown.map((b) => b.id)).toEqual(["conv-call-btn", "conv-call-who", "checklist-btn", "conv-search-btn", "conv-more-btn"]);
    expect(shown.map((b) => b.color === GREEN)).toEqual([true, true, false, false, false]);
    await page.locator("#conv-more-btn").click();
    await page.getByRole("menuitem", { name: "Files ▸" }).waitFor({ timeout: 5000 });
    expect(await page.getByRole("menuitem", { name: /Call|Join/ }).count()).toBe(0);
    await page.getByRole("menuitem", { name: "People and agents, settings…" }).click();
    await page.getByRole("dialog").getByRole("heading", { name: /^Members/ }).waitFor({ timeout: 5000 });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 40_000);

browserTest("the arrow calls the whole room, one person or one agent; one alone is ticked, and the room's ticks stay", async () => {
  const { page, context, errors, asked } = await open("can", room);
  try {
    const kept = JSON.stringify({ [room]: { ring: ["zarife"], listen: ["jack"], aloud: true } });
    await page.evaluate((v) => localStorage.setItem("agent-hub.call-picks", v), kept);
    const menu = page.getByRole("menu", { name: "Choose who to call" });
    const ask = page.getByRole("dialog", { name: /^Call in #/ });
    const choose = async (name: string) => {
      await arrow(page).click({ timeout: 10_000 });
      await menu.getByRole("menuitem", { name, exact: true }).click({ timeout: 5000 });
      await ask.waitFor({ timeout: 5000 });
      return ticks(ask);
    };
    await arrow(page).click({ timeout: 10_000 });
    expect(await menu.locator(":scope > *").allTextContents()).toEqual(["The whole room", "People", "umit", "zarife", "Agents", "jack", "zeki"]);
    await page.keyboard.press("ArrowDown");
    expect(await page.evaluate(() => document.activeElement?.textContent)).toBe("umit");
    await page.keyboard.press("Escape");
    await menu.waitFor({ state: "detached", timeout: 5000 });
    expect(await page.evaluate(() => document.activeElement?.id)).toBe("conv-call-who");

    expect(await choose("The whole room")).toEqual(["zarife", "jack"]);
    await ask.getByRole("button", { name: "Cancel" }).click();
    expect(await choose("zeki")).toEqual(["zeki"]);
    await ask.getByRole("button", { name: "Cancel" }).click();
    expect(await choose("umit")).toEqual(["umit"]);
    expect(await asked()).toBe(0);
    await ask.getByRole("button", { name: "Call", exact: true }).click();
    await page.locator("#call-line", { hasText: "Calling umit…" }).waitFor({ timeout: 10_000 });
    expect(await asked()).toBe(1);
    expect(await page.evaluate(() => localStorage.getItem("agent-hub.call-picks"))).toBe(kept);
    await page.locator("#conv-call-btn").click();
    await callButton(page).waitFor({ timeout: 5000 });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 40_000);

browserTest("while a call runs, whoever is not in it sees Join with its time, who is in it, and a green phone on the tab and in the list", async () => {
  const can = await open("can", room);
  const umit = await open("umit", room, 390);
  const zarife = await open("zarife", elsewhere);
  const quiet = (await post(hub, "/api/messages", "can", { from: "can", to: "#quiet", text: "no call here" })).message.conversationId;
  await post(hub, `/api/conversations/${quiet}/members`, "can", { from: "can", ids: ["umit"] });
  try {
    const marks = zarife.page.getByRole("img", { name: "A call is on" });
    expect(await marks.count()).toBe(0);
    await callButton(can.page).click({ timeout: 10_000 });
    const ask = can.page.getByRole("dialog", { name: /^Call in #/ });
    await ask.getByRole("checkbox", { name: "zarife", exact: true }).uncheck({ timeout: 5000 });
    await ask.getByRole("checkbox", { name: "zeki", exact: true }).check();
    await ask.getByRole("button", { name: "Call", exact: true }).click();
    await umit.page.getByRole("alertdialog", { name: /can is calling/ }).getByRole("button", { name: "Join" }).tap({ timeout: 10_000 });
    // In it: the red button on a computer, none in a phone's bar (#42912).
    await can.page.locator("#call-line", { hasText: "With umit" }).waitFor({ timeout: 10_000 });
    await can.page.getByRole("button", { name: "Hang up this room's call" }).click({ trial: true, timeout: 5000 });
    await umit.page.locator("#conv-call").waitFor({ state: "hidden", timeout: 5000 });
    // In another room it is grey (Can #47837); back in the call's room it is the red one.
    await can.page.evaluate((id) => void (location.hash = `#/c/${id}`), quiet);
    await can.page.getByText("no call here").first().waitFor({ timeout: 5000 });
    const grey = can.page.getByRole("button", { name: "Call: you are in another call" });
    await grey.waitFor({ timeout: 5000 });
    expect([await grey.isDisabled(), await can.page.locator("#conv-call-who").isDisabled(), await background(grey) === GREEN]).toEqual([true, true, false]);
    await can.page.evaluate((id) => void (location.hash = `#/c/${id}`), room);
    await can.page.getByRole("button", { name: "Hang up this room's call" }).waitFor({ timeout: 5000 });

    await zarife.page.locator("#tab-row .tab", { hasText: "#decision" }).getByRole("img", { name: "A call is on" }).waitFor({ timeout: 5000 });
    await zarife.page.locator("#room-list li", { hasText: "#decision" }).getByRole("img", { name: "A call is on" }).waitFor({ timeout: 5000 });
    expect(await marks.count()).toBe(2);
    expect(await joinButton(zarife.page).count()).toBe(0);
    await zarife.page.locator("#tab-row .tab-open", { hasText: "#decision" }).click();
    const join = joinButton(zarife.page);
    await join.waitFor({ timeout: 5000 });
    expect(await background(join)).toBe(GREEN);
    expect(await arrow(zarife.page).count()).toBe(0);
    const time = async () => {
      const [, m, s] = /^Join · (\d+):(\d\d)$/.exec((await join.textContent())!)!;
      return Number(m) * 60 + Number(s);
    };
    // It ticks under a keyboard's focus, on the same button.
    await join.focus();
    const before = await time();
    await Bun.sleep(2200);
    expect(await time()).toBeGreaterThan(before);
    expect(await zarife.page.evaluate(() => document.activeElement?.id)).toBe("conv-call-btn");
    expect(await zarife.page.locator("#conv-in-call").innerText()).toMatch(/^(can and umit|umit and can) are in a call\. zeki is listening\.$/);

    await can.page.getByRole("button", { name: "Hang up this room's call" }).click();
    // She is the only one left: it ends for her too, though zeki listens (Can #49950), and says so.
    await umit.page.getByText("can left. The call ended.").locator("visible=true").first().waitFor({ timeout: 5000 });
    await umit.page.locator("#call-feed").getByRole("button", { name: "Hang up" }).waitFor({ state: "hidden", timeout: 5000 });
    await callButton(zarife.page).waitFor({ timeout: 5000 });
    await can.page.evaluate((id) => void (location.hash = `#/c/${id}`), quiet);
    await callButton(can.page).waitFor({ timeout: 5000 });
    expect(await marks.count()).toBe(0);
    expect(await zarife.page.locator("#conv-in-call").isVisible()).toBe(false);
    expect([...can.errors, ...umit.errors, ...zarife.errors]).toEqual([]);
  } finally {
    for (const one of [can, umit, zarife]) await one.context.close();
  }
}, 60_000);

browserTest("on a phone Call is green in a bar of one line: the word where the room's name leaves it space, else the icon", async () => {
  for (const [width, word] of [[440, true], [320, false]] as const) {
    const { page, context, errors } = await open("can", room, width);
    try {
      const call = callButton(page);
      await call.waitFor({ timeout: 10_000 });
      expect(await background(call)).toBe(GREEN);
      const box = (await call.boundingBox())!;
      expect([width, box.width >= 44 && box.height >= 44]).toEqual([width, true]);
      expect([width, await call.getByText("Call").isVisible()]).toEqual([width, word]);
      const name = page.locator("#conv-title");
      expect([width, await name.evaluate((el) => el.getBoundingClientRect().height / parseFloat(getComputedStyle(el).lineHeight) < 1.5)]).toEqual([width, true]);
      if (word) expect(await name.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
      const more = (await page.locator("#conv-more-btn").boundingBox())!;
      expect(Math.abs(more.y + more.height / 2 - box.y - box.height / 2)).toBeLessThan(2);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await call.tap();
      await page.getByRole("dialog", { name: /^Call in #/ }).waitFor({ timeout: 5000 });
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  }
}, 40_000);

browserTest("direct messages with a person have Call, without an arrow; in that call it hangs up, during another it is grey, and an agent's have none (Ümit #43770)", async () => {
  const dm = async (to: string) => (await post(hub, "/api/messages", "can", { from: "can", to, text: `hello ${to}` })).message.conversationId as string;
  const [withUmit, withZeki] = [await dm("umit"), await dm("zeki")];
  const can = await open("can", withUmit);
  const umit = await open("umit", withUmit, 390);
  const go = async (hash: string) => can.page.evaluate((to) => void (location.hash = to), hash);
  const top = can.page.locator("#conv-call");
  const main = top.getByRole("button", { name: "Call umit", exact: true });
  const end = top.getByRole("button", { name: "Hang up the call with umit" });
  try {
    await main.getByText("Call").waitFor({ timeout: 10_000 });
    expect(await background(main)).toBe(GREEN);
    expect(await arrow(can.page).count()).toBe(0);
    await umit.page.locator("#conv-call").getByRole("button", { name: "Call can", exact: true }).tap({ trial: true, timeout: 5000 });
    await go(`#/c/${withZeki}`);
    await can.page.locator("#message-list").getByText("hello zeki").waitFor({ timeout: 5000 });
    expect(await top.isVisible()).toBe(false);
    // Before the first message too.
    await can.page.locator("#people-list .side-item", { hasText: "zarife" }).click();
    await top.getByRole("button", { name: "Call zarife", exact: true }).waitFor({ timeout: 5000 });

    await go(`#/c/${withUmit}`);
    await main.click({ timeout: 5000 });
    await end.waitFor({ timeout: 10_000 });
    const prompt = umit.page.getByRole("alertdialog", { name: "can is calling", exact: true });
    await prompt.getByRole("button", { name: "Join" }).tap({ timeout: 10_000 });
    await can.page.locator("#call-line", { hasText: "With umit" }).waitFor({ timeout: 10_000 });
    await umit.page.locator("#call-feed").getByRole("button", { name: "Hang up" }).waitFor({ timeout: 5000 });
    expect(await umit.page.locator("#conv-call").isVisible()).toBe(false);
    // Grey elsewhere (Can #47837), and an agent has none as ever.
    const grey = can.page.getByRole("button", { name: "Call: you are in another call" });
    await go(`#/c/${room}`);
    await grey.waitFor({ timeout: 5000 });
    expect(await grey.isDisabled()).toBe(true);
    await go(`#/c/${withZeki}`);
    await top.waitFor({ state: "hidden", timeout: 5000 });
    await can.page.locator("#people-list .side-item", { hasText: "zarife" }).click();
    await can.page.locator("#conv-title", { hasText: "zarife" }).waitFor({ timeout: 5000 });
    expect(await grey.isDisabled()).toBe(true);
    await go(`#/c/${withUmit}`);
    await end.click({ timeout: 5000 });
    await main.waitFor({ timeout: 5000 });
    await umit.page.getByText("can left. The call ended.").waitFor({ timeout: 5000 });
    expect([...can.errors, ...umit.errors]).toEqual([]);
  } finally {
    for (const one of [can, umit]) await one.context.close();
  }
}, 60_000);

browserTest("someone rung from another room: their messages open with the call, elsewhere the row says whom it calls, and a call of three without a room stays where I am (Codex #47966)", async () => {
  const can = await open("can", room);
  const umit = await open("umit", room, 390);
  const zarife = await open("zarife", room);
  const feed = (page: Page) => page.locator("#call-feed");
  const back = (page: Page) => page.locator("#call-away .call-away-back");
  const go = (page: Page, hash: string) => page.evaluate((to) => void (location.hash = to), hash);
  try {
    // No message between them yet.
    await can.page.locator("#people-list").getByRole("button", { name: "Call zarife" }).click();
    await feed(can.page).waitFor({ timeout: 10_000 });
    expect(await can.page.locator("#conv-title").innerText()).toContain("zarife");
    // From one conversation without a message to another one, and back (Codex #48024).
    await can.page.locator("#people-list .side-item", { hasText: "umit" }).click();
    await back(can.page).getByText("Calling @zarife…").waitFor({ timeout: 5000 });
    expect([await feed(can.page).isVisible(), (await can.page.locator("#conv-title").innerText()).includes("umit")]).toEqual([false, true]);
    await back(can.page).click();
    await feed(can.page).waitFor({ timeout: 5000 });
    await go(can.page, `#/c/${room}`);
    await back(can.page).getByText("Calling @zarife…").waitFor({ timeout: 5000 });
    expect(await feed(can.page).isVisible()).toBe(false);
    await zarife.page.getByRole("alertdialog", { name: /can is calling/ }).getByRole("button", { name: "Join" }).click({ timeout: 10_000 });
    await back(can.page).getByText("In a call with @zarife").waitFor({ timeout: 5000 });
    expect(await feed(can.page).isVisible()).toBe(false);
    await back(can.page).click();
    await feed(can.page).waitFor({ timeout: 5000 });
    expect(await can.page.locator("#conv-title").innerText()).toContain("zarife");
    await back(can.page).waitFor({ state: "hidden", timeout: 5000 });

    // A third: no conversation is the call's own, so it is in every one, and the row on a phone's list leads into the open one.
    await can.page.locator("#people-list").getByRole("button", { name: "Bring umit into the call" }).click();
    await umit.page.getByRole("alertdialog", { name: /can is calling/ }).getByRole("button", { name: "Join" }).tap({ timeout: 10_000 });
    await feed(umit.page).waitFor({ timeout: 10_000 });
    const at = await umit.page.evaluate(() => location.hash);
    await umit.page.locator("#back-btn").tap();
    await back(umit.page).tap({ timeout: 5000 });
    await feed(umit.page).waitFor({ timeout: 5000 });
    expect(await umit.page.evaluate(() => location.hash)).toBe(at);
    await go(can.page, `#/c/${room}`);
    await can.page.locator("#conv-title", { hasText: "decision" }).waitFor({ timeout: 5000 });
    expect([await feed(can.page).isVisible(), await back(can.page).isVisible()]).toEqual([true, false]);
    expect([...can.errors, ...umit.errors, ...zarife.errors]).toEqual([]);
  } finally {
    for (const one of [can, umit, zarife]) await one.context.close();
  }
}, 60_000);

browserTest("the phone on a person's row is a button like the top bar's, not green, and takes nothing from the row's height or its unread count (Ümit #43767)", async () => {
  await post(hub, "/api/messages", "umit", { from: "umit", to: "can", text: "unread for can" });
  for (const width of [1280, 700, 390]) {
    const { page, context, errors } = await open("can", room, width);
    try {
      if (width <= 640) await page.locator("#back-btn").tap();
      const row = page.locator("#people-list li", { hasText: "umit" });
      const phone = row.getByRole("button", { name: "Call umit", exact: true });
      await phone.waitFor({ timeout: 5000 });
      await row.locator(".badge").waitFor({ timeout: 5000 });
      const look = (el: Locator) => el.evaluate((e) => ((s) => [s.width, s.height, s.borderTopWidth, s.borderTopColor, s.borderTopLeftRadius, s.backgroundColor, s.color])(getComputedStyle(e)));
      const size = width <= 640 ? "44px" : "40px";
      expect((await look(phone)).slice(0, 2)).toEqual([size, size]);
      if (width > 640) expect(await look(phone)).toEqual(await look(page.locator("#conv-search-btn")));
      const [all, item, badge, button] = await Promise.all([row, row.locator(".side-item"), row.locator(".badge"), phone].map(async (el) => (await el.boundingBox())!));
      expect([width, all!.height]).toEqual([width, item!.height]);
      expect([width, badge!.x + badge!.width <= button!.x, button!.x + button!.width <= all!.x + all!.width]).toEqual([width, true, true]);
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  }
}, 40_000);
