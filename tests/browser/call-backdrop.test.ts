// What stands behind a person in a call (Ümit #42764): with a blur or a wallpaper chosen the others see the person as they
// are and nothing of the room, from the first picture on. The camera shows fixtures/person.jpg (NASA's portrait of Eileen
// Collins, public domain).
import { afterAll, afterEach, beforeAll, beforeEach, expect } from "bun:test";
import path from "node:path";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core";
import { browserTest, chromePath } from "../support/browser";
import { startHub, type TestHub } from "../support/hub";

const photo = `data:image/jpeg;base64,${Buffer.from(await Bun.file(path.join(import.meta.dir, "../fixtures/person.jpg")).arrayBuffer()).toString("base64")}`;
let hub: TestHub;
let chrome: Browser;
beforeAll(async () => {
  if (!chromePath) return;
  chrome = await chromium.launch({
    executablePath: chromePath,
    args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", "--autoplay-policy=no-user-gesture-required"],
  });
});
afterAll(() => chrome?.close());
// Whose page is closed is still in their call for a while: each test has a Hub of its own, so that nobody is left in one.
beforeEach(() => void (hub = startHub({ humans: ["can", "umit", "cem", "eda", "ada", "bora"], calls: { quicker: 20 } })));
afterEach(() => hub.stop());

