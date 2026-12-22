// Link previews (Can #33015): the card under a message with a link, as chat apps show one. The Hub fetches the page
// (only public addresses: never this machine or its network, so a message cannot make the Hub read an internal page),
// reads its title, description and picture from the page's Open Graph and Twitter tags, and serves the picture itself,
// so a reader's browser never contacts the linked site. Pages are asked for as WhatsApp asks: X and Amazon give their
// preview tags to it, and not to an unknown client. A link to a video file (Can #34459) gets a card with a still of
// it: the Hub relays the parts of the video the reader's browser asks for (its head, the frames it draws), so the
// browser makes the still and here too never contacts the site. That relay is bounded on the Hub's side (Codex #34585):
// a few MB per request, a few requests at once, only for links a kept preview found to be videos. Every hop's name is
// looked up once and the Hub connects to the very address it checked (review of Ümit #37690's Share and Download), so a
// name that turns private between the check and the connection (DNS rebinding) is never followed there.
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
/** Linked videos relayed in parts at once, Hub-wide; beyond that a browser gets 503 (its still is tried again later). */
const VIDEO_RELAYS = 4;
/** The longest one relay of a video lasts, the wait for the site and a browser that stops reading included. */
const VIDEO_MS = 30_000;
/**
 * The largest linked video relayed whole, to be shared on or downloaded (Ümit #37690): 50 MiB, the most Chrome shares in
 * one go. A larger one is refused (413); its link still opens it on its site.
 */
export const VIDEO_WHOLE = 50 * 1024 * 1024;
/** The longest one relay of a whole video lasts: 50 MiB at about 3 Mbit/s. */
const VIDEO_WHOLE_MS = 3 * 60_000;
/**
 * Linked videos relayed whole at once (Share, Download), Hub-wide, in places of their own: two slow whole videos never
 * take the places of stills and inline playback (VIDEO_RELAYS). Beyond that, 503.
 */
const VIDEO_WHOLE_RELAYS = 2;
/** Pictures a browser shows safely as <img>; not SVG, which can carry script when opened on its own. */
const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp", "image/avif"]);

/**
 * IPv4 networks not on the public internet (IANA's special-purpose registry), as [first address, prefix length]: this
 * network, private networks, carrier-grade NAT (Tailscale), loopback, link-local, IETF protocol assignments, the
 * documentation networks, the 6to4 relay, benchmarking, and multicast, reserved and broadcast (224.0.0.0 and up).
 */
const NOT_PUBLIC_V4: readonly [string, number][] = [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 3],
];

/**
 * Whether `ip` is an address of this machine, a private network, or otherwise not on the public internet; anything that
 * is not an address is not public either. Read as numbers, not as text (review of Ümit #37690), so every spelling of an
 * address is one address ("0:0:0:0:0:0:0:1" is ::1), and an IPv6 address that carries an IPv4 one is judged by that:
 * IPv4-mapped (::ffff:0:0/96, written in hex too), NAT64 (64:ff9b::/96) and 6to4 (2002::/16). Of the rest of IPv6 only
 * global unicast (2000::/3) is public, and not all of it: Teredo and the other IETF assignments (2001::/23), whose
 * Teredo client address is a disguised IPv4 one, and the documentation networks (2001:db8::/32, 3fff::/20). Outside
 * 2000::/3 are, among others, ::1, ::, IPv4-compatible ::/96, discard-only 100::/64, local-use NAT64 64:ff9b:1::/48,
 * unique local fc00::/7, link- and site-local fe80::/9 and multicast ff00::/8.
 */
