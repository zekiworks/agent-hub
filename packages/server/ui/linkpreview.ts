// Link previews (Can #33015): under a message with a web link, a card with the page's picture, site, title and
// description, as chat apps show one (an X post, an Amazon product, a GitHub repository). The Hub reads the page and
// serves the picture (GET /api/link-preview, /api/link-preview/image), so the reader's browser never contacts the site.
// A link to a video file gets a still of the video (Can #34459), from the video relayed by the Hub.
// One card per message for its first link to a page; none when the page has no preview. Then every link to a video
// file (an address ending in .mp4, .webm, .mov or .m4v) gets its own card with a still, up to VIDEO_CARDS, each asked
// of the Hub only once its link is on screen (Codex #34585: a message with two pages and seven videos showed no still).
// Under a video's card, Share and Download (Ümit #37690), as an attached video has: the whole video, through the Hub.
import type { LinkPreview, LinkPreviewResponse } from "@agent-bus/protocol";
import { api, linkPreviewImageUrl, linkPreviewVideoUrl, SESSION_KEY } from "./api";
import { stillImage, videoStill, whenOnScreen } from "./deferred-video";
import { fileReplacesApp, growInPlace } from "./dom";
import { copyVideoLinkButton } from "./file-copy";
import { shareFileButton } from "./file-share";
import { errorText } from "./format";
import { h } from "./html";
import { icon, setIcon } from "./icons";

/** Links to video files given a card in one message, at most. */
const VIDEO_CARDS = 8;
const VIDEO_FILE = /\.(mp4|webm|mov|m4v)$/i;
/** What a linked video file is, by its ending: the kind the file shared or saved says it is. */
const VIDEO_TYPES: Record<string, string> = { mp4: "video/mp4", webm: "video/webm", mov: "video/quicktime", m4v: "video/x-m4v" };

/**
 * What the Hub said of each address, once asked; the request while it is being asked, dropped once answered (Codex
 * #34691), so an address can be asked again: a linked video the Hub has since forgotten is.
 */
const known = new Map<string, LinkPreview | null>();
const asking = new Map<string, Promise<LinkPreview | null>>();

/**
 * Each preview picture's size, by its address, once it has loaded: a card with a picture not read yet waits for it, as
 * the picture decides the card's height; drawn again, the card has its shape at once.
 */
const sizes = new Map<string, { width: number; height: number }>();
/**
 * When a picture last could not be had: for a while its cards do without, neither waiting for it at every drawing nor
 * growing when it comes after all (Codex #40076). Then it is asked for as a new one.
 */
const failed = new Map<string, number>();
const FAILED_FOR_MS = 10 * 60_000;
/** A picture at least this wide and this much wider than tall is shown whole, across the card (Can #40066). */
const WIDE_FROM = 400;
const WIDE_RATIO = 1.5;

/** What the Hub says of `url` now (one request for all who ask meanwhile), kept in `known`. */
function previewOf(url: string): Promise<LinkPreview | null> {
  let pending = asking.get(url);
  if (!pending) {
    pending = api<LinkPreviewResponse>(`/api/link-preview?url=${encodeURIComponent(url)}`)
      .then(
        (res) => res.preview,
        () => null
      )
      .then((preview) => {
        known.set(url, preview);
        asking.delete(url);
        return preview;
      });
    asking.set(url, pending);
  }
  return pending;
}

/**
 * The cards for a message's rendered text, each filled in once the Hub has read its link: the first page link's, then
 * one for each video file linked, each once.
 */