interface Seen {
  /** Colours of places in every picture of the other's camera this page drew, and when it did. */
  corners: number[][];
  at: number[];
  /** Pictures of the other's screen it drew. */
  screens: number;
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
      const seen: Seen = { corners: [], at: [], screens: 0 };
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
        // How much light there is, and whether anyone is there (Ümit #43000).
        const scene = window as unknown as { light?: number; empty?: boolean };
        setInterval(() => {
          pen.globalAlpha = 1;
          pen.fillStyle = "#000";
          pen.fillRect(0, 0, 320, 240);
          pen.globalAlpha = scene.light ?? 1;
          pen.fillStyle = "#b9b3aa";
          if (scene.empty) pen.fillRect(0, 0, 320, 240);
          else pen.drawImage(image, 0, 0);
        }, 50);
        return canvas.captureStream(15);
      };
      navigator.mediaDevices.getDisplayMedia = async () => {
        const screen = Object.assign(document.createElement("canvas"), { width: 1280, height: 720 });
        const pen = screen.getContext("2d")!;
        let n = 0;
        setInterval(() => {
          pen.fillStyle = `hsl(${(n += 40) % 360} 60% 50%)`;
          pen.fillRect(0, 0, 1280, 720);
        }, 200);
        return screen.captureStream(10);
      };
      const draw = CanvasRenderingContext2D.prototype.drawImage;
      CanvasRenderingContext2D.prototype.drawImage = function (...how: unknown[]) {
        (draw as (...how: unknown[]) => void).apply(this, how);
        if (!this.canvas.closest(".call-picture") || how[0] instanceof HTMLVideoElement) return;
        if (this.canvas.parentElement!.matches(".call-screen")) return void seen.screens++;
        seen.at.push(performance.now());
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
const seenAll = (page: Page): Promise<Seen> => page.evaluate(() => {
  const { seen } = window as unknown as { seen: Seen };
  return { corners: seen.corners.splice(0), at: seen.at.splice(0), screens: seen.screens };
});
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
    // One button beside the camera's, on no picture (Ümit #43624).
    expect(await can.page.getByRole("button", { name: "Background" }).filter({ visible: true }).count()).toBe(1);
    expect(await can.page.locator(".call-feed-buttons > button").evaluateAll((all) => all.slice(0, 2).map((b) => b.getAttribute("title")))).toEqual(["Camera off", "Background"]);
    for (const name of ["Blur my room", "Plain, with a leaf"]) {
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
      await choose("Plain, with a leaf");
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

browserTest("in a dark room the person stays in front of the wallpaper, an empty one stays hidden, and my own picture says that nobody is seen (Ümit #43000)", async () => {
  // Not the two of the call before, which may still be ending.
  const [cem, eda] = [await open("cem"), await open("eda", true)];
  try {
    await button(cem.page, "Call eda").click({ timeout: 10_000 });
    await button(eda.page, "Join").tap({ timeout: 10_000 });
    await button(cem.page, "Camera on").click({ timeout: 10_000 });
    await eda.page.locator(".call-picture:not(.blank)", { hasText: "cem" }).waitFor({ timeout: 10_000 });
    await button(cem.page, "Background").click();
    await cem.page.getByRole("menuitemradio", { name: "Plain, with a leaf" }).click();
    const scene = (light: number, empty: boolean) => cem.page.evaluate((now) => void Object.assign(window, now), { light, empty });
    /** What the other sees now, once a second of it is over. */
    const now = async () => {
      await Bun.sleep(1500);
      return (await seenBy(eda.page)).at(-1)!;
    };
    const note = cem.page.locator(".call-nobody");
    const bright = await now();

    // Her face is as dark as the camera has it, and not the wallpaper; the wall beside her is the wallpaper as before.
    await scene(0.04, false);
    const dark = await now();
    expect(Math.max(...dark.slice(6))).toBeLessThan(45);
    expect(apart(dark.slice(0, 6), bright.slice(0, 6))).toBeLessThan(30);
    expect(await note.isVisible()).toBe(false);

    await scene(0.04, true);
    await cem.page.getByText("It's too dark to see you").waitFor({ timeout: 5_000 });
    const wallpaper = await now();
    expect(apart(wallpaper.slice(0, 6), bright.slice(0, 6))).toBeLessThan(30);
    expect(apart(wallpaper.slice(6), dark.slice(6))).toBeGreaterThan(15);
    if (process.env.SHOTS) await cem.page.screenshot({ path: `${process.env.SHOTS}/too-dark.png` });
    await scene(1, true);
    await cem.page.getByText("You are not in the picture").waitFor({ timeout: 5_000 });
    await scene(1, false);
    await note.waitFor({ state: "hidden", timeout: 5_000 });
    expect([...cem.errors, ...eda.errors]).toEqual([]);
  } finally {
    await cem.context.close();
    await eda.context.close();
  }
}, 60_000);

browserTest("the finer cut-out takes over in a call once it is ready, and when it falls silent the plain one goes on, without the room (Can #46849)", async () => {
  const [can, umit] = [await open("can"), await open("umit")];
  try {
    // A stand-in, ready after a while: the whole picture is a person, 15 times, and then not a word. Playwright does not
    // see what a worker's worker asks for, so its address changes.
    const standIn = `let left = 15; onmessage = ({ data }) => {
      if ("upright" in data) setTimeout(() => postMessage({ width: 512, height: 320 }), 1500);
      else if (left-- > 0) postMessage({ person: new Float32Array(512 * 320).fill(1) });
    }`;
    await can.context.route("**/backdrop-worker.js", async (route) => {
      const response = await route.fetch();
      const parts = (await response.text()).split('"/fine-worker.js"');
      expect(parts.length).toBe(2);
      await route.fulfill({ response, body: parts.join(JSON.stringify(`data:text/javascript,${encodeURIComponent(standIn)}`)) });
    });
    await button(can.page, "Call umit").click({ timeout: 10_000 });
    await button(umit.page, "Join").click({ timeout: 10_000 });
    await button(can.page, "Camera on").click({ timeout: 10_000 });
    await umit.page.locator(".call-picture:not(.blank)", { hasText: "can" }).waitFor({ timeout: 10_000 });
    await Bun.sleep(500);
    const room = (await seenBy(umit.page)).at(-1)!.slice(0, 6);
    await button(can.page, "Background").click();
    await can.page.getByRole("menuitemradio", { name: "Plain, with a leaf" }).click();
    await Bun.sleep(700);
    await seenBy(umit.page);
    const seen: boolean[] = [];
    for (const by = Date.now() + 15_000; Date.now() < by && !(seen.includes(true) && seen.slice(seen.lastIndexOf(true)).length > 10); await Bun.sleep(100))
      seen.push(...(await seenBy(umit.page)).map((now) => apart(now.slice(0, 6), room) < 30));
    // Hidden, then as the stand-in said, then hidden again, with no picture between that says otherwise.
    expect(seen.filter((now, i) => now !== seen[i - 1])).toEqual([false, true, false]);
    expect(await button(can.page, "Camera off").isVisible()).toBe(true);
    expect([...can.errors, ...umit.errors]).toEqual([]);
  } finally {
    await can.context.close();
    await umit.context.close();
  }
}, 60_000);

browserTest("the finer cut-out finds the person in wide and in upright pictures, and steps aside where it is slow (Can #46849)", async () => {
  // Without a graphics chip Chrome calculates it itself, slowly.
  const browser = await chromium.launch({ executablePath: chromePath, args: ["--enable-unsafe-swiftshader"] });
  try {
    const page = await browser.newPage();
    const ask = (upright: boolean) =>
      page.evaluate(
        async ([photo, upright]) => {
          const image = new Image();
          image.src = photo;
          await image.decode();
          const [width, height] = upright ? [320, 512] : [512, 320];
          const pen = Object.assign(document.createElement("canvas"), { width, height }).getContext("2d")!;
          pen.drawImage(image, 0, 0, width, height);
          const { data } = pen.getImageData(0, 0, width, height);
          const worker = new Worker("/fine-worker.js", { type: "module" });
          const said = <T>() => new Promise<T | string>((resolve) => ((worker.onmessage = (event) => resolve(event.data)), (worker.onerror = (event) => resolve(event.message))));
          worker.postMessage({ upright });
          const ready = await said<{ width: number; height: number }>();
          if (typeof ready === "string") return ready;
          worker.postMessage({ rgb: Float32Array.from({ length: width * height * 3 }, (_, i) => data[Math.floor(i / 3) * 4 + (i % 3)]! / 255) });
          const answer = await said<{ person: Float32Array }>();
          worker.terminate();
          if (typeof answer === "string") return answer;
          // Her face, the wall beside her shoulder, and the rocket, as places of the 320 × 240 photo.
          return [ready.width, ready.height, ...[[140, 80], [63, 130], [260, 98]].map(([x, y]) => Math.round(answer.person[Math.floor((y! / 240) * height) * width + Math.floor((x! / 320) * width)]! * 10) / 10)];
        },
        [photo, upright] as const
      );
    await page.goto(`${hub.url}/auth`);
    expect(await ask(false)).toMatch(/No graphics chip/);
    const changes: [string, string][] = [["/SwiftShader|", "/"]];
    await page.route("**/fine-worker.js", async (route) => {
      const response = await route.fetch();
      let body = await response.text();
      for (const [from, to] of changes) {
        expect(body.split(from).length).toBe(2);
        body = body.replace(from, to);
      }
      await route.fulfill({ response, body });
    });
    expect(await ask(false)).toMatch(/ms for a picture are too many/);
    changes.push(["MOST_MS = 40", "MOST_MS = 1e6"]);
    expect(await ask(false)).toEqual([512, 320, 1, 0, 0]);
    expect(await ask(true)).toEqual([320, 512, 1, 0, 0]);
  } finally {
    await browser.close();
  }
}, 120_000);

browserTest("sharing a screen beside a camera with a backdrop shows both, both moving, and never the room: as it starts and stops, in a hidden page, with another backdrop, or when that is late (Ümit #43556)", async () => {
  const [can, umit] = [await open("ada"), await open("bora")];
  const { page } = can;
  try {
    await button(page, "Call bora").click({ timeout: 10_000 });
    await button(umit.page, "Join").click({ timeout: 10_000 });
    await button(page, "Camera on").click({ timeout: 10_000 });
    const of = (name: string) => umit.page.locator(`.call-picture:has(> figcaption:text-is("${name}"))`);
    const seen = (name: string) => of(name).and(umit.page.locator(":not(.blank)")).waitFor({ timeout: 10_000 });
    await seen("ada");
    await Bun.sleep(500);
    const room = (await seenBy(umit.page)).at(-1)!;
    const choose = async (name: string) => {
      await button(page, "Background").click();
      await page.getByRole("menuitemradio", { name }).click();
    };
    const behind = (hidden: boolean) => page.evaluate((hidden) => {
      Object.defineProperty(document, "visibilityState", { configurable: true, get: () => (hidden ? "hidden" : "visible") });
      document.dispatchEvent(new Event("visibilitychange"));
    }, hidden);
    await choose("Plain, with a leaf");
    await Bun.sleep(1500);
    await seenAll(umit.page);

    /** After `act`: the camera's pictures go on with no gap in which its place would be empty, none of them of the room; the screen as said. */
    let last = await umit.page.evaluate(() => performance.now());
    const goesOn = async (what: string, act: () => Promise<unknown>, screen: boolean): Promise<void> => {
      const { screens } = await seenAll(umit.page);
      await act();
      await Bun.sleep(1800);
      const now = await seenAll(umit.page);
      const bare = now.corners.filter((p) => apart(p.slice(0, 6), room.slice(0, 6)) < 40).length;
      const gap = Math.max(...now.at.map((at, i) => at - (now.at[i - 1] ?? last)));
      expect([what, now.corners.length > 3, bare, gap < 3000, now.screens - screens > 1]).toEqual([what, true, 0, true, screen]);
      last = now.at.at(-1)!;
    };
    await goesOn("sharing starts", () => button(page, "Share your screen").click(), true);
    await seen("ada's screen");
    await goesOn("the page is hidden", () => behind(true), true);
    await goesOn("still hidden", async () => undefined, true);
    await goesOn("in front again", () => behind(false), true);
    await goesOn("another backdrop", () => choose("Blur my room"), true);
    await goesOn("sharing stops", () => button(page, "Stop sharing your screen").click(), false);
    await goesOn("and starts again", () => button(page, "Share your screen").click(), true);
    await button(page, "Camera off").click();
    await of("ada").waitFor({ state: "detached", timeout: 5_000 });
    const { screens } = await seenAll(umit.page);
    await Bun.sleep(1500);
    const without = await seenAll(umit.page);
    expect([without.screens > screens + 1, without.corners.length]).toEqual([true, 0]);
    await button(page, "Camera on").click();
    await seen("ada");

    // The backdrop is not done in time: no picture of the camera at all, its place empty, and the screen goes on.
    await behind(true);
    await page.evaluate(() => {
      const real = Worker.prototype.postMessage;
      Worker.prototype.postMessage = function (...how: unknown[]) {
        if (!(how[0] as { picture?: unknown }).picture) (real as (...how: unknown[]) => void).apply(this, how);
      };
    });
    await Bun.sleep(500);
    const late = await seenAll(umit.page);
    await of("ada").and(umit.page.locator(".blank")).waitFor({ timeout: 5_000 });
    const none = await seenAll(umit.page);
    expect([none.corners.length, none.screens > late.screens]).toEqual([0, true]);
    expect([...can.errors, ...umit.errors]).toEqual([]);
  } finally {
    await can.context.close();
    await umit.context.close();
  }
}, 90_000);

/** `page` has a camera of 640 × 480, all red, and a backdrop of green grain that takes so many ms by the width of the picture. */
const fakeDressing = (page: Page, takes: Record<number, number>): Promise<void> => page.evaluate((takes) => {
  localStorage.setItem("agent-bus.backdrop", "blur");
  const real = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
  navigator.mediaDevices.getUserMedia = async (c) => {
    if (!c?.video) return real(c);
    const canvas = Object.assign(document.createElement("canvas"), { width: 640, height: 480 });
    const pen = canvas.getContext("2d")!;
    setInterval(() => ((pen.fillStyle = "#f00"), pen.fillRect(0, 0, 640, 480)), 30);
    return canvas.captureStream(30);
  };
  const grain = new Map<number, Uint8ClampedArray>();
  for (const [width, height] of [[320, 240], [480, 360], [640, 480]] as const) {
    grain.set(width, new Uint8ClampedArray(Uint32Array.from({ length: width * height }, () => 0xff000000 | ((100 + Math.random() * 100) << 8)).buffer));
  }
  const dressed: number[] = [];
  const gives: number[] = [];
  Object.assign(window, { dressed, gives });
  const send = WebSocket.prototype.send;
  WebSocket.prototype.send = function (data) {
    if (typeof data === "string" && data.startsWith('{"type":"gives"')) gives.push(JSON.parse(data).side);
    send.call(this, data);
  };
  window.Worker = class {
    onmessage?: (event: { data: unknown }) => void;
    postMessage({ picture: { width, height } }: { picture: { width: number; height: number } }): void {
      dressed.push(width);
      setTimeout(() => this.onmessage?.({ data: { others: { width, height, data: grain.get(width)!.slice() } } }), takes[width]!);
    }
    terminate(): void {}
  } as never;
}, takes);

browserTest("a background too slow for the largest pictures goes on with the next smaller ones, and is not taken for quick by smaller ones than it was timed with (review of #115)", async () => {
  const [can, umit] = [await open("can"), await open("umit")];
  try {
    await fakeDressing(can.page, { 320: 5, 480: 40, 640: 160 });
    const said = () => can.page.evaluate(() => {
      const { dressed, gives } = window as unknown as { dressed: number[]; gives: number[] };
      return { dressed: [...dressed], gives: [...gives] };
    });
    await button(can.page, "Call umit").click({ timeout: 10_000 });
    await button(umit.page, "Join").click({ timeout: 10_000 });
    // Seen small: 480 may be tried, but not 640 before a picture of 480 was made.
    await umit.page.setViewportSize({ width: 1280, height: 500 });
    await button(can.page, "Camera on").click({ timeout: 10_000 });
    await umit.page.locator(".call-picture:not(.blank)", { hasText: "can" }).waitFor({ timeout: 10_000 });
    await Bun.sleep(6000);
    const small = await said();
    expect([[...new Set(small.dressed)], small.gives]).toEqual([[320], [320, 480]]);
    // Seen large: 480, then 640, which is too slow, and 480 again, never less.
    await umit.page.setViewportSize({ width: 1280, height: 900 });
    await button(umit.page, "Full screen").click();
    for (const by = Date.now() + 15_000; !(await said()).dressed.includes(640); await Bun.sleep(50)) if (Date.now() > by) throw new Error("640 was not tried");
    await Bun.sleep(4000);
    const large = await said();
    expect(large.gives).toEqual([320, 480, 640, 480]);
    expect([...new Set(large.dressed.slice(large.dressed.indexOf(640)))]).toEqual([640, 480]);
    expect(large.dressed.at(-1)).toBe(480);
    expect([...can.errors, ...umit.errors]).toEqual([]);
  } finally {
    await can.context.close();
    await umit.context.close();
  }
}, 60_000);

browserTest("larger pictures too have the backdrop in, also the small ones made of them for somebody else", async () => {
  const [can, umit, cem] = [await open("can"), await open("umit"), await open("cem", true)];
  const { page } = can;
  try {
    // A camera that is all red, and a backdrop at once, of green grain (a plain picture is too small to tell a line's pace by):
    // on a busy computer the real one stays at small pictures.
    await fakeDressing(page, { 320: 5, 480: 5, 640: 5 });
    for (const who of [umit, cem]) {
      await who.page.evaluate(() => {
        const drawn: { side: number; red: number }[] = [];
        Object.assign(window, { drawn });
        const draw = CanvasRenderingContext2D.prototype.drawImage;
        CanvasRenderingContext2D.prototype.drawImage = function (...how: unknown[]) {
          (draw as (...how: unknown[]) => void).apply(this, how);
          if (!this.canvas.closest(".call-picture")) return;
          const [red, green] = this.getImageData(20, 20, 1, 1).data as unknown as [number, number];
          drawn.push({ side: this.canvas.width, red: red - green });
        };
      });
    }
    const drawnBy = (who: Page) => who.evaluate(() => (window as unknown as { drawn: { side: number; red: number }[] }).drawn);
    await button(page, "Call umit").click({ timeout: 10_000 });
    await button(umit.page, "Join").click({ timeout: 10_000 });
    await button(page, "Bring cem into the call").click({ timeout: 10_000 });
    await button(cem.page, "Join").tap({ timeout: 10_000 });
    await button(page, "Camera on").click({ timeout: 10_000 });
    await umit.page.locator(".call-picture:not(.blank)", { hasText: "can" }).waitFor({ timeout: 10_000 });
    await button(umit.page, "Full screen").click();
    for (const by = Date.now() + 20_000; !(await drawnBy(umit.page)).some(({ side }) => side === 640); await Bun.sleep(100)) if (Date.now() > by) throw new Error("no large picture came");
    await Bun.sleep(1000);
    for (const who of [umit, cem]) {
      const drawn = await drawnBy(who.page);
      expect(drawn.length).toBeGreaterThan(10);
      expect(drawn.filter(({ red }) => red > 0)).toEqual([]);
    }
    expect((await drawnBy(cem.page)).at(-1)!.side).toBe(320);
    expect([...can.errors, ...umit.errors, ...cem.errors]).toEqual([]);
  } finally {
    for (const who of [can, umit, cem]) await who.context.close();
  }
}, 90_000);

browserTest("what stands behind me is chosen in Settings before a call, and during one there and beside the camera button, one choice (Ümit #43624)", async () => {
  const [cem, eda] = [await open("cem", true), await open("eda")];
  const { page } = eda;
  try {
    const settings = page.locator("#settings-dialog");
    const inSettings = (name: string) => settings.getByRole("radiogroup", { name: "Behind you in calls" }).getByRole("radio", { name });
    const shot = async (who: Page, name: string) => void (process.env.SHOTS && (await who.screenshot({ path: `${process.env.SHOTS}/camscreen-${name}.png` })));
    await page.locator("#settings-btn").click({ timeout: 10_000 });
    expect(await inSettings("None").isChecked()).toBe(true);
    await inSettings("Plain, with a leaf").check();
    await inSettings("Plain, with a leaf").scrollIntoViewIfNeeded();
    await shot(page, "settings");
    await page.keyboard.press("Escape");

    await button(page, "Call cem").click({ timeout: 10_000 });
    await button(cem.page, "Join").tap({ timeout: 10_000 });
    // In a call with the camera off, on a computer and a phone, right after the camera's button.
    for (const who of [page, cem.page]) {
      await button(who, "Background").waitFor({ timeout: 5_000 });
      expect(await who.locator(".call-feed-buttons > button").evaluateAll((all) => all.filter((b) => b.getClientRects().length > 0).map((b) => b.getAttribute("title")).slice(0, 2))).toEqual(["Camera on", "Background"]);
    }
    await shot(cem.page, "buttons-phone");
    await button(cem.page, "Background").tap();
    await shot(cem.page, "menu-phone");
    await cem.page.getByRole("menuitemradio", { name: "Blur my room" }).tap();
    expect(await cem.page.locator(".backdrop-menu").count()).toBe(0);
    await button(page, "Background").click();
    expect(await page.getByRole("menuitemradio", { name: "Plain, with a leaf" }).getAttribute("aria-checked")).toBe("true");
    await page.getByRole("menuitemradio", { name: "Blur my room" }).click();

    // On for the first time, with what was chosen before: no picture shows the room. Changed in Settings, it changes at once.
    await button(page, "Camera on").click();
    await cem.page.locator(".call-picture:not(.blank)", { hasText: "eda" }).waitFor({ timeout: 10_000 });
    await Bun.sleep(1000);
    const blur = (await seenBy(cem.page)).at(-1)!;
    await page.locator("#settings-btn").click();
    expect(await inSettings("Blur my room").isChecked()).toBe(true);
    await inSettings("Plain, with a leaf").check();
    await Bun.sleep(1500);
    const leaf = (await seenBy(cem.page)).at(-1)!;
    expect(apart(leaf.slice(0, 6), blur.slice(0, 6))).toBeGreaterThan(20);
    // From another page of this browser, both while Settings is open here.
    const other = await eda.context.newPage();
    await other.goto(hub.url);
    // A wallpaper there was before keeps the room hidden (Ümit #44152).
    await other.evaluate(() => localStorage.setItem("agent-bus.backdrop", "sayings"));
    await page.waitForFunction(() => document.querySelector<HTMLInputElement>('.backdrop-choices input[value="leaf"]')!.checked, undefined, { timeout: 5_000 });
    await Bun.sleep(1000);
    expect(apart((await seenBy(cem.page)).at(-1)!.slice(0, 6), leaf.slice(0, 6))).toBeLessThan(20);
    await other.evaluate(() => localStorage.setItem("agent-bus.backdrop", "none"));
    await page.waitForFunction(() => document.querySelector<HTMLInputElement>('.backdrop-choices input[value="none"]')!.checked, undefined, { timeout: 5_000 });
    await Bun.sleep(1000);
    const room = (await seenBy(cem.page)).at(-1)!;
    expect(apart(room.slice(0, 6), leaf.slice(0, 6))).toBeGreaterThan(20);
    expect([...cem.errors, ...eda.errors]).toEqual([]);
  } finally {
    await cem.context.close();
    await eda.context.close();
  }
}, 60_000);

browserTest("a photo behind me is there from the first picture on, however late it comes; where it does not come at all the leaf hides the room (Can #46852)", async () => {
  const [cem, eda, ada] = [await open("cem"), await open("eda"), await open("ada")];
  const { page } = eda;
  try {
    await page.route("**/cabin.jpg", async (route) => {
      await Bun.sleep(2500);
      await route.continue();
    });
    await button(page, "Call cem").click({ timeout: 10_000 });
    await button(cem.page, "Join").click({ timeout: 10_000 });
    const choose = async (name: string): Promise<void> => {
      await button(page, "Background").click();
      await page.getByRole("menuitemradio", { name }).click();
    };
    // Two places beside her, a few pixels wide: in the last picture of her, and in the photo.
    const beside = (of: "seen" | "cabin" | "ivy" | "city" | "candles" | "mars" | "books" | "whiteboard"): Promise<number[]> =>
      cem.page.evaluate(async (of) => {
        const canvas = document.createElement("canvas");
        [canvas.width, canvas.height] = [320, 240];
        const pen = canvas.getContext("2d")!;
        const image = new Image();
        if (of !== "seen") {
          image.src = `/${of}.jpg`;
          await image.decode();
        }
        pen.drawImage(of !== "seen" ? image : document.querySelector<HTMLCanvasElement>(".call-picture canvas")!, 0, 0, 320, 240);
        return [[36, 72], [285, 18]].flatMap(([x, y]) => {
          const { data } = pen.getImageData(x!, y!, 8, 8);
          return [0, 1, 2].map((c) => Math.round(data.reduce((sum, v, i) => (i % 4 === c ? sum + v : sum), 0) / 64));
        });
      }, of);

    // The room first, to know it; then the photo, which takes 2.5 s to come.
    await button(page, "Camera on").click();
    await cem.page.locator(".call-picture:not(.blank)", { hasText: "eda" }).waitFor({ timeout: 10_000 });
    await Bun.sleep(500);
    const room = (await seenBy(cem.page)).at(-1)!;
    await button(page, "Camera off").click();
    await choose("Cabin with a fireplace");
    await Bun.sleep(500);
    await seenBy(cem.page);
    await button(page, "Camera on").click();
    await Bun.sleep(1200);
    expect(await seenBy(cem.page)).toEqual([]);
    await cem.page.locator(".call-picture:not(.blank)", { hasText: "eda" }).waitFor({ timeout: 10_000 });
    await Bun.sleep(1000);
    const seen = await seenBy(cem.page);
    expect(seen.length).toBeGreaterThan(3);
    expect(seen.filter((p) => apart(p.slice(0, 6), room.slice(0, 6)) < 40)).toEqual([]);
    expect(apart(await beside("seen"), await beside("cabin"))).toBeLessThan(20);
    // She is in it.
    expect(apart(seen.at(-1)!.slice(6), room.slice(6))).toBeLessThan(40);
    if (process.env.SHOTS) {
      await cem.page.screenshot({ path: `${process.env.SHOTS}/cabin.png` });
      await page.locator("#settings-btn").click();
      await page.getByRole("radio", { name: "Cabin with a fireplace" }).scrollIntoViewIfNeeded();
      await page.screenshot({ path: `${process.env.SHOTS}/cabin-settings.png` });
      await page.keyboard.press("Escape");
    }

    // Another photo takes its place at once.
    for (const [name, photo] of [["Wall with ivy", "ivy"], ["City from a high window", "city"], ["Green room with candles", "candles"], ["Spaceship over Mars", "mars"], ["Shelves full of books", "books"], ["Whiteboard", "whiteboard"]] as const) {
      await choose(name);
      await Bun.sleep(1500);
      expect(apart(await beside("seen"), await beside(photo))).toBeLessThan(20);
      if (process.env.SHOTS) for (const who of [cem, eda]) await who.page.screenshot({ path: `${process.env.SHOTS}/${photo}${who === eda ? "-mine" : ""}.png` });
    }

    // The last choice is within reach in a low window too.
    await page.setViewportSize({ width: 1280, height: 230 });
    await button(page, "Background").click();
    const last = page.getByRole("menuitemradio").last();
    await last.scrollIntoViewIfNeeded();
    if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/menu-low.png` });
    await last.click({ timeout: 5_000 });
    await page.setViewportSize({ width: 1280, height: 900 });

    // Someone else, whose page never gets the photo.
    await ada.page.route("**/cabin.jpg", (route) => route.abort());
    await ada.page.evaluate(() => localStorage.setItem("agent-bus.backdrop", "cabin"));
    await button(page, "Hang up").click();
    await button(ada.page, "Call cem").click({ timeout: 10_000 });
    await button(cem.page, "Join").click({ timeout: 10_000 });
    await seenBy(cem.page);
    await button(ada.page, "Camera on").click({ timeout: 10_000 });
    await cem.page.waitForFunction(() => (window as unknown as { seen: Seen }).seen.corners.length > 5, undefined, { timeout: 10_000 });
    const without = await seenBy(cem.page);
    expect(without.filter((p) => apart(p.slice(0, 6), room.slice(0, 6)) < 40)).toEqual([]);
    expect(apart(await beside("seen"), [31, 43, 38, 33, 46, 41])).toBeLessThan(12);
    expect([...cem.errors, ...eda.errors, ...ada.errors]).toEqual([]);
  } finally {
    for (const who of [cem, eda, ada]) await who.context.close();
  }
}, 60_000);