export function privateAddress(ip: string): boolean {
  const v4 = ipv4Number(ip);
  if (v4 !== undefined) return privateV4(v4);
  const g = ipv6Groups(ip);
  if (!g) return true;
  const zeros = (from: number, to: number) => g.slice(from, to).every((n) => n === 0);
  if (zeros(0, 5) && g[5] === 0xffff) return privateV4(g[6]! * 0x10000 + g[7]!);
  if (g[0] === 0x64 && g[1] === 0xff9b && zeros(2, 6)) return privateV4(g[6]! * 0x10000 + g[7]!);
  if (g[0] === 0x2002) return privateV4(g[1]! * 0x10000 + g[2]!);
  if ((g[0]! & 0xe000) !== 0x2000) return true;
  return (g[0] === 0x2001 && (g[1]! < 0x200 || g[1] === 0xdb8)) || (g[0] === 0x3fff && g[1]! < 0x1000);
}

function privateV4(n: number): boolean {
  return NOT_PUBLIC_V4.some(([first, bits]) => n >>> (32 - bits) === ipv4Number(first)! >>> (32 - bits));
}

/** A dotted IPv4 address as a number; undefined for anything else. */
function ipv4Number(ip: string): number | undefined {
  if (isIP(ip) !== 4) return undefined;
  return ip.split(".").reduce((n, part) => n * 256 + Number(part), 0);
}

