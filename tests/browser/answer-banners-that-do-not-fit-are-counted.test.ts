// Answer banners that do not fit on the screen are counted, not cut (Can #35690: "The last message abruptly cuts-off,
// cropped": the third banner showed its first line and the stack ended, with no sign that more were there). Each shown
// banner is whole, with its ✕ reachable; "N more answers" under them counts the others and shows them.
import { afterAll, beforeAll, expect } from "bun:test";
import type { Page } from "playwright-core";
import type { BusConnection } from "../../packages/client/src/connection";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { connectAgent, startHub, type TestHub } from "../support/hub";

let hub: TestHub;
const agents: { connection: BusConnection }[] = [];
beforeAll(() => {
  hub = startHub({ humans: ["carol"] });
});
afterAll(async () => {
  for (const agent of agents) agent.connection.close();
  await closeBrowser();
  await hub.stop();
});

/**
 * What the banners look like: who each shown one is from, who each one not shown is from, the cut ones, the ones whose
 * ✕ is under something else, whether "N more answers" is under something else, and whether the stack covers the
 * message box.
 */
type Stack = { shown: string[]; hidden: string[]; cut: string[]; closeUnreachable: string[]; moreUnreachable: boolean; overMessageBox: boolean };

/**
 * A banner is shown when any of it is inside the part of the stack one can see; it is cut when part of it is outside
 * that part, or below the visible screen.
 */
function stack(page: Page): Promise<Stack> {
  return page.evaluate(() => {
    const reachable = (el: Element) => {
      const r = el.getBoundingClientRect();
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return !!hit && (hit === el || el.contains(hit)) && r.bottom <= (window.visualViewport?.height ?? innerHeight);
    };
    const box = document.querySelector<HTMLElement>(".answer-toasts")!;
    const b = box.getBoundingClientRect();
    const top = b.top + box.clientTop;
    const bottom = Math.min(top + box.clientHeight, window.visualViewport?.height ?? innerHeight);
    const composer = document.getElementById("composer")!.getBoundingClientRect();
    const more = [...box.querySelectorAll("button")].find((button) => / more answers?$/.test(button.textContent ?? ""));
    const result: Stack = {
      shown: [],
      hidden: [],
      cut: [],
      closeUnreachable: [],
      moreUnreachable: !!more && more.getBoundingClientRect().height > 0 && !reachable(more),
      overMessageBox: composer.height > 0 && b.bottom > composer.top,
    };
    for (const toast of box.querySelectorAll<HTMLElement>(".answer-toast")) {
      const from = /@(\w+)/.exec(toast.textContent ?? "")?.[1] ?? "?";
      const r = toast.getBoundingClientRect();
      if (r.height === 0 || r.bottom <= top || r.top >= bottom) {
        result.hidden.push(from);
        continue;
      }
      result.shown.push(from);
      if (r.top < top - 0.5 || r.bottom > bottom + 0.5) result.cut.push(from);
      if (!reachable(toast.querySelector("[aria-label='Close this notification']")!)) result.closeUnreachable.push(from);
    }
    return result;
  });
}

/** The "N more answers" button's N, or undefined while there is none. */
async function moreCount(page: Page): Promise<number | undefined> {
  const more = page.getByRole("button", { name: /^\d+ more answers?$/ });
  if ((await more.count()) === 0 || !(await more.isVisible())) return undefined;
  return Number(/^(\d+)/.exec((await more.textContent())!.replace(/^\W+/, ""))![1]);
}

/** Every shown banner whole with its ✕ reachable, above the message box, and the others counted under them. */
async function expectWholeAndCounted(page: Page): Promise<Stack> {
  const s = await stack(page);
  expect(s.cut).toEqual([]);
  expect(s.closeUnreachable).toEqual([]);
  expect(s.moreUnreachable).toBe(false);
  expect(s.overMessageBox).toBe(false);
  expect(s.shown.length).toBeGreaterThan(0);
  expect(await moreCount(page)).toBe(s.hidden.length || undefined);
  return s;
}

/** `names` (new agents) each answer Carol in their own conversation; resolves once all their banners are there. */
async function answers(page: Page, names: string[]): Promise<void> {
  const had = await page.locator(".answer-toast").count();
  for (const name of names) {
    const agent = await connectAgent(hub, name);
    agents.push(agent);
    await agent.connection.write(
      { to: "@carol" },
      `${name} here: the release notes are drafted, the screenshots are in the shared folder, and the one open question is whether the banner stack should count what does not fit.`,
      { wake: [] },
    );
  }
  await page.waitForFunction((n) => document.querySelectorAll(".answer-toast").length >= n, had + names.length, { timeout: 10_000 });
}

/** Two frames: what a banner's change of size refits is drawn. */
function frames(page: Page): Promise<unknown> {
  return page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
}

function live(page: Page): Promise<unknown> {
  return page.waitForFunction(() => document.getElementById("link-status")?.dataset.state === "live", null, { timeout: 10_000 });
}

