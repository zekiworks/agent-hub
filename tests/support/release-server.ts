// A stand-in for GitHub's releases (packages/server/src/release.ts), used through update-from.ts, serving DIR/<tag>/: install.sh,
// notes.md and SHA256SUMS. By hand, as the smoke test runs it: bun release-server.ts DIR LATEST PORT
import { existsSync } from "node:fs";
import path from "node:path";

export function releaseServer(dir: string, latest: () => string, port = 0): ReturnType<typeof Bun.serve> {
  return Bun.serve({
    hostname: "127.0.0.1",
    port,
    fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/releases/latest") return Response.redirect(`${url.origin}/releases/tag/${latest()}`, 302);
      const [, tag, file] = /^\/(?:releases\/download|raw)\/([^/]+)\/(SHA256SUMS|install\.sh|docs\/releases\/[^/]+\.md)$/.exec(url.pathname) ?? [];
      const at = tag && file ? path.join(dir, tag, file.endsWith(".md") ? "notes.md" : file) : "";
      return at && existsSync(at) ? new Response(Bun.file(at)) : new Response("Not found", { status: 404 });
    },
  });
}

if (import.meta.main) {
  const [dir, latest, port] = process.argv.slice(2) as [string, string, string];
  console.log(releaseServer(dir, () => latest, Number(port)).url.origin);
}
