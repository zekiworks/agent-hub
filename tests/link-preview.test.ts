// Link previews (Can #33015): the Hub reads a linked page's preview tags and serves its picture, from public
// addresses only, for signed-in people.
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { LinkPreviewResponse } from "@agent-bus/protocol";
import { privateAddress, readPreview } from "../packages/server/src/link-preview";
import { startHub, type TestHub } from "./support/hub";

const PNG = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0, 31, 21, 196, 137]);
let site: ReturnType<typeof Bun.serve>;
let hub: TestHub;
let page: string;
let seenAgent = "";

beforeAll(() => {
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
      return new Response("no", { status: 404 });
    },
  });
  page = `http://127.0.0.1:${site.port}/post`;
  hub = startHub({ humans: ["carol"], linkPreviewHosts: [`127.0.0.1:${site.port}`] });
});
afterAll(async () => {
  site.stop(true);
  await hub.stop();
});

const ask = (path: string, headers: Record<string, string> = hub.as("carol")) => fetch(`${hub.url}${path}`, { headers });

test("addresses of this machine and private networks are not public", () => {
  for (const ip of ["127.0.0.1", "10.1.2.3", "172.20.0.1", "192.168.1.131", "169.254.1.1", "100.127.159.14", "0.0.0.0", "::1", "fd00::1", "fe80::1", "::ffff:192.168.0.1"]) {
    expect([ip, privateAddress(ip)]).toEqual([ip, true]);
  }
  for (const ip of ["8.8.8.8", "151.101.1.140", "2606:4700::1111"]) expect([ip, privateAddress(ip)]).toEqual([ip, false]);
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
