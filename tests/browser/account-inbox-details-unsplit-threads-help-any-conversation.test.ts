// On a narrow screen an account row never breaks "last seen" (or "made", "signed in", "last used") away from its date,
// an Inbox card never splits a conversation name like "webapp-codex" at its hyphen, and the Threads setting does not
// describe threads as belonging to rooms only.
import { afterAll, beforeAll, expect } from "bun:test";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { post, startHub, type TestHub } from "../support/hub";

let hub: TestHub;
beforeAll(async () => {
  hub = startHub({ humans: ["maya", "carol"] });
  // A message in #webapp-codex that maya took as her own task: an Inbox card naming that room.
  type Sent = { message?: { seq?: number }; seq?: number };
  const sent = await post<Sent>(hub, "/api/messages", "maya", { from: "maya", to: "#webapp-codex", text: "Check the build" });
  await post(hub, "/api/own-tasks", "maya", { from: "maya", seq: sent.message?.seq ?? sent.seq, state: "open" });
});
afterAll(async () => {
  await closeBrowser();
  await hub.stop();
});

browserTest("account rows keep each label with its date when they wrap on a phone_case258", async () => {
  const { page, context } = await openSite(hub, { human: "maya", phone: true, width: 390, height: 750 });
  try {
    // Many passkeys and signed-in browsers, with labels of every length, so rows wrap at every possible place.
    const t = Date.UTC(2026, 10, 13, 11, 20);
    const credentials = Array.from({ length: 26 }, (_, k) => ({ id: `c${k}`, label: `${"w ".repeat(k)}key`, createdAt: t, lastUsedAt: t + 3_600_000 }));
    const sessions = Array.from({ length: 26 }, (_, k) => ({ id: `s${k}`, label: `${"w ".repeat(k)}phone`, createdAt: t, lastSeenAt: t + 3_600_000, current: false }));
    await context.route("**/api/auth/credentials", (route) => route.fulfill({ json: { credentials } }));
    await context.route("**/api/auth/sessions", (route) => route.fulfill({ json: { sessions } }));
    await page.goto(`${hub.url}/auth`);
    const rows = page.getByRole("listitem").filter({ hasText: /\bkey\b.*·|\bphone\b.*·/ });
    await rows.nth(51).waitFor({ state: "attached", timeout: 10_000 });
    expect(await rows.count()).toBe(52);

    const result = await rows.evaluateAll((items) => {
      const tops = (range: Range) => new Set([...range.getClientRects()].filter((r) => r.width > 0).map((r) => Math.round(r.top))).size;
      const split: string[] = [];
      let phrases = 0;
      let wrapped = 0;
      for (const li of items) {
        // The row's text, the label then "·"-separated details; each detail (e.g. "last seen <date>") must stay whole.
        const node = [...li.childNodes].find((n): n is Text => n instanceof Text && n.data.includes("·"))!;
        const whole = document.createRange();
        whole.selectNodeContents(node);
        if (tops(whole) > 1) wrapped++;
        let offset = 0;
        node.data.split("·").forEach((part, i) => {
          const start = offset;
          offset += part.length + 1;
          const trimmed = part.trim();
          if (i === 0 || !trimmed) return; // the label itself
          phrases++;
          const lead = part.length - part.trimStart().length;
          const range = document.createRange();
          range.setStart(node, start + lead);
          range.setEnd(node, start + lead + trimmed.length);
          if (tops(range) > 1) split.push(trimmed.replace(/\s+/g, " "));
        });
      }
      return { phrases, wrapped, split };
    });
    // The rows are there and many of them wrap.
    expect(result.phrases).toBe(104);
    expect(result.wrapped).toBeGreaterThan(10);
    expect(result.split).toEqual([]);
  } finally {
    await context.close();
  }
}, 30_000);

browserTest("an Inbox card never splits the conversation name at its hyphen_case258", async () => {
  const { page, context } = await openSite(hub, { human: "maya", phone: true, width: 390, height: 750 });
  try {
    const inboxButton = page.getByRole("button", { name: /^Your inbox/ }).locator("visible=true").first();
    await inboxButton.waitFor({ state: "visible", timeout: 10_000 });
    await inboxButton.click();
    // The card's "in #webapp-codex" (the hyphen may be shown as a non-breaking one).
    const where = page.getByText(/\bin\s#?webapp\S?codex/).first();
    await where.waitFor({ state: "visible", timeout: 10_000 });
    const shapes = await where.evaluate((el) => {
      const node = [...el.childNodes].find((n): n is Text => n instanceof Text && /webapp\S?codex/.test(n.data))!;
      const at = node.data.search(/#?webapp\S?codex/);
      const name = document.createRange();
      name.setStart(node, at);
      name.setEnd(node, at + node.data.slice(at).match(/#?webapp\S?codex/)![0].length);
      const lines = (range: Range) => new Set([...range.getClientRects()].filter((r) => r.width > 0).map((r) => Math.round(r.top))).size;
      const head = el.parentElement!;
      const all = document.createRange();
      all.selectNodeContents(head);
      // The card head narrowed step by step, as on narrower phones, down to a width the name alone still fits in.
      const out: { width: number; headLines: number; nameLines: number }[] = [];
      for (let width = 360; width >= 120; width -= 2) {
        head.style.maxWidth = `${width}px`;
        out.push({ width, headLines: lines(all), nameLines: lines(name) });
      }
      head.style.maxWidth = "";
      return out;
    });
    // The head does wrap at the narrower widths, so the name meets a line end somewhere.
    expect(shapes.some((s) => s.headLines > 1)).toBe(true);
    expect(shapes.filter((s) => s.nameLines > 1).map((s) => s.width)).toEqual([]);
  } finally {
    await context.close();
  }
}, 30_000);

browserTest("the Threads setting does not describe threads as a room's only_case258", async () => {
  const { page, context } = await openSite(hub, { human: "maya", width: 1280, height: 900 });
  try {
    await page.getByRole("button", { name: "Settings", exact: true }).click({ timeout: 10_000 });
    const threads = page.getByRole("checkbox", { name: /Threads/ });
    await threads.waitFor({ state: "visible", timeout: 5_000 });
    const label = await threads.evaluate((el) => (el as HTMLInputElement).labels?.[0]?.textContent ?? "");
    const help = (await page.getByText(/3 replies/).first().textContent()) ?? "";
    // The setting and its help are found.
    expect(label).toContain("Threads:");
    expect(help).toContain("3 replies");
    // Threads work in every conversation, so neither presents them as threads "of"/"in"/"back to" the room. Listing
    // rooms among the kinds of conversation is fine.
    expect(`${label}\n${help}`).not.toMatch(/\b(of|in|to) the room\b/i);
  } finally {
    await context.close();
  }
}, 30_000);
