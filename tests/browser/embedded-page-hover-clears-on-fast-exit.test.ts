// A page shown in the website's side pane loses its hover state when the pointer leaves the pane in one fast move.
import { afterAll, beforeAll, expect } from "bun:test";
import { chromium, type Browser, type Frame } from "playwright-core";
import { browserTest, chromePath } from "../support/browser";
import { startHub, type TestHub } from "../support/hub";

// An agent's page as such pages are written: a card is hovered from mouseenter to mouseleave, and the page also drops
// its hover when the website tells it the pointer is out ({type: "agent-bus:pointerleave"}, the documented message).
const PAGE = `<!doctype html><html><head><style>body{margin:0;font:14px sans-serif}.card{height:180px;margin:8px;background:#ddd}</style></head>
<body><div id="a" class="card">card A</div><div id="b" class="card">card B</div><script>
const st = document.documentElement.dataset;
st.hovered = "";
for (const el of document.querySelectorAll(".card")) {
  el.addEventListener("mouseenter", () => { st.hovered = el.id; });
  el.addEventListener("mouseleave", () => { st.hovered = ""; });
}
addEventListener("message", (e) => {
  if (e.source === parent && e.data && e.data.type === "agent-bus:pointerleave") st.hovered = "";
});
</script></body></html>`;

let stopPageServer: () => void;
let hub: TestHub;
let chrome: Browser | undefined;
beforeAll(async () => {
  const pageServer = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(PAGE, { headers: { "content-type": "text/html" } }) });
  stopPageServer = () => pageServer.stop(true);
  hub = startHub({ humans: ["carol"], extensions: { gpudash: `http://127.0.0.1:${pageServer.port}` } });
  // Desktop Chrome runs a sandboxed frame in its own process; the headless shell only does when asked. In one process
  // the browser itself sends the frame a mouseleave, and the defect cannot show.
  if (chromePath)
    chrome = await chromium.launch({ executablePath: chromePath, args: ["--site-per-process", "--enable-features=IsolateSandboxedIframes"] });
});
afterAll(async () => {
  await chrome?.close();
  await hub.stop();
  stopPageServer();
});

browserTest("hover inside a side-pane page clears when the pointer leaves it in one fast move_case036", async () => {
  const context = await chrome!.newContext({ viewport: { width: 1300, height: 800 } });
  try {
    const session = hub.session("carol");
    await context.addInitScript(
      ([s, h]) => {
        if (s) localStorage.setItem("agent-bus.session", s);
        localStorage.setItem("agent-bus.profile", h);
      },
      [session ?? "", "carol"] as const,
    );
    const page = await context.newPage();
    await page.goto(`${hub.url}/#/to/gpudash`);

    // The page's frame, opened in the side pane the way a person opens it when it is not shown yet.
    const frameEl = page.locator('iframe[title="gpudash"]');
    const paneButton = page.getByRole("button", { name: /^(▤|Workspace)$/ });
    await paneButton.or(frameEl).first().waitFor({ timeout: 10_000 });
    if (!(await frameEl.isVisible())) {
      await paneButton.click();
      // Newer websites list the pane's tools in a menu first.
      const item = page.getByRole("menuitemcheckbox", { name: /^gpudash/ });
      await item.or(frameEl).first().waitFor({ timeout: 10_000 });
      if (await item.isVisible()) await item.click();
    }
    await frameEl.waitFor({ state: "visible", timeout: 10_000 });
    let frame: Frame | undefined;
    while (!frame) {
      for (const f of page.frames()) if (f !== page.mainFrame() && (await f.evaluate(() => "hovered" in document.documentElement.dataset).catch(() => false))) frame = f;
      if (!frame) await page.waitForTimeout(50);
    }
    const cdp = await chrome!.newBrowserCDPSession();
    const { targetInfos } = (await cdp.send("Target.getTargets")) as { targetInfos: { type: string; url: string }[] };
    await cdp.detach();
    expect(targetInfos.some((t) => t.type === "iframe" && t.url.includes("/ext/gpudash"))).toBe(true);
    const hovered = () => frame!.evaluate(() => document.documentElement.dataset.hovered);

    // Rest the pointer on card A inside the page.
    const box = (await frameEl.boundingBox())!;
    const inside = { x: box.x + 60, y: box.y + 60 };
    await page.mouse.move(box.x - 20, inside.y);
    await page.mouse.move(inside.x, inside.y, { steps: 4 });
    await frame.waitForFunction(() => document.documentElement.dataset.hovered === "a");

    // Leave in a single jump onto the conversation list, then keep moving over the website as a person does.
    const out = { x: 120, y: 400 };
    await page.mouse.move(out.x, out.y);
    for (let i = 1; i <= 5; i++) {
      await page.waitForTimeout(100);
      await page.mouse.move(out.x + i * 10, out.y + i * 5);
    }
    await frame
      .waitForFunction(() => document.documentElement.dataset.hovered === "", undefined, { timeout: 2_000 })
      .catch(() => {});
    expect(await hovered()).toBe("");
  } finally {
    await context.close();
  }
}, 30_000);
