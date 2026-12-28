// The website's own files (Can #32618: over a congested line every open downloaded 0.8 MB again): text files are sent
// gzipped when the browser takes that, every file has an ETag, and a browser that has this version gets "not modified".
import { describe, expect, test } from "bun:test";
import { gunzipSync } from "node:zlib";
import { Website } from "../packages/server/src/website";

describe("the website's files", () => {
  const website = new Website();

  for (const [url, type] of [
    ["/", "text/html"],
    ["/styles.css", "text/css"],
    ["/app.js", "application/javascript"],
  ] as const) {
    test(`${url} is the same text gzipped, and "not modified" once the browser has it`, async () => {
      const plain = await website.serve(url, new Headers());
      expect(plain?.status).toBe(200);
      expect(plain?.headers.get("content-type")).toContain(type);
      expect(plain?.headers.get("content-encoding")).toBeNull();
      const body = new Uint8Array(await plain!.arrayBuffer());

      const packed = await website.serve(url, new Headers({ "Accept-Encoding": "gzip, deflate, br" }));
      expect(packed?.headers.get("content-encoding")).toBe("gzip");
      const unpacked = gunzipSync(new Uint8Array(await packed!.arrayBuffer()));
      expect(Buffer.from(unpacked).equals(Buffer.from(body))).toBe(true);
      expect(unpacked.length).toBeGreaterThan(0);

      const etag = packed!.headers.get("etag")!;
      expect(etag).toBe(plain!.headers.get("etag")!);
      // As a browser asks: its tag, maybe marked weak by a proxy, maybe among others.
      for (const asked of [etag, `W/${etag}`, `"stale", ${etag}`]) {
        const again = await website.serve(url, new Headers({ "If-None-Match": asked }));
        expect(again?.status).toBe(304);
      }
      const other = await website.serve(url, new Headers({ "If-None-Match": '"some-other-version"' }));
      expect(other?.status).toBe(200);
    }, 60_000);
  }

  test("a picture is sent as it is, with its ETag", async () => {
    const res = await website.serve("/logo-64.png", new Headers({ "Accept-Encoding": "gzip" }));
    expect(res?.status).toBe(200);
    expect(res?.headers.get("content-encoding")).toBeNull();
    expect(res?.headers.get("etag")).toMatch(/^"[0-9a-f]{16}"$/);
    const again = await website.serve("/logo-64.png", new Headers({ "If-None-Match": res!.headers.get("etag")! }));
    expect(again?.status).toBe(304);
    const photo = await website.serve("/ivy.jpg", new Headers({ "Accept-Encoding": "gzip" }));
    expect([photo?.status, photo?.headers.get("content-type"), photo?.headers.get("content-encoding")]).toEqual([200, "image/jpeg", null]);
  });
});
