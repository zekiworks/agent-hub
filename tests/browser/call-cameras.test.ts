// Cameras in a voice call as people have them: the camera button, everyone's picture with its name in the call's feed,
// and a camera that is off the moment it should be, also when the browser gives it late. Chrome's test camera is green.
import { afterAll, beforeAll, expect } from "bun:test";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core";
import { browserTest, chromePath } from "../support/browser";
import { SCREEN_PIECE } from "../../packages/server/src/call-video";
import { post, startHub, type TestHub } from "../support/hub";

const PEOPLE = ["can", "umit", "zarife", "cem", "eda"];
let hub: TestHub;
let chrome: Browser;
beforeAll(async () => {
  if (chromePath) {
    chrome = await chromium.launch({
      executablePath: chromePath,
      args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", "--autoplay-policy=no-user-gesture-required"],
    });
  }
});
afterAll(() => chrome?.close());

interface Watched {
  /** Every camera track the page got, also one nobody waits for any more. */
  cameras: MediaStreamTrack[];
  /** The browser asks about a camera until `answer()`. */
  hold: boolean;
  answer(): void;
  hidden: boolean;
  /** Screens the page was given, and what is written on them. */
  screens: MediaStreamTrack[];
  screenSays: string;
  /** The person closes the browser's question without a choice. */
  refuseScreen: boolean;
  /** The pictures' channel breaks once, in the middle of the next screen's picture. */
  breakOff: boolean;
  /** Pictures take this long to be written. */
  slowly: number;
  /** Nothing leaves the page on the pictures' channel, as on a connection that went dead. */
  dead: boolean;
  /** For each picture of the camera sent: whom it says was shown, and whom the page had said so of when it was taken. */
  sent: { says: number[]; shown: number[] }[];
  /** Pieces sent of the screen. */
  pieces: number;
  /** Pieces and pictures on their way to the Hub at once, at most: those it has not said a word of. */
  ahead: { pieces: number; camera: number; most: number };
  /** People the page has said it has shown. */
  shown: number[];
  /** Pictures of the others' cameras that came: how wide, how many bytes, and when. */
  came: { side: number; bytes: number; at: number }[];
}
interface Someone {
  person: string;
  page: Page;
  context: BrowserContext;
  errors: string[];
}
const watched = <T>(who: Someone, look: (w: Watched) => T): Promise<T> => who.page.evaluate(`(${look})(window.watched)`) as Promise<T>;
/** Camera tracks that are on. */
const live = (who: Someone): Promise<number> => watched(who, (w) => w.cameras.filter((t) => t.readyState === "live").length);

/** `person`'s page, on a phone `phone` wide; `refused`: the error its browser gives instead of a camera. */
async function open(person: string, { phone = 0, refused = "" } = {}): Promise<Someone> {
  const context = await chrome.newContext({
    viewport: phone ? { width: phone, height: 780 } : { width: 1280, height: 900 },
    isMobile: phone > 0,
    hasTouch: phone > 0,
    permissions: ["microphone", "camera"],
    ...(phone ? { userAgent: "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Mobile Safari/537.36" } : {}),
  });
  await context.addInitScript(
    ([session, me, refused, SCREEN_PIECE]) => {
      if (window !== window.top) return;
      localStorage.setItem("agent-bus.session", session!);
      localStorage.setItem("agent-bus.profile", me!);
      let answer = (): void => {};
      const w: Watched = { cameras: [], hold: false, answer: () => answer(), hidden: false, screens: [], screenSays: "Report", refuseScreen: false, breakOff: false, slowly: 0, dead: false, sent: [], pieces: 0, ahead: { pieces: 0, camera: 0, most: 0 }, shown: [], came: [] };
      Object.assign(window, { watched: w });
      Object.defineProperty(document, "visibilityState", { configurable: true, get: () => (w.hidden ? "hidden" : "visible") });
      const ask = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
      navigator.mediaDevices.getUserMedia = async (c) => {
        if (c?.video && refused) throw new DOMException("No camera for this page", refused);
        const stream = await ask(c);
        w.cameras.push(...stream.getVideoTracks());
        if (c?.video && w.hold) await new Promise<void>((resolve) => (answer = resolve));
        return stream;
      };
      navigator.mediaDevices.getDisplayMedia = async () => {
        if (w.refuseScreen) throw new DOMException("Permission denied", "NotAllowedError");
        const screen = document.createElement("canvas");
        [screen.width, screen.height] = [1920, 1080];
        const pen = screen.getContext("2d")!;
        const stream = screen.captureStream(10);
        const drawing = setInterval(() => {
          pen.fillStyle = "#fff";
          pen.fillRect(0, 0, 1920, 1080);
          pen.fillStyle = "#c00";
          pen.fillRect(0, 0, 1920, 60);
          pen.fillStyle = "#111";
          pen.font = "28px sans-serif";
          for (let i = 0; i < 24; i++) pen.fillText(`${w.screenSays} line ${i + 1}: revenue 12,480 € against 11,902 € the month before`, 40, 120 + i * 38);
          if (stream.getVideoTracks()[0]!.readyState === "ended") clearInterval(drawing);
        }, 100);
        w.screens.push(...stream.getVideoTracks());
        return stream;
      };
      let taken: number[] = [];
      const write = HTMLCanvasElement.prototype.toBlob;
      HTMLCanvasElement.prototype.toBlob = function (done, ...how) {
        taken = [...w.shown];
        write.call(this, (blob) => setTimeout(() => done(blob), w.slowly), ...how);
      };
      const kinds = new WeakMap<Blob, number>();
      const RealBlob = Blob;
      window.Blob = class extends RealBlob {
        constructor(parts?: BlobPart[], how?: BlobPropertyBag) {
          super(parts, how);
          if (parts?.[0] instanceof Uint8Array) kinds.set(this, parts[0][0]!);
        }
      };
      const Real = WebSocket;
      window.WebSocket = class extends Real {
        constructor(url: string | URL) {
          super(url);
          if (!String(url).endsWith("/ws/call-video")) return;
          Object.assign(w.ahead, { pieces: 0, camera: 0 });
          // Before the page's own listener, which sends the next at once.
          this.addEventListener("message", ({ data }) => {
            if (data instanceof ArrayBuffer && new DataView(data).getUint32(0, true) < 0x80000000) {
              const jpeg = new DataView(data, 4);
              let at = 2;
              while (jpeg.getUint16(at) !== 0xffc0 && jpeg.getUint16(at) !== 0xffc2) at += 2 + jpeg.getUint16(at + 2);
              w.came.push({ side: jpeg.getUint16(at + 7), bytes: data.byteLength, at: performance.now() });
            }
            const frame = typeof data === "string" ? JSON.parse(data) : {};
            if (frame.type === "more") w.ahead.pieces--;
            if (frame.type !== "next") return;
            if (frame.of === "screen") w.ahead.pieces = 0;
            // Asked again after a small one, all sent before it are there; a larger one may be one of two.
            else w.ahead.camera = frame.side === 320 ? 0 : Math.max(0, w.ahead.camera - 1);
          });
        }
      };
      const send = WebSocket.prototype.send;
      WebSocket.prototype.send = function (data) {
        if (this.url.endsWith("/ws/call-video") && w.dead) return;
        if (w.breakOff && typeof data === "string" && data.startsWith('{"type":"got"') && this.url.endsWith("/ws/call-video")) {
          w.breakOff = false;
          return this.close();
        }
        if (typeof data === "string" && this.url.endsWith("/ws/call")) {
          const frame = JSON.parse(data);
          if (frame.type === "shown") w.shown.push(...frame.entries);
        }
        if (data instanceof Blob) {
          const shown = taken;
          w.ahead[kinds.get(data) === SCREEN_PIECE ? "pieces" : "camera"]++;
          w.ahead.most = Math.max(w.ahead.most, w.ahead.pieces + w.ahead.camera);
          void data.arrayBuffer().then((all) => {
            const view = new DataView(all);
            if (view.getUint8(0) === SCREEN_PIECE) return void w.pieces++;
            w.sent.push({ says: Array.from({ length: view.getUint8(1) }, (_, i) => view.getUint32(2 + i * 4, true)), shown });
          });
        }
        send.call(this, data);
      };
    },
    [hub.session(person)!, person, refused, SCREEN_PIECE] as const,
  );
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto(`${hub.url}/`);
  await page.locator("#people-list .call-btn").first().waitFor({ timeout: 10_000 });
  return { person, page, context, errors };
}

