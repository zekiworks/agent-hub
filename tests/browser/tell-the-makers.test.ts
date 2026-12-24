// Tools → Report a problem (Ümit #40656): to whoever runs this Hub, as before; for Agent Hub itself a link to its public
// bug form with the version and system filled in, and one for ideas. What was typed for the Hub is in neither.
import { afterAll, beforeAll, expect } from "bun:test";
import hubPackage from "../../package.json";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { connectAgent, post, startHub, type TestHub } from "../support/hub";

let hub: TestHub;
let keeper: Awaited<ReturnType<typeof connectAgent>>;
beforeAll(async () => {
  hub = startHub({ humans: ["maya"], bugReportsTo: "keeper" });
  keeper = await connectAgent(hub, "keeper");
  await post(hub, "/api/messages", "maya", { from: "maya", to: "#shop", text: "the shop" });
});
afterAll(async () => {
  keeper.connection.close();
  await closeBrowser();
  await hub.stop();
});

for (const phone of [false, true]) {
  browserTest(`on a ${phone ? "phone" : "computer"}, a report goes to this Hub's keeper, and the links lead to the makers' public form with nothing typed here in them`, async () => {
    const { page, context, errors } = await openSite(hub, { human: "maya", ...(phone ? { phone: true } : { width: 1280 }) });
    try {
      await page.locator("#report-btn").waitFor({ state: "attached", timeout: 10_000 });
      await page.evaluate(() => document.querySelector<HTMLButtonElement>("#report-btn")!.click());
      const dialog = page.getByRole("dialog", { name: "Report a problem" });
      await dialog.getByRole("textbox").fill("The secret ledger does not open");
      const makers = dialog.getByRole("link", { name: "Tell the makers of Agent Hub" });
      await page.waitForFunction(() => document.querySelector<HTMLAnchorElement>(".report-makers a")!.href.includes("version="), undefined, { timeout: 5000 });
      const to = new URL((await makers.getAttribute("href"))!);
      expect(to.origin + to.pathname).toBe("https://github.com/zekiworks/agent-hub/issues/new");
      expect(to.searchParams.get("template")).toBe("bug.yml");
      expect(to.searchParams.get("version")).toBe(hubPackage.version);
      expect(to.searchParams.get("os")!.length).toBeGreaterThan(3);
      expect(to.href).not.toContain("ledger");
      expect(await makers.getAttribute("target")).toBe("_blank");
      expect(await dialog.getByRole("link", { name: "Ideas and questions" }).getAttribute("href")).toBe("https://github.com/zekiworks/agent-hub/issues/1");
      await dialog.getByText("It is public: leave out names and private messages.").waitFor();
      const box = (await dialog.boundingBox())!;
      expect(box.x >= 0 && box.x + box.width <= page.viewportSize()!.width).toBe(true);
      if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/makers-${phone ? "phone" : "desk"}.png` });
      // The Hub's answer takes a moment: what is typed meanwhile is not taken for sent.
      const answered = Promise.withResolvers<void>();
      await page.route("**/api/bug-reports", async (route) => {
        const response = await route.fetch();
        await answered.promise;
        await route.fulfill({ response });
      });
      await dialog.getByRole("button", { name: "Send", exact: true }).click();
      await dialog.getByRole("textbox").press("End");
      await page.keyboard.type(", second, unsent");
      expect(await dialog.getByRole("textbox").inputValue()).toBe("The secret ledger does not open");
      answered.resolve();
      await dialog.getByText("Thanks: the report was sent to the agent that maintains this Hub.").waitFor({ timeout: 5000 });
      await dialog.getByRole("textbox").fill("And another");
      expect(await dialog.getByRole("textbox").inputValue()).toBe("And another");
      await dialog.getByRole("button", { name: "Close", exact: true }).click();
      await dialog.waitFor({ state: "hidden" });
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  }, 40_000);
}
