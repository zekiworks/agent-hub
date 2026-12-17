// Link previews (Can #33015): the card under a message with a link, as chat apps show one. The Hub fetches the page
// (only public addresses: never this machine or its network, so a message cannot make the Hub read an internal page),
// reads its title, description and picture from the page's Open Graph and Twitter tags, and serves the picture itself,
// so a reader's browser never contacts the linked site. Pages are asked for as WhatsApp asks: X and Amazon give their
// preview tags to it, and not to an unknown client.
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

  /** `allow`: hosts ("host" or "host:port") fetched even though private, for tests and a team's own intranet. */
  constructor(private readonly allow: readonly string[] = []) {}

  /** The preview of `url`, or null when there is none (not a page, unreachable, or not public). */
  async preview(url: string): Promise<LinkPreview | null> {
    const now = Date.now();
    const kept = this.cache.get(url);
    if (kept && now - kept.at < (kept.preview ? KEEP_MS : KEEP_FAILED_MS)) return kept.preview;
    let preview: LinkPreview | null = null;
    try {
      const res = await this.fetchPublic(url, "text/html,application/xhtml+xml");
      if (res && /html/i.test(res.headers.get("content-type") ?? "")) {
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
      } else await res?.body?.cancel();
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

  /** GET `url`, following redirects, each hop only to a public address (or an allowed host); undefined otherwise. */
  private async fetchPublic(url: string, accept: string): Promise<Response | undefined> {
    let at = url;
    for (let hop = 0; hop <= REDIRECTS; hop++) {
      const target = new URL(at);
      if (target.protocol !== "http:" && target.protocol !== "https:") return undefined;
      if (target.username || target.password) return undefined;
      if (!(await this.reachable(target))) return undefined;
      const res = await fetch(target, {
        redirect: "manual",
        headers: { "User-Agent": USER_AGENT, Accept: accept, "Accept-Language": "en-US,en;q=0.8" },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      const next = res.status >= 300 && res.status < 400 ? res.headers.get("location") : null;
      if (!next) return res.ok ? res : undefined;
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
