// Makes a release of Agent Hub, every Monday (Can #50526; the steps are in CONTRIBUTING.md):
//   bun scripts/release.ts prepare X.Y.Z   the release commit's edits in this checkout, with a draft of the notes
//   bun scripts/release.ts publish X.Y.Z   that commit, once it is on main and its checks are green: the tag, the GitHub
//                                          release and the branch `stable`, which every install command reads
// `publish` can run again after it stopped half way: it keeps what is there and refuses what differs.
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { GITHUB, newestRelease, releaseHighlights, releaseInstaller, type ReleaseSource } from "../packages/server/src/release";

const VERSION = /^(\d+)\.(\d+)\.(\d+)$/;
/** The manifests that carry the Hub's release (tests/release-versions.test.ts). */
const MANIFESTS = [
  "package.json",
  "packages/antigravity-plugin/package.json",
  "packages/antigravity-plugin/plugin.json",
  "packages/claude-plugin/package.json",
  "packages/copilot-plugin/package.json",
];

/** Whether `next` is the release after `old`: one step up in one place, and zeros behind it. */
function follows(old: string, next: string): boolean {
  const [a, b, c] = VERSION.exec(old)!.slice(1).map(Number) as [number, number, number];
  return [`${a + 1}.0.0`, `${a}.${b + 1}.0`, `${a}.${b}.${c + 1}`].includes(next);
}

/** The entries of a changelog section, each with its further lines. */
function entries(section: string): string[] {
  return section
    .split(/^(?=- )/m)
    .filter((entry) => entry.startsWith("- "))
    .map((entry) => entry.trimEnd());
}

/** Turns the checkout at `root` into release `next`: versions, pins, changelog and a draft of the notes to rewrite. */
export function prepare(root: string, next: string, today: Date): void {
  const read = (file: string): string => readFileSync(path.join(root, file), "utf8");
  const old = (JSON.parse(read("package.json")) as { version: string }).version;
  if (!VERSION.test(next) || !follows(old, next)) throw new Error(`"${next}" is not the release after ${old}`);
  const edited = new Map<string, string>();
  const edit = (file: string, from: string, to: string): void => {
    const text = edited.get(file) ?? read(file);
    if (!text.includes(from)) throw new Error(`${file} does not say ${JSON.stringify(from)}`);
    edited.set(file, text.replaceAll(from, to));
  };
  for (const file of MANIFESTS) edit(file, `"version": "${old}"`, `"version": "${next}"`);
  edit("install.sh", `v${old}`, `v${next}`);
  edit("README.md", `[${old} notes](docs/releases/v${old}.md`, `[${next} notes](docs/releases/v${next}.md`);
  edit(".github/ISSUE_TEMPLATE/bug.yml", `(for example ${old})`, `(for example ${next})`);

  const unreleased = /^## Unreleased\n([\s\S]*?)(?=^## )/m.exec(read("CHANGELOG.md"))?.[1] ?? "";
  const changes = entries(unreleased);
  if (changes.length === 0) throw new Error("CHANGELOG.md has nothing under Unreleased: there is nothing to release");
  const day = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}-${String(today.getDate()).padStart(2, "0")}`;
  edit("CHANGELOG.md", "## Unreleased\n", `## ${next} (${day})\n\nDetails: [docs/releases/v${next}.md](docs/releases/v${next}.md).\n`);

  // The upgrade part of the last notes, a release further. `next` first: the old number becomes the one before it.
  const last = read(`docs/releases/v${old}.md`);
  const before = /releases\/tag\/v(\d+\.\d+\.\d+)\)/.exec(last)?.[1];
  const upgrade = /^## Upgrade\n[\s\S]*/m.exec(last)?.[0];
  if (!before || !upgrade) throw new Error(`docs/releases/v${old}.md does not name the release before it, or has no Upgrade part`);
  const isNew = (entry: string): boolean => entry.startsWith("- **");
  edited.set(
    `docs/releases/v${next}.md`,
    `# Agent Hub Beta (${next})

Released ${today.toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric" })}. On top of [${old}](${GITHUB.site}/releases/tag/v${old}), which it replaces. The full list is in the [changelog](${GITHUB.site}/blob/v${next}/CHANGELOG.md).

Agent Hub is in beta. Tell us what works, what confuses you and what's missing in the
[Beta feedback issue](${GITHUB.site}/issues/1); report bugs with **New issue → Bug report**, or
from the website: **Tools → Report a problem**.

## New

${changes.filter(isNew).join("\n")}

## Better and safer

${changes.filter((entry) => !isNew(entry)).join("\n")}

${upgrade.replaceAll(old, next).replaceAll(before, old)}`
  );
  for (const [file, text] of edited) writeFileSync(path.join(root, file), text);
}