const bar = (who: Someone) => who.page.locator(".call-bar");
/** The row at the top while the call's room is not in view: a press on it leads back. */
const row = (who: Someone) => who.page.locator("#call-away").getByRole("button", { name: /^In a call/ });
const button = (who: Someone, name: string) => who.page.getByRole("button", { name, exact: true }).locator("visible=true").first();
/** The picture of `name` at `who`'s, once there is one. */
const picture = (who: Someone, name: string) => who.page.locator(`.call-picture:not(.blank):has(> figcaption:text-is("${name}"))`);

async function shot(who: Someone, name: string): Promise<void> {
  if (process.env.SHOTS) await who.page.screenshot({ path: `${process.env.SHOTS}/${name}-${who.page.viewportSize()!.width}.png` });
}

/** `first` calls the others, or brings them into the call, and they join. */
async function call(first: Someone, ...others: Someone[]): Promise<void> {
  for (const other of others) {
    const more = await first.page.locator("#call-hangup").isVisible();
    await button(first, more ? `Bring ${other.person} into the call` : `Call ${other.person}`).click({ timeout: 10_000 });
    await other.page.getByRole("alertdialog", { name: `${first.person} is calling` }).getByRole("button", { name: "Join" }).click({ timeout: 10_000 });
    await other.page.locator("#call-line", { hasText: "With" }).waitFor({ state: "attached", timeout: 10_000 });
  }
}
async function until(ok: () => Promise<boolean>, what: string, ms = 5000): Promise<void> {
  for (const end = Date.now() + ms; !(await ok()); await Bun.sleep(30)) if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
}

/** On a Hub of its own, with a page for each of `who`; after it no page has thrown, and all are closed. */
function cameraTest(name: string, who: [string, Parameters<typeof open>[1]?][], run: (...pages: Someone[]) => Promise<void>, ms = 60_000): void {
  browserTest(
    name,
    async () => {
      // Its rooms' calls are written down, though nothing answers there.
      hub = startHub({ humans: PEOPLE, calls: { lostMs: 1500, quicker: 20 }, sttUrl: "http://127.0.0.1:9" });
      const pages: Someone[] = [];
      try {
        for (const [person, how] of who) pages.push(await open(person, how));
        await run(...pages);
        expect(pages.flatMap((p) => p.errors)).toEqual([]);
      } finally {
        for (const page of pages) await page.context.close();
        await hub.stop();
      }
    },
    ms,
  );
}

cameraTest("cameras are off at first; one turned on shows with its name at the others' and mirrored at one's own, and goes at once when it is off", [["can"], ["umit", { phone: 390 }]], async (can, umit) => {
  await call(can!, umit!);
  expect(await can!.page.locator(".call-picture").count()).toBe(0);
  expect([await live(can!), await live(umit!)]).toEqual([0, 0]);
  await button(can!, "Camera on").click();
  await picture(umit!, "can").waitFor({ timeout: 5000 });
  // The picture itself: the test camera's green, and moving.
  const canvas = picture(umit!, "can").locator("canvas");
  const middle = () => canvas.evaluate((c: HTMLCanvasElement) => [...c.getContext("2d")!.getImageData(10, c.height - 10, 1, 1).data]);
  const [red, green] = (await middle()) as [number, number];
  expect(green).toBeGreaterThan(red + 40);
  const all = () => canvas.evaluate((c: HTMLCanvasElement) => c.toDataURL());
  const first = await all();
  await until(async () => (await all()) !== first, "the next picture");
  expect(await picture(umit!, "You").count()).toBe(0);
  const own = picture(can!, "You").locator("video");
  await own.waitFor({ timeout: 5000 });
  expect(await own.evaluate((v) => getComputedStyle(v).transform)).toBe("matrix(-1, 0, 0, 1, 0, 0)");

  await button(umit!, "Camera on").tap();
  await picture(can!, "umit").waitFor({ timeout: 5000 });
  expect(await umit!.page.locator(".call-picture").count()).toBe(2);
  if (process.env.SHOTS) for (const [who, width] of [[can!, 1280], [umit!, 390]] as const) await who.page.screenshot({ path: `${process.env.SHOTS}/two-cameras-${width}.png` });

  // The other camera of a phone: one at a time, and the others see it come.
  await button(umit!, "Use the other camera").tap();
  await until(async () => (await watched(umit!, (w) => w.cameras.length)) === 2, "the other camera");
  expect(await live(umit!)).toBe(1);
  expect(await can!.page.getByRole("button", { name: "Use the other camera" }).count()).toBe(0);

  // Off while a picture is still being written: that one is not sent either.
  await picture(can!, "umit").waitFor({ timeout: 5000 });
  await watched(can!, (w) => (w.slowly = 400));
  await Bun.sleep(600);
  await button(can!, "Camera off").click();
  const sent = await watched(can!, (w) => w.sent.length);
  expect(await live(can!)).toBe(0);
  await picture(umit!, "can").waitFor({ state: "detached", timeout: 1000 });
  await Bun.sleep(600);
  expect(await watched(can!, (w) => w.sent.length)).toBe(sent);
  await picture(can!, "umit").waitFor({ timeout: 5000 });
  await button(umit!, "Hang up").tap();
  await until(async () => (await live(umit!)) === 0, "her camera's end");
  await can!.page.locator(".call-picture").first().waitFor({ state: "detached", timeout: 2000 });
});

