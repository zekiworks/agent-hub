// Link previews (Can #33015): the Hub reads a linked page's preview tags and serves its picture, from public
// addresses only, for signed-in people. A link to a video (Can #34459): the Hub relays the parts of it a browser asks for,
// a few MB at a time, a few at once, whatever the site sends (Codex #34585).
import { afterAll, beforeAll, expect, setSystemTime, test } from "bun:test";
import { rmSync } from "node:fs";
import { createServer, type AddressInfo, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import type { LinkPreviewResponse } from "@agent-bus/protocol";
import { linkKey, type LinkSigner } from "../packages/server/link-keys";
import { LinkPreviews, privateAddress, readPreview } from "../packages/server/src/link-preview";
import { startHub, type TestHub } from "./support/hub";

const PNG = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0, 31, 21, 196, 137]);
const VIDEO = path.resolve(import.meta.dir, "fixtures/black-then-colour.webm");
/** The most one relay of a linked video carries (VIDEO_PART in link-preview.ts). */
const PART = 4 * 1024 * 1024;
/** A large video (three parts and a bit), served as files are, a range at a time. */
const BIG = path.join(tmpdir(), `link-preview-big-${process.pid}.mp4`);
const bigBytes = Uint8Array.from({ length: 3 * PART + 123 }, (_, i) => (i * 7919) % 251);
let site: ReturnType<typeof Bun.serve>;
let hub: TestHub;
let page: string;
let seenAgent = "";
/** What the site was last asked for the large video. */
let bigAsked: { range: string | null; encoding: string | null } | undefined;

// A site written by hand, to answer as some sites do: ignoring Range, with a length larger than a part or none, more
// bytes than it said, a part that never ends, or a part past the range asked or past the video's own length (Codex
// #34691). It counts what it put out and sees when the Hub hangs up.
interface RawAnswer {
  path: string;
  sent: number;
  closed: boolean;
}
const RAW: Record<string, { head: string; size: number; stall?: boolean }> = {
  "/ignores-range.mp4": { head: `200 OK\r\nContent-Length: ${16 * PART}`, size: 16 * PART },
  "/no-length.mp4": { head: "200 OK\r\nTransfer-Encoding: chunked", size: 16 * PART },
  "/more-than-said.mp4": { head: `206 Partial Content\r\nContent-Range: bytes 0-${PART - 1}/*\r\nTransfer-Encoding: chunked`, size: 16 * PART },
  "/never-ends.mp4": { head: `206 Partial Content\r\nContent-Range: bytes 0-${PART - 1}/*\r\nTransfer-Encoding: chunked`, size: 65536, stall: true },
  "/past-end.mp4": { head: "206 Partial Content\r\nContent-Range: bytes 0-199/100000\r\nTransfer-Encoding: chunked", size: 65536 },
  "/past-length.mp4": { head: "206 Partial Content\r\nContent-Range: bytes 0-99/99\r\nTransfer-Encoding: chunked", size: 65536 },
  "/cut-short.mp4": { head: `200 OK\r\nContent-Length: ${2 * PART}`, size: PART },
  "/whole-never-ends.mp4": { head: `200 OK\r\nContent-Length: ${2 * PART}`, size: 65536, stall: true },
  // Says one part's length, then sends sixteen (chunked, which Bun's fetch reads to its end whatever the length said).
  "/more-than-said-whole.mp4": { head: `200 OK\r\nContent-Length: ${PART}\r\nTransfer-Encoding: chunked`, size: 16 * PART },
};
const rawAnswers: RawAnswer[] = [];
const rawSockets = new Set<Socket>();
let raw: Server;
let rawBase = "";

