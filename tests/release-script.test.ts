// scripts/release.ts (Can #50526): the release commit it prepares, and what it publishes, against a stand-in for GitHub.
import { afterEach, expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { prepare, publish, type PublishTo } from "../scripts/release";

const REPO = path.resolve(import.meta.dir, "..");
const OLD = (JSON.parse(readFileSync(path.join(REPO, "package.json"), "utf8")) as { version: string }).version;
const [major, minor] = OLD.split(".").map(Number) as [number, number];
const NEXT = `${major}.${minor + 1}.0`;
const TAG = `v${NEXT}`;

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const clean of cleanups.splice(0).reverse()) clean();
});

/** A copy of the files a release touches or its check reads, with `changes` as the changelog's Unreleased part. */
function checkout(changes: string): { dir: string; root: string } {
  const dir = mkdtempSync(path.join(tmpdir(), "release-script-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const root = path.join(dir, "work");
  for (const file of ["package.json", "install.sh", "README.md", "INSTALL.md", "CHANGELOG.md", "docs", ".github", "packages/server/src/release.ts", "tests/release-versions.test.ts"]) {
    cpSync(path.join(REPO, file), path.join(root, file), { recursive: true, filter: (from) => !from.startsWith(path.join(REPO, "docs", "media")) });
  }
  for (const plugin of ["antigravity", "claude", "copilot"]) {
    mkdirSync(path.join(root, `packages/${plugin}-plugin`), { recursive: true });
    for (const file of plugin === "antigravity" ? ["package.json", "plugin.json"] : ["package.json"]) cpSync(path.join(REPO, `packages/${plugin}-plugin/${file}`), path.join(root, `packages/${plugin}-plugin/${file}`));
  }
  const log = path.join(root, "CHANGELOG.md");
  const released = readFileSync(log, "utf8").replace(/^## Unreleased\n[\s\S]*?(?=^## )/m, "").replace("# Changelog\n", `# Changelog\n\n## Unreleased\n\n${changes}\n`);
  writeFileSync(log, released);
  return { dir, root };
}
const CHANGES = "- **Agents can sing.** Ask one for a song,\n  in any room.\n- A door no longer squeaks.\n";

test("prepare makes a commit the release check accepts, and drafts the notes from the changelog", () => {
  const { root } = checkout(CHANGES);
  prepare(root, NEXT, new Date(2027, 0, 4));
  const check = Bun.spawnSync([process.execPath, "test", "./tests/release-versions.test.ts"], { cwd: root, stderr: "pipe" });
  expect([check.exitCode, check.exitCode === 0 ? "" : check.stderr.toString()]).toEqual([0, ""]);
  const notes = readFileSync(path.join(root, `docs/releases/${TAG}.md`), "utf8");
  expect(notes).toContain("Released 4 January 2027.");
  expect(notes).toContain("## New\n\n- **Agents can sing.** Ask one for a song,\n  in any room.\n\n## Better and safer\n\n- A door no longer squeaks.\n\n## Upgrade\n");
  const upgrade = notes.slice(notes.indexOf("## Upgrade"));
  expect(upgrade).toContain(`**From ${OLD},**`);
  expect(upgrade).toContain(`git checkout --detach ${TAG}`);
  expect(readFileSync(path.join(root, "CHANGELOG.md"), "utf8")).toContain(`## ${NEXT} (2027-01-04)\n\nDetails: [docs/releases/${TAG}.md](docs/releases/${TAG}.md).\n\n- **Agents can sing.**`);
  expect(() => prepare(root, `${major}.${minor + 3}.0`, new Date())).toThrow(`is not the release after ${NEXT}`);
});

test("prepare changes nothing when there is nothing to release", () => {
  const { root } = checkout("");
  expect(() => prepare(root, NEXT, new Date())).toThrow("nothing to release");
  expect(readFileSync(path.join(root, "package.json"), "utf8")).toContain(`"version": "${OLD}"`);
});

test("publish waits for green checks, then tags, publishes and moves stable; stopped half way, it goes on", async () => {
  const { dir, root } = checkout(CHANGES);
  const origin = path.join(dir, "origin.git");
  const git = (...args: string[]): string => {
    const run = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "core.hooksPath=/dev/null", ...args], { cwd: root, stderr: "pipe" });
    if (run.exitCode !== 0) throw new Error(run.stderr.toString());
    return run.stdout.toString().trim();
  };
  git("init", "-q", "-b", "main");
  git("config", "user.name", "t");
  git("config", "user.email", "t@example.com");
  git("config", "core.hooksPath", "/dev/null");
  git("init", "-q", "--bare", origin);
  git("remote", "add", "origin", origin);
  const commit = (subject: string): string => {
    git("add", "-A");
    git("commit", "-q", "--allow-empty", "-m", subject);
    git("push", "-q", "origin", "main");
    return git("rev-parse", "HEAD");
  };
  const first = commit("before");
  git("push", "-q", "origin", `${first}:refs/heads/stable`);
  const onOrigin = (ref: string): string => git("ls-remote", origin, ref).split("\t")[0]!;

  let runs: Array<Record<string, unknown>> = [];
  /** Done once, when the release's notes are read for the last time. */
  let meanwhile: (() => void) | undefined;
  /** What an upload leaves behind: nothing, GitHub's empty "starter" file with an error, one cut short, or the file. */
  let upload: "refused" | "starter" | "cut" | "kept" = "refused";
  let assets = 0;
  let deleted = 0;
  let readFails = false;
  /** Done once, when a checksum is read back. */
  let onRead: (() => void) | undefined;
  const releases: Array<{ id: number; tag_name: string; draft: boolean; name: string; body: string; assets: Array<{ id: number; name: string; state: string; text: string }> }> = [];
  const github = Bun.serve({
    port: 0,
    fetch: async (req) => {
      const { pathname, searchParams } = new URL(req.url);
      if (pathname === "/api/actions/workflows/check.yml/runs") return Response.json({ workflow_runs: runs });
      if (pathname === "/api/releases" && req.method === "GET") return Response.json(releases);
      if (pathname === "/api/releases") {
        releases.push({ id: 7, assets: [], ...((await req.json()) as { tag_name: string; draft: boolean; name: string; body: string }) });
        return Response.json(releases.at(-1));
      }
      if (pathname === "/uploads/releases/7/assets") {
        const name = searchParams.get("name")!;
        if (releases[0]!.assets.some((a) => a.name === name)) return Response.json({ errors: [{ code: "already_exists" }] }, { status: 422 });
        const text = await req.text();
        if (upload !== "refused") releases[0]!.assets.push({ id: ++assets, name, state: upload === "starter" ? "starter" : "uploaded", text: upload === "starter" ? "" : upload === "cut" ? text.slice(0, 30) : text });
        return upload === "refused" || upload === "starter" ? new Response("try later", { status: 502 }) : Response.json(releases[0]!.assets.at(-1));
      }
      if (pathname.startsWith("/api/releases/assets/")) {
        const asset = releases[0]!.assets.find((a) => a.id === Number(pathname.split("/").at(-1)));
        if (req.method !== "DELETE") {
          onRead?.();
          onRead = undefined;
          return new Response(asset?.text, { status: readFails ? 503 : asset ? 200 : 404 });
        }
        deleted++;
        releases[0]!.assets = releases[0]!.assets.filter((a) => a !== asset);
        return new Response(null, { status: 204 });
      }
      if (pathname === "/api/releases/7") return Response.json(Object.assign(releases[0]!, await req.json()));
      const out = releases.find((r) => !r.draft);
      if (pathname === "/site/releases/latest") return new Response(null, { status: 302, headers: { Location: `/site/releases/tag/${out?.tag_name ?? `v${OLD}`}` } });
      if (pathname.startsWith("/site/releases/download/")) return new Response(out?.assets[0]?.text);
      if (pathname.endsWith(".md")) {
        meanwhile?.();
        meanwhile = undefined;
      }
      const raw = Bun.spawnSync(["git", "show", pathname.replace(/^\/raw\/([^/]+)\//, "$1:")], { cwd: root });
      return new Response(raw.stdout.toString(), { status: raw.exitCode === 0 ? 200 : 404 });
    },
  });
  cleanups.push(() => void github.stop(true));
  const at = (p: string): string => `http://127.0.0.1:${github.port}/${p}`;
  const to: PublishTo = { root, api: at("api"), uploads: at("uploads"), source: { site: at("site"), raw: at("raw") }, token: "t" };

  await expect(publish(to, NEXT)).rejects.toThrow(`no commit "Agent Hub ${NEXT}" on main`);
  prepare(root, NEXT, new Date());
  const release = commit(`Agent Hub ${NEXT}`);
  const later = commit(`Merged right after Agent Hub ${NEXT}`);
  const green = { head_sha: release, head_branch: "main", event: "push", status: "completed", conclusion: "success" };
  // The newest run counts, and only this commit's own on main.
  for (const not of [[], [{ ...green, conclusion: "failure" }, green], [{ ...green, status: "in_progress", conclusion: null }], [{ ...green, head_sha: first }], [{ ...green, event: "pull_request" }], [{ ...green, head_branch: "x" }]]) {
    runs = not;
    await expect(publish(to, NEXT)).rejects.toThrow(`not green on ${release}`);
  }
  runs = [green];
  git("push", "-q", "origin", `${later}:refs/heads/stable`);
  await expect(publish(to, NEXT)).rejects.toThrow("stable is not behind");
  git("push", "-q", "-f", "origin", `${first}:refs/heads/stable`);
  expect([onOrigin(`refs/tags/${TAG}`), releases.length]).toEqual(["", 0]);

  // A draft somebody else began is not made public.
  const theirs = { id: 7, tag_name: TAG, draft: true, name: `Agent Hub Beta (${NEXT})`, body: "Something else", assets: [] };
  releases.push(theirs);
  await expect(publish(to, NEXT)).rejects.toThrow("another title, text or files");
  expect([theirs.draft, onOrigin("refs/heads/stable")]).toEqual([true, first]);
  Object.assign(theirs, { draft: false });
  await expect(publish(to, NEXT)).rejects.toThrow("another title, text or files");
  releases.pop();
  // Whatever a failed upload leaves, the release stays a draft and stable where it was (zeki #50532).
  for (const [left, why] of [["refused", "502"], ["starter", "502"], ["starter", "502"], ["cut", "did not keep the checksums"]] as const) {
    upload = left;
    await expect(publish(to, NEXT)).rejects.toThrow(why);
    expect([left, releases.length, releases[0]!.draft, onOrigin("refs/heads/stable")]).toEqual([left, 1, true, first]);
  }

  // Nothing of somebody else's is replaced, and a failed read is no reason to (Codex #50538).
  const mine = releases[0]!.assets[0]!;
  const cut = mine.text;
  mine.text = "0".repeat(64) + "  install.sh\n";
  deleted = 0;
  await expect(publish(to, NEXT)).rejects.toThrow("checksums of something else");
  readFails = true;
  await expect(publish(to, NEXT)).rejects.toThrow("answered 503");
  readFails = false;
  expect([deleted, releases[0]!.draft, releases[0]!.assets]).toEqual([0, true, [mine]]);
  mine.text = cut;

  upload = "kept";
  // The tag moved while the checksum is read: the release stays a draft.
  onRead = () => git("push", "-q", "-f", "origin", `${later}:refs/tags/${TAG}`);
  await expect(publish(to, NEXT)).rejects.toThrow("was moved meanwhile");
  expect([releases[0]!.draft, onOrigin("refs/heads/stable")]).toEqual([true, first]);
  git("push", "-q", "-f", "origin", `refs/tags/${TAG}`);
  // The tag moved by somebody while it is published: stable does not follow it.
  meanwhile = () => git("push", "-q", "-f", "origin", `${later}:refs/tags/${TAG}`);
  await expect(publish(to, NEXT)).rejects.toThrow("was moved meanwhile");
  expect(onOrigin("refs/heads/stable")).toBe(first);
  git("push", "-q", "-f", "origin", `refs/tags/${TAG}`);
  expect(await publish(to, NEXT)).toBe(release);
  expect([onOrigin(`refs/tags/${TAG}^{}`), onOrigin("refs/heads/stable"), releases.length, releases[0]!.draft]).toEqual([release, release, 1, false]);
  expect(releases[0]!.body).toStartWith("Released ");
  expect(await publish(to, NEXT)).toBe(release);
  expect([releases.length, releases[0]!.assets.length]).toEqual([1, 1]);

  // Out with a checksum of something else: nothing is replaced under the people who may have it.
  releases[0]!.assets[0]!.text = "0".repeat(64) + "  install.sh\n";
  await expect(publish(to, NEXT)).rejects.toThrow("published with other checksums");
  expect(releases[0]!.assets[0]!.text).toStartWith("000");
  releases[0]!.assets = [];
  await expect(publish(to, NEXT)).rejects.toThrow("published without its checksums");
  expect(releases[0]!.assets).toEqual([]);
}, 30_000);
