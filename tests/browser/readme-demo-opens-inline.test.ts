// The README's demo link, opened from GitHub, shows the demo playing in the browser instead of downloading a file.
import { afterAll, expect } from "bun:test";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import type { Page, Route } from "playwright-core";
import { browser, browserTest, closeBrowser } from "../support/browser";

afterAll(closeBrowser);

const root = process.cwd();
// Where GitHub resolves a relative link in the README.
const README_ON_GITHUB = "https://github.com/zekiworks/agent-hub/blob/main/README.md";

const TYPES: Record<string, string> = {
  gif: "image/gif", png: "image/png", apng: "image/apng", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp",
  avif: "image/avif", svg: "image/svg+xml", mp4: "video/mp4", m4v: "video/mp4", webm: "video/webm", ogv: "video/ogg",
  mov: "video/quicktime", html: "text/html; charset=utf-8", css: "text/css", js: "text/javascript",
  json: "application/json", txt: "text/plain; charset=utf-8", md: "text/plain; charset=utf-8",
};
const typeOf = (file: string) => TYPES[path.extname(file).slice(1).toLowerCase()] ?? "application/octet-stream";

/** A file of this checkout, or undefined when it doesn't exist. */
function checkoutFile(rel: string): Buffer | undefined {
  const file = path.join(root, decodeURIComponent(rel));
  if (!file.startsWith(root + path.sep) || !existsSync(file)) return undefined;
  return statSync(file).isFile() ? readFileSync(file) : undefined;
}

function serveFile(route: Route, rel: string, contentType: (file: string) => string, extra: Record<string, string> = {}) {
  const body = checkoutFile(rel);
  if (!body) return route.fulfill({ status: 404, contentType: "text/plain", body: "404: Not Found" });
  return route.fulfill({ status: 200, headers: { "content-type": contentType(rel), ...extra }, body });
}

// raw.githubusercontent.com shows images inline; text comes back as plain text and anything else (video included) as
// an attachment, which a browser downloads.
function rawType(file: string): string {
  const type = typeOf(file);
  if (type.startsWith("image/")) return type;
  if (type.startsWith("text/") || type === "application/json" || type === "text/javascript") return "text/plain; charset=utf-8";
  return "application/octet-stream";
}

function serveRaw(route: Route, rel: string) {
  const headers: Record<string, string> = { "access-control-allow-origin": "*" };
  if (rawType(rel) === "application/octet-stream") headers["content-disposition"] = `attachment; filename="${path.basename(rel)}"`;
  return serveFile(route, rel, rawType, headers);
}

// A file's page on github.com (where a relative README link goes) draws images; for other files it offers only a
// "View raw" link.
function serveBlobPage(route: Route, owner: string, repo: string, ref: string, rel: string) {
  if (!checkoutFile(rel)) return route.fulfill({ status: 404, contentType: "text/html", body: "<h1>404</h1>" });
  const raw = `https://raw.githubusercontent.com/${owner}/${repo}/${ref}/${rel}`;
  const name = path.basename(rel);
  const shown = typeOf(rel).startsWith("image/") ? `<img src="${raw}" alt="${name}">` : `<a href="${raw}">View raw</a>`;
  return route.fulfill({
    status: 200,
    contentType: "text/html; charset=utf-8",
    body: `<!doctype html><title>${name}</title><main><h1>${name}</h1>${shown}</main>`,
  });
}