cameraTest("a computer shares its screen beside its camera, which stays as it was: large at the others' with the camera small in its corner, also from behind another window (Ümit #43556, #43626)", [["can"], ["umit", { phone: 390 }], ["zarife"]], async (can, umit, zarife) => {
  const open = (who: Someone) => watched(who, (w) => w.screens.filter((t) => t.readyState === "live").length);
  await call(can!, umit!, zarife!);
  await button(can!, "Camera on").click();
  await picture(zarife!, "can").waitFor({ timeout: 5000 });
  // Not on a phone, whose browser has no such thing to give.
  expect(await umit!.page.getByRole("button", { name: "Share your screen" }).count()).toBe(0);

  // Closed without a choice: as before, and no word about it.
  await watched(can!, (w) => (w.refuseScreen = true));
  await button(can!, "Share your screen").click();
  await Bun.sleep(300);
  expect([await live(can!), await can!.page.getByText("cannot be shared").count()]).toEqual([1, 0]);
  await watched(can!, (w) => (w.refuseScreen = false));

  await button(can!, "Share your screen").click();
  /** How far his camera is from the right and lower end of his screen's picture, how wide each is, and whether anything covers it. */
  const corner = (who: Someone) => picture(who, "can's screen").evaluate((screen) => {
    const [seen, small] = [screen.querySelector<HTMLCanvasElement>(":scope > canvas")!, screen.querySelector(".call-corner")!];
    const [box, cam] = [seen.getBoundingClientRect(), small.getBoundingClientRect()];
    const full = document.querySelector(".call-full")!.getBoundingClientRect();
    const by = Math.min(box.width / seen.width, box.height / seen.height);
    const [wide, high] = [seen.width * by, seen.height * by];
    return {
      right: box.left + (box.width + wide) / 2 - cam.right,
      bottom: box.top + (box.height + high) / 2 - cam.bottom,
      share: cam.width / wide,
      width: cam.width,
      name: small.querySelector("figcaption")!.textContent,
      underButton: cam.right > full.left && cam.left < full.right && cam.bottom > full.top && cam.top < full.bottom,
    };
  });
  const inCorner = async (who: Someone): Promise<void> => {
    const at = await corner(who);
    const what = `${who.person}: ${JSON.stringify(at)}`;
    expect([what, at.name, at.underButton]).toEqual([what, "can", false]);
    expect([what, at.right >= 0 && at.right < 60, at.bottom >= 0 && at.bottom < 12]).toEqual([what, true, true]);
    expect([what, at.width >= 71.5, at.width < 75 || Math.abs(at.share - 0.2) < 0.02]).toEqual([what, true, true]);
  };
  for (const who of [umit!, zarife!]) {
    await picture(who, "can's screen").waitFor({ timeout: 5000 });
    await picture(who, "can").waitFor({ timeout: 5000 });
    await inCorner(who);
    await shot(who, "camscreen-only-two");
  }
  await button(zarife!, "Camera on").click();
  expect([await live(can!), await open(can!), await watched(can!, (w) => w.cameras.length)]).toEqual([1, 1, 1]);
  // Whole and readable: its own pixels, wider than the cameras under it.
  const screen = picture(zarife!, "can's screen").locator("> canvas");
  expect(await screen.evaluate((c: HTMLCanvasElement) => [c.width, c.height])).toEqual([1600, 900]);
  await picture(umit!, "zarife").waitFor({ timeout: 5000 });
  for (const who of [umit!, zarife!]) {
    const [large, small] = await Promise.all([picture(who, "can's screen").boundingBox(), picture(who, who === umit ? "zarife" : "You").boundingBox()]);
    expect(large!.width).toBeGreaterThan(small!.width * 2);
    expect(small!.y).toBeGreaterThanOrEqual(large!.y + large!.height - 1);
    await inCorner(who);
    expect(await who.page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await shot(who, "camscreen-others");
    await button(who, "Full screen").click();
    await Bun.sleep(400);
    await inCorner(who);
    await shot(who, "camscreen-full");
    await button(who, "Leave full screen").click();
  }
  // From here on only what is sent beside a screen counts.
  await watched(can!, (w) => (w.ahead.most = 0));
  // Whoever shares has a line that says who sees it, not a black box (Ümit #42972), and their own camera.
  await feed(can!).getByText("umit and zarife see your screen").waitFor({ timeout: 5000 });
  await picture(can!, "You").waitFor({ timeout: 5000 });
  expect(await can!.page.locator(".call-picture").count()).toBe(2);
  await shot(can!, "camscreen-mine");

  // Nothing changes on it: it is not sent over and over, and stays; the camera moves all the time.
  const look = (what: ReturnType<typeof picture>) => what.locator("> canvas").evaluate((c: HTMLCanvasElement) => c.toDataURL());
  await until(async () => {
    const before = await watched(can!, (w) => w.pieces);
    await Bun.sleep(1000);
    return (await watched(can!, (w) => w.pieces)) === before;
  }, "a quiet screen", 10_000);
  const [pieces, sent] = await watched(can!, (w) => [w.pieces, w.sent.length]);
  await Bun.sleep(1000);
  const after = await watched(can!, (w) => [w.pieces, w.sent.length]);
  expect(after[1]! - sent!).toBeGreaterThan(2);
  expect(after[0]! - pieces!).toBeLessThan(60);
  expect(await picture(zarife!, "can's screen").count()).toBe(1);

  // He works in another window: what he does there is seen, and so is he.
  const before = [await look(picture(zarife!, "can's screen")), await look(picture(zarife!, "can"))];
  await hide(can!);
  expect([await live(can!), await open(can!)]).toEqual([1, 1]);
  await watched(can!, (w) => (w.screenSays = "Another"));
  await until(async () => (await look(picture(zarife!, "can's screen"))) !== before[0], "the change on his screen");
  await until(async () => (await look(picture(zarife!, "can"))) !== before[1], "his moving camera");
  await front(can!);
  expect(await watched(can!, (w) => w.cameras.length)).toBe(1);

  // Both together have no more on their way than a screen alone, so that they hold the sound up no longer.
  expect(await watched(can!, (w) => w.ahead.most)).toBe(2);

  // Each off by its own button leaves the other.
  await button(can!, "Camera off").click();
  await picture(zarife!, "can").waitFor({ state: "detached", timeout: 2000 });
  expect([await live(can!), await open(can!), await picture(zarife!, "can's screen").count()]).toEqual([0, 1, 1]);
  await watched(can!, (w) => (w.screenSays = "Third"));
  const second = await look(picture(zarife!, "can's screen"));
  await until(async () => (await look(picture(zarife!, "can's screen"))) !== second, "his screen without his camera");
  await button(can!, "Camera on").click();
  await picture(zarife!, "can").waitFor({ timeout: 5000 });
  await button(can!, "Stop sharing your screen").click();
  await picture(zarife!, "can's screen").waitFor({ state: "detached", timeout: 2000 });
  await picture(zarife!, "can").waitFor({ timeout: 1000 });
  expect(await zarife!.page.locator(".call-corner").count()).toBe(0);
  expect([await live(can!), await open(can!), await watched(can!, (w) => w.cameras.length)]).toEqual([1, 0, 2]);

  // Sharing ended with the browser's own button while his page is behind: from then on a hidden page's camera is off, as ever.
  await button(can!, "Share your screen").click();
  await picture(zarife!, "can's screen").waitFor({ timeout: 5000 });
  await hide(can!);
  await watched(can!, (w) => (w.screens.at(-1)!.stop(), w.screens.at(-1)!.dispatchEvent(new Event("ended"))));
  await until(async () => (await live(can!)) === 0, "the hidden camera's end");
  await front(can!);
  await picture(zarife!, "can").waitFor({ timeout: 5000 });

  // The browser goes to the chosen tab before it says which: the camera is on beside it all the same.
  await hide(can!);
  await can!.page.evaluate(() => document.querySelector<HTMLButtonElement>('#call-feed button[aria-label="Share your screen"]')!.click());
  await picture(zarife!, "can's screen").waitFor({ timeout: 5000 });
  await picture(zarife!, "can").waitFor({ timeout: 5000 });
  await front(can!);
  await button(can!, "Hang up").click();
  await until(async () => (await open(can!)) + (await live(can!)) === 0, "the end of both");
}, 90_000);

cameraTest("a camera drawn large comes in larger pictures, and one drawn small does not, at the same time and when that changes", [["can"], ["umit"], ["zarife", { phone: 390 }]], async (can, umit, zarife) => {
  await call(can!, umit!, zarife!);
  await button(can!, "Camera on").click();
  const side = (who: Someone) => picture(who, "can").locator("> canvas").evaluate((c: HTMLCanvasElement) => Math.max(c.width, c.height));
  for (const who of [umit!, zarife!]) await picture(who, "can").waitFor({ timeout: 5000 });
  expect(await side(umit!)).toBeLessThanOrEqual(480);
  await button(umit!, "Full screen").click();
  await until(async () => (await side(umit!)) === 640, "the large ones in the whole screen", 30_000);
  await shot(umit!, "sharpcam-large");
  // The phone's place for it is 366 px wide.
  expect(await side(zarife!)).toBe(320);
  await button(umit!, "Leave full screen").click();
  await umit!.page.setViewportSize({ width: 1280, height: 500 });
  await until(async () => (await side(umit!)) === 320, "the small ones in a low window", 5000);
}, 60_000);

cameraTest("a screen's picture broken off in the middle comes whole on the next connection; sharing that cannot start says so and the camera stays on", [["can"], ["umit"], ["zarife"]], async (can, umit, zarife) => {
  await call(can!, umit!, zarife!);
  await button(can!, "Share your screen").click();
  const drawn = (who: Someone) => picture(who, "can's screen").locator("> canvas").evaluate((c: HTMLCanvasElement) => c.toDataURL());
  for (const who of [umit!, zarife!]) await picture(who, "can's screen").waitFor({ timeout: 5000 });
  const before = await drawn(umit!);
  await watched(zarife!, (w) => (w.breakOff = true));
  await watched(can!, (w) => (w.screenSays = "Another"));
  await until(async () => (await drawn(umit!)) !== before, "the change at the others'");
  await until(() => watched(zarife!, (w) => !w.breakOff), "the break");
  await picture(zarife!, "can's screen").waitFor({ timeout: 5000 });
  await until(async () => (await drawn(zarife!)) === (await drawn(umit!)), "the same picture at hers");
  await button(can!, "Stop sharing your screen").click();

  await button(can!, "Camera on").click();
  await picture(umit!, "can").waitFor({ timeout: 5000 });
  await can!.page.evaluate(() => {
    const Real = Worker;
    window.Worker = class extends Real {
      constructor() {
        super("/no-such-worker.js", { type: "module" });
      }
    };
  });
  await button(can!, "Share your screen").click();
  await can!.page.getByText("Your screen could not be shared.").waitFor({ timeout: 5000 });
  await picture(umit!, "can").waitFor({ timeout: 5000 });
  expect(await watched(can!, (w) => [w.screens, w.cameras].map((all) => all.filter((t) => t.readyState === "live").length))).toEqual([0, 1]);
});

cameraTest("a camera the browser gives only after hanging up, turning it off or moving the call is closed at once, never shown nor sent", [["can"], ["umit"], ["umit", { phone: 390 }]], async (can, umit, phone) => {
  await call(can!, umit!);
  // Allowed only once `after` is done.
  const late = async (who: Someone, press: string, after: () => Promise<void>): Promise<void> => {
    const sent = await watched(who, (w) => w.sent.length);
    await watched(who, (w) => (w.hold = true));
    const before = await watched(who, (w) => w.cameras.length);
    await button(who, press).click();
    await until(async () => (await watched(who, (w) => w.cameras.length)) > before, "the question");
    await after();
    await watched(who, (w) => ((w.hold = false), w.answer()));
    await until(async () => (await live(who)) === 0, "the late camera's end", 1000);
    await Bun.sleep(400);
    expect([await who.page.locator("figcaption", { hasText: "You" }).count(), await live(who)]).toEqual([0, 0]);
    expect(await watched(who, (w) => w.sent.length)).toBe(sent);
  };
  await late(umit!, "Camera on", async () => {
    await button(umit!, "Camera off").click();
  });
  await late(umit!, "Camera on", async () => {
    await phone!.page.getByRole("button", { name: "Move here" }).locator("visible=true").first().tap();
    await until(async () => (await umit!.page.locator("#call-mute").isVisible()) === false, "the call's move");
  });
  // On the new device the camera is off until it is pressed there.
  expect(await live(phone!)).toBe(0);
  await button(phone!, "Camera on").tap();
  await picture(can!, "umit").waitFor({ timeout: 5000 });
  // The other camera, late: the first is off meanwhile, and the second is not kept.
  const pictures = await watched(phone!, (w) => w.cameras.length);
  await watched(phone!, (w) => (w.hold = true));
  await button(phone!, "Use the other camera").tap();
  await until(async () => (await watched(phone!, (w) => w.cameras.length)) > pictures, "the question");
  await button(phone!, "Hang up").tap();
  await can!.page.getByText("umit left. The call ended.").waitFor({ timeout: 5000 });
  const sent = await watched(phone!, (w) => w.sent.length);
  await watched(phone!, (w) => ((w.hold = false), w.answer()));
  await until(async () => (await live(phone!)) === 0, "the late camera's end", 1000);
  await Bun.sleep(400);
  expect(await watched(phone!, (w) => w.sent.length)).toBe(sent);
  expect(await phone!.page.locator(".call-picture").count()).toBe(0);

  // The other side hangs up while the browser asks.
  await call(can!, umit!);
  await late(umit!, "Camera on", async () => {
    await button(can!, "Hang up").click();
    await umit!.page.getByText("can left. The call ended.").waitFor({ timeout: 5000 });
  });
});

cameraTest("moving the call to another page closes the camera on the first", [["can"], ["umit"], ["umit"]], async (can, umit, desk) => {
  await call(can!, umit!);
  await button(umit!, "Camera on").click();
  await picture(can!, "umit").waitFor({ timeout: 5000 });
  await button(desk!, "Move here").click();
  await until(async () => (await live(umit!)) === 0, "the camera's end");
  await can!.page.locator(".call-picture").first().waitFor({ state: "detached", timeout: 2000 });
  await button(desk!, "Camera on").waitFor({ timeout: 5000 });
  expect([await live(desk!), await umit!.page.locator(".call-picture").count()]).toEqual([0, 0]);
});

cameraTest("without permission, or without a camera, the call says so in a sentence and goes on", [["can", { refused: "NotAllowedError" }], ["umit", { refused: "NotFoundError" }]], async (can, umit) => {
  await call(can!, umit!);
  await button(can!, "Camera on").click();
  await can!.page.getByText("The camera is not allowed for this site. The call goes on without it.").waitFor({ timeout: 5000 });
  await button(can!, "Camera on").waitFor({ timeout: 2000 });
  await button(umit!, "Camera on").click();
  await umit!.page.getByText("This device has no camera. The call goes on without it.").waitFor({ timeout: 5000 });
  await can!.page.locator("#call-line", { hasText: "With umit" }).waitFor({ timeout: 1000 });
  expect(await can!.page.locator(".call-picture").count() + (await umit!.page.locator(".call-picture").count())).toBe(0);
});

cameraTest("a picture names only people its page had shown when it was taken, however late it is written", [["can"], ["umit"], ["zarife"]], async (can, umit, zarife) => {
  await call(can!, umit!);
  await watched(can!, (w) => (w.slowly = 700));
  await button(can!, "Camera on").click();
  await picture(umit!, "can").waitFor({ timeout: 5000 });
  await call(umit!, zarife!);
  await picture(zarife!, "can").waitFor({ timeout: 10_000 });
  const sent = await watched(can!, (w) => w.sent);
  // For her as a later one than for Umit alone.
  expect(sent[0]!.says.length).toBe(1);
  expect(sent.at(-1)!.says.length).toBe(2);
  expect(sent.filter(({ says, shown }) => !says.every((entry) => shown.includes(entry)))).toEqual([]);
});

/** `who`'s page goes to the background, or is in front again. */
const hide = (who: Someone) => watched(who, (w) => ((w.hidden = true), document.dispatchEvent(new Event("visibilitychange"))));
const front = (who: Someone) => watched(who, (w) => ((w.hidden = false), document.dispatchEvent(new Event("visibilitychange"))));

cameraTest("a computer's page in the background sends no pictures and leaves none behind, and its camera is back when it is", [["can"], ["umit"]], async (can, umit) => {
  // As narrow as a phone: it is the device that counts.
  await umit!.page.setViewportSize({ width: 390, height: 780 });
  await call(can!, umit!);
  await button(umit!, "Camera on").click();
  await picture(can!, "umit").waitFor({ timeout: 5000 });
  await hide(umit!);
  expect(await live(umit!)).toBe(0);
  await can!.page.locator(".call-picture").first().waitFor({ state: "detached", timeout: 1000 });
  // The call itself goes on.
  await Bun.sleep(1700);
  expect(await can!.page.locator("#call-line").innerText()).toContain("With umit");
  await front(umit!);
  await picture(can!, "umit").waitFor({ timeout: 5000 });
  expect(await live(umit!)).toBe(1);
  expect(await umit!.page.getByText("Your camera went off").count()).toBe(0);

  // A connection that went dead without a word: the last picture does not stay.
  await watched(umit!, (w) => (w.dead = true));
  await can!.page.locator(".call-picture.blank", { hasText: "umit" }).waitFor({ timeout: 5000 });
});

cameraTest("on a phone or tablet the camera stays off after the page was away, and the call says so until it is turned on or the call is over", [["can"], ["umit", { phone: 390 }], ["zarife", { phone: 820 }]], async (can, umit, zarife) => {
  await call(can!, umit!, zarife!);
  for (const who of [umit!, zarife!]) {
    const note = who.page.getByText("Your camera went off while you were away.").locator("visible=true").first();
    const away = async (): Promise<void> => {
      await hide(who);
      expect(await live(who)).toBe(0);
      await picture(can!, who.person).waitFor({ state: "detached", timeout: 1000 });
      const asked = await watched(who, (w) => w.cameras.length);
      await front(who);
      await Bun.sleep(500);
      expect([await watched(who, (w) => w.cameras.length), await live(who)]).toEqual([asked, 0]);
      await note.waitFor({ timeout: 2000 });
    };
    await button(who, "Camera on").tap();
    await picture(can!, who.person).waitFor({ timeout: 5000 });
    await away();
    // Away once more with the camera off: it still says so.
    await away();
    if (process.env.SHOTS) await who.page.screenshot({ path: `${process.env.SHOTS}/camera-off-after-away-${who.page.viewportSize()!.width}.png` });
    await button(who, "Camera on").tap();
    await picture(can!, who.person).waitFor({ timeout: 5000 });
    expect(await note.count()).toBe(0);
    await away();
    await button(who, "Hang up").tap();
    await note.waitFor({ state: "detached", timeout: 2000 });
    // Nor in the next call.
    await call(can!, who);
    expect(await note.count()).toBe(0);
  }
});

cameraTest("a camera the browser does not open says so until its picture is there, or it is turned off (Can #44475)", [["can"], ["umit"]], async (can, umit) => {
  await call(can!, umit!);
  const told: string[] = [];
  can!.page.on("request", (request) => void (request.url().endsWith("/api/bug-reports") && told.push(request.postData() ?? "")));
  // Its first picture is slow too, once.
  await can!.page.evaluate(() => {
    const ready = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, "readyState")!;
    const w = window as unknown as { dark: boolean };
    w.dark = true;
    Object.defineProperty(HTMLMediaElement.prototype, "readyState", { configurable: true, get() { return w.dark && this instanceof HTMLVideoElement ? 0 : ready.get!.call(this); } });
  });
  const note = can!.page.locator(".call-camera-note").locator("visible=true").first();
  await watched(can!, (w) => (w.hold = true));
  await button(can!, "Camera on").click();
  await note.getByText("Your browser is opening the camera…").waitFor({ timeout: 3000 });
  await note.getByText("Your browser has not opened the camera yet.").waitFor({ timeout: 10_000 });
  if (process.env.SHOTS) await can!.page.screenshot({ path: `${process.env.SHOTS}/camera-waits.png` });
  await until(async () => told.length === 1, "the word to the log");
  await watched(can!, (w) => ((w.hold = false), w.answer()));
  await note.getByText("Your camera is on but sends no picture.").waitFor({ timeout: 12_000 });
  await can!.page.evaluate(() => {
    (window as unknown as { dark: boolean }).dark = false;
    for (const video of document.querySelectorAll("video")) video.dispatchEvent(new Event("loadeddata"));
  });
  await note.waitFor({ state: "detached", timeout: 2000 });
  await picture(umit!, "can").waitFor({ timeout: 5000 });
  await button(can!, "Camera off").click();
  // Once for one press, though it waited for two things (Codex #44492); the next press may tell again.
  expect(told.map((body) => body.includes("waits for the browser"))).toEqual([true]);
  await watched(can!, (w) => (w.hold = true));
  await button(can!, "Camera on").click();
  await until(async () => told.length === 2, "the word of the next press", 12_000);
  await button(can!, "Camera off").click();

  // Turned off while it waits, nothing is said any more.
  await watched(can!, (w) => (w.hold = true));
  await button(can!, "Camera on").click();
  await note.waitFor({ timeout: 3000 });
  await button(can!, "Camera off").click();
  await note.waitFor({ state: "detached", timeout: 2000 });
  await Bun.sleep(1500);
  expect(await note.count()).toBe(0);
});