/** An IPv6 address (any spelling, a zone dropped) as its eight 16-bit groups; undefined for anything else. */
function ipv6Groups(ip: string): number[] | undefined {
  if (isIP(ip) !== 6) return undefined;
  let text = ip.split("%")[0]!.toLowerCase();
  // An IPv4 address written at its end is its last two groups.
  const dotted = /^(.*:)(\d+\.\d+\.\d+\.\d+)$/.exec(text);
  if (dotted) {
    const v4 = ipv4Number(dotted[2]!)!;
    text = `${dotted[1]}${(v4 >>> 16).toString(16)}:${(v4 & 0xffff).toString(16)}`;
  }
  const groups = (part: string) => (part ? part.split(":").map((g) => parseInt(g, 16)) : []);
  const [head = "", tail] = text.split("::");
  if (tail === undefined) return groups(head);
  const left = groups(head);
  const right = groups(tail);
  return [...left, ...new Array<number>(8 - left.length - right.length).fill(0), ...right];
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
  /** Videos being relayed now in parts (at most VIDEO_RELAYS) and whole (at most VIDEO_WHOLE_RELAYS). */
  private relays = 0;
  private wholeRelays = 0;
  private readonly lookup: (host: string) => Promise<readonly { address: string }[]>;

  /**
   * `allow`: hosts ("host" or "host:port") fetched even though private, for tests and a team's own intranet.
   * `videoMs`: the longest one relay of a video lasts (VIDEO_MS, VIDEO_WHOLE_MS whole; shorter in tests).
   * `lookup`: a host name's addresses (the system's resolver; a fake one in tests).
   */
  constructor(
    private readonly allow: readonly string[] = [],
    private readonly options: { videoMs?: number; lookup?: (host: string) => Promise<readonly { address: string }[]> } = {}
  ) {
    this.lookup = options.lookup ?? ((host) => lookup(host, { all: true }));
  }

  /** The preview of `url`, or null when there is none (not a page, unreachable, or not public). */
  async preview(url: string): Promise<LinkPreview | null> {
    const now = Date.now();
    const kept = this.cache.get(url);
    if (kept && now - kept.at < (kept.preview ? KEEP_MS : KEEP_FAILED_MS)) return kept.preview;
    let preview: LinkPreview | null = null;
    try {
      const got = await this.fetchPublic(url, "text/html,application/xhtml+xml");
      const res = got?.res;
      const type = (res?.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
      if (got && res && /html/i.test(type)) {
        const bytes = await readLimited(res, PAGE_BYTES);
        const charset = /charset=([\w-]+)/i.exec(res.headers.get("content-type") ?? "")?.[1] ?? "utf-8";
        let html: string;
        try {
          html = new TextDecoder(charset).decode(bytes);
        } catch {
          html = new TextDecoder().decode(bytes);
        }
        const found = readPreview(html, got.url);
        if (found.title || found.image) preview = { url, ...found };
      } else {
        await res?.body?.cancel();
        // The video itself: its file name and site; the reader's browser draws the still (Can #34459).
        if (got && res && type.startsWith("video/")) {
          const at = new URL(got.url);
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
    const res = (await this.fetchPublic(url, "image/*").catch(() => undefined))?.res;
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
   * `whole` (Ümit #37690: Share and Download on a linked video's card): the whole video in one answer, never a part, under
   * the same guards but for these: no Range from the browser (416), none asked of the site; the site's answer must be a
   * 200 of a known length, refused when that is over VIDEO_WHOLE (413) or unknown (502); the relay lasts at most
   * VIDEO_WHOLE_MS, VIDEO_WHOLE_RELAYS at once in places of their own. The browser gets that length (X-Video-Length), and
   * an error instead of the end when the site sends less, or more (review of Ümit #37690): the bytes received never pass
   * the length said, at most VIDEO_WHOLE, so it can tell a whole video from a cut or padded one.
   */
  async video(url: string, range: string | null, signal?: AbortSignal, whole = false): Promise<Response> {
    const kept = this.cache.get(url);
    if (!kept?.preview?.video || Date.now() - kept.at >= KEEP_MS) return new Response("Not a linked video", { status: 404 });
    const want = whole ? undefined : videoRange(range);
    if (whole ? range !== null : !want) return new Response(whole ? "The whole video only" : "One range of bytes only", { status: 416 });
    if (whole ? this.wholeRelays >= VIDEO_WHOLE_RELAYS : this.relays >= VIDEO_RELAYS) {
      return new Response("Too many videos at once", { status: 503, headers: { "Retry-After": "10" } });
    }
    if (whole) this.wholeRelays++;
    else this.relays++;
    const upstream = new AbortController();
    let relaying = true;
    const end = () => {
      if (!relaying) return;
      relaying = false;
      if (whole) this.wholeRelays--;
      else this.relays--;
      clearTimeout(timer);
      signal?.removeEventListener("abort", end);
      upstream.abort();
    };
    const timer = setTimeout(end, this.options.videoMs ?? (whole ? VIDEO_WHOLE_MS : VIDEO_MS));
    if (signal?.aborted) end();
    else signal?.addEventListener("abort", end);
    try {
      const res = (
        await this.fetchPublic(url, "video/*", {
          headers: { ...(want ? { Range: `bytes=${want.start}-${want.end}` } : {}), "Accept-Encoding": "identity" },
          signal: upstream.signal,
        })
      )?.res;
      const type = (res?.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
      const length = res && type.startsWith("video/") ? (want ? relayedLength(res, want) : wholeLength(res)) : undefined;
      if (!res?.body || length === undefined || length > VIDEO_WHOLE) {
        end();
        if (length !== undefined && length > VIDEO_WHOLE) return new Response("The video is larger than 50 MiB", { status: 413 });
        return new Response("No video part", { status: 502 });
      }
      const headers = new Headers({
        "Content-Type": type,
        "Cache-Control": "private, max-age=3600",
        "X-Content-Type-Options": "nosniff",
        // Opened on its own, it is a video in a sandbox with nothing else allowed, whatever the site sent.
        "Content-Security-Policy": "sandbox; default-src 'none'",
      });
      if (want) headers.set("Accept-Ranges", "bytes");
      // Bun sends a streamed answer chunked, without a Content-Length it is given: the length goes in a header of its own.
      else headers.set("X-Video-Length", String(length));
      if (res.status === 206) headers.set("Content-Range", res.headers.get("content-range")!);
      return new Response(counted(res.body, length, end, whole), { status: res.status, headers });
    } catch {
      end();
      return new Response("No video part", { status: 502 });
    }
  }

  /**
   * GET `url`, following redirects, each hop only to a public address (or an allowed host), with where the last hop was
   * (the answer's own url is the address connected to); undefined otherwise. Each hop's name is looked up once, and the
   * Hub connects to an address it checked, its name sent as Host and for TLS (SNI and the certificate), so what the name
   * says after the check (DNS rebinding) is never connected to. No proxy: it would look the name up again itself.
   */
  private async fetchPublic(
    url: string,
    accept: string,
    extra: { headers?: Record<string, string>; signal?: AbortSignal } = {}
  ): Promise<{ res: Response; url: string } | undefined> {
    let at = url;
    for (let hop = 0; hop <= REDIRECTS; hop++) {
      const target = new URL(at);
      if (target.protocol !== "http:" && target.protocol !== "https:") return undefined;
      if (target.username || target.password) return undefined;
      const addresses = await this.addresses(target);
      if (!addresses) return undefined;
      const host = target.hostname.replace(/^\[|\]$/g, "");
      const signal = extra.signal ?? AbortSignal.timeout(TIMEOUT_MS);
      let res: Response | undefined;
      for (const [i, address] of addresses.entries()) {
        const pinned = new URL(target);
        pinned.hostname = isIP(address) === 6 ? `[${address}]` : address;
        try {
          res = await fetch(pinned, {
            redirect: "manual",
            proxy: false,
            headers: { Host: target.host, "User-Agent": USER_AGENT, Accept: accept, "Accept-Language": "en-US,en;q=0.8", ...extra.headers },
            ...(target.protocol === "https:" && !isIP(host) ? { tls: { serverName: host } } : {}),
            signal,
          });
          break;
        } catch (error) {
          // The name's next address when this one cannot be reached (no IPv6 route, say), within the same wait.
          if (signal.aborted || i === addresses.length - 1) throw error;
        }
      }
      if (!res) return undefined;
      const next = res.status >= 300 && res.status < 400 ? res.headers.get("location") : null;
      if (!next) {
        if (res.ok) return { res, url: target.href };
        await res.body?.cancel();
        return undefined;
      }
      await res.body?.cancel();
      // Against the name, not the address connected to.
      at = new URL(next, target).href;
    }
    return undefined;
  }

  /**
   * The addresses the Hub may connect to for `target`, IPv4 first: an address in the URL, or what its name is looked up
   * as, all of them public (one private and none is used), or its host allowed; undefined when none may be.
   */
  private async addresses(target: URL): Promise<string[] | undefined> {
    const host = target.hostname.replace(/^\[|\]$/g, "");
    const allowed = this.allow.includes(target.host) || this.allow.includes(host);
    if (!allowed && target.port && target.port !== "80" && target.port !== "443") return undefined;
    const found = isIP(host) ? [host] : (await this.lookup(host).catch(() => [])).map((a) => a.address).sort((a, b) => isIP(a) - isIP(b));
    return found.length > 0 && (allowed || found.every((a) => !privateAddress(a))) ? found : undefined;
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

/** How long the site's answer is when it is the whole video: a 200 of a known length, unpacked; undefined otherwise. */
function wholeLength(res: Response): number | undefined {
  if ((res.headers.get("content-encoding") ?? "identity").toLowerCase() !== "identity") return undefined;
  const whole = Number(res.headers.get("content-length") ?? NaN);
  return res.status === 200 && Number.isSafeInteger(whole) && whole > 0 ? whole : undefined;
}

/**
 * `body`, ending after `length` bytes whatever the site sends on; an error when it sends fewer, so the browser does not
 * take a cut answer for the part. `exact` (a whole video): an error too when it sends more, cut off at the first byte
 * past `length`, as what it said is then not what it is. `end` runs once it is over: done, failed, or cancelled by the
 * browser.
 */
function counted(body: ReadableStream<Uint8Array>, length: number, end: () => void, exact = false): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  let left = length;
  return new ReadableStream<Uint8Array>(
    {
      async pull(out) {
        try {
          const { done, value } = await reader.read();
          if (done && left > 0) throw new Error("The site sent less than it said");
          if (exact && !done && value.byteLength > left) throw new Error("The site sent more than it said");
          if (!done && value.byteLength < left) {
            left -= value.byteLength;
            out.enqueue(value);
            return;
          }
          if (!done) {
            out.enqueue(value.subarray(0, left));
            left = 0;
            // All it said came: whole only when the site's answer ends here.
            if (exact) return;
          }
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
