// The website's files: built `public/<asset>` when at least as new as its `ui/` source, else the source (scripts
// bundled on the fly), so an edited `ui/` file shows without `bun run build`.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { json } from "./http";

const packageRoot = path.resolve(import.meta.dir, "..");
const uiDir = path.join(packageRoot, "ui");
const publicDir = path.join(packageRoot, "public");

const UI_ASSETS: Record<string, { source: string; type: string }> = {
  "index.html": { source: "index.html", type: "text/html; charset=utf-8" },
  "styles.css": { source: "styles.css", type: "text/css; charset=utf-8" },
  "app.js": { source: "app.ts", type: "application/javascript; charset=utf-8" },
  // The audio thread of voice calls (Can #40083), loaded when one starts.
  "call-worklet.js": { source: "call-worklet.ts", type: "application/javascript; charset=utf-8" },
  "screen-worker.js": { source: "screen-worker.ts", type: "application/javascript; charset=utf-8" },
  // What finds the person in a camera's picture, to blur the room behind them (Ümit #42764), and its model.
  "backdrop-worker.js": { source: "backdrop-worker.ts", type: "application/javascript; charset=utf-8" },
  "fine-worker.js": { source: "fine-worker.ts", type: "application/javascript; charset=utf-8" },
  // What reads an Excel file or a CSV as a table (Ümit #44209), loaded when one is opened.
  "sheet.js": { source: "sheet.ts", type: "application/javascript; charset=utf-8" },
  // The photos behind people in calls (ui/wallpapers.ts).
  "cabin.jpg": { source: "cabin.jpg", type: "image/jpeg" },
  "ivy.jpg": { source: "ivy.jpg", type: "image/jpeg" },
  "city.jpg": { source: "city.jpg", type: "image/jpeg" },
  "candles.jpg": { source: "candles.jpg", type: "image/jpeg" },
  "mars.jpg": { source: "mars.jpg", type: "image/jpeg" },
  "books.jpg": { source: "books.jpg", type: "image/jpeg" },
  "whiteboard.jpg": { source: "whiteboard.jpg", type: "image/jpeg" },
  "person.bin": { source: "person.bin", type: "application/octet-stream" },
  "person-fine.bin": { source: "person-fine.bin", type: "application/octet-stream" },
  "auth.html": { source: "auth.html", type: "text/html; charset=utf-8" },
  "auth.js": { source: "auth.ts", type: "application/javascript; charset=utf-8" },
  // Agent Hub's logo (Can #12890): the header's mark and tab icon, and the phone's home-screen icon.
  "logo.svg": { source: "logo.svg", type: "image/svg+xml" },
  "logo-180.png": { source: "logo-180.png", type: "image/png" },
  // The tab icon, a PNG: Safari shows no SVG tab icons (Ümit #13219).
  "logo-64.png": { source: "logo-64.png", type: "image/png" },
  // The same with the unread dot, a file because Safari ignores a data: URL tab icon (Ümit #13435).
  "logo-64-unread.png": { source: "logo-64-unread.png", type: "image/png" },
  // Notifications while the website is closed, and the Home Screen app (Ümit #13927, #13934).
  "sw.js": { source: "sw.js", type: "application/javascript; charset=utf-8" },
  "manifest.webmanifest": { source: "manifest.webmanifest", type: "application/manifest+json" },
};

function mtime(file: string): number {
  return existsSync(file) ? statSync(file).mtimeMs : -1;
}

/**
 * When a source last changed; -1 if it is missing. A script counts as changed when any `ui/*.ts` did, since its
 * bundle includes the modules it imports.
 */
function sourceMtime(source: string): number {
  const own = mtime(path.join(uiDir, source));
  if (own < 0 || !source.endsWith(".ts")) return own;
  const scripts = readdirSync(uiDir).filter((name) => name.endsWith(".ts"));
  return Math.max(own, ...scripts.map((name) => mtime(path.join(uiDir, name))));
}

/** This bus's name and pictures (`serve --brand-name/--brand-logo/--brand-icon`); without them it is "Agent Hub". */
export interface Brand {
  name: string;
  /** The header's mark (any image file); also the home-screen icon. */
  logo?: string;
  /** The browser tab's icon (a small PNG). */
  icon?: string;
}

const IMAGE_TYPES: Record<string, string> = { ".png": "image/png", ".svg": "image/svg+xml", ".jpg": "image/jpeg", ".webp": "image/webp" };

