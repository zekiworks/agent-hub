// What stands behind a person in a call (Ümit #42764): with a blur or a wallpaper chosen the others see the person as they
// are and nothing of the room, from the first picture on. The camera shows fixtures/person.jpg (NASA's portrait of Eileen
// Collins, public domain).
import { afterAll, beforeAll, expect } from "bun:test";
import path from "node:path";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core";
import { browserTest, chromePath } from "../support/browser";
import { startHub, type TestHub } from "../support/hub";

const photo = `data:image/jpeg;base64,${Buffer.from(await Bun.file(path.join(import.meta.dir, "../fixtures/person.jpg")).arrayBuffer()).toString("base64")}`;
let hub: TestHub;
let chrome: Browser;
beforeAll(async () => {
  if (!chromePath) return;
  hub = startHub({ humans: ["can", "umit"] });
  chrome = await chromium.launch({
    executablePath: chromePath,
    args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", "--autoplay-policy=no-user-gesture-required"],
  });
});
afterAll(async () => {
  await chrome?.close();
  await hub?.stop();
});

interface Seen {
  /** Colours of places in every picture of the other's camera this page drew. */
  corners: number[][];
}

async function open(person: string, phone = false): Promise<{ page: Page; context: BrowserContext; errors: string[] }> {
  const context = await chrome.newContext({
    viewport: phone ? { width: 390, height: 780 } : { width: 1280, height: 900 },
    isMobile: phone,
    hasTouch: phone,
    permissions: ["microphone", "camera"],
  });
  await context.addInitScript(
    ([session, me, photo]) => {
      if (window !== window.top) return;
      localStorage.setItem("agent-bus.session", session!);
      localStorage.setItem("agent-bus.profile", me!);
      const seen: Seen = { corners: [] };
      Object.assign(window, { seen });
      const ask = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
      navigator.mediaDevices.getUserMedia = async (c) => {
        if (!c?.video) return ask(c);
        const image = new Image();
        image.src = photo!;
        await image.decode();
        const canvas = document.createElement("canvas");
        [canvas.width, canvas.height] = [320, 240];
        const pen = canvas.getContext("2d")!;
        setInterval(() => pen.drawImage(image, 0, 0), 50);
        return canvas.captureStream(15);
      };
      const draw = CanvasRenderingContext2D.prototype.drawImage;
      CanvasRenderingContext2D.prototype.drawImage = function (...how: unknown[]) {
        (draw as (...how: unknown[]) => void).apply(this, how);
        if (!this.canvas.closest(".call-picture") || how[0] instanceof HTMLVideoElement) return;
        // The wall beside her shoulder, the rocket, and her face.
        seen.corners.push([[63, 130], [260, 98], [140, 80]].flatMap(([x, y]) => [...this.getImageData(x!, y!, 1, 1).data.slice(0, 3)]));
      };
    },
    [hub.session(person)!, person, photo]
  );
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto(hub.url);
  return { page, context, errors };
}
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true }).filter({ visible: true }).first();
const seenBy = (page: Page): Promise<number[][]> => page.evaluate(() => (window as unknown as { seen: Seen }).seen.corners.splice(0));
const apart = (a: number[], b: number[]): number => Math.max(...a.map((v, i) => Math.abs(v - b[i]!)));

