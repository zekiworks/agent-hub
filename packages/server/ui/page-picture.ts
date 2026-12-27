// An opened HTML file as a picture of what it shows (Ümit #44944: "the image cannot be copied and cannot be shared"): the
// chosen tab, the opened details, the filter; the whole page from top to bottom, at the width it is shown.
//
// Its frame is a stranger's and closed to this window, so the page is drawn inside it, by `answerWithPicture`, which is put
// into every page and runs before the page's own scripts. What comes back is the stranger's word all the same: one answer a
// request, in time, not too large, decoded here as a picture and written anew. A page that breaks our script has no picture.
import { redrawn } from "./image-copy";

/** The iPhone draws nothing larger on a canvas; every other browser takes more. */
const MAX_PIXELS = 16_777_216;
/** No side longer than this: the least any browser takes. */
const MAX_SIDE = 32_767;
const MAX_BYTES = 48 * 1024 * 1024;
/** How long the page may take to draw itself. */
const DRAW_MS = 5000;
/** A page still loading something by then is asked all the same. */
const LOAD_MS = 2000;

const after = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

/** When the page in a frame is there to be asked. */
const loads = new WeakMap<HTMLIFrameElement, Promise<unknown>>();

/** Shows page `text` in `frame`, from its start. */
export function showPage(frame: HTMLIFrameElement, text: string): void {
  loads.set(frame, new Promise((done) => frame.addEventListener("load", done, { once: true })));
  frame.srcdoc = withDrawer(text);
}

/**
 * Page `text` with our script as the first thing in its head. What the page wrote before that stays before it, or the
 * browser would drop its DOCTYPE and what its <html> and <head> say. The script takes itself out again, so the page's own
 * find the document as it was written.
 */
function withDrawer(text: string): string {
  const attributes = String.raw`(?:[\t\n\f\r ]+[^\t\n\f\r "'<>/=]+(?:[\t\n\f\r ]*=[\t\n\f\r ]*(?:"[^"]*"|'[^']*'|[^\t\n\f\r "'=<>\x60]+))?)*[\t\n\f\r ]*`;
  // An <?xml …?> there is a comment to HTML.
  const between = String.raw`(?:[\t\n\f\r ]|<!--(?:-?>|[^]*?--!?>)|<\?[^>]*>)*`;
  const start = new RegExp(`^${between}(?:<!doctype[^>]*>${between})?(?:<html${attributes}>${between})?(?:<head${attributes}>)?`, "i").exec(text)![0].length;
  return `${text.slice(0, start)}<script>(${answerWithPicture})(${MAX_PIXELS},${MAX_SIDE})</script>${text.slice(start)}`;
}

export interface PagePicture {
  png: Blob;
  /** The page is too long for one picture: its first part. */
  cut: boolean;
}

/** The page in `frame` as a PNG; fails when it does not give one. */
export async function pagePicture(frame: HTMLIFrameElement): Promise<PagePicture> {
  await Promise.race([loads.get(frame), after(LOAD_MS)]);
  // The answer has a way of its own: no other window can give it, and closed, a late or second one goes nowhere.
  const { port1: mine, port2: theirs } = new MessageChannel();
  try {
    const answer = await Promise.race([
      new Promise<unknown>((done) => {
        mine.onmessage = ({ data }) => done(data);
        frame.contentWindow?.postMessage({ type: "agent-hub:picture" }, "*", [theirs]);
      }),
      after(DRAW_MS),
    ]);
    const { png, cut } = (answer ?? {}) as { png?: unknown; cut?: unknown };
    if (!(png instanceof ArrayBuffer) || png.byteLength > MAX_BYTES || !fits(png)) throw new Error("The page gave no picture");
    return { png: await redrawn(new Blob([png], { type: "image/png" })), cut: cut === true };
  } finally {
    mine.close();
  }
}

/** Whether `bytes` begin as a PNG of a size that can be drawn: read before it is unpacked, which a few bytes can make huge. */
function fits(bytes: ArrayBuffer): boolean {
  if (bytes.byteLength < 24) return false;
  const head = new DataView(bytes);
  const [width, height] = [head.getUint32(16), head.getUint32(20)];
  return head.getUint32(0) === 0x89504e47 && head.getUint32(12) === 0x49484452 && width * height <= MAX_PIXELS && Math.max(width, height) <= MAX_SIDE;
}

/**
 * Runs in the page, as text: it can use nothing from outside itself. Asked by the window around it, it draws a copy of the
 * document, with the page's own style sheets, as the inside of an SVG picture, and answers with that as a PNG. Such a
 * picture runs no scripts and loads nothing, so whatever the page got from elsewhere is in the copy or is left out.
 */