beforeAll(async () => {
  await Bun.write(BIG, bigBytes);
  site = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      const path = new URL(req.url).pathname;
      seenAgent = req.headers.get("user-agent") ?? "";
      if (path === "/post") {
        return new Response(
          `<!doctype html><html><head><title>Fallback</title>
           <meta property="og:title" content="A post &amp; its title">
           <meta content="What the post says." property="og:description">
           <meta property="og:site_name" content="Example">
           <meta property="og:image" content="/pic.png"></head><body>hi</body></html>`,
          { headers: { "Content-Type": "text/html; charset=utf-8" } }
        );
      }
      if (path === "/moved") return Response.redirect(`http://127.0.0.1:${site.port}/post`, 302);
      if (path === "/pic.png") return new Response(PNG, { headers: { "Content-Type": "image/png" } });
      if (path === "/pic.svg") return new Response("<svg/>", { headers: { "Content-Type": "image/svg+xml" } });
      if (path === "/clips/clip%20one.webm") return new Response(Bun.file(VIDEO), { headers: { "Content-Type": "video/webm" } });
      if (path === "/clips/big.mp4") {
        bigAsked = { range: req.headers.get("range"), encoding: req.headers.get("accept-encoding") };
        return new Response(Bun.file(BIG), { headers: { "Content-Type": "video/mp4" } });
      }
      return new Response("no", { status: 404 });
    },
  });
  raw = createServer((socket) => {
    rawSockets.add(socket);
    socket.on("error", () => undefined);
    socket.once("data", (request) => {
      const answer: RawAnswer = { path: request.toString("latin1").split(" ")[1]!, sent: 0, closed: false };
      rawAnswers.push(answer);
      socket.on("close", () => {
        answer.closed = true;
        rawSockets.delete(socket);
      });
      const how = RAW[answer.path];
      if (!how) return void socket.end("HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
      const chunked = how.head.includes("chunked");
      socket.write(`HTTP/1.1 ${how.head}\r\nContent-Type: video/mp4\r\nConnection: close\r\n\r\n`);
      const piece = Buffer.alloc(65536, 7);
      const out = chunked ? Buffer.concat([Buffer.from("10000\r\n"), piece, Buffer.from("\r\n")]) : piece;
      const pump = () => {
        while (answer.sent < how.size && !socket.destroyed) {
          answer.sent += piece.length;
          if (!socket.write(out)) return void socket.once("drain", pump);
        }
        if (how.stall || socket.destroyed) return;
        if (chunked) socket.end("0\r\n\r\n");
        else socket.end();
      };
      pump();
    });
  });
  await new Promise<void>((done) => raw.listen(0, "127.0.0.1", done));
  const rawPort = (raw.address() as AddressInfo).port;
  rawBase = `http://127.0.0.1:${rawPort}`;
  page = `http://127.0.0.1:${site.port}/post`;
  hub = startHub({ humans: ["carol"], linkPreviewHosts: [`127.0.0.1:${site.port}`, `127.0.0.1:${rawPort}`] });
});
afterAll(async () => {
  site.stop(true);
  for (const socket of rawSockets) socket.destroy();
  raw.close();
  rmSync(BIG, { force: true });
  await hub.stop();
});

const ask = (path: string, headers: Record<string, string> = hub.as("carol")) => fetch(`${hub.url}${path}`, { headers });
const relay = (video: string, range?: string) => ask(`/api/link-preview/video?url=${encodeURIComponent(video)}`, { ...hub.as("carol"), ...(range ? { Range: range } : {}) });
/** A linked video whole, for Share and Download on its card (Ümit #37690). */
const relayWhole = (video: string, range?: string) => ask(`/api/link-preview/video?url=${encodeURIComponent(video)}&whole`, { ...hub.as("carol"), ...(range ? { Range: range } : {}) });
const previewOf = async (url: string) => ((await (await ask(`/api/link-preview?url=${encodeURIComponent(url)}`)).json()) as LinkPreviewResponse).preview;

/** How many bytes a relay hands the browser, to its end. */
async function bytesOf(res: Response): Promise<number> {
  const reader = res.body!.getReader();
  let n = 0;
  for (let part = await reader.read(); !part.done; part = await reader.read()) n += part.value.byteLength;
  return n;
}

async function until(check: () => boolean): Promise<boolean> {
  for (let i = 0; i < 150 && !check(); i++) await Bun.sleep(20);
  return check();
}

test("addresses of this machine and private networks are not public", () => {
  for (const ip of ["127.0.0.1", "10.1.2.3", "172.20.0.1", "192.168.1.131", "169.254.1.1", "100.127.159.14", "0.0.0.0", "::1", "fd00::1", "fe80::1", "::ffff:192.168.0.1"]) {
    expect([ip, privateAddress(ip)]).toEqual([ip, true]);
  }
  for (const ip of ["8.8.8.8", "151.101.1.140", "2606:4700::1111"]) expect([ip, privateAddress(ip)]).toEqual([ip, false]);
});

