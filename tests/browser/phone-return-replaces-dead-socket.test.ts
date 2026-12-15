// A phone page that comes back after a while with a silently dead connection to the Hub still shows what was sent meanwhile.
import { afterAll, beforeAll, expect } from "bun:test";
import type { Socket, TCPSocketListener } from "bun";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { post, startHub, type TestHub } from "../support/hub";

/** One browser connection relayed to the Hub; `frozen` stops forwarding both ways without closing anything. */
interface Pair {
  client: Socket<Pair>;
  upstream?: Socket<undefined>;
  pending: Uint8Array[] | null;
  frozen: boolean;
  websocket?: boolean;
}

declare global {
  interface Window {
    setVisibility?: (state: string) => void;
  }
}

let hub: TestHub;
let proxy: TCPSocketListener<Pair>;
const pairs: Pair[] = [];

beforeAll(() => {
  hub = startHub({ humans: ["maya", "ben"] });
  const target = new URL(hub.url);
  // A relay between the browser and the Hub that can make a connection go silent, as a suspended phone's socket does.
  proxy = Bun.listen<Pair>({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      open(client) {
        const pair: Pair = { client, pending: [], frozen: false };
        client.data = pair;
        pairs.push(pair);
        void Bun.connect<undefined>({
          hostname: target.hostname,
          port: Number(target.port),
          socket: {
            data(_u, d) {
              if (!pair.frozen) client.write(d);
            },
            close() {
              if (!pair.frozen) client.end();
            },
          },
        }).then((u) => {
          pair.upstream = u;
          for (const d of pair.pending ?? []) u.write(d);
          pair.pending = null;
        });
      },
      data(client, d) {
        const pair = client.data;
        if (pair.frozen) return;
        pair.websocket ??= /upgrade: websocket/i.test(Buffer.from(d).toString("latin1"));
        if (pair.pending) pair.pending.push(new Uint8Array(d));
        else pair.upstream?.write(d);
      },
      close(client) {
        if (!client.data.frozen) client.data.upstream?.end();
      },
    },
  });
});

afterAll(async () => {
  await closeBrowser();
  proxy.stop(true);
  for (const p of pairs) {
    p.client.end();
    p.upstream?.end();
  }
  await hub.stop();
});

browserTest("message sent while the phone was away shows after returning on a dead connection_case148", async () => {
  const proxied: TestHub = { ...hub, url: `http://127.0.0.1:${proxy.port}` };
  const { page, context } = await openSite(proxied, { human: "maya", hash: "#/c/all", phone: true });
  try {
    // Let the test hide and show the page the way switching apps on a phone does.
    await page.evaluate(() => {
      let state = "visible";
      Object.defineProperty(document, "visibilityState", { get: () => state, configurable: true });
      Object.defineProperty(document, "hidden", { get: () => state === "hidden", configurable: true });
      window.setVisibility = (s: string) => {
        state = s;
        document.dispatchEvent(new Event("visibilitychange"));
      };
    });
    const shows = (text: string, timeout: number) =>
      page.waitForFunction((t) => document.body.innerText.includes(t), text, { timeout }).then(
        () => true,
        () => false,
      );
    const send = (text: string) => post(hub, "/api/messages", "ben", { from: "ben", conversationId: "all", text });

    // Control: while connected, ben's message shows live.
    // The page says it is live once its connection to the Hub is up.
    await page.waitForFunction(() => document.getElementById("link-status")?.dataset.state === "live", null, { timeout: 10_000 });
    await send("control-before-away");
    expect(await shows("control-before-away", 5_000)).toBe(true);

    // The phone sleeps: its connection goes silent without closing, ben writes, the person comes back later.
    for (const p of pairs) if (p.websocket) p.frozen = true;
    await send("hello-while-away");
    await page.evaluate(() => window.setVisibility!("hidden"));
    // A real absence: the page judges how long it was away by its own clock, which the test cannot advance.
    await Bun.sleep(6_000);
    await page.evaluate(() => window.setVisibility!("visible"));

    expect(await shows("hello-while-away", 10_000)).toBe(true);
  } finally {
    await context.close();
  }
}, 30_000);
