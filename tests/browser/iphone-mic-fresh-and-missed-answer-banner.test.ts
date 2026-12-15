// On an iPhone every voice recording opens the microphone afresh (the previous one is fully released), and an answer
// to me that arrived while the page was away shows its banner once the page reconnects.
import { afterAll, beforeAll, expect } from "bun:test";
import type { Page, WebSocketRoute } from "playwright-core";
import { browser, browserTest, closeBrowser } from "../support/browser";
import { startHub, type TestHub } from "../support/hub";

const IPHONE_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";
const AGENT_TOKEN = `mic-banner-${crypto.randomUUID()}`;

let hub: TestHub;
beforeAll(async () => {
  hub = startHub({ humans: ["maya"] });
  // The website is built on first request; built now, it does not change version (and reload) under a test.
  for (const asset of ["/", "/app.js", "/styles.css"]) await (await fetch(`${hub.url}${asset}`)).arrayBuffer();
});
afterAll(async () => {
  await closeBrowser();
  await hub.stop();
});

async function signedIn(options: { iphone?: boolean }) {
  const context = await (await browser()).newContext({
    viewport: { width: 390, height: 750 },
    ...(options.iphone ? { userAgent: IPHONE_UA, isMobile: true, hasTouch: true } : {}),
  });
  await context.addInitScript(
    ([s, iphone]) => {
      if (s) localStorage.setItem("agent-bus.session", s);
      localStorage.setItem("agent-bus.profile", "maya");
      if (iphone) {
        Object.defineProperty(navigator, "vendor", { get: () => "Apple Computer, Inc." });
        Object.defineProperty(navigator, "maxTouchPoints", { get: () => 5 });
      }
    },
    [hub.session("maya") ?? "", !!options.iphone] as const,
  );
  return context;
}

/** Polls `read` until it gives `want` or `ms` pass; returns the last value. */
async function until<T>(read: () => T | Promise<T>, want: T, ms: number): Promise<T> {
  const end = Date.now() + ms;
  let v = await read();
  while (v !== want && Date.now() < end) {
    await Bun.sleep(50);
    v = await read();
  }
  return v;
}

/** A short press of `name`'s button, as a person taps it. */
async function press(page: Page, name: RegExp): Promise<void> {
  const button = page.getByRole("button", { name }).filter({ visible: true }).first();
  await button.waitFor({ state: "visible", timeout: 10_000 });
  const box = (await button.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.waitForTimeout(80);
  await page.mouse.up();
}

browserTest("on an iPhone each recording opens the microphone afresh_case290", async () => {
  const context = await signedIn({ iphone: true });
  try {
    // A microphone that plays a tone; every opening is logged with its tracks, so the test sees whether the previous
    // one was released before the next recording.
    await context.addInitScript(() => {
      const w = window as unknown as { __opens: { tracksEndedBefore: boolean }[]; __streams: MediaStream[] };
      w.__opens = [];
      w.__streams = [];
      const md = {
        enumerateDevices: async () => [] as MediaDeviceInfo[],
        addEventListener: () => {},
        removeEventListener: () => {},
        getUserMedia: async () => {
          const previous = w.__streams.at(-1);
          w.__opens.push({ tracksEndedBefore: !previous || previous.getTracks().every((t) => t.readyState === "ended") });
          const ctx = new AudioContext();
          const osc = ctx.createOscillator();
          const dest = ctx.createMediaStreamDestination();
          osc.connect(dest);
          osc.start();
          w.__streams.push(dest.stream);
          return dest.stream;
        },
      };
      Object.defineProperty(navigator, "mediaDevices", { value: md, configurable: true });
    });
    const uploads: string[] = [];
    await context.route((url) => url.pathname === "/api/files", async (route) => {
      if (route.request().method() === "POST") uploads.push(route.request().url());
      await route.continue();
    });
    // Speech-to-text is not what this is about.
    await context.route((url) => /^\/api\/files\/[^/]+\/transcript$/.test(url.pathname), (route) =>
      route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ text: "hello" }) }),
    );
    const page = await context.newPage();
    await page.goto(`${hub.url}/#/c/all`);
    for (let i = 1; i <= 2; i++) {
      await press(page, /^Voice message$/);
      await page.waitForTimeout(2_000);
      await press(page, /^Send/);
      expect(await until(() => uploads.length, i, 5_000)).toBe(i);
    }
    const opens = await page.evaluate(() => (window as unknown as { __opens: { tracksEndedBefore: boolean }[] }).__opens);
    expect(opens).toEqual([{ tracksEndedBefore: true }, { tracksEndedBefore: true }]);
  } finally {
    await context.close();
  }
}, 30_000);

browserTest("an answer that came while the page was away shows its banner after reconnecting_case290", async () => {
  hub.approveAgent(AGENT_TOKEN);
  const query = new URLSearchParams({ token: AGENT_TOKEN, host: "demo", harness: "test", path: "/srv/leo" });
  const leo = new WebSocket(`${hub.url.replace(/^http/, "ws")}/ws/agent?${query}`);
  const joined = Promise.withResolvers<void>();
  leo.addEventListener("message", (e) => {
    if (JSON.parse(String(e.data)).type === "joined") joined.resolve();
  });
  await joined.promise;
  const send = async (headers: Record<string, string>, body: object) => {
    const res = await fetch(`${hub.url}/api/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`send: ${res.status} ${await res.text()}`);
  };
  const context = await signedIn({});
  try {
    const page = await context.newPage();
    // The page's live connection, so the test can make the page miss what happens and then lose the connection.
    let away = false;
    const sockets: WebSocketRoute[] = [];
    let opened = 0;
    await page.routeWebSocket(/\/ws\/viewer/, (ws) => {
      const server = ws.connectToServer();
      sockets.push(ws);
      opened++;
      ws.onMessage((m) => server.send(m));
      server.onMessage((m) => {
        if (!away) ws.send(m);
      });
    });
    await page.goto(`${hub.url}/#/c/all`);
    expect(await until(() => opened, 1, 10_000)).toBe(1);
    await page.waitForTimeout(2_000); // the page has loaded what there is
    await send(hub.as("maya"), { from: "maya", to: "@leo", text: "@leo question" });
    await page.waitForTimeout(1_000);

    away = true;
    await send({ "X-Agent-Token": AGENT_TOKEN }, { from: "leo", to: "@maya", text: "here is the answer" });
    await page.waitForTimeout(1_000);
    const banners = page.locator(".answer-toast").filter({ hasText: "here is the answer" });
    expect(await banners.count()).toBe(0); // the page really missed it

    // The connection drops; the page reconnects by itself.
    away = false;
    for (const s of sockets.splice(0)) await s.close();
    expect(await until(() => opened, 2, 10_000)).toBe(2);
    expect(await until(() => banners.count(), 1, 6_000)).toBe(1);
    expect(await banners.first().textContent()).toContain("leo");

    // Another reconnect does not add a second banner for the same answer.
    for (const s of sockets.splice(0)) await s.close();
    expect(await until(() => opened, 3, 10_000)).toBe(3);
    await page.waitForTimeout(3_000);
    expect(await banners.count()).toBe(1);
  } finally {
    await context.close();
    leo.close();
  }
}, 30_000);