/** The word lists the message box completes words from (ui/words.ts, built by scripts/build-words.ts). */
const WORD_LISTS = new Set(["words-en.txt", "words-tr.txt"]);

function escapeHtml(text: string): string {
  return text.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c] as string);
}

/** `url?v=<first 8 hex of the file's sha256>`, or `url` alone when there is no file. */
function versioned(url: string, file: string | undefined): string {
  if (!file || !existsSync(file)) return url;
  return `${url}?v=${new Bun.CryptoHasher("sha256").update(readFileSync(file)).digest("hex").slice(0, 8)}`;
}

export class Website {

  /**
   * The brand pictures' addresses carry the start of their content's hash: they are cached for a day, so a new logo
   * under the same address kept showing the old one (Can #12780).
   */
  private readonly brandUrls: { logo: string; icon: string };

  constructor(private readonly brand?: Brand) {
    this.brandUrls = { logo: versioned("/brand/logo", brand?.logo), icon: versioned("/brand/icon", brand?.icon) };
  }

  /**
   * Which website this Hub serves now: the newest of its script, styles and page, built or source. A page that loaded
   * another one reloads (Ümit #19176: her Home Screen app kept, for hours, a website from before several fixes).
   */
  version(): string {
    const newest = ["app.js", "styles.css", "index.html"].map((asset) =>
      Math.max(mtime(path.join(publicDir, asset)), sourceMtime((UI_ASSETS[asset] as { source: string }).source))
    );
    return String(Math.round(Math.max(...newest)));
  }

  /** The response to GET `pathname` when it is a page or one of its files; undefined otherwise. */
  serve(pathname: string, headers?: Headers): Promise<Response> | undefined {
    if (pathname === "/" || pathname === "/index.html") return this.asset("index.html", headers);
    if (pathname === "/auth") return this.asset("auth.html", headers);
    if (pathname === "/manifest.webmanifest") return this.asset("manifest.webmanifest", headers);
    // Browsers also ask /favicon.ico on their own (Safari for its tab and favourites icons): the same leaves, or the
    // brand's icon (Ümit #13273).
    if (pathname === "/favicon.ico") return this.brand?.icon ? this.brandImage(this.brand.icon) : this.asset("logo-64.png", headers);
    if (pathname === "/brand/logo" || pathname === "/brand/icon") return this.brandImage(pathname === "/brand/logo" ? this.brand?.logo : this.brand?.icon);
    if (WORD_LISTS.has(pathname.slice(1))) return this.wordList(pathname.slice(1), headers);
    if (/^\/[a-z0-9-]+\.(js|css|html|svg|png|jpg|bin)$/.test(pathname)) return this.asset(pathname.slice(1), headers);
    return undefined;
  }

  /**
   * Each file as sent, once per version of it: its ETag, and gzipped when it is text. Every page load asks again
   * ("no-cache") and gets "not modified" when it has this version, so a reopen costs nothing; a first load takes the
   * script at about a quarter of its size (Can #32618: over a congested line the website, 0.8 MB unpacked on every
   * open, took ages to load).
   */
  private readonly prepared = new Map<string, { version: number; etag: string; plain: Uint8Array<ArrayBuffer>; gzipped?: Uint8Array<ArrayBuffer> }>();

  private async prepare(key: string, version: number, compress: boolean, make: () => Promise<Uint8Array<ArrayBuffer>>) {
    let entry = this.prepared.get(key);
    if (!entry || entry.version !== version) {
      const plain = await make();
      const etag = `"${new Bun.CryptoHasher("sha256").update(plain).digest("hex").slice(0, 16)}"`;
      entry = { version, etag, plain, ...(compress ? { gzipped: Bun.gzipSync(plain) } : {}) };
      this.prepared.set(key, entry);
    }
    return entry;
  }

