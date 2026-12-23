// Agent Hub's published releases (Can #39267), for `agent-hub update`: the newest one, what it brought, and its installer
// checked against the checksum published with it. Plain downloads from GitHub, no API (which allows 60 calls an hour per
// address); nothing about this Hub is sent.

/** Where releases come from: the command always uses GITHUB; only tests hand in another. */
export interface ReleaseSource {
  site: string;
  /** The files of a release, under RAW/TAG/. */
  raw: string;
  /** The git repository its installer takes the release from, when not the installer's own default. */
  repo?: string;
}
export const GITHUB: ReleaseSource = { site: "https://github.com/zekiworks/agent-hub", raw: "https://raw.githubusercontent.com/zekiworks/agent-hub" };
const TIMEOUT_MS = 20_000;
const TAG = /^v\d+\.\d+\.\d+$/;

/** Whether `tag` names a stable release ("v1.2.3"). */
export function isReleaseTag(tag: string): boolean {
  return TAG.test(tag);
}

async function get(url: string, redirect: "follow" | "manual" = "follow"): Promise<Response> {
  try {
    return await fetch(url, { redirect, signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (error) {
    throw new Error(`could not reach ${new URL(url).host} (${error instanceof Error ? error.message : String(error)})`);
  }
}

async function file(url: string): Promise<Response> {
  const res = await get(url);
  if (!res.ok) throw new Error(`${url} answered ${res.status}`);
  return res;
}

/** The tag of the newest stable release: GitHub's "latest" page leads to it, never to a draft or a pre-release. */
export async function newestRelease({ site }: ReleaseSource): Promise<string> {
  const res = await get(`${site}/releases/latest`, "manual");
  const tag = /\/releases\/tag\/([^/]+)$/.exec(res.headers.get("location") ?? "")?.[1] ?? "";
  if (!isReleaseTag(tag)) throw new Error(`${site}/releases/latest did not lead to a release (${res.status})`);
  return tag;
}

/** The page about release `tag`. */
export function releasePage(tag: string): string {
  return `${GITHUB.site}/releases/tag/${tag}`;
}

/** What release `tag` brought, in a few words each: the bold starts of the "New" list in its notes. */
export async function releaseHighlights({ raw }: ReleaseSource, tag: string): Promise<string[]> {
  const notes = await (await file(`${raw}/${tag}/docs/releases/${tag}.md`)).text();
  const list = /^## New\n([\s\S]*?)(?=^## |(?![\s\S]))/m.exec(notes)?.[1] ?? "";
  return [...list.matchAll(/^- \*\*(.+?)\*\*/gm)].map((m) => m[1]!.replace(/[.:]$/, ""));
}

/** The installer of release `tag`: the very bytes its SHA256SUMS names, and one that installs `tag`. */
export async function releaseInstaller({ site, raw }: ReleaseSource, tag: string): Promise<Uint8Array> {
  const [sums, script] = await Promise.all([
    file(`${site}/releases/download/${tag}/SHA256SUMS`).then((res) => res.text()),
    file(`${raw}/${tag}/install.sh`).then((res) => res.bytes()),
  ]);
  const want = /^([0-9a-f]{64})\s+\*?install\.sh$/m.exec(sums)?.[1];
  if (!want) throw new Error(`the checksums of ${tag} do not name install.sh`);
  const got = new Bun.CryptoHasher("sha256").update(script).digest("hex");
  if (got !== want) throw new Error(`the installer of ${tag} is not the one published with it (sha256 ${got}, published ${want})`);
  const pin = /^REF_DEFAULT="([^"]*)"$/m.exec(new TextDecoder().decode(script))?.[1];
  if (pin !== tag) throw new Error(`the installer of ${tag} installs ${pin ?? "no release it names"}, not ${tag}`);
  return script;
}
