// Extensions declare their own button in the Workspace's rail (Can #31868): a page served with
// `--ext NAME=URL,launcher=LABEL,icon=ICON` gets a rail button with one of the website's icons or an SVG it serves itself,
// opens in the Workspace from there, and is no longer an item of Tools; a launcher without icon= stays in Tools.
import { afterAll, beforeAll, expect, test } from "bun:test";
import path from "node:path";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { startHub, type TestHub } from "../support/hub";

const SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect x="3" y="3" width="18" height="18"/></svg>';
let page: ReturnType<typeof Bun.serve>;
let hub: TestHub;
let iconAsked = 0;

beforeAll(() => {
  page = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      const url = new URL(req.url);
      if (url.pathname.endsWith("/icon.svg")) {
        iconAsked++;
        return new Response(SVG, { headers: { "Content-Type": "image/svg+xml" } });
      }
      return new Response("<!doctype html><title>board</title><p>The GPU board</p>", { headers: { "Content-Type": "text/html" } });
    },
  });
  const url = `http://127.0.0.1:${page.port}`;
  hub = startHub({
    humans: ["carol"],
    extensions: { gpus: url, flags: url, demos: url },
    launchers: { gpus: "GPUs", flags: "Flags", demos: "Demos" },
    railIcons: { gpus: "icon.svg", flags: "flag" },
  });
});

afterAll(async () => {
  await closeBrowser();
  await hub.stop();
  page.stop(true);
});

browserTest("a page's declared icon puts it in the rail, opening it in the Workspace, and takes it out of Tools", async () => {
  const { page: tab, context, errors } = await openSite(hub, { width: 1400 });
  try {
    const rail = tab.getByRole("toolbar", { name: "Workspace rail" });
    const gpus = rail.getByRole("button", { name: "GPUs", exact: true });
    await gpus.waitFor({ timeout: 10_000 });
    // Its own SVG, fetched through the Hub and drawn in the rail's colour; Flags with the website's flag icon.
    const mask = await gpus.locator(".rail-icon").evaluate((el) => getComputedStyle(el).maskImage || getComputedStyle(el).webkitMaskImage);
    expect(mask).toContain("/ext/gpus/");
    expect(mask).toContain("icon.svg");
    for (let i = 0; i < 50 && iconAsked === 0; i++) await Bun.sleep(100);
    expect(iconAsked).toBeGreaterThan(0);
    expect(await rail.getByRole("button", { name: "Flags", exact: true }).locator("svg.icon-flag").count()).toBe(1);
    // After the Hub's own buttons.
    const names = await rail.getByRole("button").evaluateAll((buttons) =>
      buttons.filter((b) => !(b as HTMLElement).hidden).map((b) => b.getAttribute("aria-label"))
    );
    expect(names.slice(-2).sort()).toEqual(["Flags", "GPUs"]);
    expect(names[0]).toMatch(/^Your inbox/);

    await gpus.click();
    expect(await gpus.getAttribute("aria-pressed")).toBe("true");
    await tab.frameLocator("iframe[title='GPUs']").getByText("The GPU board").waitFor({ timeout: 10_000 });

    // Tools keeps the launcher without an icon, not those in the rail.
    await tab.getByRole("button", { name: "Tools" }).click();
    const menu = tab.getByRole("menu");
    await menu.getByRole("menuitem", { name: "Demos" }).waitFor({ timeout: 5_000 });
    expect(await menu.getByRole("menuitem", { name: /^(GPUs|Flags)$/ }).count()).toBe(0);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

const CLI = path.join(import.meta.dir, "../../packages/cli/src/bin.ts");
async function serve(ext: string): Promise<{ code: number; output: string }> {
  const child = Bun.spawn(["bun", CLI, "serve", "--port", "0", "--ext", ext], { stdout: "pipe", stderr: "pipe" });
  const timer = setTimeout(() => child.kill(), 15_000);
  const code = await child.exited;
  clearTimeout(timer);
  return { code, output: (await new Response(child.stderr).text()) + (await new Response(child.stdout).text()) };
}

test("serve refuses an icon= that is neither an icon name nor an SVG path under the page, and one without launcher=", async () => {
  const outside = await serve("gpus=http://127.0.0.1:9,launcher=GPUs,icon=../../secret.svg");
  expect(outside.code).not.toBe(0);
  expect(outside.output).toContain("icon= takes an icon name");
  const alone = await serve("gpus=http://127.0.0.1:9,icon=flag");
  expect(alone.code).not.toBe(0);
  expect(alone.output).toContain("icon= goes with launcher=");
}, 40_000);
