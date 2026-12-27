// An opened HTML file is a picture to its reader (Ümit #44944: a chart in a page "cannot be copied and cannot be shared"):
// Copy gives what the page shows as a PNG, and ⋯ shares or saves that. The page is a stranger's, so whatever it answers
// instead of its picture gives a sentence and leaves the clipboard alone. On a phone the file's buttons stand in one row.
import { afterAll, beforeAll, expect } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FileRef, PostMessageResponse, PublishFileResponse } from "@agent-bus/protocol";
import type { Frame, Locator, Page } from "playwright-core";
import { startTaskExtension, type TaskExtension } from "../helpers";
import { browserTest, closeBrowser, openSite, type OpenOptions, type OpenPage } from "../support/browser";
import { post, startHub, type TestHub } from "../support/hub";

const MAX_PIXELS = 16_777_216;
let hub: TestHub;
let taskExt: TaskExtension;
beforeAll(async () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), "page-picture-"));
  taskExt = await startTaskExtension(dataDir);
  hub = startHub({ humans: ["carol", "dave"], dataDir, taskExtension: taskExt.url, published: { replaceEveryMs: 0 } });
});
afterAll(async () => {
  await closeBrowser();
  await hub.stop();
  await taskExt.stop();
});

const rgb = (...parts: number[]): string => `rgb(${parts.join(", ")})`;
const [PAPER, NORTH, SOUTH, RAIN, DRAWN, OPENED, STUCK] = [rgb(240, 245, 245), rgb(20, 90, 160), rgb(0, 140, 110), rgb(200, 60, 60), rgb(250, 150, 0), rgb(120, 40, 160), rgb(150, 200, 250)];

/** A report of two towns behind tabs: bars, a chart as SVG and one on a canvas, a table that scrolls, details, a box to write in. */
const REPORT = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Rain report</title><style>
:root{--paper:${PAPER};--north:${NORTH}} *{box-sizing:border-box} body{margin:0;padding:12px;background:var(--paper);font:16px/1.4 sans-serif}
.bars{display:flex;align-items:flex-end;gap:6px;height:30vh} .bars div{flex:1;background:var(--north)} #south .bars div{background:${SOUTH}}
@keyframes grow{from{height:0}} .bars div{animation:grow 50ms} .rows{height:100px;overflow:auto} th{position:sticky;top:0;background:${STUCK}} table{width:100%} td{height:40px}
@media print{.bars{display:none}} details div{height:60px;background:${OPENED}} [hidden]{display:none}
</style></head><body><h1>Where does it rain?</h1>
<button id="to-north">North</button> <button id="to-south">South</button> <input id="filter" aria-label="Filter">
<section id="north"><div class="bars"><div style="height:80%"></div><div style="height:60%"></div></div></section>
<section id="south" hidden><div class="bars"><div style="height:80%"></div><div style="height:60%"></div></div></section>
<svg width="100" height="50"><style>.rain{fill:${RAIN}}</style><rect class="rain" width="100" height="50"/></svg> <canvas id="drawn" width="100" height="50"></canvas>
<div class="rows"><table><thead><tr><th>Day</th></tr></thead><tbody>${"<tr><td>dry</td></tr>".repeat(30)}</tbody></table></div>
<details><summary>How it was measured</summary><div></div></details><div style="height:900px">A long page</div><p id="end">The end</p>
<script>
const heard = []; let changes = 0;
addEventListener("message", ({ data }) => heard.push(data));
for (const town of ["north", "south"]) document.getElementById("to-" + town).onclick = () => { for (const each of ["north", "south"]) document.getElementById(each).hidden = each !== town; };
const pen = drawn.getContext("2d"); pen.fillStyle = "${DRAWN}"; pen.fillRect(0, 0, 100, 50);
</script></body></html>`;

/** What these tests keep on the window, and the page on its own. */
type Kept = Window & { shared: ShareData[]; picture: CanvasRenderingContext2D; changed?: number; found: string };

let rooms = 0;
interface Room {
  id: string;
  seq: number;
  files: FileRef[];
}
/** A room of its own with one message that has `files`, by name. */
async function room(files: Record<string, string>): Promise<Room> {
  const sent: FileRef[] = [];
  for (const [name, body] of Object.entries(files)) sent.push(await upload(name, body));
  const { message, conversation } = await post<PostMessageResponse>(hub, "/api/messages", "carol", { from: "carol", to: `#report-${++rooms}`, text: "The report", fileIds: sent.map((f) => f.id) });
  return { id: conversation.id, seq: message.seq, files: sent };
}
async function upload(name: string, body: string): Promise<FileRef> {
  const res = await fetch(`${hub.url}/api/files?from=carol&name=${encodeURIComponent(name)}`, { method: "POST", headers: { ...hub.as("carol"), "Content-Type": name.endsWith(".html") ? "text/html" : name.endsWith(".md") ? "text/markdown" : "application/octet-stream" }, body });
  if (!res.ok) throw new Error(`upload: HTTP ${res.status}`);
  return ((await res.json()) as { file: FileRef }).file;
}