/** The cameras' places at `who`'s, by rows from the top: how many are in each. */
const rowsOf = async (who: Someone, othersOnly = false): Promise<number[]> => {
  const tops = await who.page.locator(`.call-picture${othersOnly ? ":not(.call-mine)" : ""}`).evaluateAll((all) => all.map((el) => Math.round(el.getBoundingClientRect().top)));
  return [...new Set(tops)].sort((a, b) => a - b).map((top) => tops.filter((t) => t === top).length);
};
const feed = (who: Someone) => who.page.getByRole("region", { name: "Call", exact: true });

cameraTest(
  "the call is in the main pane like a post, with a waveform of what is heard, and cameras side by side in one row",
  [["can"], ["umit", { phone: 390 }], ["zarife", { phone: 360 }], ["cem"], ["eda", { phone: 360 }]],
  async (...pages) => {
    const [can, umit, zarife, cem, eda] = pages as [Someone, Someone, Someone, Someone, Someone];
    const { message } = await post(hub, "/api/messages", "can", { from: "can", to: "#launch-planning", text: "our room" });
    const room = message.conversationId as string;
    await post(hub, `/api/conversations/${room}/members`, "can", { from: "can", ids: PEOPLE.slice(1) });
    await can.page.goto(`${hub.url}/#/c/${room}`);
    await button(can, "Call people in this room").click({ timeout: 10_000 });
    await can.page.getByRole("dialog").getByRole("button", { name: "Call", exact: true }).click({ timeout: 5000 });
    await feed(can).getByText("Call in #launch-planning").waitFor({ timeout: 5000 });
    for (const who of [umit, zarife, cem, eda]) await who.page.getByRole("alertdialog", { name: /can is calling/ }).getByRole("button", { name: "Join" }).click({ timeout: 10_000 });
    // The others' test microphones beep: a bar as tall as speech, where silence is a line of 2 px.
    const tallest = () => feed(can).locator(".call-wave").evaluate((c: HTMLCanvasElement) => {
      const { data, width } = c.getContext("2d")!.getImageData(0, 0, c.width, c.height);
      const rows = new Set<number>();
      for (let i = 3; i < data.length; i += 4) if (data[i]! > 0) rows.add(Math.floor(i / 4 / width));
      return rows.size / devicePixelRatio;
    });
    await until(async () => (await tallest()) > 8, "the waveform", 10_000);
    expect(await feed(can).getByRole("button", { name: "Full screen" }).count()).toBe(0);
    await shot(can, "audio-feed");

    // Joined from a phone's list, the call is in front, in its room. Back on the list, the row at the top leads there again.
    for (const who of [umit, zarife, eda]) {
      await feed(who).getByText("Call in #launch-planning").waitFor({ timeout: 5000 });
      await who.page.locator("#back-btn").tap();
      await feed(who).waitFor({ state: "hidden", timeout: 5000 });
      await row(who).tap();
      await feed(who).getByText("Call in #launch-planning").waitFor({ timeout: 5000 });
      expect([await bar(who).count(), await row(who).filter({ visible: true }).count()]).toEqual([0, 0]);
    }
    expect(await umit.page.evaluate(() => location.hash)).toBe(`#/c/${room}`);
    // One red button on a phone, the call's own, not the room's right above it (Ümit #42912).
    expect(await umit.page.locator(".call-end").filter({ visible: true }).count()).toBe(1);
    await feed(umit).getByText("What you say is saved here as text").waitFor({ timeout: 5000 });

    const order = [can, umit, zarife, cem, eda];
    for (const [n, who] of order.entries()) {
      await button(who, "Camera on").click({ timeout: 10_000 });
      for (const other of pages) {
        await until(async () => (await other.page.locator(".call-picture:not(.blank)").count()) === n + 1, `${n + 1} pictures at ${other.person}'s`, 10_000);
        // In one row on a computer while each is wide enough (Ümit #44248); on a phone as large as they fit, my own small
        // beside them (Ümit #42971, #44252; call-pictures-in-one-row.test.ts).
        const phone = [umit, zarife, eda].includes(other);
        if (!phone && n < 4) expect(await rowsOf(other)).toEqual([n + 1]);
        if (phone && order.indexOf(other) <= n && [1, 2, 4].includes(n)) {
          const [mine, all] = [(await other.page.locator(".call-mine").boundingBox())!, (await other.page.locator(".call-player").boundingBox())!];
          expect([mine.height < all.height * 0.45, mine.width < all.width * 0.45]).toEqual([true, true]);
        }
      }
      await shot(can, `video-${n + 1}`);
      await shot(umit, `video-${n + 1}`);
    }
    for (const who of pages) {
      // A phone's line has the name and the time; that no agent listens only where it fits whole (Ümit #44248).
      for (const name of ["Hang up", "Turn your microphone off", "Camera off", ...([can, cem].includes(who) ? ["👂 No agent is listening"] : []), "Full screen"]) await feed(who).getByRole("button", { name, exact: true }).click({ trial: true, timeout: 5000 });
      // Nothing of the page is under it or beyond the screen: its box to write in still is there.
      await who.page.locator("#composer-input").click({ trial: true, timeout: 5000 });
      const beyond = await who.page.evaluate(() => ({
        page: document.documentElement.scrollWidth - innerWidth,
        parts: [...document.querySelectorAll(".call-feed, .call-feed *")].filter((el) => el.getBoundingClientRect().right > innerWidth || el.getBoundingClientRect().left < 0).length,
      }));
      expect(beyond).toEqual({ page: 0, parts: 0 });
    }

    // Writing on a phone, whose keyboard leaves half of the screen or less: the call is one line with its buttons, and
    // the message box and Send are over the keyboard (Codex #41293).
    for (const height of [420, 360]) {
      const box = eda.page.locator("#composer-input");
      await box.fill("a draft");
      await eda.page.evaluate((height) => {
        Object.defineProperty(visualViewport!, "height", { configurable: true, get: () => height });
        visualViewport!.dispatchEvent(new Event("resize"));
      }, height);
      for (const part of [box, eda.page.locator("#send-btn"), feed(eda).getByRole("button", { name: "Hang up" })]) {
        await part.click({ trial: true, timeout: 5000 });
        const r = (await part.boundingBox())!;
        expect(r.y).toBeGreaterThanOrEqual(0);
        expect(r.y + r.height).toBeLessThanOrEqual(height);
      }
      // One low row, with the pictures small in it (Ümit #43613).
      expect(await feed(eda).evaluate((el) => (el as HTMLElement).offsetHeight)).toBeLessThanOrEqual(52);
      await shot(eda, `keyboard-${height}`);
    }
    await eda.page.locator("#composer-input").blur();
    await eda.page.evaluate(() => {
      Object.defineProperty(visualViewport!, "height", { configurable: true, get: () => innerHeight });
      visualViewport!.dispatchEvent(new Event("resize"));
    });
    await until(async () => (await eda.page.locator(".call-picture").first().evaluate((el) => (el as HTMLElement).offsetHeight)) > 60, "the pictures again");

    // From the list into the Workspace: the row brings the call in front of both.
    await umit.page.locator("#back-btn").tap();
    await umit.page.locator('#ws-rail [data-ext]').first().tap();
    await umit.page.locator("#pane").waitFor({ timeout: 5000 });
    await row(umit).tap();
    await feed(umit).getByRole("button", { name: "Full screen" }).tap({ trial: true, timeout: 5000 });
    expect([await umit.page.locator("#pane").isVisible(), await bar(umit).count()]).toEqual([false, 0]);

    // Who listens can be changed on the full screen, in a window over it.
    await button(can, "Full screen").click();
    await until(() => can.page.evaluate(() => document.fullscreenElement?.id === "call-feed"), "the full screen");
    await feed(can).getByRole("button", { name: "👂 No agent is listening" }).click();
    const agents = can.page.getByRole("dialog", { name: "Agents listening to this call" });
    await agents.getByRole("button", { name: "Cancel" }).click({ timeout: 5000 });
    await button(can, "Leave full screen").click();

    // Another conversation: only the row at the top (Can #47837).
    await can.page.goto(`${hub.url}/#/c/all`);
    await can.page.locator("#call-away").waitFor({ timeout: 5000 });
    expect(await feed(can).isVisible()).toBe(false);
    await shot(can, "elsewhere");
  },
  120_000,
);