export function linkPreviewsFor(text: HTMLElement): HTMLElement[] {
  const links = new Map<string, HTMLAnchorElement>();
  for (const a of text.querySelectorAll<HTMLAnchorElement>("a.md-link")) {
    // The address as the browser read it (Codex #34691): markdown links text such as a port past 65535 as written, and
    // an address that does not parse has no protocol here, so it gets no card instead of stopping the whole list.
    if (/^https?:\/\//i.test(a.getAttribute("href") ?? "") && /^https?:$/.test(a.protocol) && !links.has(a.href)) links.set(a.href, a);
  }
  const isVideo = (url: string) => VIDEO_FILE.test(links.get(url)!.pathname);
  const page = [...links.keys()].find((url) => !isVideo(url));
  const cards = page ? [previewCard(page, () => true, (ask) => ask())] : [];
  const videos = [...links].filter(([url]) => isVideo(url)).slice(0, VIDEO_CARDS);
  for (const [url, link] of videos) cards.push(previewCard(url, (preview) => !!preview.video, (ask) => whenOnScreen(link, ask), true));
  return cards.filter((c) => c !== undefined);
}

/**
 * A card for `url`, when the Hub's preview of it `fits`; asked of the Hub when `when` says, the card hidden until then.
 * A `video` card has Share and Download under it.
 */
function previewCard(url: string, fits: (preview: LinkPreview) => boolean, when: (ask: () => void) => void, video = false): HTMLElement | undefined {
  const card = h("a", "link-preview") as HTMLAnchorElement;
  card.href = url;
  card.target = "_blank";
  card.rel = "noopener noreferrer";
  // A video's Share and Download sit beside its card, not in it: a button inside a link is not a button of its own.
  const shown = video ? h("div", "link-preview-video") : card;
  if (video) shown.append(card);
  /** Fills the card in and shows it: at once, or when its picture has come. */
  const show = (preview: LinkPreview, late = false) => {
    const picture = fill(card, preview);
    if (video) shown.append(videoActions(preview));
    const appear = () => growInPlace(shown, () => (shown.hidden = false));
    shown.hidden = late || picture !== undefined;
    if (picture) void picture.then(appear);
    else if (late) appear();
  };
  // Drawn again (a new message, a scroll), a page already read shows at once, so the list does not jump.
  if (known.has(url)) {
    const preview = known.get(url);
    if (!preview || !fits(preview)) return undefined;
    show(preview);
    return shown;
  }
  shown.hidden = true;
  when(
    () =>
      void previewOf(url).then((preview) => {
        if (!preview || !fits(preview)) return shown.remove();
        show(preview, true);
      })
  );
  return shown;
}

/**
 * The whole of a linked video, through the Hub (`whole`, link-preview.ts): never from its site, never a part of it, so a
 * cut answer is an error and not a shorter video. When the Hub has forgotten the link (404), it is asked of it again once.
 * Asked with the session, as the page's own requests are, not the file key (review of Ümit #37690): the Hub fetches a
 * whole video for a signed-in page alone, never for an address that carries the key.
 */
async function wholeVideo(link: string, url: string): Promise<Blob> {
  const get = () => fetch(url, { headers: { Authorization: `Bearer ${localStorage.getItem(SESSION_KEY) ?? ""}` } });
  let res = await get();
  if (res.status === 404 && (await previewOf(link))?.video) res = await get();
  if (res.status === 413) throw new Error("it is larger than 50 MB, more than Agent Hub fetches to share or save. Open its link instead.");
  if (res.status === 503) throw new Error("Agent Hub is fetching other videos right now. Try again in a moment.");
  if (res.status !== 200) throw new Error(`its site did not give it to Agent Hub (HTTP ${res.status}).`);
  const length = Number(res.headers.get("x-video-length"));
  let blob: Blob;
  try {
    blob = await res.blob();
  } catch {
    throw new Error("it stopped coming before its end. Nothing was saved.");
  }
  if (blob.size !== length) throw new Error(`only ${blob.size} of its ${length} bytes came. Nothing was saved.`);
  return blob;
}

/**
 * Share and Download under a linked video's card (Ümit #37690: demo films posted as links could not be sent on or saved
 * from a phone, as an attached video can). Share is an attached file's (file-share.ts), where the browser shares files;
 * Download saves the video. Both fetch it whole through the Hub, as the card's still does, so the reader's browser does
 * not contact the site, and its private address is never what is shared.
 */
function videoActions(preview: LinkPreview): HTMLElement {
  const at = new URL(preview.url);
  let name = at.pathname.split("/").pop()!;
  try {
    name = decodeURIComponent(name);
  } catch {
    // Kept as written.
  }
  const file = { name, mimeType: VIDEO_TYPES[VIDEO_FILE.exec(at.pathname)![1]!.toLowerCase()]! };
  const url = `/api/link-preview/video?url=${encodeURIComponent(preview.url)}&whole`;
  const whole = () => wholeVideo(preview.url, url);
  const share = shareFileButton(file, url, "card", whole);
  const download = h("button", "link-video-btn");
  download.type = "button";
  const draw = (loading: boolean) => {
    const label = loading ? "Getting the file…" : "Download";
    // In words beside the icon, as Share: a phone has no hover to show a title.
    setIcon(download, "download", label);
    download.title = loading ? label : `Download ${name}`;
    download.setAttribute("aria-label", loading ? label : `Download ${name}`);
    download.disabled = loading;
  };
  draw(false);
  download.addEventListener("click", async (event) => {
    event.stopPropagation();
    // In a phone's Home Screen app a download replaces the app with a file screen that has no way back (keepInApp, file-share.ts):
    // the share sheet, with Save Video, instead.
    if (fileReplacesApp() && share) return share.click();
    draw(true);
    try {
      const saved = h("a");
      saved.href = URL.createObjectURL(await whole());
      saved.download = name;
      saved.click();
      // Long after the browser has taken the file.
      setTimeout(() => URL.revokeObjectURL(saved.href), 60_000);
    } catch (error) {
      alert(`Could not download ${name}: ${errorText(error)}`);
    } finally {
      draw(false);
    }
  });
  const row = h("div", "link-preview-actions");
  if (share) row.append(share);
  row.append(download, copyVideoLinkButton(preview.url));
  return row;
}

/** Draws `preview` in `card`. The promise, when there is one, is for its picture: loaded, or found not to load. */
function fill(card: HTMLAnchorElement, preview: LinkPreview): Promise<void> | undefined {
  card.setAttribute("aria-label", `Link preview: ${preview.title ?? preview.site ?? preview.url}`);
  const picture = preview.image ? addPicture(card, preview.image) : undefined;
  if (preview.video) {
    // The Hub relays the video only while it keeps its preview: asked again when it has forgotten it (Codex #34691).
    videoStill(
      linkPreviewVideoUrl(preview.url),
      card,
      (still) => {
        const frame = h("span", "link-preview-still");
        frame.append(stillImage(still, "link-preview-image"), icon("play"));
        growInPlace(card, () => card.prepend(frame));
      },
      async () => (await previewOf(preview.url))?.video === true
    );
  }
  const words = h("span", "link-preview-text");
  if (preview.site) words.append(h("span", "link-preview-site", preview.site));
  if (preview.title) words.append(h("span", "link-preview-title", preview.title));
  if (preview.description) words.append(h("span", "link-preview-description", preview.description));
  card.append(words);
  return picture;
}

function addPicture(card: HTMLAnchorElement, address: string): Promise<void> | undefined {
  if (Date.now() - (failed.get(address) ?? -Infinity) < FAILED_FOR_MS) return undefined;
  const img = h("img", "link-preview-image") as HTMLImageElement;
  img.alt = "";
  img.decoding = "async";
  const shape = ({ width, height }: { width: number; height: number }) => {
    const wide = width >= WIDE_FROM && width >= height * WIDE_RATIO;
    card.classList.toggle("wide", wide);
    // Its height is kept while it is drawn again.
    img.style.aspectRatio = wide ? `${width} / ${height}` : "";
  };
  const size = sizes.get(address);
  if (size) shape(size);
  const { promise, resolve } = Promise.withResolvers<void>();
  img.addEventListener("load", () => {
    const now = { width: img.naturalWidth, height: img.naturalHeight };
    sizes.set(address, now);
    failed.delete(address);
    shape(now);
    resolve();
  });
  // A picture the Hub could not get: the card without it.
  img.addEventListener("error", () => {
    sizes.delete(address);
    failed.set(address, Date.now());
    card.classList.remove("wide");
    img.remove();
    resolve();
  });
  img.src = linkPreviewImageUrl(address);
  card.append(img);
  return size ? undefined : promise;
}