function answerWithPicture(maxPixels: number, maxSide: number): void {
  document.currentScript!.remove();
  const names = /^(?!xmlns$)[a-z_][\w.-]*$/i;
  /** The pictures in the page's CSS. */
  const inStyles = new Set<string>();
  /** What had the focus here last: gone from it when another page took it, and given back when asked (focus-guard.ts). */
  let focused: EventTarget | null = null;
  addEventListener("focusin", ({ target }) => (focused = target), true);
  // Left by the reader, with a press beside it: a moment later the page still has the focus, not when it was taken (Codex #45088).
  addEventListener("focusout", () => setTimeout(() => document.hasFocus() && document.activeElement === document.body && (focused = null)), true);
  addEventListener(
    "message",
    (event) => {
      if (event.source !== parent || !/^agent-hub:(picture|focus)$/.test(event.data?.type)) return;
      // Not a message for the page.
      event.stopImmediatePropagation();
      if (event.data.type === "agent-hub:focus") {
        if (document.activeElement === document.body && focused instanceof HTMLElement) focused.focus({ preventScroll: true });
        return;
      }
      const port = event.ports[0]!;
      draw().then(
        (answer) => port.postMessage(answer, [answer.png]),
        () => port.postMessage(undefined)
      );
    },
    true
  );

  async function draw(): Promise<{ png: ArrayBuffer; cut: boolean }> {
    const root = document.documentElement;
    const [width, full] = [root.clientWidth, root.scrollHeight];
    const height = Math.floor(Math.min(full, maxPixels / width, maxSide));
    const scale = Math.min(Math.max(2, devicePixelRatio), Math.sqrt(maxPixels / (width * height)), maxSide / height);
    const image = new Image();
    image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(copy(width, height))}`;
    await image.decode();
    const canvas = document.createElement("canvas");
    canvas.width = Math.floor(width * scale);
    canvas.height = Math.floor(height * scale);
    const paint = (): void => canvas.getContext("2d")!.drawImage(image, 0, 0, canvas.width, canvas.height);
    paint();
    if (inStyles.size > 0) {
      // Safari begins to unpack a large one when it is first drawn, and says nothing when it has it: as long as that takes
      // here, and a little more.
      await Promise.allSettled([...inStyles].map((src) => Object.assign(new Image(), { src }).decode()));
      await new Promise((done) => setTimeout(done, 100));
      paint();
    }
    // Not toBlob, for which Chrome waits up to a second until the page has nothing else to do.
    const letters = atob(canvas.toDataURL().split(",")[1]!);
    return { png: Uint8Array.from(letters, (letter) => letter.charCodeAt(0)).buffer, cut: height < full };
  }

  /** The document as it is now, as an SVG picture of `width` × `height`. */
  function copy(width: number, height: number): string {
    const root = document.documentElement;
    inStyles.clear();
    // Made in a document of its own, where nothing loads and no script of the page's elements runs.
    const page = document.implementation.createHTMLDocument("").importNode(root, true);
    const all = [root, ...root.querySelectorAll<HTMLElement>("*")];
    const copies = [page, ...page.querySelectorAll<HTMLElement>("*")];
    const copyOf = new Map(all.map((from, i) => [from as Element, copies[i]!]));
    for (const [from, to] of copyOf) copyElement(from as HTMLElement, to);
    // The one the page's address names: the tab chosen, in some (Codex #45033). A picture has no address.
    const target = document.querySelector(":target");
    if (target) copyOf.get(target)!.setAttribute("data-hub-target", "");
    for (const from of all) if (from !== root && (from.scrollTop || from.scrollLeft)) copyScrolled(from, copyOf);
    // XML takes fewer comments than HTML, and fewer names: <o:p>, or a < that was meant as text.
    const comments = document.createNodeIterator(page, NodeFilter.SHOW_COMMENT);
    for (let node = comments.nextNode(); node; node = comments.nextNode()) (node as Comment).remove();
    for (const to of copyOf.values()) {
      if (names.test(to.localName)) continue;
      const span = page.ownerDocument.createElement("span");
      span.append(...to.childNodes);
      to.replaceWith(span);
    }

    // No link is one in a picture: these are the browser's own looks for them, before the page's.
    const first = page.ownerDocument.createElement("style");
    first.textContent = ":where(a[href],area[href]){color:LinkText;text-decoration:underline}";
    page.prepend(first);
    // Moving things are drawn as they are now: in the picture they would start over.
    const now: string[] = ["*,::before,::after{animation:none!important;transition:none!important}noscript{display:none!important}"];
    document.getAnimations().forEach(({ effect }, i) => {
      if (!(effect instanceof KeyframeEffect) || !effect.target) return;
      const to = copyOf.get(effect.target);
      const style = getComputedStyle(effect.target, effect.pseudoElement);
      const moving = new Set(effect.getKeyframes().flatMap((frame) => Object.keys(frame)));
      for (const part of ["offset", "computedOffset", "easing", "composite"]) moving.delete(part);
      const rules = [...moving].map((name) => {
        const property = name.startsWith("--") ? name : name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);
        return `${property}:${style.getPropertyValue(property)}!important`;
      });
      to?.setAttribute(`data-hub-moving-${i}`, "");
      now.push(`[data-hub-moving-${i}]${effect.pseudoElement ?? ""}{${rules.join(";")}}`);
    });
    const last = page.ownerDocument.createElement("style");
    last.textContent = [...document.adoptedStyleSheets.map(rulesOf), ...now].join("\n");
    page.append(last);

    // What only the document itself has, the copy inside a picture gets here: the background all over, the height that
    // 100% is of, the size that rem is of, and no margin going through it.
    const look = getComputedStyle(root);
    const painted = [root, document.body].find((element) => {
      const { backgroundColor, backgroundImage } = getComputedStyle(element);
      return backgroundImage !== "none" || !/^(transparent|rgba\(0, 0, 0, 0\))$/.test(backgroundColor);
    });
    const schemes = look.colorScheme === "normal" ? (document.querySelector<HTMLMetaElement>("meta[name=color-scheme]")?.content ?? "") : look.colorScheme;
    const dark = /dark/.test(schemes) && (!/light/.test(schemes) || matchMedia("(prefers-color-scheme: dark)").matches);
    if (painted) copyOf.get(painted)!.style.setProperty("background", "none", "important");
    page.setAttribute("data-hub-root", "");
    page.style.setProperty("font-size", look.fontSize, "important");
    page.style.setProperty("color-scheme", "inherit", "important");
    if (look.display === "block") page.style.setProperty("display", "flow-root", "important");
    // The window scrolls by the first of the two that says how.
    copyOf.get(look.overflow === "visible" ? document.body : root)!.style.setProperty("overflow", "visible", "important");

    const outer = page.ownerDocument.createElement("div");
    outer.style.cssText = `isolation:isolate;height:${height}px`;
    if (painted) outer.style.background = getComputedStyle(painted).background;
    const seen = page.ownerDocument.createElement("div");
    seen.style.cssText = `position:relative;height:${root.clientHeight}px`;
    seen.append(page);
    outer.append(seen);
    // Signs that XML cannot have.
    const inside = new XMLSerializer().serializeToString(outer).replace(/[^\t\n\r\x20-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu, "");
    const style = `font-size:${look.fontSize};color-scheme:only ${dark ? "dark" : "light"};background:Canvas`;
    return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" style="${style}"><foreignObject width="100%" height="100%">${inside}</foreignObject></svg>`;
  }

  /** Makes `to`, the copy of `from`, look as `from` does now, and fit for XML. */
  function copyElement(from: HTMLElement, to: HTMLElement): void {
    // As written in HTML: @click, v-on:click, a second xmlns.
    for (const { name, namespaceURI } of [...to.attributes]) if (!namespaceURI && !names.test(name)) to.removeAttribute(name);
    const style = to.getAttribute("style");
    if (style) to.setAttribute("style", asHere(style));

    if (from instanceof HTMLStyleElement || from instanceof SVGStyleElement || from instanceof HTMLLinkElement) copySheet(from, to);
    else if (from instanceof HTMLScriptElement) to.textContent = "";
    else if (from instanceof HTMLTextAreaElement) to.textContent = from.value;
    else if (from instanceof HTMLOptionElement) to.toggleAttribute("selected", from.selected);
    else if (from instanceof HTMLInputElement) {
      if (from.type === "checkbox" || from.type === "radio") to.toggleAttribute("checked", from.checked);
      else to.setAttribute("value", from.value);
    } else if (from instanceof HTMLImageElement) copyImage(from, to as HTMLImageElement);
    else if (from.matches("canvas,video,audio,iframe,object,embed")) {
      // Nothing of its own in a picture, where no script runs: a box as large, a canvas with what is drawn on it.
      const { display, width, height } = getComputedStyle(from);
      Object.assign(to.style, { display: display === "inline" ? "inline-block" : display, width, height });
      if (from instanceof HTMLCanvasElement) {
        const drawn = to.ownerDocument.createElement("img");
        drawn.style.cssText = "all:initial;display:block;width:100%;height:100%";
        setPicture(drawn, () => from.toDataURL());
        to.replaceChildren(drawn);
      }
    }
  }

  /** `picture` as what `to` shows; nothing, where it has parts from elsewhere, which cannot be read. */
  function setPicture(to: HTMLImageElement, picture: () => string): void {
    // Safari draws a large one only the second time otherwise.
    to.decoding = "sync";
    try {
      to.src = picture();
    } catch {
      to.src = "data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==";
    }
  }

  function copySheet(from: HTMLStyleElement | SVGStyleElement | HTMLLinkElement, to: HTMLElement): void {
    const { sheet } = from;
    if (!sheet) return;
    const style = to.ownerDocument.createElement("style");
    // One that only brings web fonts is left out with them.
    const fonts = from instanceof HTMLLinkElement && /^https?:\/\/(fonts|use\.typekit)\./.test(from.href);
    if (!fonts && !sheet.disabled && (!from.media || matchMedia(from.media).matches)) {
      // As written: a browser gives some rules back with parts missing. Only one a script filled has them nowhere else.
      style.textContent = from.textContent!.trim() ? asHere(from.textContent!) : rulesOf(sheet);
    }
    to.replaceWith(style);
  }

  /** The rules of `sheet`; fails for one from elsewhere, which cannot be read: without it the picture would be another one. */
  function rulesOf(sheet: CSSStyleSheet): string {
    return asHere([...sheet.cssRules].map((rule) => rule.cssText).join("\n"));
  }

  /**
   * CSS that means in the picture what it means here: its window is as high as the page, it may have other colours to prefer,
   * the document's root is not its root, and it has no address, nor links.
   */
  function asHere(css: string): string {
    const [w, h] = [innerWidth / 100, innerHeight / 100];
    const units: Record<string, number> = { vw: w, vi: w, vh: h, vb: h, vmin: Math.min(w, h), vmax: Math.max(w, h) };
    return css.replace(
      /\/\*[^]*?\*\/|"(?:\\[^]|[^"\\])*"|'(?:\\[^]|[^'\\])*'|url\([^"')]*\)|@media([^{;]+)|:(root|target|link|any-link)(?![\w-])|([\s:(,*/+]-?)(\d*\.?\d+)[sld]?(v(?:w|h|i|b|min|max))(?![\w-])/gi,
      (all: string, media?: string, pseudo?: string, before?: string, number?: string, unit?: string) => {
        if (media) return `@media ${matchMedia(media).matches ? "all" : "not all"}`;
        if (pseudo) return { root: "[data-hub-root]", target: "[data-hub-target]" }[pseudo.toLowerCase()] ?? "[href]";
        if (unit) return `${before}${Number(number) * units[unit.toLowerCase()]!}px`;
        const [picture] = /data:image\/(?!svg)[^"')]+/i.exec(all) ?? [];
        if (picture) inStyles.add(picture);
        return all;
      }
    );
  }

  function copyImage(from: HTMLImageElement, to: HTMLImageElement): void {
    to.removeAttribute("srcset");
    to.removeAttribute("loading");
    if (!from.naturalWidth) return;
    // Room for it, should it not be readable.
    const { width, height } = getComputedStyle(from);
    Object.assign(to.style, { width, height });
    setPicture(to, () => {
      if (from.currentSrc.startsWith("data:")) return from.currentSrc;
      const canvas = document.createElement("canvas");
      canvas.width = from.naturalWidth;
      canvas.height = from.naturalHeight;
      canvas.getContext("2d")!.drawImage(from, 0, 0);
      return canvas.toDataURL();
    });
  }

  /** Nothing can be scrolled in a picture: what is in a scrolled box is moved instead. */
  function copyScrolled(from: HTMLElement, copyOf: Map<Element, HTMLElement>): void {
    const [x, y] = [from.scrollLeft, from.scrollTop];
    const to = copyOf.get(from)!;
    to.style.overflow = "hidden";
    // What sticks to the box's edge is moved back there, from where it would be: after the one before it, or first in its parent.
    for (const stuck of from.querySelectorAll<HTMLElement>("*")) {
      if (getComputedStyle(stuck).position !== "sticky") continue;
      const at = stuck.getBoundingClientRect();
      const around = stuck.parentElement!.getBoundingClientRect();
      const before = stuck.previousElementSibling?.getBoundingClientRect();
      const cell = stuck instanceof HTMLTableCellElement;
      const [left, top] = [at.left - (cell && before ? before.right : around.left), at.top - (!cell && before ? before.bottom : around.top)];
      Object.assign(copyOf.get(stuck)!.style, { position: "relative", left: `${x ? left : 0}px`, top: `${y ? top : 0}px` });
    }
    for (const [i, node] of [...to.childNodes].entries()) {
      if (node instanceof Text) {
        const span = to.ownerDocument.createElement("span");
        span.style.cssText = `position:relative;left:${-x}px;top:${-y}px`;
        node.replaceWith(span);
        span.append(node);
      } else if (node instanceof HTMLElement) {
        if (getComputedStyle(from.childNodes[i] as HTMLElement).display === "inline") Object.assign(node.style, { position: "relative", left: `${-x}px`, top: `${-y}px` });
        else node.style.translate = `${-x}px ${-y}px`;
      }
    }
  }
}
