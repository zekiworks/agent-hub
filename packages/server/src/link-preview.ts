// Link previews (Can #33015): the card under a message with a link, as chat apps show one. The Hub fetches the page
// (only public addresses: never this machine or its network, so a message cannot make the Hub read an internal page),
// reads its title, description and picture from the page's Open Graph and Twitter tags, and serves the picture itself,
// so a reader's browser never contacts the linked site. Pages are asked for as WhatsApp asks: X and Amazon give their
// preview tags to it, and not to an unknown client. A link to a video file (Can #34459) gets a card with a still of
// it: the Hub relays the parts of the video the reader's browser asks for (its head, the frames it draws), so the
// browser makes the still and here too never contacts the site. That relay is bounded on the Hub's side (Codex #34585):
// a few MB per request, a few requests at once, only for links a kept preview found to be videos.
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import type { LinkPreview } from "@agent-bus/protocol";

const USER_AGENT = "WhatsApp/2.23.20.0";
const PAGE_BYTES = 1_000_000;
const IMAGE_BYTES = 5_000_000;
const TIMEOUT_MS = 6000;
const REDIRECTS = 4;
const CACHE_SIZE = 500;
const KEEP_MS = 6 * 3600_000;
const KEEP_FAILED_MS = 10 * 60_000;
/**
 * The most bytes one relay of a linked video carries (Codex #34585): 4 MiB, the video's head and a frame or more of a
 * typical clip. A browser reads a video in ranges anyway; for more it asks again, from where the last part ended.
 */
const VIDEO_PART = 4 * 1024 * 1024;
/** Linked videos relayed at once, Hub-wide; beyond that a browser gets 503 (its still is tried again later). */
const VIDEO_RELAYS = 4;
/** The longest one relay of a video lasts, the wait for the site and a browser that stops reading included. */
const VIDEO_MS = 30_000;
/** Pictures a browser shows safely as <img>; not SVG, which can carry script when opened on its own. */
const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp", "image/avif"]);

/** Whether `ip` is an address of this machine, a private network, or otherwise not on the public internet. */
export function privateAddress(ip: string): boolean {
  if (isIP(ip) === 4) {
    const [a = 0, b = 0] = ip.split(".").map(Number);
    return (
      a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) || // carrier-grade NAT, Tailscale
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && (b === 168 || ip.startsWith("192.0.0."))) ||
      (a === 198 && (b === 18 || b === 19))
    );
  }
  const v6 = ip.toLowerCase();
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(v6);
  if (mapped) return privateAddress(mapped[1]!);
  return v6 === "::" || v6 === "::1" || /^f[cd]/.test(v6) || /^fe[89ab]/.test(v6) || v6.startsWith("ff") || v6.startsWith("64:ff9b:");
}

/** The page's preview tags, from its HTML. */
export function readPreview(html: string, pageUrl: string): Omit<LinkPreview, "url"> {
  const meta = new Map<string, string>();
  for (const tag of html.match(/<meta\s[^>]*>/gi) ?? []) {
    const attr = (name: string) => new RegExp(`\\s${name}\\s*=\\s*("([^"]*)"|'([^']*)')`, "i").exec(tag);
    const key = attr("property") ?? attr("name");
    const content = attr("content");
    const k = (key?.[2] ?? key?.[3])?.toLowerCase();
    if (k && content && !meta.has(k)) meta.set(k, decodeEntities(content[2] ?? content[3] ?? "").trim());
  }
  const first = (...keys: string[]) => keys.map((k) => meta.get(k)).find((v) => !!v);
  const titleTag = /<title[^>]*>([^<]*)<\/title>/i.exec(html)?.[1];
  const image = first("og:image:secure_url", "og:image", "twitter:image", "twitter:image:src");
  let imageUrl: string | undefined;
  try {
    imageUrl = image ? new URL(image, pageUrl).href : undefined;
  } catch {
    imageUrl = undefined;
  }
  const out = {
    title: clip(first("og:title", "twitter:title") ?? (titleTag ? decodeEntities(titleTag).trim() : undefined), 200),
    description: clip(first("og:description", "twitter:description", "description"), 300),
    site: clip(first("og:site_name") ?? new URL(pageUrl).hostname.replace(/^www\./, ""), 60),
    image: imageUrl && /^https?:/.test(imageUrl) ? imageUrl : undefined,
  };
  return Object.fromEntries(Object.entries(out).filter(([, v]) => v)) as Omit<LinkPreview, "url">;
}

