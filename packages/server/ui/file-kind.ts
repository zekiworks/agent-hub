// What a file is, in a word (Ümit #44209: "I can't see what kind of file immediately"), and its name so that the end
// with the extension stays in sight.
import { formatBytes, type FileRef } from "@agent-bus/protocol";
import { h } from "./html";

/** Each kind, the extensions it goes by, and its MIME types, which count only when the extension says nothing. */
const KINDS: ReadonlyArray<[kind: string, extensions: string, types: RegExp]> = [
  ["Excel table", "xlsx xlsm xlsb xltx xls", /spreadsheetml|ms-excel/],
  ["CSV table", "csv", /^text\/csv/],
  ["TSV table", "tsv", /^text\/tab-separated-values/],
  ["PDF", "pdf", /^application\/pdf/],
  ["Word", "docx docm dotx doc", /wordprocessingml|msword/],
  ["PowerPoint", "pptx pptm ppsx ppt pps", /presentationml|ms-powerpoint/],
  ["ZIP", "zip", /^application\/(x-)?zip/],
  ["Markdown", "md markdown", /^text\/markdown/],
  ["JSON", "json jsonl", /^application\/json/],
  ["Web page", "html htm", /^text\/html/],
  ["Text", "txt log", /^text\//],
  ["Picture", "png jpg jpeg gif webp heic heif avif svg bmp tif tiff", /^image\//],
  ["Video", "mp4 mov webm m4v mkv avi", /^video\//],
  ["Sound", "mp3 wav m4a ogg opus flac aac", /^audio\//],
];

/** The extension of `name`, small; "" without one ("Budget v3.1" has none: a number is part of the name). */
function extensionOf(name: string): string {
  return /\.(?=\d*[a-z])([a-z0-9]{1,8})$/i.exec(name)?.[1]?.toLowerCase() ?? "";
}

/** The kind of `file`: its extension's, else its MIME type's, else the extension itself ("DWG"), else "File". */
export function fileKind(file: Pick<FileRef, "name" | "mimeType">): string {
  // A recording is often a .webm or .mp4, a video's extension.
  if (file.mimeType.startsWith("audio/")) return "Sound";
  const extension = extensionOf(file.name);
  const kind = KINDS.find(([, extensions]) => extensions.split(" ").includes(extension)) ?? KINDS.find(([, , types]) => types.test(file.mimeType));
  return kind?.[0] ?? (extension.toUpperCase() || "File");
}

/** How many letters before the extension stay with it, at most half of them: "…-44178.xlsx". */
const TAIL = 6;

/**
 * `name` that, where there is no room for it, is shortened in its middle (styles.css, .file-name): what tells two files
 * apart is often at the end, and so is the extension.
 */
export function fileName(name: string): HTMLSpanElement {
  const shown = h("span", "file-name");
  // By whole letters: a Mac writes "ü" as two characters.
  const letters = [...new Intl.Segmenter().segment(name)].map((part) => part.segment);
  const extension = extensionOf(name);
  const stem = letters.length - (extension ? extension.length + 1 : 0);
  const cut = Math.max(stem - TAIL, Math.ceil(stem / 2));
  shown.append(h("span", "file-name-start", letters.slice(0, cut).join("")), h("span", "file-name-end", letters.slice(cut).join("")));
  return shown;
}

/** The kind of `file` as a small label. */
export function kindLabel(file: FileRef): HTMLSpanElement {
  return h("span", "file-kind", fileKind(file));
}

/** The head of an opened file: its name over its kind and size. */
export function fileTitle(file: FileRef): HTMLSpanElement {
  const title = h("span", "doc-title");
  title.title = file.name;
  title.append(fileName(file.name), h("span", "doc-kind", `${fileKind(file)} · ${formatBytes(file.size)}`));
  return title;
}
