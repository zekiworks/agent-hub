// An attached HTML page that follows the device's colours can be read in the Workspace, on a dark device and a light one:
// its text was white on the frame's white (Can #49624). One that says nothing about colours stays black on white.
import { afterAll, expect } from "bun:test";
import { browser, browserTest, closeBrowser } from "../support/browser";
import { post, startHub } from "../support/hub";

const hub = startHub({ humans: ["maya"] });
afterAll(async () => {
  await closeBrowser();
  await hub.stop();
});

const PAGES = {
  "device.html": '<!doctype html><style>:root{color-scheme:light dark}body{margin:0;font:700 60px sans-serif}</style><p>Follows the device</p>',
  "plain.html": '<!doctype html><style>body{margin:0;font:700 60px sans-serif}</style><p>Says nothing</p>',
};

for (const colorScheme of ["dark", "light"] as const) {
  browserTest(`an attached page's text stands out from its ground on a ${colorScheme} device`, async () => {
    const fileIds: string[] = [];
    for (const [name, body] of Object.entries(PAGES)) {
      const res = await fetch(`${hub.url}/api/files?from=maya&name=${name}`, { method: "POST", headers: { ...hub.as("maya"), "Content-Type": "text/html" }, body });
      fileIds.push(((await res.json()) as { file: { id: string } }).file.id);
    }
    const { message } = await post(hub, "/api/messages", "maya", { from: "maya", to: `#${colorScheme}`, text: "two pages", fileIds });
    const context = await (await browser()).newContext({ colorScheme, viewport: { width: 1280, height: 800 } });
    try {
      await context.addInitScript((session: string) => {
        localStorage.setItem("agent-bus.session", session);
        localStorage.setItem("agent-bus.profile", "maya");
      }, hub.session("maya"));
      const page = await context.newPage();
      for (const name of Object.keys(PAGES)) {
        await page.goto(`${hub.url}/#/c/${message.conversationId}`);
        await page.reload();
        await page.locator("#message-list").getByText(name).first().click({ timeout: 10_000 });
        await page.frameLocator(".doc-frame").locator("p").waitFor({ timeout: 10_000 });
        await Bun.sleep(300);
        const png = (await page.locator(".doc-frame").screenshot()).toString("base64");
        // How light its darkest and its lightest pixels are, inside the frame's border.
        const [darkest, lightest] = await page.evaluate(async (src) => {
          const image = new Image();
          image.src = `data:image/png;base64,${src}`;
          await image.decode();
          const pen = Object.assign(document.createElement("canvas"), { width: image.width, height: image.height }).getContext("2d")!;
          pen.drawImage(image, 0, 0);
          const data = pen.getImageData(8, 40, image.width - 16, 200).data;
          let [low, high] = [255, 0];
          for (let i = 0; i < data.length; i += 4) {
            const light = (data[i]! + data[i + 1]! + data[i + 2]!) / 3;
            low = Math.min(low, light);
            high = Math.max(high, light);
          }
          return [low, high];
        }, png);
        expect({ name, readable: lightest! - darkest! > 180 }).toEqual({ name, readable: true });
      }
    } finally {
      await context.close();
    }
  }, 40_000);
}