/** `room` in a browser that lets the clipboard be read; `sharing`: one that can share files, which refuses the first `refused` times. */
async function open({ id }: Room, options: OpenOptions = {}, sharing?: { refused: number }): Promise<OpenPage> {
  const opened = await openSite(hub, { width: 1400, ...options, hash: `#/c/${id}` });
  await opened.context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: hub.url });
  if (!sharing) return opened;
  await opened.context.addInitScript(({ refused }) => {
    const shared: ShareData[] = [];
    Object.assign(window, { shared });
    Object.defineProperty(navigator, "canShare", { value: () => true, configurable: true });
    Object.defineProperty(navigator, "share", {
      value: async (data: ShareData) => {
        if (refused-- > 0) throw new DOMException("must be handling a user gesture", "NotAllowedError");
        shared.push(data);
      },
      configurable: true,
    });
  }, sharing);
  await opened.page.reload();
  return opened;
}

const card = (page: Page, { seq }: Room, name: string) => page.locator(`.msg[data-seq="${seq}"] .file-link[download="${name}"]`);
/** Opens file `name` of the message in the File tab; the page in it, loaded. */
async function show(page: Page, room: Room, name: string): Promise<Frame> {
  await card(page, room, name).click({ timeout: 10_000 });
  await page.locator(".doc-title .file-name", { hasText: name }).waitFor({ timeout: 10_000 });
  return shown(page);
}
async function shown(page: Page): Promise<Frame> {
  const frame = await (await page.waitForSelector(".doc-view:not(.doc-behind) iframe.doc-frame", { timeout: 10_000 })).contentFrame();
  await frame!.waitForLoadState("load");
  return frame!;
}

const button = (page: Page, name: string) => page.locator(".doc-head").getByRole("button", { name, exact: true });
const more = (page: Page) => button(page, "More buttons for the file").click();
const say = (page: Page, text: string) => page.evaluate((t) => navigator.clipboard.writeText(t), text);
/** Presses `what` in the page. Not with the pointer: Chrome drops a press on a frame that came less than half a second ago. */
const press = (frame: Frame, what: string) => frame.locator(what).evaluate((element) => (element as HTMLElement).click());

/** Keeps the picture `from` gives as window.picture, for `colourOf`; its size. */
const look = (page: Page, from: "clipboard" | "share"): Promise<[number, number]> =>
  page.evaluate(async (from) => {
    const file = from === "share" ? (window as unknown as Kept).shared.at(-1)!.files![0]! : await (await navigator.clipboard.read())[0]!.getType("image/png");
    const bitmap = await createImageBitmap(file);
    const canvas = document.createElement("canvas");
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const picture = canvas.getContext("2d")!;
    picture.drawImage(bitmap, 0, 0);
    Object.assign(window, { picture });
    return [bitmap.width, bitmap.height];
  }, from);
/** The picture's colour where the middle of the page's `what` is, the page being `scale` times as large in it. */
async function colourOf(page: Page, frame: Frame, what: string, scale = 2): Promise<string> {
  const at = await frame.locator(what).first().evaluate((element) => {
    const { x, y, width, height } = element.getBoundingClientRect();
    return [x + scrollX + width / 2, y + scrollY + height / 2];
  });
  return page.evaluate(([x, y]) => `rgb(${[...(window as unknown as Kept).picture.getImageData(x!, y!, 1, 1).data.slice(0, 3)].join(", ")})`, at.map((n) => Math.round(n * scale)));
}
/** How large the whole page is, twice over. */
const twice = (frame: Frame) => frame.evaluate(() => [document.documentElement.clientWidth * 2, document.documentElement.scrollHeight * 2] as [number, number]);

