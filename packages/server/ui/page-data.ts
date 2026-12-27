// An opened page that is filled from JSON files (Can #45233: "an html file that populates the content from json files"): it
// names files published beside it, and hears what is in them, once it has loaded and again whenever one of them changes. So
// the page stays as its reader has it, and only its numbers change:
//   <meta name="agent-hub-data" content="results.json">      in its head, one for each file
//   {type: "agent-hub:data", name, data, updatedAt}          to the page; or {type, name, error}
// A page may send what it knows anywhere, so it gets only what its own publisher published there, too: a stranger's page
// opened in a room would else carry off that room's files.
import type { FileRef, PublishedName } from "@agent-bus/protocol";
import { fileUrl } from "./api";
import type { FileView } from "./files";
import { forgetSeen, inSight, metasOf, whenSeen } from "./follow";
import { publishedNow, sameName } from "./published";

const MAX_NAMES = 10;
const MAX_BYTES = 10 * 1024 * 1024;

/** What a page is told of one of its files, the one it `is`: a file's id, or why there is none. */
interface Held {
  is: string;
  /** Fails when it is to be asked for again. */
  said: Promise<{ data: unknown; updatedAt: string } | { error: string }>;
}
interface Feed {
  frame: HTMLIFrameElement;
  conversationId: string;
  /** The page's own file, and who published it, once that is known: it stays theirs when another takes its place. */
  file: string;
  by?: Set<string>;
  names: string[];
  held: Map<string, Held>;
  /** Counts the page's starts. */
  start: number;
}
/** Of the pages that have loaded; one taken out of the document loads again when it is put back. */
const feeds = new Set<Feed>();

/** Lets the page in `view`, of `file`, have the files it names in the conversation it is opened from. */
export function feedPage<View extends FileView>(view: View, file: FileRef, conversationId: string | undefined): View {
  if (conversationId === undefined) return view;
  void view.loaded.then(
    (text) => {
      const names = text === undefined ? [] : [...new Set(metasOf(text, "agent-hub-data"))].filter(Boolean).slice(0, MAX_NAMES);
      const frame = view.element.querySelector<HTMLIFrameElement>("iframe.doc-frame");
      if (names.length === 0 || !frame) return;
      const feed: Feed = { frame, conversationId, file: file.id, names, held: new Map(), start: 0 };
      frame.addEventListener("load", () => {
        feed.start++;
        feeds.add(feed);
        for (const [name, held] of feed.held) void tell(feed, name, held);
        bring(feed);
        whenSeen(frame, () => bring(feed));
      });
    },
    // Said in the view.
    () => undefined
  );
  return view;
}

/** The published files of `conversationId` are known anew: the pages in sight that name some of them get those that changed. */
export function feedPublished(conversationId: string): void {
  for (const feed of [...feeds]) {
    if (!feed.frame.isConnected) {
      feeds.delete(feed);
      forgetSeen(feed.frame);
    } else if (feed.conversationId === conversationId && inSight(feed.frame)) bring(feed);
  }
}

/** Whether a page in sight names files published in `conversationId`. */
export function fedInSight(conversationId: string): boolean {
  return [...feeds].some((feed) => feed.conversationId === conversationId && inSight(feed.frame));
}

/** Tells `feed`'s page what it was not told yet. While the list is being asked for, feedPublished comes with it. */
function bring(feed: Feed): void {
  const list = publishedNow(feed.conversationId);
  if (!list) return;
  const by = new Set(list.flatMap(({ versions }) => versions.filter(({ file }) => file.id === feed.file).map(({ publishedBy }) => publishedBy)));
  if (by.size > 0) feed.by = by;
  for (const name of feed.names) {
    const found = find(feed, name, list);
    const is = "error" in found ? found.error : found.file.id;
    if (feed.held.get(name)?.is === is) continue;
    // Another page may have it already: the one this one takes the place of.
    const known = [...feeds].map((other) => other.held.get(name)).find((held) => held?.is === is);
    const held = known ?? { is, said: "error" in found ? Promise.resolve(found) : read(name, found.file, found.at) };
    feed.held.set(name, held);
    void tell(feed, name, held);
  }
}

function find({ by }: Feed, name: string, list: PublishedName[]): { file: FileRef; at: number } | { error: string } {
  if (!by) return { error: "This page gets no data: it is not published in this conversation." };
  const version = list.find((published) => sameName(published.name, name))?.versions[0];
  if (!version) return { error: `${name} is not published in this conversation.` };
  if (!by.has(version.publishedBy)) return { error: `${name} was published by @${version.publishedBy}, who did not publish this page.` };
  if (version.file.size > MAX_BYTES) return { error: `${name} is larger than ${MAX_BYTES / 1024 / 1024} MB.` };
  return { file: version.file, at: version.updatedAt ?? version.publishedAt };
}

async function read(name: string, file: FileRef, at: number): Promise<{ data: unknown; updatedAt: string } | { error: string }> {
  const res = await fetch(fileUrl(file.id));
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const text = await res.text();
  try {
    return { data: JSON.parse(text) as unknown, updatedAt: new Date(at).toISOString() };
  } catch {
    return { error: `${name} is not JSON.` };
  }
}

async function tell(feed: Feed, name: string, held: Held): Promise<void> {
  const { start } = feed;
  const said = await held.said.catch(() => undefined);
  // The page has started again since, or a newer file is on its way.
  if (feed.start !== start || feed.held.get(name) !== held) return;
  if (!said) feed.held.delete(name);
  feed.frame.contentWindow?.postMessage({ type: "agent-hub:data", name, ...(said ?? { error: `${name} could not be loaded.` }) }, "*");
}
