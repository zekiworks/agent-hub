// The README's narrated-demo link opens something that plays the video in the browser, rather than starting a download.
import { afterAll, expect } from "bun:test";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import type { Route } from "playwright-core";
import { browser, browserTest, closeBrowser } from "../support/browser";

const root = path.resolve(import.meta.dir, "../..");
const REPO = "zekiworks/agent-hub";

afterAll(async () => {
  await closeBrowser();
});

/** Markdown links in the README whose text mentions the narrated demo. */
function narratedDemoLinks(): { text: string; url: string }[] {
  const readme = readFileSync(path.join(root, "README.md"), "utf8");
  const links: { text: string; url: string }[] = [];
  for (const m of readme.matchAll(/(?<!!)\[([^\]]+)\]\(([^)\s]+)[^)]*\)/g)) {
    const [, text = "", url = ""] = m;
    if (/narrated/i.test(text) && /demo/i.test(text)) links.push({ text, url });
  }
  return links;
}

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".gif": "image/gif",
  ".css": "text/css",
  ".js": "text/javascript",
  ".svg": "image/svg+xml",
  ".vtt": "text/vtt",
};

function localFile(rel: string): string | undefined {
  let file = path.join(root, decodeURIComponent(rel));
  if (!file.startsWith(root)) return undefined;
  if (existsSync(file) && statSync(file).isDirectory()) file = path.join(file, "index.html");
  return existsSync(file) ? file : undefined;
}

/** Serves a tree file the way a static host does (GitHub Pages, jsDelivr): type from the extension, ranges allowed. */
async function serveStatic(route: Route, rel: string): Promise<void> {
  const file = localFile(rel);
  if (!file) return route.fulfill({ status: 404, body: "not found" });
  const body = readFileSync(file);
  const type = TYPES[path.extname(file).toLowerCase()] ?? "application/octet-stream";
  const range = /^bytes=(\d*)-(\d*)$/.exec(route.request().headers()["range"] ?? "");
  if (range) {
    const start = range[1] ? Number(range[1]) : 0;
    const end = range[2] ? Math.min(Number(range[2]), body.length - 1) : body.length - 1;
    return route.fulfill({
      status: 206,
      headers: { "content-type": type, "accept-ranges": "bytes", "content-range": `bytes ${start}-${end}/${body.length}` },
      body: body.subarray(start, end + 1),
    });
  }
  return route.fulfill({ status: 200, headers: { "content-type": type, "accept-ranges": "bytes" }, body });
}

/** Stands in for the internet: this repository's hosts are served from the checkout, with each host's behaviour. */
async function handle(route: Route): Promise<void> {
  const url = new URL(route.request().url());
  const p = url.pathname;
  let m: RegExpExecArray | null;
  const rest = (): string => m?.[1] ?? "";
  if (url.hostname === "zekiworks.github.io" && (m = /^\/agent-hub\/?(.*)$/.exec(p))) {
    return serveStatic(route, path.join("docs", rest() || "index.html"));
  }
  if (url.hostname === "cdn.jsdelivr.net" && (m = new RegExp(`^/gh/${REPO}@[^/]+/(.*)$`).exec(p))) {
    return serveStatic(route, rest());
  }
  if (url.hostname === "raw.githubusercontent.com" && (m = new RegExp(`^/${REPO}/(?:refs/heads/)?[^/]+/(.*)$`).exec(p))) {
    // Raw files are served as opaque bytes, so the browser downloads them.
    const file = localFile(rest());
    if (!file) return route.fulfill({ status: 404, body: "404: Not Found" });
    return route.fulfill({
      status: 200,
      headers: { "content-type": "application/octet-stream", "x-content-type-options": "nosniff" },
      body: readFileSync(file),
    });
  }
  if (url.hostname === "github.com" && (m = new RegExp(`^/${REPO}/raw/[^/]+/(.*)$`).exec(p))) {
    return route.fulfill({ status: 302, headers: { location: `https://raw.githubusercontent.com/${REPO}/main/${rest()}` } });
  }
  if (url.hostname === "github.com" && (m = new RegExp(`^/${REPO}/blob/[^/]+/(.*)$`).exec(p))) {
    // GitHub's file page shows no player for a video, only a "View raw" link.
    if (!localFile(rest())) return route.fulfill({ status: 404, body: "Not Found" });
    return route.fulfill({
      status: 200,
      headers: { "content-type": "text/html; charset=utf-8" },
      body: `<!doctype html><title>${rest()}</title><p><a href="https://github.com/${REPO}/raw/main/${rest()}">View raw</a></p>`,
    });
  }
  return route.fulfill({ status: 404, body: "offline" });
}

/** README-relative links open on github.com as the file's blob page. */
function absolute(url: string): string {
  if (/^https?:\/\//.test(url)) return url;
  return `https://github.com/${REPO}/blob/main/${url.replace(/^\.?\//, "").split("#")[0]}`;
}

browserTest("narrated demo link from the README plays the video instead of downloading it_case169", async () => {
  const links = narratedDemoLinks();
  expect(links.length).toBeGreaterThan(0);
  const context = await (await browser()).newContext({ viewport: { width: 1280, height: 800 }, acceptDownloads: true });
  try {
    await context.route("**/*", handle);
    for (const link of links) {
      const page = await context.newPage();
      const downloads: string[] = [];
      page.on("download", (d) => downloads.push(d.url()));
      await page.goto(absolute(link.url)).catch(() => undefined);
      // A download would have started by now; a player page has loaded.
      await page.waitForTimeout(1500);
      expect({ link: link.url, downloads }).toEqual({ link: link.url, downloads: [] });
      const played = await page
        .waitForFunction(
          () => {
            for (const v of document.querySelectorAll("video")) {
              v.muted = true;
              if (v.paused) void v.play().catch(() => undefined);
              if (v.readyState >= 2 && v.currentTime > 0 && Number.isFinite(v.duration) && v.duration > 1) return true;
            }
            return false;
          },
          undefined,
          { timeout: 8000, polling: 250 },
        )
        .then(() => true)
        .catch(() => false);
      expect({ link: link.url, played }).toEqual({ link: link.url, played: true });
      await page.close();
    }
  } finally {
    await context.close();
  }
}, 30_000);