  /** `entry` as the request asks: "not modified" when it names this version, gzipped when it takes that. */
  private send(entry: { etag: string; plain: Uint8Array<ArrayBuffer>; gzipped?: Uint8Array<ArrayBuffer> }, type: string, headers?: Headers): Response {
    const common = { "Content-Type": type, ETag: entry.etag, "Cache-Control": "no-cache", Vary: "Accept-Encoding" };
    const known = (headers?.get("if-none-match") ?? "").split(",").map((tag) => tag.trim().replace(/^W\//, ""));
    if (known.includes(entry.etag)) return new Response(null, { status: 304, headers: common });
    const gzip = !!entry.gzipped && /\bgzip\b/.test(headers?.get("accept-encoding") ?? "");
    return new Response(gzip ? entry.gzipped : entry.plain, { headers: { ...common, ...(gzip ? { "Content-Encoding": "gzip" } : {}) } });
  }

  /** A word list (ui/words.ts): the same, so a page load costs nothing after the first. */
  private async wordList(name: string, headers?: Headers): Promise<Response> {
    const file = path.join(uiDir, name);
    const changed = mtime(file);
    if (changed < 0) return new Response("Not found", { status: 404 });
    const entry = await this.prepare(name, changed, true, async () => new Uint8Array(readFileSync(file)));
    return this.send(entry, "text/plain; charset=utf-8", headers);
  }

  private async brandImage(file: string | undefined): Promise<Response> {
    if (!file || !existsSync(file)) return new Response("Not found", { status: 404 });
    const type = IMAGE_TYPES[path.extname(file).toLowerCase()] ?? "application/octet-stream";
    return new Response(Bun.file(file), { headers: { "Content-Type": type, "Cache-Control": "max-age=86400" } });
  }

  /**
   * The pages carry "Agent Hub" and its logo (the two copper leaves, logo.svg; Can #12890); a configured brand replaces
   * them: the title, the header's name (first word strong, the rest regular), its mark and the icons.
   */
  private branded(html: string): string {
    const brand = this.brand;
    if (!brand) return html;
    const name = escapeHtml(brand.name);
    const [first = name, ...rest] = name.split(" ");
    const wordmark = rest.length > 0 ? `${first}<span class="brand-rest"> ${rest.join(" ")}</span>` : first;
    let out = html
      .replace(/<meta name="application-name" content="[^"]*" \/>/, `<meta name="application-name" content="${name}" />`)
      .replace(/(<title>(?:[^<]* · )?)Agent Hub(<\/title>)/, `$1${name}$2`)
      .replace('<span class="brand-name">Agent<span class="brand-rest"> Hub</span></span>', `<span class="brand-name">${wordmark}</span>`);
    if (brand.icon) {
      out = out.replace(
        '<link id="favicon" rel="icon" type="image/png" href="/logo-64.png?v=2" />',
        `<link id="favicon" rel="icon" type="image/png" href="${this.brandUrls.icon}" />\n  <meta name="brand-icon" content="${this.brandUrls.icon}" />`
      );
    }
    if (brand.logo) {
      out = out
        .replace('<link rel="apple-touch-icon" href="/logo-180.png?v=2" />', `<link rel="apple-touch-icon" href="${this.brandUrls.logo}" />`)
        .replace('<img class="brand-mark" src="/logo.svg" alt="" />', `<img class="brand-logo" src="${this.brandUrls.logo}" alt="" />`);
    }
    return out;
  }

  private async asset(asset: string, headers?: Headers): Promise<Response> {
    const spec = UI_ASSETS[asset];
    if (!spec) return new Response("Not found", { status: 404 });
    const sourcePath = path.join(uiDir, spec.source);
    const builtPath = path.join(publicDir, asset);
    const changed = sourceMtime(spec.source);
    const built = mtime(builtPath);
    const fresh = built >= 0 && built >= changed;
    if (!fresh && changed < 0) return json({ error: `Website asset ${asset} not found` }, 404);
    const text = !/^image\/(png|jpeg)/.test(spec.type);
    const from = fresh ? builtPath : sourcePath;
    let failed: string | undefined;
    const entry = await this.prepare(asset, fresh ? built : changed, text, async () => {
      if (asset.endsWith(".html")) return new TextEncoder().encode(this.branded(await Bun.file(from).text()));
      if (fresh || !spec.source.endsWith(".ts")) return new Uint8Array(await Bun.file(from).arrayBuffer());
      const result = await Bun.build({ entrypoints: [sourcePath], target: "browser", format: "esm" });
      const output = result.outputs[0];
      if (!result.success || !output) {
        failed = result.logs.map((log) => log.message).join("; ");
        throw new Error(failed);
      }
      return new Uint8Array(await output.arrayBuffer());
    }).catch((error: unknown) => {
      if (failed === undefined) throw error;
      return undefined;
    });
    if (!entry) return json({ error: `Failed to bundle the website: ${failed}` }, 500);
    return this.send(entry, spec.type, headers);
  }
}