function clip(text: string | undefined, max: number): string | undefined {
  if (!text) return undefined;
  const one = text.replace(/\s+/g, " ").trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one || undefined;
}

function decodeEntities(text: string): string {
  const named: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, code: string) => {
    if (code[0] === "#") {
      const n = code[1] === "x" || code[1] === "X" ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : whole;
    }
    return named[code.toLowerCase()] ?? whole;
  });
}

export class LinkPreviews {
  private readonly cache = new Map<string, { at: number; preview: LinkPreview | null }>();
  /** Pictures named by a preview given out: the only ones the Hub fetches for browsers (it is no open proxy). */
  private readonly images = new Set<string>();
  /** Videos being relayed now (at most VIDEO_RELAYS). */
  private relays = 0;

  /**
   * `allow`: hosts ("host" or "host:port") fetched even though private, for tests and a team's own intranet.
   * `videoMs`: the longest one relay of a video lasts (VIDEO_MS; shorter in tests).
   */
  constructor(
    private readonly allow: readonly string[] = [],
    private readonly options: { videoMs?: number } = {}
  ) {}

  /** The preview of `url`, or null when there is none (not a page, unreachable, or not public). */
  async preview(url: string): Promise<LinkPreview | null> {
    const now = Date.now();
    const kept = this.cache.get(url);
    if (kept && now - kept.at < (kept.preview ? KEEP_MS : KEEP_FAILED_MS)) return kept.preview;
    let preview: LinkPreview | null = null;
    try {
      const res = await this.fetchPublic(url, "text/html,application/xhtml+xml");
      const type = (res?.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
      if (res && /html/i.test(type)) {
        const bytes = await readLimited(res, PAGE_BYTES);
        const charset = /charset=([\w-]+)/i.exec(res.headers.get("content-type") ?? "")?.[1] ?? "utf-8";
        let html: string;
        try {
          html = new TextDecoder(charset).decode(bytes);
        } catch {
          html = new TextDecoder().decode(bytes);
        }
        const found = readPreview(html, res.url || url);
        if (found.title || found.image) preview = { url, ...found };
      } else {
        await res?.body?.cancel();
        // The video itself: its file name and site; the reader's browser draws the still (Can #34459).
        if (res && type.startsWith("video/")) {
          const at = new URL(res.url || url);
          let name = at.pathname.split("/").pop() ?? "";
          try {
            name = decodeURIComponent(name);
          } catch {
            // Kept as written.
          }
          const title = clip(name, 200);
          preview = { url, ...(title ? { title } : {}), site: at.hostname.replace(/^www\./, ""), video: true };
        }
      }
    } catch {
      preview = null;
    }
    if (preview?.image) this.images.add(preview.image);
    this.cache.delete(url);
    this.cache.set(url, { at: now, preview });
    while (this.cache.size > CACHE_SIZE) this.cache.delete(this.cache.keys().next().value!);
    return preview;
  }

  /** A preview's picture, fetched by the Hub; 404 for any other address. */
  async image(url: string): Promise<Response> {
    if (!this.images.has(url)) return new Response("Not a preview picture", { status: 404 });
    const res = await this.fetchPublic(url, "image/*").catch(() => undefined);
    const type = (res?.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
    if (!res || !IMAGE_TYPES.has(type)) {
      await res?.body?.cancel();
      return new Response("No picture", { status: 404 });
    }
    const bytes = await readLimited(res, IMAGE_BYTES).catch(() => undefined);
    if (!bytes) return new Response("Picture too large", { status: 404 });
    return new Response(bytes, {
      headers: { "Content-Type": type, "Cache-Control": "private, max-age=86400", "X-Content-Type-Options": "nosniff" },
    });
  }

  /**
   * A linked video, relayed for the reader's browser to draw a still from (Can #34459), so a still costs the video's
   * head and a few frames, not the whole file. Bounded on the Hub's side (Codex #34585):
   * - only while the link's preview is kept (CACHE_SIZE, KEEP_MS) and says video; 404 otherwise;
   * - one range of at most VIDEO_PART bytes asked of the site, whatever the browser asked: its open `bytes=N-` becomes
   *   N to N+VIDEO_PART-1, no Range the first VIDEO_PART; several ranges or another form are refused (416);
   * - the site's answer must be that range (a 206 starting there, at most VIDEO_PART long) or, from the start, the whole
   *   video when it is no longer (a 200 of a known length); anything else, such as a site that ignores Range and sends a
   *   larger or unknown length, is cancelled with a 502 rather than cut short, so the browser is never handed a part as
   *   if it were the whole video;
   * - the bytes are counted as they pass and end at the length answered, even when the site sends more (a chunked body
   *   has no length of its own);
   * - the relay ends, its place freed and the site's request cancelled, when it is done, when the browser goes away
   *   (`signal`, already gone on arrival too), and after VIDEO_MS, whether or not the browser still reads (Codex #34691:
   *   a browser that stopped reading never pulls again, so a place freed only on its next read was never freed);
   * - VIDEO_RELAYS at once, Hub-wide; 503 beyond.
   */
  async video(url: string, range: string | null, signal?: AbortSignal): Promise<Response> {
    const kept = this.cache.get(url);
    if (!kept?.preview?.video || Date.now() - kept.at >= KEEP_MS) return new Response("Not a linked video", { status: 404 });
    const want = videoRange(range);
    if (!want) return new Response("One range of bytes only", { status: 416 });
    if (this.relays >= VIDEO_RELAYS) return new Response("Too many videos at once", { status: 503, headers: { "Retry-After": "10" } });
    this.relays++;
    const upstream = new AbortController();
    let relaying = true;
    const end = () => {
      if (!relaying) return;
      relaying = false;
      this.relays--;
      clearTimeout(timer);
      signal?.removeEventListener("abort", end);
      upstream.abort();
    };
    const timer = setTimeout(end, this.options.videoMs ?? VIDEO_MS);
    if (signal?.aborted) end();
    else signal?.addEventListener("abort", end);
    try {
      const res = await this.fetchPublic(url, "video/*", {
        headers: { Range: `bytes=${want.start}-${want.end}`, "Accept-Encoding": "identity" },
        signal: upstream.signal,
      });
      const type = (res?.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
      const length = res && type.startsWith("video/") ? relayedLength(res, want) : undefined;
      if (!res?.body || length === undefined) {
        end();
        return new Response("No video part", { status: 502 });
      }
      const headers = new Headers({
        "Content-Type": type,
        "Accept-Ranges": "bytes",
        "Cache-Control": "private, max-age=3600",
        "X-Content-Type-Options": "nosniff",
        // Opened on its own, it is a video in a sandbox with nothing else allowed, whatever the site sent.
        "Content-Security-Policy": "sandbox; default-src 'none'",
      });
      if (res.status === 206) headers.set("Content-Range", res.headers.get("content-range")!);
      return new Response(counted(res.body, length, end), { status: res.status, headers });
    } catch {
      end();
      return new Response("No video part", { status: 502 });
    }
  }

  /** GET `url`, following redirects, each hop only to a public address (or an allowed host); undefined otherwise. */
  private async fetchPublic(
    url: string,
    accept: string,
    extra: { headers?: Record<string, string>; signal?: AbortSignal } = {}
  ): Promise<Response | undefined> {
    let at = url;
    for (let hop = 0; hop <= REDIRECTS; hop++) {
      const target = new URL(at);
      if (target.protocol !== "http:" && target.protocol !== "https:") return undefined;
      if (target.username || target.password) return undefined;
      if (!(await this.reachable(target))) return undefined;
      const res = await fetch(target, {
        redirect: "manual",
        headers: { "User-Agent": USER_AGENT, Accept: accept, "Accept-Language": "en-US,en;q=0.8", ...extra.headers },
        signal: extra.signal ?? AbortSignal.timeout(TIMEOUT_MS),
      });
      const next = res.status >= 300 && res.status < 400 ? res.headers.get("location") : null;
      if (!next) {
        if (res.ok) return res;
        await res.body?.cancel();
        return undefined;
      }
      await res.body?.cancel();
      at = new URL(next, target).href;
    }
    return undefined;
  }

  private async reachable(target: URL): Promise<boolean> {
    const host = target.hostname.replace(/^\[|\]$/g, "");
    if (this.allow.includes(target.host) || this.allow.includes(host)) return true;
    if (target.port && target.port !== "80" && target.port !== "443") return false;
    const addresses = isIP(host) ? [host] : (await lookup(host, { all: true }).catch(() => [])).map((a) => a.address);
    return addresses.length > 0 && addresses.every((a) => !privateAddress(a));
  }
}

/** The one range of a video asked of its site for a browser's Range header (none: the head); null when not one range. */
function videoRange(range: string | null): { start: number; end: number } | null {
  if (range === null) return { start: 0, end: VIDEO_PART - 1 };
  const asked = /^bytes=(\d+)-(\d*)$/.exec(range.trim());
  if (!asked) return null;
  const start = Number(asked[1]);
  const end = Math.min(asked[2] ? Number(asked[2]) : Infinity, start + VIDEO_PART - 1);
  return Number.isSafeInteger(start) && end >= start ? { start, end } : null;
}

/**
 * How many bytes of the site's answer go to the browser: a 206 for the part asked, starting at its start and ending by
 * its end (Codex #34691), of a video longer than that, or a 200 of a known length of at most VIDEO_PART for a request
 * from the start; undefined otherwise.
 */
function relayedLength(res: Response, want: { start: number; end: number }): number | undefined {
  // Not unpacked bytes, whose number no header gives.
  if ((res.headers.get("content-encoding") ?? "identity").toLowerCase() !== "identity") return undefined;
  if (res.status === 206) {
    const part = /^bytes (\d+)-(\d+)\/(\d+|\*)$/.exec(res.headers.get("content-range") ?? "");
    if (!part || Number(part[1]) !== want.start) return undefined;
    const last = Number(part[2]);
    if (last < want.start || last > want.end || (part[3] !== "*" && Number(part[3]) <= last)) return undefined;
    return last - want.start + 1;
  }
  const whole = Number(res.headers.get("content-length") ?? NaN);
  return res.status === 200 && want.start === 0 && Number.isSafeInteger(whole) && whole > 0 && whole <= VIDEO_PART ? whole : undefined;
}

/**
 * `body`, ending after `length` bytes whatever the site sends on; an error when it sends fewer, so the browser does not
 * take a cut answer for the part. `end` runs once it is over: done, failed, or cancelled by the browser.
 */
function counted(body: ReadableStream<Uint8Array>, length: number, end: () => void): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  let left = length;
  return new ReadableStream<Uint8Array>(
    {
      async pull(out) {
        try {
          const { done, value } = await reader.read();
          if (done) throw new Error("The site sent less than it said");
          if (value.byteLength < left) {
            left -= value.byteLength;
            out.enqueue(value);
            return;
          }
          out.enqueue(value.subarray(0, left));
          left = 0;
          out.close();
        } catch (error) {
          out.error(error);
        }
        end();
      },
      cancel() {
        end();
        return reader.cancel().catch(() => undefined);
      },
    },
    { highWaterMark: 0 }
  );
}

async function readLimited(res: Response, max: number): Promise<Uint8Array<ArrayBuffer>> {
  const reader = res.body?.getReader();
  if (!reader) return new Uint8Array(0);
  const parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      // A page: its head is in what came so far. A picture: too large to serve.
      await reader.cancel();
      if (max === PAGE_BYTES) break;
      throw new Error("too large");
    }
    parts.push(value);
  }
  const out = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.byteLength;
  }
  return out;
}
