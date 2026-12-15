// When a Hub's brand logo and tab icon files are replaced, the website's next page load does not let the browser keep
// showing the old pictures from its cache.
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { startHub, type TestHub } from "../support/hub";

const folder = mkdtempSync(path.join(tmpdir(), "brand-pictures-"));
const logo = path.join(folder, "logo.svg");
const icon = path.join(folder, "icon.svg");
const svg = (width: number, colour: string) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="10"><rect width="${width}" height="10" fill="${colour}"/></svg>`;
const oldLogo = svg(10, "red");
const oldIcon = svg(11, "green");
const newLogo = svg(20, "blue");
const newIcon = svg(21, "purple");

/** Replaces `file` the way a deploy does: a new file renamed over the old one. */
function replace(file: string, content: string): void {
  writeFileSync(`${file}.new`, content);
  renameSync(`${file}.new`, file);
}

let hub: TestHub | undefined;
afterAll(async () => {
  await hub?.stop();
  rmSync(folder, { recursive: true, force: true });
});

/** The pictures the browser loads for the website's pages: image sources and icon links, with what each serves. */
async function pictures(hub: TestHub): Promise<Map<string, { body: string; cacheControl: string }>> {
  const urls = new Set<string>();
  for (const page of ["/", "/auth"]) {
    const res = await fetch(`${hub.url}${page}`);
    if (!res.ok || !(res.headers.get("content-type") ?? "").includes("html")) continue;
    const add = (value: string | null) => {
      if (!value || value.startsWith("data:")) return;
      const url = new URL(value, `${hub.url}${page}`);
      if (url.origin === new URL(hub.url).origin) urls.add(url.pathname + url.search);
    };
    await new HTMLRewriter()
      .on("img[src]", { element: (el) => add(el.getAttribute("src")) })
      .on("link[rel][href]", {
        element: (el) => {
          if (/\bicon\b/i.test(el.getAttribute("rel") ?? "")) add(el.getAttribute("href"));
        },
      })
      .transform(res)
      .text();
  }
  const served = new Map<string, { body: string; cacheControl: string }>();
  for (const url of urls) {
    const res = await fetch(`${hub.url}${url}`);
    served.set(url, { body: res.ok ? await res.text() : "", cacheControl: res.headers.get("cache-control") ?? "" });
  }
  return served;
}

const urlsServing = (served: Map<string, { body: string }>, body: string) => [...served].filter(([, s]) => s.body === body).map(([url]) => url);

test("a replaced brand logo and tab icon are not kept from the browser cache on the next page load_case098", async () => {
  writeFileSync(logo, oldLogo);
  writeFileSync(icon, oldIcon);
  const options = { humans: ["carol"], brand: { name: "Team Hub", logo, icon } };
  hub = startHub(options);
  const before = await pictures(hub);
  expect(urlsServing(before, oldLogo).length).toBeGreaterThan(0);
  expect(urlsServing(before, oldIcon).length).toBeGreaterThan(0);

  // New pictures, then the Hub restarts with the same settings (as after a deploy).
  replace(logo, newLogo);
  replace(icon, newIcon);
  await hub.stop();
  hub = startHub(options);
  const after = await pictures(hub);
  const newLogoUrls = urlsServing(after, newLogo);
  const newIconUrls = urlsServing(after, newIcon);
  expect(newLogoUrls.length).toBeGreaterThan(0);
  expect(newIconUrls.length).toBeGreaterThan(0);

  // A browser that loaded the old page may reuse a picture under an address it already has, unless that answer told
  // it not to keep it without asking again.
  const staleInCache = [...newLogoUrls, ...newIconUrls].filter(
    (url) => before.has(url) && !/\b(no-cache|no-store|max-age=0)\b/i.test(before.get(url)!.cacheControl)
  );
  expect(staleInCache).toEqual([]);
}, 15_000);