cameraTest("the feed goes on the full screen and back, by its button and Esc, and a call that comes in meanwhile can be answered there", [["can"], ["umit"], ["zarife"]], async (can, umit, zarife) => {
  await call(can!, umit!);
  await button(umit!, "Camera on").click();
  await picture(can!, "umit").waitFor({ timeout: 5000 });
  const covers = () => can!.page.evaluate(() => {
    const r = document.getElementById("call-feed")!.getBoundingClientRect();
    return r.left === 0 && r.top === 0 && r.width === innerWidth && r.height === innerHeight;
  });
  const native = () => can!.page.evaluate(() => document.fullscreenElement?.id === "call-feed");
  await button(can!, "Full screen").click();
  await until(async () => (await covers()) && (await native()), "the full screen");
  await shot(can!, "full");
  await button(zarife!, "Call can").click();
  await zarife!.page.getByRole("dialog").getByRole("button", { name: "Ask to join" }).click({ timeout: 10_000 });
  await can!.page.getByRole("alertdialog", { name: /zarife/ }).getByRole("button", { name: "Let in" }).click({ timeout: 10_000 });
  await can!.page.locator(".call-feed", { hasText: "zarife" }).waitFor({ timeout: 5000 });
  await button(can!, "Leave full screen").click();
  await until(async () => !(await covers()), "the pane again");
  // The call over while it has the full screen: the page is back, and says what happened.
  await button(can!, "Full screen").click();
  await until(async () => (await covers()) && (await native()), "the full screen");
  await feed(can!).getByRole("button", { name: "Hang up" }).click();
  await until(() => can!.page.evaluate(() => !document.fullscreenElement && document.querySelector(".call-cards")!.parentElement === document.body), "the page");
  await button(umit!, "Hang up").click();
  await call(can!, umit!);
  await button(umit!, "Camera on").click();
  await picture(can!, "umit").waitFor({ timeout: 5000 });

  // Given late, once the button was pressed again: the page is not left on an empty full screen.
  await can!.page.evaluate(() => {
    const ask = Element.prototype.requestFullscreen;
    Element.prototype.requestFullscreen = async function () {
      Element.prototype.requestFullscreen = ask;
      await new Promise((resolve) => setTimeout(resolve, 400));
      await ask.call(this);
      Object.assign(window, { given: true });
    };
  });
  await button(can!, "Full screen").click();
  await button(can!, "Leave full screen").click();
  await until(() => can!.page.evaluate(() => (window as { given?: true }).given === true && !document.fullscreenElement), "the page again");

  // An iPhone has no full screen for it: it fills the page, and Esc or the button bring the pane back.
  await can!.page.evaluate(() => ((Element.prototype as { requestFullscreen?: unknown }).requestFullscreen = undefined));
  await button(can!, "Full screen").click();
  await until(covers, "the whole page");
  expect(await can!.page.evaluate(() => document.fullscreenElement)).toBeNull();
  // Nothing of the page is over it.
  expect(await can!.page.evaluate(() => [[20, 20], [innerWidth - 20, 20], [20, innerHeight - 20], [innerWidth - 20, innerHeight / 2]].every(([x, y]) => document.getElementById("call-feed")!.contains(document.elementFromPoint(x!, y!))))).toBe(true);
  await can!.page.keyboard.press("Escape");
  await until(async () => !(await covers()), "the pane again");
  // The last camera off: there is nothing to see on a full screen.
  await button(can!, "Full screen").click();
  await until(covers, "the whole page");
  await button(umit!, "Camera off").click();
  await until(async () => !(await covers()), "the pane again");
  await button(can!, "Hang up").click();
  await can!.page.locator("#call-feed").waitFor({ state: "hidden", timeout: 5000 });
});