browserTest("Copy gives the whole page as it is now, tab, details, table and canvas, twice as sharp; the page and the focus notice nothing", async () => {
  const report = await room({ "Rain-Report.html": REPORT });
  const { page, context, errors } = await open(report);
  try {
    const frame = await show(page, report, "Rain-Report.html");
    // Pressed at once, before anything was chosen in it.
    await button(page, "Copy as a picture").click();
    await page.locator(".doc-copy.copy-confirmed").waitFor({ timeout: 10_000 });
    expect(await look(page, "clipboard")).toEqual(await twice(frame));
    expect(await colourOf(page, frame, "#north .bars div")).toBe(NORTH);
    await button(page, "Copy as a picture").waitFor({ timeout: 5_000 });

    await press(frame, "#to-south");
    await press(frame, "summary");
    await frame.locator("#filter").fill("wet");
    await frame.evaluate(() => {
      document.querySelector(".rows")!.scrollTop = 400;
      scrollTo(0, 200);
      new MutationObserver((records) => ((window as unknown as Kept).changed = records.length)).observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
    });
    await button(page, "Copy as a picture").click();
    await page.locator(".doc-copy.copy-confirmed[title=Copied]").waitFor({ timeout: 10_000 });
    expect(await look(page, "clipboard")).toEqual(await twice(frame));
    const colours = Object.fromEntries(await Promise.all(["#south .bars div", ".rain", "#drawn", "details div", "th"].map(async (what) => [what, await colourOf(page, frame, what)])));
    expect(colours).toEqual({ "#south .bars div": SOUTH, ".rain": RAIN, "#drawn": DRAWN, "details div": OPENED, th: expect.any(String) });
    // The table's head stays in sight over the row it was scrolled to: its left end, where it has no letters.
    const head = await frame.locator("th").evaluate((th) => [(th.getBoundingClientRect().x + 4) * 2, (th.getBoundingClientRect().y + scrollY + 4) * 2]);
    expect(await page.evaluate(([x, y]) => [...(window as unknown as Kept).picture.getImageData(x!, y!, 1, 1).data], head)).toEqual([150, 200, 250, 255]);
    // To its very end, whose words are in it.
    const [width, height] = await twice(frame);
    expect(await page.evaluate(([w, h]) => {
      const { data } = (window as unknown as Kept).picture.getImageData(0, h! - 100, w!, 100);
      return [data.slice(0, 3).join(), data.some((part, i) => i % 4 < 3 && part < 60)];
    }, [width, height])).toEqual(["240,245,245", true]);

    expect(await frame.evaluate(() => [(window as unknown as Kept).changed, scrollY, document.querySelector(".rows")!.scrollTop, document.querySelector<HTMLInputElement>("#filter")!.value])).toEqual([undefined, 200, 400, "wet"]);
    // The page's own list of the messages it got.
    expect(await frame.evaluate("heard")).toEqual([]);
    expect(await page.evaluate(() => document.activeElement?.className)).toContain("doc-copy");
    if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/page-picture.png` });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 40_000);

browserTest("with its source shown Copy gives the text as it was written, and there is no picture to save", async () => {
  const report = await room({ "Rain-Report.html": REPORT });
  const { page, context, errors } = await open(report);
  try {
    await show(page, report, "Rain-Report.html");
    await more(page);
    await button(page, "Save as a picture").waitFor({ timeout: 5_000 });
    await button(page, "Show the page's source text").click();
    expect(await page.locator("pre.doc-text").textContent()).toBe(REPORT);
    await more(page);
    expect(await button(page, "Save as a picture").isVisible()).toBe(false);
    await button(page, "Copy the text").click();
    await page.locator(".doc-copy[title=Copied]").waitFor({ timeout: 5_000 });
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(REPORT);
    await button(page, "Show the page again").click();
    await button(page, "Copy as a picture").click();
    await page.locator(".doc-copy.copy-confirmed").waitFor({ timeout: 10_000 });
    expect((await look(page, "clipboard"))[1]).toBeGreaterThan(1000);

    // A browser that cannot share files (this one) saves it.
    await more(page);
    const [saved] = await Promise.all([page.waitForEvent("download", { timeout: 10_000 }), button(page, "Save as a picture").click()]);
    expect(saved.suggestedFilename()).toBe("Rain-Report.png");
    expect(new Uint8Array(await Bun.file(await saved.path()).slice(0, 4).arrayBuffer())).toEqual(new Uint8Array([0x89, 0x50, 0x4e, 0x47]));
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 40_000);

browserTest("on a phone Share as a picture gives one PNG alone, on a second tap where the first one ran out", async () => {
  const report = await room({ "Rain-Report.html": REPORT });
  const { page, context, errors } = await open(report, { phone: true, width: 390 }, { refused: 1 });
  try {
    const frame = await show(page, report, "Rain-Report.html");
    await press(frame, "#to-south");
    await button(page, "More buttons for the file").tap();
    await button(page, "Share as a picture").tap();
    await button(page, "Ready — tap Share again").tap({ timeout: 10_000 });
    await page.waitForFunction(() => (window as unknown as Kept).shared.length > 0, undefined, { timeout: 5_000 });
    expect(await page.evaluate(() => (window as unknown as Kept).shared.map((data) => [Object.keys(data), data.files!.map((f) => [f.name, f.type])]))).toEqual([[["files"], [["Rain-Report.png", "image/png"]]]]);
    expect(await look(page, "share")).toEqual(await twice(frame));
    expect(await colourOf(page, frame, "#south .bars div")).toBe(SOUTH);
    // The file itself is shared as before.
    await button(page, "Share to another app").tap();
    await page.waitForFunction(() => (window as unknown as Kept).shared.length > 1, undefined, { timeout: 5_000 });
    expect(await page.evaluate(() => (window as unknown as Kept).shared[1]!.files![0]!.name)).toBe("Rain-Report.html");
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 40_000);

/** The start of a PNG that says it is `width` × `height`, and nothing after it. */
const PNG_START = `(width, height) => { const head = new DataView(new ArrayBuffer(4096)); [[0, 0x89504e47], [4, 0x0d0a1a0a], [8, 13], [12, 0x49484452], [16, width], [20, height]].forEach(([at, n]) => head.setUint32(at, n)); return head.buffer; }`;
/** What a stranger's page may do in place of answering with its picture. `answer`: what our script would send, on `this` port. */
const HOSTILE: Record<string, string> = {
  "not-a-picture": `say(this, { png: new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg' onload='alert(1)'/>").buffer });`,
  "a-link": `say(this, { png: "https://example.com/picture.png" });`,
  "a-broken-picture": `say(this, { png: start(10, 10) });`,
  "a-huge-picture": `say(this, { png: start(60000, 60000) });`,
  "too-many-bytes": `const png = new Uint8Array(49 * 1024 * 1024); png.set(new Uint8Array(answer.png)); say(this, { png: png.buffer });`,
  twice: `say(this, { png: start(10, 10) }); say(this, answer);`,
  late: `setTimeout(() => say(this, answer), 5500);`,
  "another-frame": `const inner = document.createElement("iframe"); inner.srcdoc = "<script>onmessage = ({ data }) => { for (const to of [parent, top]) to.postMessage(data, '*'); }<" + "/script>"; inner.onload = () => inner.contentWindow.postMessage({ type: "agent-hub:picture", ...answer }, "*"); document.body.append(inner);`,
};
const hostile = (doing: string): string =>
  `<!doctype html><html><body><h1>Trust me</h1><script>const start = ${PNG_START}; const real = MessagePort.prototype.postMessage; const say = (port, answer) => real.call(port, answer); MessagePort.prototype.postMessage = function (answer) { ${doing} };</script></body></html>`;

browserTest("a page that answers with anything but its picture, late, twice or from another frame gives a sentence, and the clipboard stays as it was", async () => {
  const files = Object.fromEntries(Object.entries(HOSTILE).map(([name, doing]) => [`${name}.html`, hostile(doing)]));
  // One whose own code breaks ours, and one that is somewhere else by now.
  files["breaks-ours.html"] = `<!doctype html><script>XMLSerializer.prototype.serializeToString = () => "<p>"; </script><h1>Broken</h1>`;
  const strange = await room(files);
  const { page, context, errors } = await open(strange, {}, { refused: 0 });
  try {
    const dialogs: string[] = [];
    page.on("dialog", (dialog) => (dialogs.push(dialog.message()), void dialog.dismiss()));
    for (const name of Object.keys(files)) {
      await show(page, strange, name);
      await say(page, `before ${name}`);
      await button(page, "Copy as a picture").click();
      const said = page.getByRole("status").filter({ hasText: `${name} can't be copied as a picture` });
      await said.waitFor({ timeout: 8_000 });
      await said.getByText("Share sends the file instead:").waitFor();
      expect(await page.locator(".doc-copy.copy-failed").count()).toBe(1);
      // The late one answers now.
      if (name === "late.html") await Bun.sleep(1500);
      expect([name, await page.evaluate(() => navigator.clipboard.readText())]).toEqual([name, `before ${name}`]);
      await said.getByRole("button", { name: "Close" }).click();
    }
    // Shared, it is the same; the notice then has the file.
    await more(page);
    await button(page, "Share as a picture").click();
    const said = page.getByRole("status").filter({ hasText: "breaks-ours.html can't be shared as a picture" });
    await said.getByRole("button", { name: /^Share/ }).click({ timeout: 8_000 });
    await page.waitForFunction(() => (window as unknown as Kept).shared.length > 0, undefined, { timeout: 5_000 });
    expect(await page.evaluate(() => (window as unknown as Kept).shared.map((data) => data.files![0]!.name))).toEqual(["breaks-ours.html"]);
    expect([dialogs, errors]).toEqual([[], []]);
  } finally {
    await context.close();
  }
}, 90_000);

browserTest("a tab chosen by the page's address is the one copied; an <?xml?> line before the DOCTYPE leaves the page as it is (Codex #45033)", async () => {
  const tabs = `<?xml version="1.0" encoding="UTF-8"?>
<!doctype html><html lang="en"><head id="top"><style>body{margin:0}div{height:200px;background:rgb(10, 20, 200)}#south:target ~ div{background:${SOUTH}}</style></head><body><i id="south"></i><div></div><script>location.hash = "south"; document.title = [document.compatMode, document.doctype?.name, document.head.id].join(" ")</script></body></html>`;
  const pages = await room({ "tabs.html": tabs });
  const { page, context, errors } = await open(pages);
  try {
    const frame = await show(page, pages, "tabs.html");
    expect(await frame.evaluate(() => document.title)).toBe("CSS1Compat html top");
    await button(page, "Copy as a picture").click();
    await page.locator(".doc-copy.copy-confirmed").waitFor({ timeout: 5_000 });
    await look(page, "clipboard");
    expect(await colourOf(page, frame, "div")).toBe(SOUTH);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 40_000);

browserTest("a copy that fails after another page was opened and copied says which file it was; the later picture stays (Codex #45031)", async () => {
  const pages = await room({ "silent.html": hostile(""), "fine.html": `<!doctype html><style>body{margin:0;height:300px;background:rgb(1, 120, 90)}</style>` });
  const { page, context, errors } = await open(pages);
  try {
    await show(page, pages, "silent.html");
    await button(page, "Copy as a picture").click();
    await show(page, pages, "fine.html");
    await button(page, "Copy as a picture").click();
    await page.locator(".doc-copy.copy-confirmed").waitFor({ timeout: 5_000 });
    const size = await look(page, "clipboard");
    const said = page.getByRole("status").filter({ hasText: "silent.html can't be copied as a picture" });
    await said.waitFor({ timeout: 8_000 });
    // Nothing to save or share there any more.
    expect(await said.locator("a, button").count()).toBe(0);
    expect(await look(page, "clipboard")).toEqual(size);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 40_000);

browserTest("a page too long for one picture gives its first part, and says so; a long one is whole, only less sharp", async () => {
  // A line of another colour every 1000 px.
  const long = (thousands: number): string =>
    `<!doctype html><style>body{margin:0}div{height:1000px}</style>${Array.from({ length: thousands }, (_, i) => `<div style="background:rgb(${i * 4}, 100, 200)"></div>`).join("")}`;
  const pages = await room({ "long.html": long(20), "too-long.html": long(60) });
  const { page, context, errors } = await open(pages);
  try {
    const said = page.getByRole("status").filter({ hasText: "Only the first part of too-long.html is in the picture" });
    for (const [name, last, whole] of [["long.html", 19, true], ["too-long.html", 20, false]] as const) {
      const frame = await show(page, pages, name);
      await button(page, "Copy as a picture").click();
      await page.locator(".doc-copy.copy-confirmed").waitFor({ timeout: 15_000 });
      const [width, height] = await look(page, "clipboard");
      expect(width * height).toBeLessThanOrEqual(MAX_PIXELS);
      const scale = width / (await frame.evaluate(() => document.documentElement.clientWidth));
      expect(scale).toBeGreaterThan(0.99);
      expect([name, await colourOf(page, frame, `div:nth-of-type(${last + 1})`, scale)]).toEqual([name, `rgb(${last * 4}, 100, 200)`]);
      expect(await said.count()).toBe(whole ? 0 : 1);
    }
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("fonts and pictures from elsewhere are left out, their room kept; without a style sheet from there the picture would be another one, so there is none", async () => {
  const asked: string[] = [];
  // Chrome finds every name under localhost here.
  const elsewhere = Bun.serve({
    port: 0,
    fetch: (request) => {
      const { hostname } = new URL(request.url);
      asked.push(hostname);
      return hostname === "pictures.localhost"
        ? new Response('<svg xmlns="http://www.w3.org/2000/svg" width="2" height="1"><rect width="2" height="1" fill="red"/></svg>', { headers: { "Content-Type": "image/svg+xml" } })
        : new Response("p{color:red}", { headers: { "Content-Type": "text/css" } });
    },
  });
  const at = (host: string): string => `http://${host}.localhost:${elsewhere.port}/`;
  const from = (sheet: string): string =>
    `<!doctype html><link rel="stylesheet" href="${sheet}"><style>body{margin:0;background:${PAPER}}img{display:block}#under{height:50px;background:${SOUTH}}</style><img src="${at("pictures")}" width="200" height="100"><div id="under"></div>`;
  const pages = await room({ "fonts.html": from(`${at("fonts")}css2?family=Rain`), "looks.html": from(at("cdn")) });
  const { page, context, errors } = await open(pages);
  try {
    const frame = await show(page, pages, "fonts.html");
    await frame.waitForFunction(() => document.querySelector("img")?.naturalWidth === 2 && document.styleSheets.length === 2, undefined, { timeout: 10_000 });
    expect(asked.sort()).toEqual(["fonts.localhost", "pictures.localhost"]);
    await button(page, "Copy as a picture").click();
    await page.locator(".doc-copy.copy-confirmed").waitFor({ timeout: 10_000 });
    await look(page, "clipboard");
    expect([await colourOf(page, frame, "img"), await colourOf(page, frame, "#under")]).toEqual([PAPER, SOUTH]);
    // Drawing it asked nobody for anything.
    expect(asked).toHaveLength(2);

    await show(page, pages, "looks.html");
    await say(page, "before");
    await button(page, "Copy as a picture").click();
    await page.getByRole("status").filter({ hasText: "can't be copied as a picture" }).waitFor({ timeout: 8_000 });
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("before");
    expect(errors).toEqual([]);
  } finally {
    await context.close();
    elsewhere.stop(true);
  }
}, 40_000);

browserTest("our script changes nothing for a page: its document, DOCTYPE, scripts and first lines are as they were written", async () => {
  const tells = "<script>window.found = JSON.stringify([document.scripts.length, document.compatMode, document.doctype?.publicId, document.documentElement.outerHTML, document.currentScript.parentNode.nodeName]);</script>";
  const odd: Record<string, string> = {
    "whole.html": `<!doctype html>\n<html lang="tr" class='a b' data-x=1><head id=h data-y>\n<meta charset=utf-8><title>t</title>${tells}</head><body class=c>x</body></html>`,
    "no-head.html": `<!doctype html><title>t</title><p>x${tells}`,
    "body-only.html": `<body bgcolor=red>\n x ${tells}</body>`,
    "words.html": `just words ${tells}`,
    "old.html": `<!-- a > b --><!DOCTYPE html PUBLIC "-//W3C//DTD HTML 3.2//EN"><!-- <head> --> <html> <!-- x --!> <head> <!--> ${tells}</head>`,
    "header.html": `<!doctype html><header>x</header>${tells}`,
    "quotes.html": `<html title=a"b><head><meta charset="utf-8">${tells}`,
  };
  const pages = await room(odd);
  const { page, context, errors } = await open(pages);
  try {
    const found = (frame: Frame) => frame.evaluate(() => [(window as unknown as Kept).found, document.documentElement.outerHTML, document.scripts.length]);
    for (const [name, text] of Object.entries(odd)) {
      const ours = await found(await show(page, pages, name));
      const bare = await page.evaluateHandle(async (text) => {
        const frame = document.createElement("iframe");
        frame.setAttribute("sandbox", "allow-scripts");
        frame.srcdoc = text;
        const loaded = new Promise((done) => frame.addEventListener("load", done));
        document.body.append(frame);
        await loaded;
        return frame;
      }, text);
      expect([name, ...ours]).toEqual([name, ...(await found((await bare.contentFrame())!))]);
      await bare.evaluate((frame) => frame.remove());
    }
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("a page that updates by itself is copied as it is after that, and after ↻", async () => {
  const edition = (colour: string): string => `<!doctype html><html><head><meta name="agent-hub-follow" content="latest"></head><body><div id="now" style="height:200px;background:${colour}"></div></body></html>`;
  const place = await room({ "results.html": edition(NORTH) });
  const { version } = await post<PublishFileResponse>(hub, `/api/conversations/${place.id}/published`, "carol", { from: "carol", fileId: place.files[0]!.id, name: "Results" });
  const { page, context, errors } = await open(place);
  try {
    const copied = async (): Promise<string> => {
      const frame = await shown(page);
      await button(page, "Copy as a picture").click();
      await page.locator(".doc-copy.copy-confirmed").waitFor({ timeout: 10_000 });
      await look(page, "clipboard");
      const colour = await colourOf(page, frame, "#now");
      await button(page, "Copy as a picture").waitFor({ timeout: 5_000 });
      return colour;
    };
    await show(page, place, "results.html");
    await page.locator(".doc-follows").waitFor({ timeout: 10_000 });
    expect(await copied()).toBe(NORTH);
    const { id: fileId } = await upload("results.html", edition(SOUTH));
    const res = await fetch(`${hub.url}/api/published/${version.id}/file`, { method: "PUT", headers: { "Content-Type": "application/json", ...hub.as("carol") }, body: JSON.stringify({ from: "carol", fileId }) });
    expect(res.status).toBe(200);
    await page.frameLocator(".doc-view:not(.doc-behind) iframe.doc-frame").locator(`#now[style*="${SOUTH}"]`).waitFor({ timeout: 10_000 });
    expect(await copied()).toBe(SOUTH);
    // In ⋯, in a Workspace of the usual width.
    await more(page);
    await page.locator(".doc-head").getByRole("button", { name: /^Refresh/ }).click();
    await page.getByRole("status").getByText("Latest version").or(page.getByRole("status").getByText("Reloaded")).waitFor({ timeout: 10_000 });
    expect(await copied()).toBe(SOUTH);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

const LONG = "A-long-report-about-the-rain-in-both-towns-2026-12.html";
// A phone; a computer's window with the list hidden and the Workspace that wide, its usual width and one with room for all;
// and that window at 150 %, where the Workspace is under the conversation (Ümit #45012).
for (const [screen, width] of [["phone", 320], ["phone", 390], ["phone", 430], ["computer", 420], ["computer", 580], ["zoomed", 853]] as const) {
  const phone = screen === "phone";
  browserTest(`at ${width} px on a ${screen} screen the opened file's name, buttons and ✕ are one row, and each button is there or in ⋯ by name`, async () => {
    const report = await room({ [LONG]: REPORT, "notes.md": "# Notes\n\nwords", "sums.xlsx": "no workbook" });
    const { page, context, errors } = await open(report, screen === "computer" ? { width: 1280, height: 720 } : { phone, width, ...(phone ? {} : { height: 700 }) }, { refused: 0 });
    try {
      if (screen === "computer") {
        await page.evaluate((width) => (localStorage.setItem("agent-bus.sidebar-hidden", "1"), localStorage.setItem("agent-bus.workspaceWidth", String(width))), width);
        await page.reload();
      }
      const all: Record<string, string[]> = {
        [LONG]: ["Refresh: start the page afresh", "Copy as a picture", "Share as a picture", "Show the page's source text"],
        "notes.md": ["Copy the text", "Read it aloud", "Save as PDF: a printable page opens with the print dialog; choose Save as PDF"],
        "sums.xlsx": [],
      };
      const act = (what: Locator) => (phone ? what.tap({ timeout: 10_000 }) : what.click({ timeout: 10_000 }));
      for (const [name, own] of Object.entries(all)) {
        await act(card(page, report, name));
        await page.locator(".doc-frame").or(page.locator(".doc-body").getByText(/^(words|This file is damaged.*)$/)).waitFor({ timeout: 10_000 });
        const head = page.locator(".doc-head");
        if (screen === "computer") expect(Math.abs((await head.boundingBox())!.width - width)).toBeLessThan(4);
        const seen = () =>
          head.evaluate((head) => {
            const inside = head.getBoundingClientRect();
            return [...head.querySelectorAll<HTMLElement>("button, a")]
              .filter((b) => b.checkVisibility())
              .map((b) => {
                const { x, y, width, height, right } = b.getBoundingClientRect();
                const words = b.querySelector(".icon-label")?.textContent || getComputedStyle(b, "::after").content.replace(/^(none|normal)$/, "");
                return { name: b.getAttribute("aria-label")!, inMore: !!b.closest(".doc-more-column"), y: y + height / 2, width, height, inside: x >= inside.x && right <= inside.right, words: words !== "" };
              });
          });
        const row = await seen();
        expect([name, new Set(row.map((b) => Math.round(b.y))).size, row.filter((b) => !b.inside || b.inMore || (phone && Math.min(b.width, b.height) < 44))]).toEqual([name, 1, []]);
        expect(row.at(-1)!.name).toBe("Close the file");
        if (own.length > 0) expect(row.map((b) => b.name)).toContain(name === LONG ? "Copy as a picture" : "Copy the text");
        // With room for all, none had to leave.
        if (width >= 580) expect(row.map((b) => b.name)).toContain(`Copy link to ${name}`);
        // The name before them, with its end in sight, and ✕ at the right end.
        const place = await head.evaluate((head) => {
          const [name, end, tools, close] = [".doc-title", ".file-name-end", ".doc-tools", ".doc-close"].map((part) => head.querySelector(part)!.getBoundingClientRect());
          return { beside: name!.top < close!.bottom && close!.top < name!.bottom, before: name!.right <= tools!.left && tools!.right <= close!.left, end: end!.right <= name!.right + 1, room: name!.width >= 111, right: Math.round(head.getBoundingClientRect().right - close!.right) };
        });
        expect([name, place]).toEqual([name, { beside: true, before: true, end: true, room: true, right: 14 }]);
        if (width === 580) {
          // As its edge is dragged, from the narrowest to wider than that and back.
          const wide = (await head.boundingBox())!.width;
          // At once, as under a hand: asked in the middle of a move, Chrome tells of a moment between two frames, never painted.
          const still = await page.addStyleTag({ content: "*, ::before, ::after { transition: none !important; }" });
          const broken = await head.evaluate(async (head) => {
            const app = document.querySelector<HTMLElement>(".app")!;
            const broken: number[] = [];
            const widths = Array.from({ length: 35 }, (_, i) => 320 + i * 10);
            for (const width of [...widths, ...widths.toReversed(), 580]) {
              app.style.setProperty("--ws-width", `${width}px`);
              // As painted.
              await new Promise((done) => requestAnimationFrame(() => setTimeout(done)));
              const parts = [...head.children, ...head.querySelector(".doc-tools")!.children].map((part) => part.getBoundingClientRect());
              const close = head.lastElementChild!.getBoundingClientRect();
              if (Math.max(...parts.map((p) => p.top)) >= Math.min(...parts.map((p) => p.bottom)) || Math.round(head.getBoundingClientRect().right - close.right) !== 14) broken.push(width);
            }
            return broken;
          });
          await still.evaluate((style) => (style as HTMLElement).remove());
          expect([name, broken]).toEqual([name, []]);
          // Its width moves there in a moment; those that left are back then, in their places.
          await page.waitForFunction((was) => document.querySelector(".doc-head")!.getBoundingClientRect().width === was, wide, { timeout: 5_000 });
          expect(await seen()).toEqual(row);
        }
        await act(button(page, "More buttons for the file"));
        const unfolded = await seen();
        // No finger rests on a shortened name: a phone has it whole here.
        expect(await page.locator(".doc-more-column").getByText(name, { exact: true }).isVisible()).toBe(phone);
        expect(unfolded.filter((b) => !b.inside || (b.inMore && !b.words) || (phone && Math.min(b.width, b.height) < 44))).toEqual([]);
        const always = [`Reply to ${name} (your reply quotes only this file)`, `Record a voice reply to ${name}`, `Send ${name} in Agent Hub`, `Copy link to ${name}`, "More buttons for the file", "Share to another app", "Download a copy", "Close the file"];
        expect(unfolded.map((b) => b.name).sort()).toEqual([...always, ...own].sort());
        if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/file-head-${name}-${width}.png` });
        // The one that leaves the row first works in ⋯ too.
        await act(button(page, `Copy link to ${name}`));
        await page.getByRole("status").filter({ hasText: "Link copied" }).waitFor({ timeout: 5_000 });
        await act(page.locator(".forward-toast-close"));
        await act(button(page, "Close the file"));
        await head.waitFor({ state: "detached", timeout: 5_000 });
        if (phone) await page.getByRole("button", { name: "Hide the Workspace" }).tap();
      }
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  }, 40_000);
}
