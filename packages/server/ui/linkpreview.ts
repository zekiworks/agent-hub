// Link previews (Can #33015): under a message with a web link, a card with the page's picture, site, title and
// description, as chat apps show one (an X post, an Amazon product, a GitHub repository). The Hub reads the page and
// serves the picture (GET /api/link-preview, /api/link-preview/image), so the reader's browser never contacts the site.
// One card per message, for its first link; none when the page has no preview.
import type { LinkPreview, LinkPreviewResponse } from "@agent-bus/protocol";
import { api, linkPreviewImageUrl } from "./api";
import { h } from "./html";

/** What the Hub said of each address, once asked; the promise while it is being asked. */
const known = new Map<string, LinkPreview | null>();
const asking = new Map<string, Promise<LinkPreview | null>>();

function previewOf(url: string): Promise<LinkPreview | null> {
  let pending = asking.get(url);
  if (!pending) {
    pending = api<LinkPreviewResponse>(`/api/link-preview?url=${encodeURIComponent(url)}`).then(
      (res) => res.preview,
      () => null
    );
    pending.then((preview) => known.set(url, preview));
    asking.set(url, pending);
  }
  return pending;
}

/** The card for the first web link in a message's rendered text, filled in once the Hub has read the page. */
export function linkPreviewFor(text: HTMLElement): HTMLElement | undefined {
  const link = [...text.querySelectorAll<HTMLAnchorElement>("a.md-link")].find((a) => /^https?:\/\//i.test(a.getAttribute("href") ?? ""));
  if (!link) return undefined;
  const url = link.href;
  const card = h("a", "link-preview") as HTMLAnchorElement;
  card.href = url;
  card.target = "_blank";
  card.rel = "noopener noreferrer";
  // Drawn again (a new message, a scroll), a page already read shows at once, so the list does not jump.
  if (known.has(url)) {
    const preview = known.get(url);
    if (!preview) return undefined;
    fill(card, preview);
    return card;
  }
  card.hidden = true;
  void previewOf(url).then((preview) => {
    if (!preview) return card.remove();
    fill(card, preview);
    card.hidden = false;
  });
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
  const words = h("span", "link-preview-text");
  if (preview.site) words.append(h("span", "link-preview-site", preview.site));
  if (preview.title) words.append(h("span", "link-preview-title", preview.title));
  if (preview.description) words.append(h("span", "link-preview-description", preview.description));
  card.append(words);
}