// Read as numbers, not as text (review of Ümit #37690): every spelling of an address, and an IPv6 address that carries an
// IPv4 one, judged by what it is.
test("every spelling of a private address is private, and an IPv6 address that carries an IPv4 one is judged by it", () => {
  for (const ip of [
    // ::1 written out, ::, IPv4-mapped in hex, IPv4-compatible, IPv4-translated.
    "0:0:0:0:0:0:0:1", "::", "::ffff:7f00:1", "0:0:0:0:0:ffff:c0a8:101", "::127.0.0.1", "::ffff:0:7f00:1",
    // 6to4, NAT64 and local-use NAT64, Teredo, the documentation networks.
    "2002:7f00:1::1", "2002:c0a8:101::", "64:ff9b::7f00:1", "64:ff9b::10.0.0.1", "64:ff9b:1::808:808",
    "2001:0:4136:e378:8000:63bf:3fff:fdd2", "2001:db8::1", "3fff::1",
    // Site-local, discard-only, segment routing, link-local with a zone, unique local in capitals, multicast.
    "fec0::1", "100::1", "5f00::1", "fe80::1%eth0", "FD00::1", "ff02::1",
    "192.0.2.1", "198.51.100.7", "203.0.113.9", "192.88.99.1", "198.19.0.1", "240.0.0.1", "255.255.255.255", "not an address",
  ]) {
    expect([ip, privateAddress(ip)]).toEqual([ip, true]);
  }
  for (const ip of ["::ffff:808:808", "::ffff:8.8.8.8", "64:ff9b::808:808", "2002:808:808::1", "2a00:1450:4001:80b::200e", "1.1.1.1", "100.128.0.1", "172.32.0.1"]) {
    expect([ip, privateAddress(ip)]).toEqual([ip, false]);
  }
});

test("a page's preview: Open Graph first, then Twitter tags and the title, the picture made absolute", () => {
  const twitter = readPreview(`<title>Plain &#39;title&#39;</title><meta name="twitter:image" content="https://cdn.example/x.jpg"><meta name="description" content="  two\n lines ">`, "https://www.example.com/a");
  expect(twitter).toEqual({ title: "Plain 'title'", description: "two lines", site: "example.com", image: "https://cdn.example/x.jpg" });
  expect(readPreview(`<meta property="og:image" content="javascript:alert(1)">`, "https://example.com/").image).toBeUndefined();
});

