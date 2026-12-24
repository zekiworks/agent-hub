// A new message's banner and a hovered #n's card show the message's Markdown as the conversation does, not its marks
// (Can #38650); a tap on a link in the banner opens the message, as anywhere on it. What does not fit fades out.
import { afterAll, expect } from "bun:test";
import type { Locator } from "playwright-core";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { post, startHub } from "../support/hub";

const hub = startHub({ humans: ["carol", "maya"] });
afterAll(async () => {
  await closeBrowser();
  await hub.stop();
});

const TEXT = `@carol **Checkout is ready**, two checks in [the report](https://example.com/report):

- \`cart.ts\` adds the coupon *once*
- the total is right

| Page | Time |
|---|---:|
| Cart | 1.2 s |

\`\`\`
bun test cart
\`\`\``;

const send = async (text: string): Promise<number> =>
  (await post<{ message: { seq: number } }>(hub, "/api/messages", "maya", { from: "maya", to: "@carol", text })).message.seq;

/** What the card draws: the marks left in its words, its elements, and whether its end fades out. */
const drawn = (text: Locator) =>
  text.evaluate((box) => ({
    marks: /\*\*|`|\]\(|\|/.test(box.textContent ?? ""),
    has: ["strong", "em", "ul > li", "code", "table td", "pre", ".md-link"].filter((part) => !box.querySelector(part)),
    press: box.querySelectorAll("a, button").length,
    height: box.getBoundingClientRect().height,
    fades: getComputedStyle(box).maskImage !== "none",
    sideways: box.scrollWidth > box.clientWidth,
  }));

for (const phone of [false, true]) {
  browserTest(`a banner shows the message's Markdown, cut to a few lines that fade out, whole after More${phone ? ", on a phone" : ""}`, async () => {
    const { page, context, errors } = await openSite(hub, { hash: "#/c/all", ...(phone ? { phone: true } : { width: 1280 }) });
    try {
      await page.waitForLoadState("networkidle");
      const seq = await send(TEXT);
      const banner = page.locator(".answer-toast", { hasText: "Checkout is ready" });
      const text = banner.locator(".answer-toast-text");
      await text.waitFor({ timeout: 10_000 });
      const short = await drawn(text);
      expect(short).toMatchObject({ marks: false, has: [], press: 0, fades: true, sideways: false });
      expect(Math.round(short.height / 19.6)).toBe(phone ? 6 : 4);
      await banner.getByRole("button", { name: "More", exact: true }).first().click();
      const whole = await drawn(text);
      expect(whole).toMatchObject({ fades: false, sideways: false });
      expect(whole.height).toBeGreaterThan(short.height * 1.2);
      // A press on the link's words opens the message, not the link.
      await banner.locator(".md-link").click();
      await page.locator(`.msg[data-seq="${seq}"]`).waitFor({ timeout: 10_000 });
      expect(context.pages().length).toBe(1);
      // One line: nothing to cut, nothing fades.
      await page.goto(`${hub.url}/#/c/all`);
      await send("@carol all **good**");
      const small = page.locator(".answer-toast", { hasText: "all good" }).locator(".answer-toast-text");
      await small.waitFor({ timeout: 10_000 });
      expect(await drawn(small)).toMatchObject({ marks: false, fades: false });
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  }, 40_000);
}

browserTest("on a phone a banner shows a short answer whole; with the keyboard up it is cut to what fits, with More, and whole again after (Ümit #41605)", async () => {
  const { page, context, errors } = await openSite(hub, { hash: "#/c/all", phone: true, width: 440, height: 780 });
  try {
    await page.waitForLoadState("networkidle");
    await send("@carol\n\n- **If you don't want to use it:** nothing changes for you. Your screen is shown only after you press the button.\n- **If you want to use it:** it is not live yet.");
    const banner = page.locator(".answer-toast", { hasText: "nothing changes" });
    const text = banner.locator(".answer-toast-text");
    const more = banner.getByRole("button", { name: "More", exact: true });
    await text.waitFor({ timeout: 10_000 });
    const whole = async () => [await text.evaluate((el) => el.scrollHeight <= el.clientHeight + 1 && getComputedStyle(el).maskImage === "none"), await more.isVisible()];
    await page.waitForTimeout(200);
    if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/banner.png` });
    expect(await whole()).toEqual([true, false]);
    const box = (await banner.boundingBox())!;
    expect([box.x >= 8, box.x + box.width <= 432, box.height < 320]).toEqual([true, true, true]);
    const keyboard = (height?: number) =>
      page.evaluate((height) => {
        Object.defineProperty(visualViewport!, "height", { configurable: true, get: () => height ?? innerHeight });
        visualViewport!.dispatchEvent(new Event("resize"));
      }, height);
    await page.locator("#composer-input").focus();
    await keyboard(380);
    await more.waitFor({ timeout: 5_000 });
    expect(await whole()).toEqual([false, true]);
    await page.locator("#composer-input").blur();
    await keyboard();
    await more.waitFor({ state: "hidden", timeout: 5_000 });
    expect(await whole()).toEqual([true, false]);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 40_000);

browserTest("a very long message's banner holds its first part and says so; Enter on it opens the message", async () => {
  const { page, context, errors } = await openSite(hub, { hash: "#/c/all", width: 1280 });
  try {
    await page.waitForLoadState("networkidle");
    const row = "| a long table | with **many** rows |\n";
    const seq = await send(`@carol the export\n\n| Name | Words |\n|---|---|\n${row.repeat(2_500)}`);
    const banner = page.locator(".answer-toast", { hasText: "the export" });
    await banner.waitFor({ timeout: 10_000 });
    expect(await banner.locator("tr").count()).toBeLessThan(200);
    expect(await banner.locator("tr").last().textContent()).toBe("a long tablewith many rows");
    await banner.getByRole("button", { name: "More", exact: true }).click();
    await banner.getByText("… The rest is in the message.").waitFor({ timeout: 5_000 });
    await banner.locator(".answer-toast-open").focus();
    await page.keyboard.press("Enter");
    await page.locator(`.msg[data-seq="${seq}"]`).waitFor({ timeout: 10_000 });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 40_000);

browserTest("a table of a wide header and many short rows holds no more cells than its text, in the banner and in the conversation; a short row still spans the table (Codex #38680)", async () => {
  const { page, context, errors } = await openSite(hub, { hash: "#/c/all", width: 1280 });
  try {
    await page.waitForLoadState("networkidle");
    const wide = 1_000;
    const seq = await send(`@carol wide one\n\n${"|a".repeat(wide)}|\n${"|-".repeat(wide)}|\n${"|b|\n".repeat(3_000)}`);
    const banner = page.locator(".answer-toast", { hasText: "wide one" });
    await banner.waitFor({ timeout: 10_000 });
    const cells = await banner.locator("th, td").count();
    expect(cells).toBeGreaterThan(wide);
    expect(cells).toBeLessThan(3_000);
    await banner.locator(".answer-toast-open").focus();
    await page.keyboard.press("Enter");
    const message = page.locator(`.msg[data-seq="${seq}"]`);
    await message.getByRole("button", { name: "(more)" }).click();
    await message.getByRole("button", { name: "(less)" }).waitFor({ timeout: 10_000 });
    expect(await message.locator("th, td").count()).toBe(wide + 2 * 3_000);
    expect(await message.locator("tr").nth(1).locator("td").evaluateAll((all) => all.map((td) => (td as HTMLTableCellElement).colSpan))).toEqual([1, wide - 1]);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 40_000);

browserTest("a hovered #n's card shows the message's Markdown", async () => {
  const seq = await send(TEXT);
  await post(hub, "/api/messages", "maya", { from: "maya", conversationId: "all", text: `see #${seq}` });
  const { page, context, errors } = await openSite(hub, { hash: "#/c/all", width: 1280 });
  try {
    await page.locator("#message-list .msg-ref", { hasText: `#${seq}` }).last().hover();
    const text = page.locator(".message-ref-preview .answer-toast-text");
    await text.waitFor({ timeout: 10_000 });
    expect(await drawn(text)).toMatchObject({ marks: false, has: [], press: 0, sideways: false });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 40_000);
