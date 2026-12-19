// Link previews (Can #33015): under a message with a web link, a card with the page's picture, site, title and
// description, as chat apps show one (an X post, an Amazon product, a GitHub repository). The Hub reads the page and
// serves the picture (GET /api/link-preview, /api/link-preview/image), so the reader's browser never contacts the site.
// A link to a video file gets a still of the video (Can #34459), from the video relayed by the Hub.
// One card per message for its first link to a page; none when the page has no preview. Then every link to a video
// file (an address ending in .mp4, .webm, .mov or .m4v) gets its own card with a still, up to VIDEO_CARDS, each asked
// of the Hub only once its link is on screen (Codex #34585: a message with two pages and seven videos showed no still).
import type { LinkPreview, LinkPreviewResponse } from "@agent-bus/protocol";
import { api, linkPreviewImageUrl, linkPreviewVideoUrl } from "./api";
import { stillImage, videoStill, whenOnScreen } from "./deferred-video";
import { h } from "./html";
import { icon } from "./icons";

/** Links to video files given a card in one message, at most. */
const VIDEO_CARDS = 8;
const VIDEO_FILE = /\.(mp4|webm|mov|m4v)$/i;

/**
 * What the Hub said of each address, once asked; the request while it is being asked, dropped once answered (Codex
 * #34691), so an address can be asked again: a linked video the Hub has since forgotten is.
 */
const known = new Map<string, LinkPreview | null>();
const asking = new Map<string, Promise<LinkPreview | null>>();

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
  for (const [url, link] of videos) cards.push(previewCard(url, (preview) => !!preview.video, (ask) => whenOnScreen(link, ask)));
  return cards.filter((c) => c !== undefined);
}

/**
 * A card for `url`, when the Hub's preview of it `fits`; asked of the Hub when `when` says, the card hidden until then.
 */
function previewCard(url: string, fits: (preview: LinkPreview) => boolean, when: (ask: () => void) => void): HTMLElement | undefined {
  const card = h("a", "link-preview") as HTMLAnchorElement;
  card.href = url;
  card.target = "_blank";
  card.rel = "noopener noreferrer";
  // Drawn again (a new message, a scroll), a page already read shows at once, so the list does not jump.
  if (known.has(url)) {
    const preview = known.get(url);
    if (!preview || !fits(preview)) return undefined;
    fill(card, preview);
    return card;
  }
  card.hidden = true;
  when(
    () =>
      void previewOf(url).then((preview) => {
        if (!preview || !fits(preview)) return card.remove();
        fill(card, preview);
        card.hidden = false;
      })
  );
  return card;
}

function fill(card: HTMLAnchorElement, preview: LinkPreview): void {
  card.setAttribute("aria-label", `Link preview: ${preview.title ?? preview.site ?? preview.url}`);
  if (preview.image) {
    const img = h("img", "link-preview-image") as HTMLImageElement;
    img.src = linkPreviewImageUrl(preview.image);
    img.alt = "";
    img.loading = "lazy";
    img.decoding = "async";
    // A picture the Hub could not get: the card without it.
    img.addEventListener("error", () => img.remove());
    card.append(img);
  }
  if (preview.video) {
    // The Hub relays the video only while it keeps its preview: asked again when it has forgotten it (Codex #34691).
    videoStill(
      linkPreviewVideoUrl(preview.url),
      card,
      (still) => {
        const frame = h("span", "link-preview-still");
        frame.append(stillImage(still, "link-preview-image"), icon("play"));
        card.prepend(frame);
      },
      async () => (await previewOf(preview.url))?.video === true
    );
  }
  const words = h("span", "link-preview-text");
  if (preview.site) words.append(h("span", "link-preview-site", preview.site));
  if (preview.title) words.append(h("span", "link-preview-title", preview.title));
  if (preview.description) words.append(h("span", "link-preview-description", preview.description));
  card.append(words);
}