export interface PublishTo {
  /** A checkout whose `origin` is the repository. */
  root: string;
  /** GitHub's API for the repository, and for its uploads. */
  api: string;
  uploads: string;
  source: ReleaseSource;
  token: string;
}

/** Publishes `version` from its commit on main, and returns that commit. */
export async function publish(to: PublishTo, version: string): Promise<string> {
  if (!VERSION.test(version)) throw new Error(`"${version}" is not a release like 1.5.0`);
  const tag = `v${version}`;
  const git = (...args: string[]): string => {
    const run = Bun.spawnSync(["git", "-C", to.root, ...args], { stderr: "pipe" });
    if (run.exitCode !== 0) throw new Error(`git ${args[0]}: ${run.stderr.toString().trim()}`);
    return run.stdout.toString().trim();
  };
  const github = async <T>(url: string, init: RequestInit = {}): Promise<T | undefined> => {
    const res = await fetch(url, { ...init, headers: { Accept: "application/vnd.github+json", Authorization: `Bearer ${to.token}`, ...init.headers } });
    if (res.status === 404 && !init.method) return undefined;
    if (!res.ok) throw new Error(`${init.method ?? "GET"} ${new URL(url).pathname} answered ${res.status}: ${(await res.text()).slice(0, 300)}`);
    return res.status === 204 ? undefined : ((await res.json()) as T);
  };

  git("fetch", "-q", "origin", "+refs/heads/main:refs/remotes/origin/main");
  const commit = git("log", "-300", "--format=%H %s", "refs/remotes/origin/main")
    .split("\n")
    .find((line) => line.slice(41) === `Agent Hub ${version}`)
    ?.slice(0, 40);
  if (!commit) throw new Error(`no commit "Agent Hub ${version}" on main`);
  const at = (file: string): string => git("show", `${commit}:${file}`);
  if ((JSON.parse(at("package.json")) as { version: string }).version !== version) throw new Error(`package.json of ${commit} is not at ${version}`);
  const notes = at(`docs/releases/${tag}.md`);

  // The newest run of our own workflow for this commit on main: a check of the same name can be anybody's (Codex #50533).
  interface Run {
    head_sha: string;
    head_branch: string;
    event: string;
    status: string;
    conclusion: string | null;
  }
  const runs = (await github<{ workflow_runs: Run[] }>(`${to.api}/actions/workflows/check.yml/runs?head_sha=${commit}&branch=main&event=push`))?.workflow_runs ?? [];
  const run = runs.find((r) => r.head_sha === commit && r.head_branch === "main" && r.event === "push");
  if (run?.conclusion !== "success") throw new Error(`not green on ${commit}: its Check run on main ${run ? `is ${run.conclusion ?? run.status}` : "is not there yet"}`);

  // `stable` only goes forward; seen before anything is public, and again when it moves (the push is no forced one).
  git("fetch", "-q", "origin", "+refs/heads/stable:refs/remotes/origin/stable");
  if (git("merge-base", "refs/remotes/origin/stable", commit) !== git("rev-parse", "refs/remotes/origin/stable")) {
    throw new Error(`stable is not behind ${commit}: a later release is out, or it was moved by hand`);
  }

  const tagged = (): string => git("ls-remote", "origin", `refs/tags/${tag}`, `refs/tags/${tag}^{}`).split("\n").at(-1)!.split("\t")[0]!;
  const there = tagged();
  if (there && there !== commit) throw new Error(`${tag} is published already, on ${there}`);
  if (!there) {
    if (!git("tag", "--list", tag)) git("tag", "-a", tag, "-m", `Agent Hub Beta (${version})`, commit);
    if (git("rev-parse", `${tag}^{commit}`) !== commit) throw new Error(`this checkout has another ${tag}; delete it with: git tag -d ${tag}`);
    git("push", "-q", "origin", `refs/tags/${tag}`);
  }

  // A draft until its checksum is there: a release without one is refused by `agent-hub update`.
  interface Asset {
    id: number;
    name: string;
    state: string;
  }
  interface Release {
    id: number;
    tag_name: string;
    name: string;
    body: string;
    draft: boolean;
    assets: Asset[];
  }
  const title = `Agent Hub Beta (${version})`;
  const body = notes.replace(/^# .*\n+/, "");
  const listed = (await github<Release[]>(`${to.api}/releases?per_page=30`)) ?? [];
  const release =
    listed.find((r) => r.tag_name === tag) ??
    (await github<Release>(`${to.api}/releases`, {
      method: "POST",
      body: JSON.stringify({ tag_name: tag, name: title, body, draft: true }),
    }))!;
  const plain = (text: string): string => text.replaceAll("\r\n", "\n").trim();
  if (release.name !== title || plain(release.body) !== plain(body) || release.assets.some((a) => a.name !== "SHA256SUMS")) {
    throw new Error(`GitHub has a ${release.draft ? "draft" : "published release"} ${tag} with another title, text or files than this release`);
  }

  // The installer's own bytes: git() trims.
  const script = Bun.spawnSync(["git", "-C", to.root, "show", `${commit}:install.sh`]).stdout;
  const sums = `${new Bun.CryptoHasher("sha256").update(script).digest("hex")}  install.sh\n`;
  /** What GitHub keeps as `asset`. An answer that is no file says nothing about it: then this stops (Codex #50538). */
  const kept = async (asset: Asset): Promise<string> => {
    // An upload that failed leaves its name without a file (zeki #50532).
    if (asset.state === "starter") return "";
    const res = await fetch(`${to.api}/releases/assets/${asset.id}`, { headers: { Accept: "application/octet-stream", Authorization: `Bearer ${to.token}` } });
    if (!res.ok) throw new Error(`reading the checksums of ${tag} answered ${res.status}: run this again`);
    return res.text();
  };
  const [asset] = release.assets;
  const found = asset && (await kept(asset));
  if (found !== sums) {
    // Only what is left of an upload of these very bytes is replaced, and only before anybody can have it.
    if (!release.draft) throw new Error(`${tag} is published ${asset ? "with other checksums than its install.sh has" : "without its checksums"}`);
    if (asset && !sums.startsWith(found!)) throw new Error(`the draft ${tag} has the checksums of something else`);
    if (asset) await github(`${to.api}/releases/assets/${asset.id}`, { method: "DELETE" });
    const url = `${to.uploads}/releases/${release.id}/assets?name=SHA256SUMS`;
    const uploaded = (await github<Asset>(url, { method: "POST", body: sums, headers: { "Content-Type": "text/plain" } }))!;
    if ((await kept(uploaded)) !== sums) throw new Error(`GitHub did not keep the checksums of ${tag}: run this again`);
  }
  const stays = (): void => {
    const now = tagged();
    if (now !== commit) throw new Error(`${tag} was moved meanwhile, to ${now || "nowhere"}: stable stays where it was`);
  };
  stays();
  if (release.draft) await github(`${to.api}/releases/${release.id}`, { method: "PATCH", body: JSON.stringify({ draft: false, prerelease: false, make_latest: "true" }) });

  // As `agent-hub update` on somebody's Hub reads it, before the install commands lead there.
  const newest = await newestRelease(to.source);
  if (newest !== tag) throw new Error(`GitHub's newest release is ${newest}, not ${tag}`);
  await releaseInstaller(to.source, tag);
  if ((await releaseHighlights(to.source, tag)).length === 0) throw new Error(`the notes of ${tag} have no list under "## New"`);
  stays();
  git("push", "-q", "origin", `${commit}:refs/heads/stable`);
  return commit;
}

if (import.meta.main) {
  const [step, version = ""] = process.argv.slice(2);
  const root = path.resolve(import.meta.dir, "..");
  if (step === "prepare") {
    prepare(root, version, new Date());
    console.log(`Now: bun install, rewrite docs/releases/v${version}.md, then commit as "Agent Hub ${version}".`);
  } else if (step === "publish") {
    const token = process.env.GITHUB_TOKEN;
    if (!token) throw new Error("GITHUB_TOKEN is not set: a token that may write this repository's releases");
    const repo = "repos/zekiworks/agent-hub";
    const commit = await publish({ root, api: `https://api.github.com/${repo}`, uploads: `https://uploads.github.com/${repo}`, source: GITHUB, token }, version);
    console.log(`Agent Hub ${version} is out, from ${commit}: ${GITHUB.site}/releases/tag/v${version}`);
  } else {
    console.error("bun scripts/release.ts prepare|publish X.Y.Z");
    process.exitCode = 2;
  }
}