/** The web as seen from the README, offline: GitHub, GitHub Pages and the jsDelivr CDN serve this checkout's files. */
function github(route: Route) {
  const url = new URL(route.request().url());
  const parts = url.pathname.split("/").filter(Boolean);
  // github.com/<owner>/<repo>/<blob|raw>/<ref>/<path>
  const [owner = "", repo = "", kind = "", ref = ""] = parts;
  if (url.hostname === "raw.githubusercontent.com" && parts.length > 3) return serveRaw(route, parts.slice(3).join("/"));
  if (url.hostname === "github.com" && parts.length > 4 && kind === "raw") return serveRaw(route, parts.slice(4).join("/"));
  if (url.hostname === "github.com" && parts.length > 4 && kind === "blob") {
    return serveBlobPage(route, owner, repo, ref, parts.slice(4).join("/"));
  }
  if (url.hostname.endsWith(".github.io") && parts.length > 0) {
    // A project site published from docs/ or from the repository's top folder.
    const page = parts.slice(1).join("/") || "index.html";
    const rel = [`docs/${page}`, page, `docs/${page}/index.html`, `${page}/index.html`].find((p) => checkoutFile(p));
    return serveFile(route, rel ?? `docs/${page}`, typeOf);
  }
  if (url.hostname === "cdn.jsdelivr.net" && parts[0] === "gh" && parts.length > 3) {
    return serveFile(route, parts.slice(3).join("/"), typeOf, { "access-control-allow-origin": "*" });
  }
  return route.abort();
}

/** The README's links whose words mention the demo (image-only links excluded), resolved the way GitHub does. */
function demoLinks(): { text: string; url: string }[] {
  const readme = readFileSync(path.join(root, "README.md"), "utf8");
  const out: { text: string; url: string }[] = [];
  const link = /(?<!!)\[((?:!\[[^\]]*\]\([^)]*\)|[^\]])*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
  for (const [, inner = "", href = ""] of readme.matchAll(link)) {
    const text = inner.replace(/!\[[^\]]*\]\([^)]*\)/g, "").trim();
    if (/demo/i.test(text)) out.push({ text, url: new URL(href, README_ON_GITHUB).href });
  }
  return out;
}

/** What the opened page shows of the demo: a video the browser can play, an animated image, or nothing. */
function shownDemo(page: Page): Promise<string> {
  return page.evaluate(async () => {
    const visible = (el: Element) => el.checkVisibility() && el.getBoundingClientRect().width > 0;
    for (const video of document.querySelectorAll("video")) {
      if (!visible(video)) continue;
      if (video.readyState < 1 && !video.error) {
        // Loading ends in metadata or an error; the cap only covers a video that never starts loading.
        const { promise, resolve } = Promise.withResolvers<void>();
        video.addEventListener("loadedmetadata", () => resolve(), { once: true });
        video.addEventListener("error", () => resolve(), { once: true });
        setTimeout(resolve, 10_000);
        await promise;
      }
      if (video.readyState >= 1 && video.duration > 0) return "video";
    }
    for (const img of document.images) {
      if (!visible(img)) continue;
      await img.decode().catch(() => undefined);
      if (!img.naturalWidth) continue;
      const blob = await (await fetch(img.currentSrc)).blob();
      const decoder = new ImageDecoder({ data: blob.stream(), type: blob.type });
      await decoder.tracks.ready;
      const animated = decoder.tracks.selectedTrack?.animated ?? false;
      decoder.close();
      if (animated) return "animated image";
    }
    return "nothing playing";
  });
}

browserTest("README demo link opens the demo in the browser instead of downloading it_case166", async () => {
  const links = demoLinks();
  expect(links.length).toBeGreaterThan(0);
  const context = await (await browser()).newContext({ acceptDownloads: true, viewport: { width: 1280, height: 900 } });
  try {
    await context.route("**/*", github);
    const results: { link: string; downloaded: boolean; shows: string }[] = [];
    for (const { text, url } of links) {
      const page = await context.newPage();
      const download = page.waitForEvent("download", { timeout: 5_000 }).then(() => true, () => false);
      const opened = await page.goto(url, { timeout: 15_000 }).then(() => true, () => false);
      // A download aborts the navigation, so only a failed navigation can have started one.
      const downloaded = !opened && (await download);
      results.push({ link: text, downloaded, shows: opened ? await shownDemo(page) : "nothing playing" });
      await page.close();
    }
    for (const result of results) {
      expect(result).toEqual({ link: result.link, downloaded: false, shows: expect.stringMatching(/^(video|animated image)$/) });
    }
  } finally {
    await context.close();
  }
}, 30_000);
