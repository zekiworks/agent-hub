// Agent Hub's published releases (Can #39267), for `agent-hub update`: the newest one, what it brought, and its installer
// checked against the checksum published with it. Plain downloads from GitHub, no API (which allows 60 calls an hour per
// address); nothing about this Hub is sent.

export const RELEASES_SITE = "https://github.com/zekiworks/agent-hub";
const RAW = "https://raw.githubusercontent.com/zekiworks/agent-hub";
const TIMEOUT_MS = 20_000;
const TAG = /^v\d+\.\d+\.\d+$/;

/** Whether `tag` names a stable release ("v1.2.3"). */
export function isReleaseTag(tag: string): boolean {
  return TAG.test(tag);
}

// AGENT_HUB_RELEASES: a stand-in for GitHub, for the tests.
const site = (): string => process.env.AGENT_HUB_RELEASES || RELEASES_SITE;
const raw = (): string => (process.env.AGENT_HUB_RELEASES ? `${process.env.AGENT_HUB_RELEASES}/raw` : RAW);

async function get(url: string, redirect: "follow" | "manual" = "follow"): Promise<Response> {
  try {
    return await fetch(url, { redirect, signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (error) {
    throw new Error(`could not reach ${new URL(url).host} (${error instanceof Error ? error.message : String(error)})`);
  }
}

async function text(url: string): Promise<string> {
  const res = await get(url);
  if (!res.ok) throw new Error(`${url} answered ${res.status}`);
  return res.text();
}

/** The tag of the newest stable release: GitHub's "latest" page leads to it, never to a draft or a pre-release. */
export async function newestRelease(): Promise<string> {
  const res = await get(`${site()}/releases/latest`, "manual");
  const tag = res.headers.get("location")?.split("/").at(-1) ?? "";
  if (!isReleaseTag(tag)) throw new Error(`${site()}/releases/latest did not lead to a release (${res.status})`);
  return tag;
}

/** The page about release `tag`. */
export function releasePage(tag: string): string {
  return `${RELEASES_SITE}/releases/tag/${tag}`;
}

/** What release `tag` brought, in a few words each: the bold starts of the "New" list in its notes. */
export async function releaseHighlights(tag: string): Promise<string[]> {
  const notes = await text(`${raw()}/${tag}/docs/releases/${tag}.md`);
  const list = /^## New\n([\s\S]*?)(?=^## |(?![\s\S]))/m.exec(notes)?.[1] ?? "";
  return [...list.matchAll(/^- \*\*(.+?)\*\*/gm)].map((m) => m[1]!.replace(/[.:]$/, ""));
}

/** The installer of release `tag`, the bytes its SHA256SUMS names. */
export async function releaseInstaller(tag: string): Promise<string> {
  const [sums, script] = await Promise.all([text(`${site()}/releases/download/${tag}/SHA256SUMS`), text(`${raw()}/${tag}/install.sh`)]);
  const want = /^([0-9a-f]{64})\s+\*?install\.sh$/m.exec(sums)?.[1];
  if (!want) throw new Error(`the checksums of ${tag} do not name install.sh`);
  const got = new Bun.CryptoHasher("sha256").update(script).digest("hex");
  if (got !== want) throw new Error(`the installer of ${tag} is not the one published with it (sha256 ${got}, published ${want})`);
  return script;
}
