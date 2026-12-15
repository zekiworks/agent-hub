// A link to a message (#/m/<seq>) shows that message and keeps it in view, even when pictures below it finish loading.
import { afterAll, beforeAll, expect } from "bun:test";
import { deflateSync } from "node:zlib";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { post, startHub, type TestHub } from "../support/hub";

/** A solid-colour PNG, so a picture message has a real height once it loads. */
function png(w: number, h: number): Uint8Array<ArrayBuffer> {
  const table = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (b: Uint8Array) => {
    let c = 0xffffffff;
    for (const x of b) c = table[(c ^ x) & 0xff]! ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, body: Uint8Array) => {
    const out = new Uint8Array(12 + body.length);
    const v = new DataView(out.buffer);
    v.setUint32(0, body.length);
    out.set(new TextEncoder().encode(type), 4);
    out.set(body, 8);
    v.setUint32(8 + body.length, crc(out.subarray(4, 8 + body.length)));
    return out;
  };
  const ihdr = new Uint8Array(13);
  const iv = new DataView(ihdr.buffer);
  iv.setUint32(0, w);
  iv.setUint32(4, h);
  ihdr.set([8, 2, 0, 0, 0], 8);
  const raw = new Uint8Array((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) raw.set([40, 120, 200], y * (w * 3 + 1) + 1 + x * 3);
  const parts = [new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", new Uint8Array())];
  const all = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    all.set(p, o);
    o += p.length;
  }
  return all;
}

let hub: TestHub;
let target = 0;
beforeAll(async () => {
  hub = startHub({ humans: ["carol", "dave"] });
  const send = async (from: string, body: Record<string, unknown>) => {
    const reply = await post<{ message?: { seq: number }; seq?: number; conversation?: { id: string } }>(hub, "/api/messages", from, { from, ...body });
    return reply.message?.seq ?? reply.seq!;
  };
  // A direct conversation between dave and carol: 40 texts, then 6 pictures, then one more text.
  const first = await send("dave", { to: "@carol", text: "dm text 1" });
  const lookup = await fetch(`${hub.url}/api/messages/${first}`, { headers: hub.as("carol") });
  const dm = ((await lookup.json()) as { conversation: { id: string } }).conversation.id;
  for (let i = 2; i <= 40; i++) {
    const from = i % 2 ? "carol" : "dave";
    const seq = await send(from, { conversationId: dm, text: `dm text ${i}` });
    if (i === 15) target = seq;
  }
  const picture = png(480, 320);
  for (let i = 1; i <= 6; i++) {
    const res = await fetch(`${hub.url}/api/files?from=dave&name=pic-${i}.png`, {
      method: "POST",
      headers: { ...hub.as("dave"), "Content-Type": "image/png" },
      body: picture,
    });
    const file = ((await res.json()) as { file: { id: string } }).file.id;
    await send("dave", { conversationId: dm, text: `dm picture ${i}`, fileIds: [file] });
  }
  await send("carol", { conversationId: dm, text: "dm text last" });
});
afterAll(async () => {
  await closeBrowser();
  await hub.stop();
});

browserTest("a message link stays on the linked message while pictures below it load_case083", async () => {
  // A phone, so the conversation is long enough that its newest message and the linked one never share the view.
  const { page, context } = await openSite(hub, { phone: true, width: 390, height: 750, hash: `#/m/${target}` });
  try {
    const message = page.getByText("dm text 15", { exact: true });
    await message.waitFor();
    // Every picture in the conversation has loaded, and the page had time to settle after them.
    await page.waitForFunction(() => {
      const imgs = [...document.images].filter((i) => i.src.includes("/api/files/"));
      return imgs.length >= 6 && imgs.every((i) => i.complete && i.naturalWidth > 0);
    }, undefined, { timeout: 10_000 });
    await page.waitForTimeout(1500);
    // In view: its middle lies inside the visible part of the list that scrolls it.
    const inView = await message.evaluate((el) => {
      let scroller = el.parentElement;
      while (scroller && !(scroller.scrollHeight > scroller.clientHeight && /(auto|scroll)/.test(getComputedStyle(scroller).overflowY))) scroller = scroller.parentElement;
      const v = (scroller ?? document.documentElement).getBoundingClientRect();
      const r = el.getBoundingClientRect();
      const mid = (r.top + r.bottom) / 2;
      return mid > Math.max(v.top, 0) && mid < Math.min(v.bottom, innerHeight);
    });
    expect(inView).toBe(true);
  } finally {
    await context.close();
  }
}, 30_000);