for (const screen of [
  { name: "a 1280×800 desktop", width: 1280, height: 800, phone: false },
  { name: "a 390×750 phone", width: 390, height: 750, phone: true },
]) {
  browserTest(`on ${screen.name}, answer banners that do not fit are counted under the ones shown whole, and the count shows them`, async () => {
    const { page, context, errors } = await openSite(hub, { width: screen.width, height: screen.height, phone: screen.phone });
    try {
      await live(page);
      // Five conversations answer Carol: five banners, more than fit.
      const names = [1, 2, 3, 4, 5].map((i) => `${screen.phone ? "phone" : "desk"}helper${i}`);
      await answers(page, names);

      const before = await expectWholeAndCounted(page);
      expect(before.hidden.length).toBeGreaterThan(0);

      // "N more answers" shows banners that were not shown, whole: by keyboard on the desktop, by a tap on the phone.
      const more = page.getByRole("button", { name: /^\d+ more answers?$/ });
      if (screen.phone) await more.tap();
      else {
        await more.focus();
        await page.keyboard.press("Enter");
      }
      const after = await expectWholeAndCounted(page);
      expect(after.shown.some((from) => before.hidden.includes(from))).toBe(true);

      // Opening the conversation of a banner not shown takes it away, and out of the count; the banners shown stay
      // (Codex #35714: opening one before them moved them on).
      const away = await page.locator(".answer-toast", { hasText: `@${before.shown[0]}` }).getAttribute("data-conversation");
      await page.evaluate((id) => (location.hash = `#/c/${id}`), away);
      await page.waitForFunction((id) => !document.querySelector(`.answer-toast[data-conversation="${id}"]`), away, { timeout: 5_000 });
      expect(await moreCount(page)).toBe(after.hidden.length - 1 || undefined);
      expect((await expectWholeAndCounted(page)).shown).toEqual(after.shown);

      // Closing banners counts again; once all left fit, the count goes.
      for (let left = names.length - 1; left > 1; left--) {
        const s = await stack(page);
        await page
          .locator(".answer-toast", { hasText: `@${s.shown[0]}` })
          .getByRole("button", { name: "Close this notification" })
          .click();
        const now = await expectWholeAndCounted(page);
        expect(now.shown.length + now.hidden.length).toBe(left - 1);
      }
      expect(await moreCount(page)).toBeUndefined();
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  }, 60_000);
}

for (const screen of [
  { name: "a 1280×800 desktop", width: 1280, height: 800, phone: false },
  { name: "a 390×750 phone", width: 390, height: 750, phone: true },
]) {
  browserTest(`on ${screen.name}, a reply being written in a banner stays shown while “N more answers” shows each of the others in turn`, async () => {
    const { page, context, errors } = await openSite(hub, { width: screen.width, height: screen.height, phone: screen.phone });
    try {
      await live(page);
      const names = [1, 2, 3, 4].map((i) => `${screen.phone ? "phone" : "desk"}draft${i}`);
      await answers(page, names);
      const first = (await stack(page)).shown[0]!;
      const banner = page.locator(".answer-toast", { hasText: `@${first}` });
      await banner.getByRole("button", { name: "Reply" }).click();
      await page.keyboard.type("Thanks, I will look at it");

      // Each press shows one not shown yet, the reply staying as it is, until every banner has been seen.
      const seen = new Set((await expectWholeAndCounted(page)).shown);
      const more = page.getByRole("button", { name: /^\d+ more answers?$/ });
      for (let i = 0; i < names.length && seen.size < names.length; i++) {
        if (screen.phone) await more.tap();
        else await more.click();
        const s = await expectWholeAndCounted(page);
        expect(s.shown).toContain(first);
        expect(s.shown.some((from) => !seen.has(from))).toBe(true);
        for (const from of s.shown) seen.add(from);
      }
      expect([...seen].sort()).toEqual(names);
      expect(await banner.getByRole("textbox").inputValue()).toBe("Thanks, I will look at it");
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  }, 60_000);
}

browserTest("a banner growing (a refused reply's reasons) keeps the banners whole, above the message box, with Send in reach", async () => {
  const { page, context, errors } = await openSite(hub, { width: 1280, height: 800 });
  try {
    await live(page);
    // The Hub refuses the reply with a long reason: the banner gets many lines taller under the reply box. Set well
    // before Enter: on a busy page, a request sent just after page.route went past it to the Hub, which took the reply.
    const reason = "The Hub could not take this reply right now. ".repeat(20).trim();
    await page.route("**/api/messages", (route) =>
      route.request().method() === "POST"
        ? route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: reason }) })
        : route.continue(),
    );
    await answers(page, ["grow1", "grow2", "grow3", "grow4"]);
    const first = (await stack(page)).shown[0]!;
    const banner = page.locator(".answer-toast", { hasText: `@${first}` });
    await banner.getByRole("button", { name: "Reply" }).click();
    await page.keyboard.type("Thanks");
    await page.keyboard.press("Enter");
    await banner.getByText(/^Not sent:/).waitFor({ timeout: 5_000 });
    await frames(page);
    const s = await expectWholeAndCounted(page);
    expect(s.shown).toContain(first);
    const send = (await banner.getByRole("button", { name: "Send the reply" }).boundingBox())!;
    expect(await page.evaluate(([x, y]) => document.elementFromPoint(x!, y!)?.closest("[aria-label='Send the reply']") !== null, [send.x + send.width / 2, send.y + send.height / 2])).toBe(true);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

/** The page's window with the stand-in keyboard below. */
type KeyboardWindow = Window & { __keyboard: number; __setKeyboard(px: number): void };

/**
 * Headless Chrome has no on-screen keyboard: a visual viewport the size of the window less `window.__keyboard` px,
 * firing `resize` when it changes, stands in for it (as in moved-banner-stays-visible-on-keyboard-and-rotation).
 */
function fakeKeyboard(): void {
  const win = window as unknown as KeyboardWindow;
  const vv = new EventTarget();
  win.__keyboard = 0;
  Object.defineProperties(vv, {
    offsetTop: { value: 0 },
    offsetLeft: { value: 0 },
    pageTop: { get: () => scrollY },
    pageLeft: { get: () => scrollX },
    scale: { value: 1 },
    width: { get: () => innerWidth },
    height: { get: () => innerHeight - win.__keyboard },
  });
  Object.defineProperty(window, "visualViewport", { value: vv, configurable: true });
  window.addEventListener("resize", () => vv.dispatchEvent(new Event("resize")));
  win.__setKeyboard = (px: number) => {
    win.__keyboard = px;
    vv.dispatchEvent(new Event("resize"));
  };
}

/** A signed-in 390×750 phone tab with the stand-in keyboard. */
async function keyboardPhone() {
  // Its first tab started before the stand-in keyboard, so a fresh tab replaces it.
  const first = await openSite(hub, { phone: true, width: 390, height: 750 });
  const { context } = first;
  await context.addInitScript(fakeKeyboard);
  await first.page.close();
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto(`${hub.url}/`);
  await live(page);
  return { page, context, errors };
}

browserTest("with the phone keyboard leaving one line, a banner's ✕ and “N more answers” are both in reach", async () => {
  const { page, context, errors } = await keyboardPhone();
  try {
    await answers(page, ["squeeze1", "squeeze2", "squeeze3"]);
    // The keyboard leaves 60 px of the page (Codex #35714: the count covered ✕ there).
    await page.evaluate(() => (window as unknown as KeyboardWindow).__setKeyboard(690));
    await frames(page);
    const before = await stack(page);
    expect(before.shown.length).toBeGreaterThan(0);
    expect(before.closeUnreachable).toEqual([]);
    expect(before.moreUnreachable).toBe(false);
    expect(await moreCount(page)).toBe(before.hidden.length);

    await page.getByRole("button", { name: /^\d+ more answers?$/ }).tap();
    const after = await stack(page);
    expect(after.shown.some((from) => before.hidden.includes(from))).toBe(true);
    expect(after.closeUnreachable).toEqual([]);
    expect(after.moreUnreachable).toBe(false);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("with a reply being written and the phone keyboard up, each “N more answers” shows the next banner in sight, also after another answer comes", async () => {
  const { page, context, errors } = await keyboardPhone();
  try {
    await answers(page, ["typing1", "typing2", "typing3"]);
    const first = (await stack(page)).shown[0]!;
    const banner = page.locator(".answer-toast", { hasText: `@${first}` });
    await banner.getByRole("button", { name: "Reply" }).tap();
    await page.keyboard.type("Thanks, on it");
    // The keyboard leaves 60 px: the reply takes all the room there is.
    await page.evaluate(() => (window as unknown as KeyboardWindow).__setKeyboard(690));
    await frames(page);
    const more = page.getByRole("button", { name: /^\d+ more answers?$/ });
    /** A banner other than `not` whose ✕ is in sight and in reach. */
    const inSight = (s: Stack, not: string[]) => s.shown.find((from) => !not.includes(from) && !s.closeUnreachable.includes(from));

    // Codex #35740: the press showed the next banner out of sight, and the next refit hid it again.
    await more.tap();
    const second = inSight(await stack(page), [first]);
    expect(second).toBeDefined();
    // Another answer comes: the stack fits again, and the banner shown stays in sight.
    await answers(page, ["typing4"]);
    await frames(page);
    expect(inSight(await stack(page), [first])).toBe(second);
    expect((await stack(page)).moreUnreachable).toBe(false);

    await more.tap();
    expect(inSight(await stack(page), [first, second!])).toBeDefined();
    expect((await stack(page)).moreUnreachable).toBe(false);
    expect(await banner.getByRole("textbox").inputValue()).toBe("Thanks, on it");
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);
