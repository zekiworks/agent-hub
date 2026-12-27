// Release check (Ümit #37462 item 5): the release in the root package.json is the one every install command, the
// installer's own pins and the plugins that carry the Hub's release name. 1.2.1 shipped with an INSTALL.md that still
// said v1.2.0, and docs/remote.md kept a v1.2.0 command into 1.2.1; this fails the commit that would tag such a mix.
// The docs' install commands name no release: they use the branch `stable`, which is moved to each release's tag (Can #39279).
// Release notes of older releases (docs/releases/) keep the version they describe.
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { releaseHighlights } from "../packages/server/src/release";

const ROOT = path.resolve(import.meta.dir, "..");
const read = (file: string): string => readFileSync(path.join(ROOT, file), "utf8");
function versionOf(file: string): string {
  const manifest: unknown = JSON.parse(read(file));
  if (manifest && typeof manifest === "object" && "version" in manifest && typeof manifest.version === "string") return manifest.version;
  throw new Error(`${file} has no version`);
}
const release = versionOf("package.json");

function docs(dir: string): string[] {
  return readdirSync(path.join(ROOT, dir), { withFileTypes: true }).flatMap((entry) => {
    const rel = path.join(dir, entry.name);
    if (entry.isDirectory()) return rel === path.join("docs", "releases") ? [] : docs(rel);
    return entry.name.endsWith(".md") ? [rel] : [];
  });
}

/** Every release a file pins: install.sh and INSTALL.md addresses, blob links and `git checkout`/`clone` refs. */
function pinned(text: string): string[] {
  const found = [
    ...text.matchAll(/zekiworks\/agent-hub\/(?:blob\/)?v(\d+\.\d+\.\d+)\/(?:install\.sh|INSTALL\.md|docs\/)/g),
    ...text.matchAll(/--(?:branch|detach) v(\d+\.\d+\.\d+)/g),
    // the prose naming the release the installer brings ("Agent Hub v1.2.2 into ~/agent-hub", "the GitHub repo at v…")
    ...text.matchAll(/\bv(\d+\.\d+\.\d+) into |repo at v(\d+\.\d+\.\d+)\)/g),
  ];
  return found.map((m) => m[1] ?? m[2] ?? "");
}

describe(`every install command and pin says ${release}`, () => {
  for (const file of ["README.md", "INSTALL.md", "install.sh", ...docs("docs")]) {
    test(file, () => {
      expect(pinned(read(file)).filter((v) => v !== release)).toEqual([]);
    });
  }

  test("the docs install from the stable branch, not from one release", () => {
    for (const file of ["README.md", "INSTALL.md", ...docs("docs")]) expect([file, pinned(read(file))]).toEqual([file, []]);
    for (const file of ["README.md", "INSTALL.md", "docs/install.md", "docs/operations.md", "docs/remote.md"]) {
      expect([file, read(file).includes("zekiworks/agent-hub/stable/install.sh")]).toEqual([file, true]);
    }
    // the line people paste into a coding agent, on a line of its own
    expect(read("README.md").split("\n")).toContain("Install https://github.com/zekiworks/agent-hub/blob/stable/INSTALL.md");
    // main can describe options no release has yet; adding.md links the file a contributor edits there
    for (const file of ["README.md", "INSTALL.md", ...docs("docs")].filter((f) => f !== path.join("docs", "harnesses", "adding.md"))) {
      expect([file, /agent-hub\/(?:blob\/)?main\/(?:INSTALL\.md|install\.sh)/.test(read(file))]).toEqual([file, false]);
    }
  });

  test("the installer's REF_DEFAULT and DOCS", () => {
    const script = read("install.sh");
    expect(/^REF_DEFAULT="v([^"]+)"/m.exec(script)?.[1]).toBe(release);
    expect(/^DOCS=\S*\/blob\/v([\d.]+)/m.exec(script)?.[1]).toBe(release);
  });

  test("the README's upgrade notes", () => {
    const readme = read("README.md");
    expect(/Upgrading\? See the \[([\d.]+) notes\]\(docs\/releases\/v([\d.]+)\.md/.exec(readme)?.slice(1)).toEqual([release, release]);
  });

  test("the release's notes name what is new, for `agent-hub update` to list", async () => {
    using github = Bun.serve({ port: 0, fetch: (req) => new Response(Bun.file(path.join(ROOT, new URL(req.url).pathname.replace(`/v${release}/`, "/")))) });
    expect(await releaseHighlights({ site: "", raw: github.url.origin }, `v${release}`)).not.toEqual([]);
  });

  test("the plugins named after the Hub's release", () => {
    for (const file of [
      "packages/antigravity-plugin/package.json",
      "packages/antigravity-plugin/plugin.json",
      "packages/claude-plugin/package.json",
      "packages/copilot-plugin/package.json",
    ]) {
      expect([file, versionOf(file)]).toEqual([file, release]);
    }
  });
});