browserTest("behind a person in a call stands what they chose: the others see the person, and nothing of the room", async () => {
  const [can, umit] = [await open("can"), await open("umit", true)];
  try {
    await button(can.page, "Call umit").click({ timeout: 10_000 });
    await button(umit.page, "Join").tap({ timeout: 10_000 });
    await button(can.page, "Camera on").click({ timeout: 10_000 });
    const picture = umit.page.locator(".call-picture:not(.blank)", { hasText: "can" });
    await picture.waitFor({ timeout: 10_000 });
    await Bun.sleep(500);
    const room = (await seenBy(umit.page)).at(-1)!;
    const shot = async (name: string) => {
      if (!process.env.SHOTS) return;
      await can.page.screenshot({ path: `${process.env.SHOTS}/backdrop-${name}.png` });
      await umit.page.screenshot({ path: `${process.env.SHOTS}/backdrop-${name}-phone.png` });
    };
    const choose = async (name: string) => {
      await button(can.page, "Background").click();
      await can.page.getByRole("menuitemradio", { name }).click();
    };
    for (const name of ["Blur my room", "Vectors and matrices", "Gene sequencing", "Wittgenstein, Nietzsche…"]) {
      await choose(name);
      await Bun.sleep(1500);
      const pictures = await seenBy(umit.page);
      const now = pictures.at(-1)!;
      expect([name, apart(now.slice(6), room.slice(6)) < 30]).toEqual([name, true]);
      expect([name, apart(now.slice(0, 6), room.slice(0, 6)) > 40]).toEqual([name, true]);
      // His own picture has his name on it, over the backdrop.
      const label = can.page.locator(".call-picture figcaption", { hasText: "You" });
      expect(
        await label.evaluate((el) => {
          const { x, y, width, height } = el.getBoundingClientRect();
          (el as HTMLElement).style.pointerEvents = "auto";
          return document.elementFromPoint(x + width / 2, y + height / 2) === el;
        })
      ).toBe(true);
      await shot(name.split(" ")[0]!.toLowerCase().replace(",", ""));
    }
    // Remembered: the camera on again, no picture shows the room, the first neither.
    await button(can.page, "Camera off").click();
    await picture.waitFor({ state: "detached", timeout: 5_000 });
    await seenBy(umit.page);
    await button(can.page, "Camera on").click();
    await picture.waitFor({ timeout: 10_000 });
    await Bun.sleep(700);
    const again = await seenBy(umit.page);
    expect(again.length).toBeGreaterThan(1);
    expect(again.filter((p) => apart(p.slice(0, 6), room.slice(0, 6)) < 40)).toEqual([]);
    await choose("None");
    await Bun.sleep(1000);
    expect(apart((await seenBy(umit.page)).at(-1)!, room)).toBeLessThan(30);

    // Whatever fails when a background is put in, at once or a moment later, no picture shows the room (Codex #42959).
    const { page } = can;
    const breaks: [string, () => Promise<void>][] = [
      ["the worker cannot start", () => page.evaluate(() => {
        const real = window.Worker;
        window.Worker = function () {
          window.Worker = real;
          throw new DOMException("no", "SecurityError");
        } as never;
      })],
      ["the picture cannot be read", () => page.evaluate(() => {
        const real = CanvasRenderingContext2D.prototype.getImageData;
        CanvasRenderingContext2D.prototype.getImageData = () => {
          CanvasRenderingContext2D.prototype.getImageData = real;
          throw new DOMException("no", "SecurityError");
        };
      })],
    ];
    for (const [what, broken] of breaks) {
      await broken();
      await choose("Gene sequencing");
      await picture.waitFor({ state: "detached", timeout: 5_000 });
      await seenBy(umit.page);
      await Bun.sleep(900);
      expect([what, (await seenBy(umit.page)).length, await picture.count()]).toEqual([what, 0, 0]);
      // On again by a press: my room, as the page has said.
      await button(page, "Camera on").click();
      await picture.waitFor({ timeout: 10_000 });
    }

    // Without what finds the person there is no picture at all.
    await can.context.route("**/person.bin", (route) => route.abort());
    await choose("Blur my room");
    await can.page.getByText("so your camera went off").waitFor({ timeout: 10_000 });
    await picture.waitFor({ state: "detached", timeout: 5_000 });
    // On again by a press: without one, as the page had said.
    await button(can.page, "Camera on").click();
    await picture.waitFor({ timeout: 10_000 });
    expect([...can.errors, ...umit.errors]).toEqual([]);
  } finally {
    await can.context.close();
    await umit.context.close();
  }
}, 90_000);