for (const [scene, columns] of [["a bookshelf behind them", 200], ["a picture that is all detail", 640]] as const) {
  cameraTest(`${scene}: the larger pictures stay within what may be on its way at once, go on without a gap, and do not change size again and again (review of #115)`, [["can"], ["umit"]], async (can, umit) => {
    await call(can!, umit!);
    await can!.page.evaluate((columns) => {
      const ask = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
      navigator.mediaDevices.getUserMedia = async (c) => {
        if (!c?.video) return ask(c);
        const video = Object.assign(document.createElement("video"), { muted: true, srcObject: await ask(c) });
        await video.play();
        const canvas = Object.assign(document.createElement("canvas"), { width: 640, height: 480 });
        const pen = canvas.getContext("2d")!;
        const grain = pen.createImageData(640, 480);
        let seed = 3521;
        for (let i = 0; i < grain.data.length; i += 4) {
          seed = (1664525 * seed + 1013904223) >>> 0;
          grain.data.fill(seed >>> 24, i, i + 3);
          grain.data[i + 3] = 255;
        }
        setInterval(() => {
          pen.drawImage(video, 0, 0, 640, 480);
          if ((window as { detailed?: boolean }).detailed) pen.putImageData(grain, 0, 0, 0, 0, columns, 480);
        }, 33);
        return canvas.captureStream(30);
      };
    }, columns);
    const detailed = (on: boolean) => can!.page.evaluate((on) => void ((window as { detailed?: boolean }).detailed = on), on);
    const came = () => watched(umit!, (w) => w.came);
    await button(can!, "Camera on").click();
    await picture(umit!, "can").waitFor({ timeout: 5000 });
    await button(umit!, "Full screen").click();
    await until(async () => (await came()).some(({ side }) => side === 640), "the large ones", 14_000);
    await Bun.sleep(500);

    await watched(umit!, (w) => (w.came.length = 0));
    await detailed(true);
    await Bun.sleep(15_000);
    const seen = await came();
    expect(Math.max(...seen.map(({ bytes }) => bytes))).toBeLessThanOrEqual(36_000);
    // As often as before, also while it falls back.
    expect(seen.length).toBeGreaterThan(15 * 8);
    expect(Math.max(...seen.slice(1).map(({ at }, i) => at - seen[i]!.at))).toBeLessThan(700);
    const sizes = seen.map(({ side }) => side).filter((side, i, all) => side !== all[i - 1]);
    expect([sizes.length <= 3, sizes.at(-1)! < 640, sizes.toSorted((a, b) => b - a)]).toEqual([true, true, sizes]);
    await shot(umit!, `sharpcam-detail-${columns}`);

    // The scene is plain again, and they are large again.
    await detailed(false);
    await until(async () => (await came()).at(-1)!.side === 640, "the large ones again", 20_000);
  });
}
