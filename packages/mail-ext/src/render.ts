// An agent's mail as people read it (Can #36773): its Markdown rendered to HTML by marked, with a plain-text
// alternative, its images inline and its other files attached, and the bridge's footer last in both. What the agent
// wrote never adds markup of its own: raw HTML in its text is shown as text, a link goes only to http(s) or mailto,
// and no picture is loaded from anywhere (a remote image is a tracker): images are the mail's own files, shown by
// cid, and a remote one becomes a link.
import { Marked, type Tokens } from "marked";

export interface MailFile {
  name: string;
  mimeType: string;
  content: Buffer;
}

export interface RenderedMail {
  html: string;
  text: string;
  attachments: Array<{ filename: string; content: Buffer; contentType: string; cid?: string }>;
}

/** Shown inline: pictures every mail program draws and none runs (SVG can carry scripts: attached instead). */
const INLINE_TYPES: Record<string, true> = { "image/png": true, "image/jpeg": true, "image/gif": true, "image/webp": true };

export function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

/** A link's target when it is one people may follow from a mail: http(s) or mailto, else undefined. */
function safeHref(href: string): string | undefined {
  const trimmed = href.trim();
  return /^(https?:\/\/|mailto:)/i.test(trimmed) ? trimmed : undefined;
}

/**
 * "— Sent by @alpha from Team Hub": who sent it, from the Hub's request, never from the agent's text; `hubName` is the
 * sender name of Email settings (Can #37896).
 */
export function footer(agent: string, hubName: string): string {
  return `— Sent by @${agent} from ${hubName}`;
}

/**
 * `text` (Markdown) of `agent`, with `files`: the HTML and text a mail carries, and its attachments. An image the text
 * names by its file name (`![chart](chart.png)`) is shown there (the first file of that name; the Hub and the bridge
 * take no two of one name); the other images follow the text; other files are attached. Each image has a cid of its
 * own, by its place among the files (Codex #36792), at `domain` (the sending address's).
 */
export function renderMail(agent: string, text: string, files: readonly MailFile[], hubName: string, domain: string): RenderedMail {
  const cids = files.map((f, i) => (INLINE_TYPES[f.mimeType.toLowerCase()] === true ? `img${i + 1}.${crypto.randomUUID()}@${domain}` : undefined));
  const shown = new Set<number>();
  const image = (cid: string, alt: string) => `<img src="cid:${escapeHtml(cid)}" alt="${escapeHtml(alt)}" style="max-width:100%;height:auto">`;
  const marked = new Marked({ gfm: true, breaks: true, async: false });
  marked.use({
    renderer: {
      // Raw HTML, a block or a tag in a line, is what the agent typed: shown as text.
      html({ text }: Tokens.HTML | Tokens.Tag) {
        return escapeHtml(text);
      },
      link({ href, title, tokens }: Tokens.Link) {
        const inner = this.parser.parseInline(tokens);
        const target = safeHref(href);
        if (!target) return inner;
        return `<a href="${escapeHtml(target)}"${title ? ` title="${escapeHtml(title)}"` : ""}>${inner}</a>`;
      },
      image({ href, text }: Tokens.Image) {
        let name = href.trim();
        try {
          name = decodeURIComponent(name);
        } catch {
          // Not percent-encoded: the name as written.
        }
        const i = files.findIndex((f, at) => f.name === name && cids[at] !== undefined);
        if (i >= 0) {
          shown.add(i);
          return image(cids[i]!, text || name);
        }
        const target = safeHref(href);
        return target ? `<a href="${escapeHtml(target)}">${escapeHtml(text || target)}</a>` : escapeHtml(text);
      },
    },
  });
  const body = marked.parse(text) as string;
  const rest = files.flatMap((f, i) => (cids[i] !== undefined && !shown.has(i) ? [`<p>${image(cids[i], f.name)}</p>`] : []));
  const sign = footer(agent, hubName);
  const html =
    `<!doctype html><html><head><meta charset="utf-8"></head>` +
    `<body style="font-family:-apple-system,'Segoe UI',Helvetica,Arial,sans-serif;font-size:15px;line-height:1.5;color:#1f2328">` +
    `${body}${rest.join("")}` +
    `<hr style="border:0;border-top:1px solid #d1d9e0;margin:24px 0 8px"><p style="color:#59636e;font-size:13px;margin:0">${escapeHtml(sign)}</p>` +
    `</body></html>`;
  return {
    html,
    text: `${text.trimEnd()}\n\n${sign}\n`,
    attachments: files.map((f, i) => ({ filename: f.name, content: f.content, contentType: f.mimeType, ...(cids[i] ? { cid: cids[i] } : {}) })),
  };
}
