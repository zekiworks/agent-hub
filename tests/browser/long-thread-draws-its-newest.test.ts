// A thread of thousands of messages made every page it was open on stand still: only its newest are drawn, the others
// when asked for or gone to (Ümit #47142).
import { afterAll, expect } from "bun:test";
import { browserTest, openSite } from "../support/browser";
import { post, startHub } from "../support/hub";

const hub = startHub({ humans: ["maya", "bob"] });
afterAll(() => hub.stop());

browserTest("a long thread opens with its newest messages; the earlier ones come with the button, and a quote, a link and a new message find theirs", async () => {
  const say = async (body: object) => (await post(hub, "/api/messages", "bob", { from: "bob", ...body })).message;
  const root = await say({ to: "#long", text: "the first of all", threadTitle: "A long one" });
  const seqs: number[] = [root.seq];
  for (let i = 1; i < 600; i++) seqs.push((await say({ text: `number ${i}`, replyToSeq: root.seq })).seq);
  await post(hub, `/api/conversations/${root.conversationId}/members`, "bob", { from: "bob", ids: ["maya"] });
  await say({ text: "an answer to an early one", replyToSeq: seqs[40] });
  await post(hub, "/api/settings", "maya", { from: "maya", key: "threads", value: true });

  const thread = `#/c/${encodeURIComponent(root.conversationId)}/t/${root.seq}`;
  const { page, context, errors } = await openSite(hub, { human: "maya", hash: thread });
  try {
    const row = (seq: number) => page.locator(`#message-list > .msg[data-seq="${seq}"]`);
    const rows = () => page.locator("#message-list > .msg").count();
    const inView = (seq: number) =>
      row(seq).evaluate((li) => {
        const [r, v] = [li.getBoundingClientRect(), document.querySelector("#message-scroll")!.getBoundingClientRect()];
        return r.bottom > v.top && r.top < v.bottom;
      });
    const top = (seq: number) => row(seq).evaluate((li) => li.getBoundingClientRect().top);
    await page.getByText("an answer to an early one").waitFor({ timeout: 15_000 });
    expect(await rows()).toBe(150);

    // More above, and what was read stays where it was.
    const button = page.getByRole("button", { name: "Load earlier messages" });
    await button.scrollIntoViewIfNeeded();
    const first = Number(await page.locator("#message-list > .msg").first().getAttribute("data-seq"));
    const before = await top(first);
    await button.click();
    await page.waitForFunction(() => document.querySelectorAll("#message-list > .msg").length === 450, undefined, { timeout: 5_000 });
    expect(Math.abs((await top(first)) - before)).toBeLessThan(3);

    // Left at its end, it opens with the newest again; a new one joins them.
    await page.evaluate(() => document.querySelector("#message-scroll")!.scrollTo(0, 1e9));
    await Bun.sleep(300);
    await page.evaluate((c) => void (location.hash = `#/c/${encodeURIComponent(c)}`), root.conversationId);
    await page.locator(".thread-bar").waitFor({ timeout: 5_000 });
    await page.evaluate((to) => void (location.hash = to), thread);
    await page.getByText("an answer to an early one").waitFor({ timeout: 5_000 });
    expect(await rows()).toBe(150);
    const late = await say({ text: "one more", replyToSeq: root.seq });
    await row(late.seq).waitFor({ timeout: 5_000 });
    expect(await rows()).toBe(151);

    // The quote of an early one goes there.
    expect(await row(seqs[40]!).count()).toBe(0);
    await page.locator(".msg-quote", { hasText: "number 40" }).click();
    await row(seqs[40]!).waitFor({ timeout: 5_000 });
    await Bun.sleep(800);
    expect(await inView(seqs[40]!)).toBe(true);

    // So does a link, in a page just loaded.
    await page.evaluate((to) => (history.replaceState(null, "", to), location.reload()), `#/m/${seqs[90]}`);
    await row(seqs[90]!).waitFor({ timeout: 15_000 });
    await Bun.sleep(800);
    expect(await inView(seqs[90]!)).toBe(true);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 90_000);