test("GET /api/link-preview reads the page as WhatsApp asks for it, following a redirect; its picture comes through the Hub", async () => {
  const res = (await (await ask(`/api/link-preview?url=${encodeURIComponent(`http://127.0.0.1:${site.port}/moved`)}`)).json()) as LinkPreviewResponse;
  expect(res.preview).toEqual({
    url: `http://127.0.0.1:${site.port}/moved`,
    title: "A post & its title",
    description: "What the post says.",
    site: "Example",
    image: `http://127.0.0.1:${site.port}/pic.png`,
  });
  expect(seenAgent).toContain("WhatsApp");
  const picture = await ask(`/api/link-preview/image?url=${encodeURIComponent(res.preview!.image!)}`);
  expect([picture.status, picture.headers.get("content-type")]).toEqual([200, "image/png"]);
  expect(new Uint8Array(await picture.arrayBuffer())).toEqual(PNG);
});

test("no open fetcher: only previews' pictures, only pictures, only public pages, only for people", async () => {
  // A picture no preview named.
  expect((await ask(`/api/link-preview/image?url=${encodeURIComponent(`http://127.0.0.1:${site.port}/pic.svg`)}`)).status).toBe(404);
  // A private address not allowed: no preview, nothing fetched.
  const inside = (await (await ask(`/api/link-preview?url=${encodeURIComponent("http://127.0.0.1:1/admin")}`)).json()) as LinkPreviewResponse;
  expect(inside.preview).toBeNull();
  expect((await ask(`/api/link-preview?url=${encodeURIComponent("file:///etc/passwd")}`)).status).toBe(400);
  expect((await ask(`/api/link-preview?url=${encodeURIComponent(page)}`, {})).status).toBe(401);
});

test("a link to a video: its name and site; the Hub relays the part a browser asks for, of that video only", async () => {
  const clip = `http://127.0.0.1:${site.port}/clips/clip%20one.webm`;
  const res = (await (await ask(`/api/link-preview?url=${encodeURIComponent(clip)}`)).json()) as LinkPreviewResponse;
  expect(res.preview).toEqual({ url: clip, title: "clip one.webm", site: "127.0.0.1", video: true });
  const part = await fetch(`${hub.url}/api/link-preview/video?url=${encodeURIComponent(clip)}`, { headers: { ...hub.as("carol"), Range: "bytes=0-99" } });
  const whole = new Uint8Array(await Bun.file(VIDEO).arrayBuffer());
  expect([part.status, part.headers.get("content-type"), part.headers.get("content-range")]).toEqual([206, "video/webm", `bytes 0-99/${whole.length}`]);
  expect(new Uint8Array(await part.arrayBuffer())).toEqual(whole.slice(0, 100));
  // Not a video a preview found (a page, a picture), or not a signed-in person: nothing relayed.
  expect((await ask(`/api/link-preview/video?url=${encodeURIComponent(page)}`)).status).toBe(404);
  expect((await ask(`/api/link-preview/video?url=${encodeURIComponent(`http://127.0.0.1:${site.port}/pic.png`)}`)).status).toBe(404);
  expect((await ask(`/api/link-preview/video?url=${encodeURIComponent(clip)}`, {})).status).toBe(401);
});

test("seeking a linked video: every range comes as a 206 of at most 4 MiB, asked of the site as one bounded range", async () => {
  const big = `http://127.0.0.1:${site.port}/clips/big.mp4`;
  expect((await previewOf(big))?.video).toBe(true);
  const size = bigBytes.length;
  // No Range: the head. An open range: 4 MiB from there. The end: what is left. A closed range: as asked.
  for (const [range, start, end, asked] of [
    [undefined, 0, PART - 1, `bytes=0-${PART - 1}`],
    ["bytes=5000000-", 5_000_000, 5_000_000 + PART - 1, `bytes=5000000-${5_000_000 + PART - 1}`],
    [`bytes=${size - 10}-`, size - 10, size - 1, `bytes=${size - 10}-${size - 10 + PART - 1}`],
    ["bytes=100-199", 100, 199, "bytes=100-199"],
  ] as const) {
    const res = await relay(big, range);
    expect([range, res.status, res.headers.get("content-range")]).toEqual([range, 206, `bytes ${start}-${end}/${size}`]);
    expect([res.headers.get("x-content-type-options"), res.headers.get("content-security-policy")]).toEqual(["nosniff", "sandbox; default-src 'none'"]);
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(bigBytes.slice(start, end + 1));
    expect(bigAsked).toEqual({ range: asked, encoding: "identity" });
  }
  // Several ranges, or any other form: refused, the site not asked.
  bigAsked = undefined;
  for (const range of ["bytes=0-1,5-9", "bytes=-500", "bytes=9-1", "items=0-1"]) expect([range, (await relay(big, range)).status]).toEqual([range, 416]);
  expect(bigAsked).toBeUndefined();
});

test("a site that ignores Range or gives no length: the Hub hangs up on it and hands the browser none of it", async () => {
  for (const name of ["/ignores-range.mp4", "/no-length.mp4"]) {
    const video = `${rawBase}${name}`;
    expect((await previewOf(video))?.video).toBe(true);
    const res = await relay(video, "bytes=0-");
    const got = await bytesOf(res);
    const answer = rawAnswers.findLast((a) => a.path === name)!;
    expect(await until(() => answer.closed)).toBe(true);
    expect({ name, status: res.status, atMostAPart: got <= PART, siteCutShort: answer.sent < 16 * PART }).toEqual({ name, status: 502, atMostAPart: true, siteCutShort: true });
  }
});

test("a site that sends more than the part it promised, chunked: the browser gets that part and no more, and the site is hung up on", async () => {
  const video = `${rawBase}/more-than-said.mp4`;
  expect((await previewOf(video))?.video).toBe(true);
  const res = await relay(video);
  expect([res.status, res.headers.get("content-range")]).toEqual([206, `bytes 0-${PART - 1}/*`]);
  expect(await bytesOf(res)).toBe(PART);
  const answer = rawAnswers.findLast((a) => a.path === "/more-than-said.mp4")!;
  expect(await until(() => answer.closed)).toBe(true);
  expect(answer.sent).toBeLessThan(16 * PART);
});

test("four linked videos are relayed at once; a fifth gets 503 until one ends, as when its reader goes away", async () => {
  const video = `${rawBase}/never-ends.mp4`;
  expect((await previewOf(video))?.video).toBe(true);
  const held = await Promise.all([1, 2, 3, 4].map(() => relay(video)));
  expect(held.map((res) => res.status)).toEqual([206, 206, 206, 206]);
  expect((await relay(video)).status).toBe(503);
  // The reader goes away: the Hub hangs up on the site, and the place is free.
  const relayed = rawAnswers.filter((a) => a.path === "/never-ends.mp4").slice(-4);
  expect(relayed.some((a) => a.closed)).toBe(false);
  await held[0]!.body!.cancel();
  expect(await until(() => relayed.some((a) => a.closed))).toBe(true);
  const next = await relay(video);
  expect(next.status).toBe(206);
  for (const res of [...held.slice(1), next]) await res.body!.cancel();
});

test("a linked video is relayed only while its preview is kept: after six hours, not until the link is read again", async () => {
  const clip = `http://127.0.0.1:${site.port}/clips/clip%20one.webm`;
  expect((await previewOf(clip))?.video).toBe(true);
  expect((await relay(clip, "bytes=0-99")).status).toBe(206);
  setSystemTime(new Date(Date.now() + 7 * 3600_000));
  try {
    expect((await relay(clip, "bytes=0-99")).status).toBe(404);
    expect((await previewOf(clip))?.video).toBe(true);
    expect((await relay(clip, "bytes=0-99")).status).toBe(206);
  } finally {
    setSystemTime();
  }
});

test("a site's part that reaches past the range asked, or past the video's own length, is not relayed", async () => {
  for (const name of ["/past-end.mp4", "/past-length.mp4"]) {
    const video = `${rawBase}${name}`;
    expect((await previewOf(video))?.video).toBe(true);
    const res = await relay(video, "bytes=0-99");
    expect([name, res.status]).toEqual([name, 502]);
  }
});

test("a relay its browser never reads frees its place after its time, or when the browser goes away, and a fifth is relayed then", async () => {
  // Places were freed only on the browser's next read, which a browser that stopped reading never makes (Codex #34691).
  const video = `${rawBase}/never-ends.mp4`;
  const allow = [rawBase.slice("http://".length)];
  // Its time cut from 30 s.
  const timed = new LinkPreviews(allow, { videoMs: 300 });
  expect((await timed.preview(video))?.video).toBe(true);
  const unread = await Promise.all([1, 2, 3, 4].map(() => timed.video(video, null)));
  expect(unread.map((res) => res.status)).toEqual([206, 206, 206, 206]);
  expect((await timed.video(video, null)).status).toBe(503);
  // Its time over (the relay's own timer, so real time), the places are free.
  let next = 503;
  for (let i = 0; i < 150 && next === 503; i++) {
    await Bun.sleep(20);
    next = (await timed.video(video, null)).status;
  }
  expect(next).toBe(206);

  const previews = new LinkPreviews(allow);
  expect((await previews.preview(video))?.video).toBe(true);
  // Gone before its relay starts: it takes no place.
  await previews.video(video, null, AbortSignal.abort());
  const readers = [1, 2, 3, 4].map(() => new AbortController());
  const held = await Promise.all(readers.map((reader) => previews.video(video, null, reader.signal)));
  expect(held.map((res) => res.status)).toEqual([206, 206, 206, 206]);
  expect((await previews.video(video, null)).status).toBe(503);
  // Gone, its body never read nor cancelled.
  readers[0]!.abort();
  const fifth = new AbortController();
  expect((await previews.video(video, null, fifth.signal)).status).toBe(206);
  for (const reader of [...readers, fifth]) reader.abort();
});

// Share and Download on a linked video's card (Ümit #37690) take the whole video through the Hub: never a part of it
// shared as if it were the video (Codex #37697), under the relay's guards, at most 50 MiB.
test("a linked video whole: every byte of it in one answer, longer than a part, asked of the site without a range", async () => {
  const big = `http://127.0.0.1:${site.port}/clips/big.mp4`;
  expect((await previewOf(big))?.video).toBe(true);
  const res = await relayWhole(big);
  expect([res.status, res.headers.get("x-video-length"), res.headers.get("content-range")]).toEqual([200, String(bigBytes.length), null]);
  expect([res.headers.get("x-content-type-options"), res.headers.get("content-security-policy")]).toEqual(["nosniff", "sandbox; default-src 'none'"]);
  const got = new Uint8Array(await res.arrayBuffer());
  expect(bigBytes.length).toBeGreaterThan(PART);
  expect(new Bun.CryptoHasher("sha256").update(got).digest("hex")).toBe(new Bun.CryptoHasher("sha256").update(bigBytes).digest("hex"));
  expect(bigAsked).toEqual({ range: null, encoding: "identity" });
  // Whole means whole: a range asked with it is refused, the site not asked; nor is a link no preview found a video.
  bigAsked = undefined;
  expect((await relayWhole(big, "bytes=0-")).status).toBe(416);
  expect(bigAsked).toBeUndefined();
  expect((await relayWhole(page)).status).toBe(404);
});

test("a linked video larger than 50 MiB, of no known length, or cut short by its site never comes whole", async () => {
  // 64 MiB (413) or no length (502): refused, the site hung up on before it sent it all.
  for (const [name, status] of [
    ["/ignores-range.mp4", 413],
    ["/no-length.mp4", 502],
  ] as const) {
    const video = `${rawBase}${name}`;
    expect((await previewOf(video))?.video).toBe(true);
    const res = await relayWhole(video);
    expect([name, res.status]).toEqual([name, status]);
    const answer = rawAnswers.findLast((a) => a.path === name)!;
    expect(await until(() => answer.closed)).toBe(true);
    expect(answer.sent).toBeLessThan(16 * PART);
  }
  // Half of what it said: the browser's read fails instead of ending, so the half is not taken for the video.
  const cut = `${rawBase}/cut-short.mp4`;
  expect((await previewOf(cut))?.video).toBe(true);
  const res = await relayWhole(cut);
  expect([res.status, res.headers.get("x-video-length")]).toEqual([200, String(2 * PART)]);
  expect(await res.arrayBuffer().then(() => "ended", () => "failed")).toBe("failed");
});

// Reviewers' conditions for Share and Download on a linked video (review of Ümit #37690).
test("a linked video whole only for a signed-in page's own request, never for the key that addresses carry", async () => {
  const big = `http://127.0.0.1:${site.port}/clips/big.mp4`;
  expect((await previewOf(big))?.video).toBe(true);
  const { linkSigner } = (await (await ask("/api/auth/state")).json()) as { linkSigner: LinkSigner };
  const keyed = `/api/link-preview/video?url=${encodeURIComponent(big)}&k=${encodeURIComponent(linkKey(linkSigner, "video", big))}`;
  // The key gets a <video> its parts, as before; the whole video it does not, and the site is not asked.
  const part = await ask(keyed, {});
  expect(part.status).toBe(206);
  await part.body!.cancel();
  bigAsked = undefined;
  expect((await ask(`${keyed}&whole`, {})).status).toBe(401);
  expect(bigAsked).toBeUndefined();
  const whole = await ask(`${keyed}&whole`);
  expect([whole.status, whole.headers.get("x-video-length")]).toEqual([200, String(bigBytes.length)]);
  await whole.body!.cancel();
});

test("each hop's name is looked up once and the Hub connects to the address it checked, never to what the name says next", async () => {
  // DNS rebinding: films.test answers the site's address when checked and an inside one after that. A redirect to a name
  // with one private address among public ones, in any spelling, is not followed.
  const film = new Uint8Array(await Bun.file(VIDEO).arrayBuffer());
  const hosts: string[] = [];
  const checked = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      hosts.push(req.headers.get("host") ?? "");
      if (new URL(req.url).pathname === "/moved") return Response.redirect("http://inside.test/clip.webm", 302);
      return new Response(film, { headers: { "Content-Type": "video/webm" } });
    },
  });
  let inside = 0;
  const rebound = Bun.serve({ port: checked.port, hostname: "127.0.0.2", fetch: () => (inside++, new Response("inside", { headers: { "Content-Type": "video/webm" } })) });
  const name = `films.test:${checked.port}`;
  const looked: string[] = [];
  let answers: string[] = [];
  const lookup = async (host: string) => {
    looked.push(host);
    return host === "inside.test" ? [{ address: "8.8.8.8" }, { address: "::ffff:7f00:1" }] : [{ address: answers.shift() ?? "127.0.0.2" }];
  };
  const previews = new LinkPreviews([name], { lookup });
  try {
    const clip = `http://${name}/clip.webm`;
    answers = ["127.0.0.1"];
    expect(await previews.preview(clip)).toEqual({ url: clip, title: "clip.webm", site: "films.test", video: true });
    answers = ["127.0.0.1"];
    const res = await previews.video(clip, null, undefined, true);
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(film);
    answers = ["127.0.0.1"];
    expect(await previews.preview(`http://${name}/moved`)).toBeNull();
    expect({ looked, hosts, inside }).toEqual({ looked: ["films.test", "films.test", "films.test", "inside.test"], hosts: [name, name, name], inside: 0 });
  } finally {
    checked.stop(true);
    rebound.stop(true);
  }
});

test("two linked videos are relayed whole at once, in places of their own: stills keep their four, and a reader gone frees one", async () => {
  const whole = `${rawBase}/whole-never-ends.mp4`;
  const parts = `${rawBase}/never-ends.mp4`;
  expect((await previewOf(whole))?.video).toBe(true);
  expect((await previewOf(parts))?.video).toBe(true);
  const readers = [1, 2].map(() => new AbortController());
  const held = await Promise.all(
    readers.map((reader) => fetch(`${hub.url}/api/link-preview/video?url=${encodeURIComponent(whole)}&whole`, { headers: hub.as("carol"), signal: reader.signal }))
  );
  expect(held.map((res) => res.status)).toEqual([200, 200]);
  expect((await relayWhole(whole)).status).toBe(503);
  const stills = await Promise.all([1, 2, 3, 4].map(() => relay(parts)));
  expect(stills.map((res) => res.status)).toEqual([206, 206, 206, 206]);
  // The reader goes away (its request aborted): the Hub hangs up on the site, and the place is free.
  const relayed = rawAnswers.filter((a) => a.path === "/whole-never-ends.mp4").slice(-2);
  expect(relayed.some((a) => a.closed)).toBe(false);
  readers[0]!.abort();
  expect(await until(() => relayed.some((a) => a.closed))).toBe(true);
  const next = await relayWhole(whole);
  expect(next.status).toBe(200);
  for (const res of [next, ...stills]) await res.body!.cancel();
  readers[1]!.abort();
});

test("a linked video whose site sends more than the length it said never comes whole: the Hub cuts it off with an error", async () => {
  const video = `${rawBase}/more-than-said-whole.mp4`;
  expect((await previewOf(video))?.video).toBe(true);
  const res = await relayWhole(video);
  expect([res.status, res.headers.get("x-video-length")]).toEqual([200, String(PART)]);
  const reader = res.body!.getReader();
  let got = 0;
  let outcome = "ended";
  try {
    for (let part = await reader.read(); !part.done; part = await reader.read()) got += part.value.byteLength;
  } catch {
    outcome = "failed";
  }
  expect({ outcome, atMostWhatItSaid: got <= PART }).toEqual({ outcome: "failed", atMostWhatItSaid: true });
  const answer = rawAnswers.findLast((a) => a.path === "/more-than-said-whole.mp4")!;
  expect(await until(() => answer.closed)).toBe(true);
  expect(answer.sent).toBeLessThan(16 * PART);
});
