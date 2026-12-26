// Reads an Excel workbook (.xlsx: a ZIP of XML) or a CSV text as rows of plain words, to be shown as a table
// (file-table.ts; Ümit #44209). Built apart as /sheet.js, loaded when the first table is opened.
//
// It is a stranger's file. Nothing in it is run, fetched or worked out: a formula shows the result Excel stored with it.
// Everything is bounded, and what is left out is said. The XML is read by the small reader below, not by DOMParser: it
// stops at the last row shown, where a parser would first build a whole sheet of a million cells in a phone's memory.

/** Why a file is not shown, in words for the reader. */
export class NotShown extends Error {}

const DAMAGED = "This file is damaged or is no Excel file, so it can't be shown here.";
const PROTECTED = "This file is protected with a password, so it can't be shown here.";
const OLD = "This is an old Excel file (.xls), which can't be shown here.";
const BINARY = "This is a binary Excel file (.xlsb), which can't be shown here.";
const TOO_LARGE = "This file is too large once unpacked, so it can't be shown here.";

/** Unpacked bytes read of one part of a workbook (a sheet, its texts), and of all parts together: a ZIP bomb ends here. */
const MAX_PART_BYTES = 32 * 1024 * 1024;
const MAX_ALL_BYTES = 64 * 1024 * 1024;
/** Packed bytes unpacked at once. Deflate packs up to 1,000 to 1, so no more than about 4 MB come out before the next look. */
const STEP_BYTES = 4096;
const MAX_SHEETS = 100;
export const MAX_ROWS = 2000;
export const MAX_COLUMNS = 100;
/** Cells drawn, empty ones too, and the letters in them. */
const MAX_CELLS = 40_000;
const MAX_LETTERS = 2_000_000;
/** Merged areas kept of a sheet: each is two cells or more, so no more than these fit in the cells drawn. */
const MAX_MERGED = MAX_CELLS / 2;
/** Letters shown of one cell. */
const MAX_CELL_LETTERS = 2000;
/** Rows an author froze at the top that stay in sight; more would fill a phone's screen. */
const MAX_HEAD_ROWS = 4;

// ---- What a sheet holds ----

export interface Cell {
  /** From 1, as rows are. */
  column: number;
  text: string;
  /** What the file holds: a number (a date too), true or false, or a text; undefined for a formula without a result. */
  value: string | number | boolean | undefined;
  /** A number, time or date: it stands at the right. */
  number?: true;
}

export interface Row {
  row: number;
  hidden?: true;
  cells: Cell[];
}

interface Area {
  top: number;
  left: number;
  bottom: number;
  right: number;
}

export interface Sheet {
  rows: Row[];
  /** Those that reach into the rows read. */
  merged: Area[];
  /** There are more of them than were kept. */
  moreMerged?: boolean;
  hiddenColumns: Array<{ from: number; to: number }>;
  /** Rows frozen at the top by the author. */
  frozen: number;
  /** There are more rows than were read. */
  more: boolean;
  /** Charts or pictures lie on it. */
  drawings: boolean;
}

export interface Workbook {
  sheets: string[];
  hiddenSheets: number;
  /** Sheets that are only a chart, and those past the first MAX_SHEETS. */
  otherSheets: number;
  read(index: number): Promise<Sheet>;
}

// ---- ZIP ----

interface Entry {
  method: number;
  encrypted: boolean;
  packed: number;
  size: number;
  at: number;
}

class Archive {
  private readonly view: DataView;
  private readonly entries = new Map<string, Entry>();
  private left = MAX_ALL_BYTES;

  constructor(private readonly bytes: Uint8Array<ArrayBuffer>) {
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    // The list of entries is found from its end record, which only a comment of up to 64 KB follows.
    let end = bytes.length - 22;
    const first = Math.max(0, end - 0xffff);
    while (end >= first && this.view.getUint32(end, true) !== 0x06054b50) end--;
    if (end < first) throw new NotShown(DAMAGED);
    let at = this.view.getUint32(end + 16, true);
    for (let n = this.view.getUint16(end + 10, true); n > 0; n--) {
      if (this.view.getUint32(at, true) !== 0x02014b50) throw new NotShown(DAMAGED);
      const [name, extra, comment] = [28, 30, 32].map((o) => this.view.getUint16(at + o, true)) as [number, number, number];
      this.entries.set(new TextDecoder().decode(bytes.subarray(at + 46, at + 46 + name)).toLowerCase(), {
        encrypted: (this.view.getUint16(at + 8, true) & 1) === 1,
        method: this.view.getUint16(at + 10, true),
        packed: this.view.getUint32(at + 20, true),
        size: this.view.getUint32(at + 24, true),
        at: this.view.getUint32(at + 42, true),
      });
      at += 46 + name + extra + comment;
    }
  }

  /** The text of the entry `name`; undefined when there is none. */
  async text(name: string): Promise<string | undefined> {
    const entry = this.entries.get(name.toLowerCase());
    if (!entry) return undefined;
    if (entry.encrypted) throw new NotShown(PROTECTED);
    if (this.view.getUint32(entry.at, true) !== 0x04034b50) throw new NotShown(DAMAGED);
    const from = entry.at + 30 + this.view.getUint16(entry.at + 26, true) + this.view.getUint16(entry.at + 28, true);
    const packed = this.bytes.subarray(from, from + entry.packed);
    if (packed.length !== entry.packed || (entry.method !== 0 && entry.method !== 8)) throw new NotShown(DAMAGED);
    const decoder = new TextDecoder();
    let text = "";
    let size = 0;
    const take = (part: Uint8Array): void => {
      size += part.length;
      this.left -= part.length;
      if (size > MAX_PART_BYTES || this.left < 0) throw new NotShown(TOO_LARGE);
      text += decoder.decode(part, { stream: true });
    };
    if (entry.method === 0) take(packed);
    else {
      let at = 0;
      const steps = new ReadableStream<Uint8Array<ArrayBuffer>>({
        pull(controller) {
          if (at >= packed.length) controller.close();
          else controller.enqueue(packed.subarray(at, (at += STEP_BYTES)));
        },
      });
      const reader = steps.pipeThrough(new DecompressionStream("deflate-raw")).getReader();
      try {
        for (let step = await reader.read(); !step.done; step = await reader.read()) take(step.value);
      } catch (error) {
        void reader.cancel().catch(() => undefined);
        throw error;
      }
    }
    // What the list says of its size is never relied on above; a part shorter or longer than that is damaged.
    if (size !== entry.size) throw new NotShown(DAMAGED);
    return text + decoder.decode();
  }
}

// ---- XML ----

const NAMED: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const plain = (text: string): string =>
  text.includes("&")
    ? text.replace(/&(?:#x([\da-f]+)|#(\d+)|(amp|lt|gt|quot|apos));/gi, (_, hex?: string, dec?: string, name?: string) =>
        name ? NAMED[name.toLowerCase()]! : String.fromCodePoint(hex ? parseInt(hex, 16) : Number(dec))
      )
    : text;

/** The tags of an XML text one after another, names without their prefix. One not closed ends the reading: damaged. */
class Xml {
  /** The tag read last, whether it closes an element ("</a>"), and whether it is one without content ("<a/>"). */
  name = "";
  closing = false;
  empty = false;
  /** The text right before that tag. */
  before = "";
  private rest = "";
  private at = 0;

  constructor(private readonly xml: string) {}

  next(): boolean {
    this.before = "";
    for (;;) {
      const open = this.xml.indexOf("<", this.at);
      if (open < 0) return false;
      this.before += plain(this.xml.slice(this.at, open));
      if (this.xml.startsWith("<!--", open)) this.at = this.after("-->", open + 4);
      else if (this.xml.startsWith("<?", open)) this.at = this.after("?>", open + 2);
      else if (this.xml.startsWith("<![CDATA[", open)) {
        this.at = this.after("]]>", open + 9);
        this.before += this.xml.slice(open + 9, this.at - 3);
      } else {
        // Letters, then quoted values with more between them: nothing here is read twice, whatever a stranger wrote.
        const tag = /<(\/?)(?:[\w.-]+:)?([\w.-]+)([^<>"']*(?:(?:"[^<"]*"|'[^<']*')[^<>"']*)*)>/y;
        tag.lastIndex = open;
        const found = tag.exec(this.xml);
        if (!found) throw new NotShown(DAMAGED);
        this.at = tag.lastIndex;
        this.closing = found[1] === "/";
        this.name = found[2]!;
        this.empty = found[3]!.endsWith("/");
        this.rest = found[3]!;
        return true;
      }
    }
  }

  private after(mark: string, from: number): number {
    const at = this.xml.indexOf(mark, from);
    if (at < 0) throw new NotShown(DAMAGED);
    return at + mark.length;
  }

  /** The attributes of the tag read last. */
  get attributes(): Map<string, string> {
    const all = new Map<string, string>();
    for (const [, name, double, single] of this.rest.matchAll(/([\w.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) all.set(name!, plain(double ?? single ?? ""));
    return all;
  }

  /** Whether a tag that opens an element (or an empty one) comes before the end of the element `name` opened. */
  inside(name: string): boolean {
    if (!this.next()) throw new NotShown(DAMAGED);
    return !(this.closing && this.name === name);
  }

  /** The text of the element `name` just opened: every <t> in it (rich text comes in pieces), without reading aids (<rPh>). */
  words(name: string): string {
    let text = "";
    let aid = false;
    if (this.empty) return text;
    while (this.inside(name)) {
      if (this.name === "rPh") aid = !this.closing && !this.empty;
      else if (this.name === "t" && this.closing && !aid) text += this.before;
    }
    return unescaped(text);
  }

  /** Goes on right before the end of the element `name`, wherever in it this is; whether a cell with something in it was passed. */
  skipTo(name: string): boolean {
    const end = new RegExp(`</(?:[\\w.-]+:)?${name}\\s*>`, "g");
    end.lastIndex = this.at;
    const found = end.exec(this.xml);
    if (!found) throw new NotShown(DAMAGED);
    const filled = /<(?:[\w.-]+:)?[vft][\s>]/g;
    filled.lastIndex = this.at;
    const passed = filled.exec(this.xml);
    this.at = found.index;
    return passed !== null && passed.index < found.index;
  }
}

/** Excel writes a character XML does not take as _x000D_. */
const unescaped = (text: string): string => (text.includes("_x") ? text.replace(/_x([\dA-Fa-f]{4})_/g, (_, code: string) => String.fromCharCode(parseInt(code, 16))) : text);

// ---- Numbers and dates as the cell shows them ----

/** Excel's own formats by number. Those that follow the reader's computer in Excel (14, 22) are dates nobody misreads. */
const FORMATS: Record<number, string> = {
  1: "0", 2: "0.00", 3: "#,##0", 4: "#,##0.00", 9: "0%", 10: "0.00%", 11: "0.00E+00",
  14: "yyyy-mm-dd", 15: "d-mmm-yy", 16: "d-mmm", 17: "mmm-yy", 18: "h:mm AM/PM", 19: "h:mm:ss AM/PM", 20: "h:mm", 21: "h:mm:ss", 22: "yyyy-mm-dd h:mm",
  37: "#,##0;(#,##0)", 38: "#,##0;(#,##0)", 39: "#,##0.00;(#,##0.00)", 40: "#,##0.00;(#,##0.00)", 41: '#,##0;(#,##0);"-"', 43: '#,##0.00;(#,##0.00);"-"',
  45: "mm:ss", 46: "[h]:mm:ss", 47: "mm:ss.0", 48: "##0.0E+0",
};
// East Asian dates.
for (const [from, to] of [[27, 36], [50, 58]] as const) for (let id = from; id <= to; id++) FORMATS[id] = "yyyy-mm-dd";

/** A number as a cell without a format shows it: whole, or to about ten digits, so 0.1 + 0.2 is 0.3. */
function general(n: number): string {
  if (Number.isInteger(n)) return String(n);
  const digits = Math.min(15, Math.max(10, Math.floor(Math.log10(Math.abs(n))) + 3));
  return String(Number(n.toPrecision(digits)));
}

/** A piece of a format: words as they are, or letters that say how the number is written. */
type Piece = { words: string } | { code: string };

/** The parts of a format between its ";" (for numbers above zero, below, zero); undefined when one holds what this does not know (a condition). */
function parts(format: string): Piece[][] | undefined {
  const all: Piece[][] = [[]];
  for (const [mark, quoted, escaped, spaced, filled, bracket] of format.matchAll(/"([^"]*)"|\\([^])|_([^])|\*([^])|\[([^\]]*)\]|[^]/gu)) {
    const now = all.at(-1)!;
    const last = now.at(-1);
    if (mark === ";") all.push([]);
    else if (quoted !== undefined || escaped !== undefined) now.push({ words: quoted ?? escaped! });
    else if (spaced !== undefined) now.push({ words: " " });
    // Repeated to fill the cell's width, most often a space.
    else if (filled !== undefined) continue;
    else if (bracket !== undefined) {
      const currency = /^\$([^-]*)(?:-[\w,]*)?$/.exec(bracket)?.[1];
      if (currency) now.push({ words: currency });
      else if (/^(h+|m+|s+)$/i.test(bracket)) now.push({ code: mark });
      else if (currency === undefined && !/^(black|blue|cyan|green|magenta|red|white|yellow|colou?r ?\d+)$/i.test(bracket)) return undefined;
    } else if (last && "code" in last) last.code += mark;
    else now.push({ code: mark });
  }
  // A fourth part, or a last one with "@", is for texts.
  if (all.length === 4 || (all.length > 1 && all.at(-1)!.some((piece) => "code" in piece && piece.code.includes("@")))) all.pop();
  return all.length > 3 ? undefined : all;
}

/** Where the digits go: "#,##0.00", with a comma at its end for each three digits left out, or "0.00E+00". */
const DIGITS = /(?:[0#?][0#?,]*(?:\.[0#?]*)?|\.[0#?]+),*(?:E[+-][0#?]+)?/gi;
/** What a format may hold beside them without quotes. */
const PLAIN = /^[\s$+\-():!^&'~{}<>=%\u0080-\uffff]*$/;

/** `n` written as `format` says, or plainly where any of the format is not known here (fractions, conditions, its own numerals). */
export function formatted(n: number, format: string, from1904 = false): string {
  // No longer than Excel takes one.
  const all = parts(format.slice(0, 255));
  if (!all || (all.length === 1 && all[0]!.length === 0)) return general(n);
  const below = n < 0 && all.length > 1;
  const part = all[below ? 1 : n === 0 && all.length > 2 ? 2 : 0]!;
  const code = codeOf(part);
  if (/[ymdhs]/i.test(code.replace(/general/gi, ""))) return dated(n, part, from1904) ?? general(n);
  const written = filledIn(Math.abs(n), part);
  if (written === undefined) return general(n);
  if (!below) return n < 0 && written.some ? `-${written.text}` : written.text;
  // Where only a colour tells it from a number above zero, the sign does it here.
  const above = filledIn(Math.abs(n), all[0]!)?.text ?? "";
  const signs = (text: string): string => text.replace(/[\d.,]/g, "");
  return written.some && written.text && signs(written.text) === signs(above) ? `-${written.text}` : written.text;
}

const codeOf = (part: Piece[]): string => part.map((piece) => ("code" in piece ? piece.code : "")).join("");

/**
 * `n`, not below zero, in a format's `part`, and whether some of it is left to see (0.001 as 0.00 is not: no sign goes
 * before it); undefined when the part is not known in full.
 */
function filledIn(n: number, part: Piece[]): { text: string; some: boolean } | undefined {
  const code = codeOf(part);
  const spots = /general/i.test(code) ? /general/gi : DIGITS;
  const found = code.match(spots) ?? [];
  if (found.length > 1 || !PLAIN.test(code.replace(spots, ""))) return undefined;
  const value = n * 100 ** (code.match(/%/g)?.length ?? 0);
  const digits = found[0] === undefined ? "" : spots === DIGITS ? numbered(value, found[0]) : general(value);
  if (digits === undefined) return undefined;
  const text = part.map((piece) => ("words" in piece ? piece.words : piece.code.replace(spots, () => digits))).join("").trim();
  return { text, some: found.length === 0 || /[1-9]/.test(digits) };
}

/** `n` as `digits`, a match of DIGITS, says; undefined for one Excel fills in a way this does not. */
function numbered(n: number, digits: string): string | undefined {
  const [, whole = "", point, decimals = "", scale = "", power] = /^([0#?,]*?)(?:(\.)([0#?]*))?(,*)(E.*)?$/i.exec(digits)!;
  // The commas right before the point leave out three digits each too.
  const [, places = "", leftOut = ""] = /^(.*?)(,*)$/.exec(whole)!;
  const thousands = leftOut.length + scale.length;
  if (decimals.length > 20 || places.length > 21) return undefined;
  if (power) {
    // Only the usual one digit before the point: "##0.0E+0" counts in thousands.
    if (!/^[0#?]$/.test(whole) || /[^0]/.test(decimals) || thousands || !/^E[+-]0+$/i.test(power)) return undefined;
    const [value = "", exponent = ""] = n.toExponential(decimals.length).split("e");
    const sign = exponent.startsWith("-") ? "-" : power[1] === "+" ? "+" : "";
    return `${value}${power[0]}${sign}${exponent.slice(1).padStart(power.length - 2, "0")}`;
  }
  // From its first 0 on, each place before the point has a digit, and up to its last 0 each after it.
  const first = places.replace(/,/g, "").indexOf("0");
  const least = first < 0 ? 0 : places.replace(/,/g, "").length - first;
  // As a decimal text of Excel's 15 digits: 1.005 is rounded to 1.01, though the computer's number lies just below it.
  const exact = String(Number((n / 1000 ** thousands).toPrecision(15))) as `${number}`;
  const text = new Intl.NumberFormat("en-US", {
    useGrouping: places.includes(","),
    minimumIntegerDigits: Math.max(1, least),
    minimumFractionDigits: decimals.lastIndexOf("0") + 1,
    maximumFractionDigits: decimals.length,
  }).format(exact);
  // "#" writes no 0 of its own; the point stands also with nothing after it, as in Excel.
  return (least === 0 ? text.replace(/^0(?=\.|$)/, "") : text) + (point && !text.includes(".") ? "." : "");
}

const DAY = 86_400_000;
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

/** The day `serial`, counted from 1900 as Excel does, which has a 29 February in that year (day 60) that never was. */
function dayOf(serial: number): { y: number; m: number; d: number } {
  if (serial === 0) return { y: 1900, m: 1, d: 0 };
  if (serial === 60) return { y: 1900, m: 2, d: 29 };
  const date = new Date(Date.UTC(1899, 11, serial < 60 ? 31 : 30) + serial * DAY);
  return { y: date.getUTCFullYear(), m: date.getUTCMonth() + 1, d: date.getUTCDate() };
}

/** `n` days as a date, a time or a length of time; undefined for one that is no date (below zero, after 9999). */
function dated(n: number, part: Piece[], from1904: boolean): string | undefined {
  const marks = part.flatMap((piece): Piece[] =>
    "words" in piece ? [piece] : (piece.code.match(/\[[hms]+\]|y+|m+|d+|h+|s+(?:\.0+)?|AM\/PM|A\/P|[^]/gi) ?? []).map((code) => ({ code }))
  );
  const codes = marks.map((mark) => ("code" in mark ? mark.code.toLowerCase() : ""));
  // A letter of another calendar, or digits: not known here.
  if (codes.some((c) => c && !/^(\[[hms]+\]|y+|m+|d+|h+|s+(\.0+)?|am\/pm|a\/p)$/.test(c) && !PLAIN.test(c) && !/^[,./]$/.test(c))) return undefined;
  // To the second where seconds are written (or the part of one), else to the thousandth: 0.7 of a day is not 16:47:59.
  const second = codes.find((c) => c.startsWith("s"));
  const unit = second === undefined ? 1 : 1000 / 10 ** Math.min(3, second.split(".")[1]?.length ?? 0);
  const time = Math.round((n * DAY) / unit) * unit;
  const serial = Math.floor(time / DAY) + (from1904 ? 1462 : 0);
  if (time < 0 || serial > 2_958_465) return undefined;
  const { y, m, d } = dayOf(serial);
  const ms = time % DAY;
  const [hours, minutes, seconds] = [Math.floor(ms / 3_600_000), Math.floor(ms / 60_000) % 60, (ms % 60_000) / 1000];
  const half = codes.some((c) => c === "am/pm" || c === "a/p");
  const two = (value: number, code: string): string => String(value).padStart(Math.min(2, code.length), "0");
  const isTime = (c: string | undefined): boolean => !!c && /^(\[[hms]+\]|h+|s+(\.0+)?)$/.test(c);
  const near = (from: number, step: 1 | -1): string | undefined => {
    for (let i = from + step; i >= 0 && i < codes.length; i += step) if (/^(\[[hms]+\]|[ymdhs])/.test(codes[i]!)) return codes[i];
    return undefined;
  };
  return marks
    .map((mark, i) => {
      if ("words" in mark) return mark.words;
      const code = codes[i]!;
      if (code.startsWith("[")) return String(Math.floor(time / (code[1] === "h" ? 3_600_000 : code[1] === "m" ? 60_000 : 1000))).padStart(code.length - 2, "0");
      if (code === "am/pm") return hours < 12 ? "AM" : "PM";
      if (code === "a/p") return hours < 12 ? "A" : "P";
      switch (/^[ymdhs]/.exec(code)?.[0]) {
        case "y":
          return code.length > 2 ? String(y) : two(y % 100, "yy");
        case "d":
          return code.length > 2 ? DAYS[(serial + 6) % 7]!.slice(0, code.length > 3 ? undefined : 3) : two(d, code);
        case "h":
          return two(half ? hours % 12 || 12 : hours, code);
        case "s": {
          const [whole = "", decimals = ""] = code.split(".");
          return seconds.toFixed(decimals.length).padStart(Math.min(2, whole.length) + (decimals ? decimals.length + 1 : 0), "0");
        }
        case "m":
          // Minutes beside an hour or before a second, else the month.
          if (code.length < 3 && ((isTime(near(i, -1)) && !near(i, -1)!.startsWith("s")) || near(i, 1)?.startsWith("s"))) return two(minutes, code);
          return code.length > 2 ? MONTHS[m - 1]!.slice(0, code.length === 3 ? 3 : code.length === 5 ? 1 : undefined) : two(m, code);
        default:
          return mark.code;
      }
    })
    .join("")
    .trim();
}

// ---- The workbook ----

/** Column and row of "BC12"; undefined for anything else. */
function place(reference: string | undefined): { column: number; row: number } | undefined {
  const [, letters, row] = /^\$?([A-Z]{1,3})\$?(\d{1,7})$/i.exec(reference ?? "") ?? [];
  if (!letters) return undefined;
  let column = 0;
  for (const letter of letters.toUpperCase()) column = column * 26 + letter.charCodeAt(0) - 64;
  return { column, row: Number(row) };
}

/** The parts of a workbook a part names, by their id: its kind (the end of its type's address) and its path. */
async function related(zip: Archive, part: string): Promise<Map<string, { kind: string; path: string }>> {
  const folder = part.slice(0, part.lastIndexOf("/") + 1);
  const all = new Map<string, { kind: string; path: string }>();
  const xml = new Xml((await zip.text(`${folder}_rels/${part.slice(folder.length)}.rels`)) ?? "");
  while (xml.next()) {
    if (xml.name !== "Relationship" || xml.closing) continue;
    const at = xml.attributes;
    // Only parts inside the file; an address elsewhere is never asked for.
    if (at.get("TargetMode") === "External") continue;
    all.set(at.get("Id") ?? "", {
      kind: at.get("Type")?.split("/").at(-1) ?? "",
      path: decodeURIComponent(new URL(at.get("Target") ?? "", `http://zip/${folder}`).pathname).slice(1),
    });
  }
  return all;
}

/** The number format of each cell style. */
async function formatsOf(zip: Archive, path: string | undefined): Promise<string[]> {
  const own = new Map<number, string>();
  const formats: string[] = [];
  const xml = new Xml((path && (await zip.text(path))) || "");
  let cells = false;
  while (xml.next()) {
    if (xml.name === "cellXfs") cells = !xml.closing;
    else if (xml.closing) continue;
    else if (xml.name === "numFmt") own.set(Number(xml.attributes.get("numFmtId")), xml.attributes.get("formatCode") ?? "");
    else if (xml.name === "xf" && cells) {
      const id = Number(xml.attributes.get("numFmtId") ?? 0);
      formats.push(own.get(id) ?? FORMATS[id] ?? "General");
    }
  }
  return formats;
}

/** Whether `bytes` hold `text` as two bytes a letter, as the old Office files write the names of their parts. */
function holds(bytes: Uint8Array, text: string): boolean {
  const wanted = [...text].flatMap((letter) => [letter.charCodeAt(0), 0]);
  for (let at = bytes.indexOf(wanted[0]!); at >= 0; at = bytes.indexOf(wanted[0]!, at + 1)) if (wanted.every((byte, i) => bytes[at + i] === byte)) return true;
  return false;
}

/** Runs `read`; whatever a broken file makes it stumble over is said as one plain sentence. */
async function reading<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (error) {
    throw error instanceof NotShown ? error : new NotShown(DAMAGED);
  }
}

export function readWorkbook(bytes: Uint8Array<ArrayBuffer>): Promise<Workbook> {
  return reading(async () => {
    // An old Office file, or a new one locked with a password, which Excel wraps in one.
    if ([0xd0, 0xcf, 0x11, 0xe0].every((byte, i) => bytes[i] === byte)) throw new NotShown(holds(bytes, "EncryptedPackage") ? PROTECTED : OLD);
    const zip = new Archive(bytes);
    const path = [...(await related(zip, "")).values()].find((part) => part.kind === "officeDocument")?.path ?? "xl/workbook.xml";
    if (path.endsWith(".bin")) throw new NotShown(BINARY);
    const text = await zip.text(path);
    if (text === undefined) throw new NotShown(DAMAGED);
    const partOf = await related(zip, path);
    const pathOf = (kind: string): string | undefined => [...partOf.values()].find((part) => part.kind === kind)?.path;
    const formats = await formatsOf(zip, pathOf("styles"));

    const xml = new Xml(text);
    const sheets: Array<{ name: string; path: string }> = [];
    let [workbook, from1904, hiddenSheets, otherSheets] = [false, false, 0, 0];
    while (xml.next()) {
      if (xml.closing) continue;
      if (xml.name === "workbook") workbook = true;
      else if (xml.name === "workbookPr") from1904 = /^(1|true)$/.test(xml.attributes.get("date1904") ?? "");
      else if (xml.name === "sheet") {
        const at = xml.attributes;
        const part = partOf.get(at.get("id") ?? "");
        if (/hidden/i.test(at.get("state") ?? "")) hiddenSheets++;
        else if (part?.kind !== "worksheet" || sheets.length === MAX_SHEETS) otherSheets++;
        else sheets.push({ name: at.get("name") ?? "", path: part.path });
      }
    }
    if (!workbook) throw new NotShown(DAMAGED);

    // The texts of all sheets, in one list; read as far as the cells shown need it.
    const texts: string[] = [];
    let list: Xml | undefined;
    const textsTo = async (last: number): Promise<void> => {
      if (last < texts.length) return;
      list ??= new Xml((await zip.text(pathOf("sharedStrings") ?? "")) ?? "");
      while (texts.length <= last && list.next()) if (list.name === "si" && !list.closing) texts.push(list.words("si"));
    };
    return {
      sheets: sheets.map((sheet) => sheet.name),
      hiddenSheets,
      otherSheets,
      read: (index) =>
        reading(async () => {
          const sheet = await zip.text(sheets[index]!.path);
          if (sheet === undefined) throw new NotShown(DAMAGED);
          const { shared, ...rest } = readSheet(new Xml(sheet), formats, from1904);
          await textsTo(shared.reduce((last, { at }) => Math.max(last, at), -1));
          for (const { cell, at } of shared) cell.text = cell.value = texts[at] ?? "";
          return rest;
        }),
    };
  });
}

function readSheet(xml: Xml, formats: string[], from1904: boolean): Sheet & { shared: Array<{ cell: Cell; at: number }> } {
  const sheet = { rows: [] as Row[], merged: [] as Area[], moreMerged: false, hiddenColumns: [] as Sheet["hiddenColumns"], frozen: 0, more: false, drawings: false };
  const shared: Array<{ cell: Cell; at: number }> = [];
  let [whole, cells, row, lastRow] = [false, 0, 0, 0];
  while (xml.next()) {
    if (xml.closing) {
      whole ||= xml.name === "worksheet";
      continue;
    }
    const tag = xml.name;
    switch (tag) {
      case "worksheet":
        whole = xml.empty;
        break;
      case "pane":
        if (/^frozen/.test(xml.attributes.get("state") ?? "")) sheet.frozen = Number(xml.attributes.get("ySplit") ?? 0);
        break;
      case "col":
        if (sheet.hiddenColumns.length < MAX_COLUMNS * 4 && /^(1|true)$/.test(xml.attributes.get("hidden") ?? "")) sheet.hiddenColumns.push({ from: Number(xml.attributes.get("min")), to: Number(xml.attributes.get("max")) });
        break;
      case "row": {
        const at = xml.attributes;
        row = Number(at.get("r")) || row + 1;
        if (cells >= MAX_CELLS || row - (sheet.rows[0]?.row ?? row) >= MAX_ROWS) {
          sheet.more = xml.skipTo("sheetData");
          break;
        }
        const read: Row = { row, cells: [], ...(/^(1|true)$/.test(at.get("hidden") ?? "") ? { hidden: true } : {}) };
        if (!xml.empty) {
          let column = 0;
          while (xml.inside("row")) {
            if (xml.closing || xml.name !== "c") continue;
            const at = xml.attributes;
            column = place(at.get("r"))?.column ?? column + 1;
            const { cell, text } = readCell(xml, column, at.get("t") ?? "n", formats[Number(at.get("s") ?? 0)] ?? "General", from1904);
            if (!cell) continue;
            if (cells++ > MAX_CELLS) {
              sheet.more = true;
              continue;
            }
            read.cells.push(cell);
            if (text !== undefined) shared.push({ cell, at: text });
          }
        }
        // Rows that are only coloured or framed hold nothing; those before the first with something do not count.
        if (read.cells.length > 0) {
          sheet.rows.push(read);
          lastRow = Math.max(lastRow, row);
        }
        break;
      }
      case "mergeCell": {
        // They come after the rows: one below the last row read is not kept, nor missed.
        const [from, to] = (xml.attributes.get("ref") ?? "").split(":", 2).map(place);
        if (!from || !to || from.row > lastRow) break;
        if (sheet.merged.length < MAX_MERGED) sheet.merged.push({ top: from.row, left: from.column, bottom: to.row, right: to.column });
        else sheet.moreMerged = true;
        break;
      }
      case "drawing":
        sheet.drawings = true;
    }
  }
  if (!whole) throw new NotShown(DAMAGED);
  return { ...sheet, shared };
}

/** The cell just opened, undefined when nothing is in it; `text`: which of the workbook's texts it shows. */
function readCell(xml: Xml, column: number, type: string, format: string, from1904: boolean): { cell?: Cell; text?: number } {
  let [stored, formula, words] = [undefined, undefined, undefined] as Array<string | undefined>;
  if (!xml.empty)
    while (xml.inside("c")) {
      if (xml.name === "is" && !xml.closing) words = xml.words("is");
      else if (xml.name === "v" && xml.closing) stored = xml.before;
      else if (xml.name === "f") formula = xml.closing ? xml.before : "";
    }
  const cell = (text: string, value: Cell["value"], number?: true): { cell: Cell } => ({ cell: { column, text, value, ...(number ? { number } : {}) } });
  if (words !== undefined) return cell(words, words);
  // A formula written by a program that did not work it out: shown as it is written, never worked out here.
  if (stored === undefined || (stored === "" && type !== "str")) return formula === undefined ? {} : cell(`=${formula || "…"}`, undefined);
  switch (type) {
    case "s":
      return { ...cell("", ""), text: Number(stored) };
    case "b":
      return cell(stored === "1" ? "TRUE" : "FALSE", stored === "1");
    case "str":
      return cell(unescaped(stored), unescaped(stored));
    case "e":
      return cell(stored, stored);
    case "d":
      return cell(stored.replace("T", " ").replace(/ 00:00:00(\.0+)?Z?$/, ""), stored, true);
  }
  const n = Number(stored);
  return Number.isFinite(n) ? cell(formatted(n, format, from1904), n, true) : cell(stored, stored);
}

// ---- CSV ----

/** The text of a CSV file: UTF-8, or what Excel writes on Windows (its "Unicode text", or the Turkish and western letters). */
export function csvText(bytes: Uint8Array<ArrayBuffer>): string {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder("utf-16le").decode(bytes);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder("windows-1254").decode(bytes);
  }
}

/** The first `most` lines of `text`, split at `separator`; quotes hold separators, line breaks and "" for one quote. */
function* csvLines(text: string, separator: string, most: number): Generator<string[]> {
  let at = 0;
  for (let n = 0; n < most && at < text.length; n++) {
    const line: string[] = [];
    for (;;) {
      let field = "";
      if (text[at] === '"') {
        for (at++; ; ) {
          const end = text.indexOf('"', at);
          field += text.slice(at, end < 0 ? undefined : end);
          at = end < 0 ? text.length : end + 1;
          if (end < 0 || text[at] !== '"') break;
          field += '"';
          at++;
        }
      }
      const from = at;
      while (at < text.length && text[at] !== separator && text[at] !== "\n" && text[at] !== "\r") at++;
      line.push(field + text.slice(from, at));
      if (text[at] !== separator || at >= text.length) break;
      at++;
    }
    if (text[at] === "\r") at++;
    if (text[at] === "\n") at++;
    yield line;
  }
}

/** A number whose comma is its decimal comma ("1,5") or stands between thousands ("1,234.50"). */
const COMMA_NUMBER = /^\s*[-+]?(?:(?:\d+|\d{1,3}(?:\.\d{3})+),\d+|\d{1,3}(?:,\d{3})+(?:\.\d+)?)\s*%?\s*$/;

/**
 * What may separate the fields of a CSV, the likeliest first; more than one when its first lines leave it open. The mark
 * that gives most lines the same number of fields, then the one that gives more: "Doe; Amy,12,Open" has three. But a
 * comma inside whole numbers between other marks belongs to them: "1,5;2,5", as Excel writes in Turkish and German, has two.
 */
export function csvSeparators(source: string): string[] {
  const { text, named } = csvHead(source);
  if (named) return [named];
  const found = [",", ";", "\t"].map((mark) => {
    const lines = [...csvLines(text, mark, 20)].filter((line) => line.length > 1);
    const counts = new Map<number, number>();
    for (const line of lines) counts.set(line.length, (counts.get(line.length) ?? 0) + 1);
    const most = Math.max(0, ...counts.values());
    const fields = lines.flat().filter((field) => field.includes(","));
    const numbers = mark === "," ? 0 : fields.filter((field) => COMMA_NUMBER.test(field)).length;
    // Whether commas are parts of numbers here: in all fields that have one, or on most lines.
    const [all, often] = [numbers > 0 && numbers === fields.length, lines.length > 0 && numbers * 2 >= lines.length];
    return { mark, lines: most, columns: Math.max(0, ...[...counts].flatMap(([columns, n]) => (n === most ? [columns] : []))), all, often };
  });
  const best = Math.max(...found.map(({ lines }) => lines));
  if (best === 0) return [","];
  const likely = found.filter(({ lines }) => lines === best);
  const inNumbers = likely.some(({ all }) => all);
  const commaLast = likely.some(({ often }) => often);
  return likely
    .filter(({ mark }) => mark !== "," || !inNumbers)
    .sort((a, b) => (commaLast ? Number(a.mark === ",") - Number(b.mark === ",") : 0) || b.columns - a.columns)
    .map(({ mark }) => mark);
}

/** The text of a CSV without its byte order mark and the line "sep=;", with which Excel names the separator. */
function csvHead(source: string): { text: string; named?: string } {
  const text = source.replace(/^\uFEFF/, "");
  const [line, named] = /^sep=(.)\r?\n/i.exec(text) ?? [];
  return line && named ? { text: text.slice(line.length), named } : { text };
}

const isNumber = (value: string): boolean => value.length < 40 && /^\s*[-+]?[\d.,]*\d[\d.,]*\s*%?\s*$/.test(value);

export function readCsv(source: string, separator = csvSeparators(source)[0]!): Sheet {
  const { text } = csvHead(source);
  const rows: Row[] = [];
  let [row, cells] = [0, 0];
  for (const line of csvLines(text, separator, Infinity)) {
    row++;
    if (cells >= MAX_CELLS || row - (rows[0]?.row ?? row) >= MAX_ROWS) return { rows, merged: [], hiddenColumns: [], frozen: 0, more: true, drawings: false };
    const filled = line.flatMap((value, i): Cell[] => (value === "" ? [] : [{ column: i + 1, text: value, value, ...(isNumber(value) ? { number: true as const } : {}) }]));
    cells += filled.length;
    if (filled.length > 0) rows.push({ row, cells: filled });
  }
  return { rows, merged: [], hiddenColumns: [], frozen: 0, more: false, drawings: false };
}

// ---- As it is drawn ----

export interface DrawnCell {
  text: string;
  /** Its place among the columns drawn, from 0. */
  column: number;
  rows: number;
  columns: number;
  look?: "number" | "formula" | undefined;
}

export interface Drawn {
  rows: DrawnCell[][];
  /** How many of them are the head. */
  head: number;
  /** What is not shown, or not as it is in Excel: a sentence each. */
  notes: string[];
}

const count = (n: number, one: string): string => `${n.toLocaleString("en-US")} ${one}${n === 1 ? "" : "s"}`;

/** How many of `numbers`, which rise, are below `from`: the place of the first that is not. */
function placeOf(numbers: readonly number[], from: number): number {
  let [low, high] = [0, numbers.length];
  while (low < high) {
    const middle = (low + high) >> 1;
    if (numbers[middle]! < from) low = middle + 1;
    else high = middle;
  }
  return low;
}

/** `sheet` as the rows and cells to draw, from its first filled row and column on, within the bounds above. */
export function drawn(sheet: Sheet, hiddenSheets = 0, otherSheets = 0): Drawn {
  const filled = sheet.rows
    .flatMap((row) => {
      const cells = row.cells.filter((cell) => cell.text !== "");
      return cells.length > 0 ? [{ ...row, cells }] : [];
    })
    .sort((a, b) => a.row - b.row);
  const first = filled.flatMap((row) => row.cells).reduce((least, cell) => Math.min(least, cell.column), Infinity);
  const last = filled.flatMap((row) => row.cells).reduce((most, cell) => Math.max(most, cell.column), 0);

  let hiddenColumns = 0;
  const columns = new Map<number, number>();
  let more = sheet.more;
  let cutColumns = false;
  for (let column = first; column <= last; column++) {
    if (sheet.hiddenColumns.some(({ from, to }) => column >= from && column <= to)) hiddenColumns++;
    else if (columns.size < MAX_COLUMNS) columns.set(column, columns.size);
    else {
      cutColumns = true;
      break;
    }
  }

  // The rows shown, empty ones between them too, as many as there is room for.
  let [hiddenRows, letters, cut] = [0, 0, false];
  const rows = new Map<number, number>();
  const rowAt = new Map(filled.map((row) => [row.row, row]));
  for (let at = filled[0]?.row ?? 1; at <= (filled.at(-1)?.row ?? 0); at++) {
    const row = rowAt.get(at);
    if (row?.hidden) {
      hiddenRows++;
      continue;
    }
    for (const cell of row?.cells ?? []) letters += columns.has(cell.column) ? Math.min(cell.text.length, MAX_CELL_LETTERS) : 0;
    if (rows.size === MAX_ROWS || (rows.size + 1) * columns.size > MAX_CELLS || letters > MAX_LETTERS) {
      more = true;
      break;
    }
    rows.set(at, rows.size);
  }

  // A merged area is one cell, over what is shown of it. Real ones never lie over each other, so together they are no
  // more than the cells drawn; one that does is left apart, and looking for that ends for a file made of such areas.
  const width = columns.size;
  const covered = new Uint8Array(rows.size * width);
  const spans = new Map<number, { rows: number; columns: number; from: Area }>();
  const [rowNumbers, columnNumbers] = [[...rows.keys()], [...columns.keys()]];
  const frozen = sheet.frozen <= MAX_HEAD_ROWS ? placeOf(rowNumbers, sheet.frozen + 1) : 0;
  const head = rows.size < 2 ? 0 : Math.min(rows.size - 1, Math.max(1, frozen));
  let apart = sheet.moreMerged === true;
  let looks = covered.length * 4;
  for (const area of sheet.merged) {
    const [top, left, right] = [placeOf(rowNumbers, area.top), placeOf(columnNumbers, area.left), placeOf(columnNumbers, area.right + 1)];
    // The head and the rest are two parts of the table: a cell ends at the line between them.
    const bottom = Math.min(placeOf(rowNumbers, area.bottom + 1), top < head ? head : Infinity);
    if (top >= bottom || left >= right) continue;
    looks -= (bottom - top) * (right - left);
    if (looks < 0) {
      apart = true;
      break;
    }
    let free = true;
    for (let at = top; at < bottom && free; at++) free = !covered.subarray(at * width + left, at * width + right).includes(1);
    if (!free) {
      apart = true;
      continue;
    }
    for (let at = top; at < bottom; at++) covered.fill(1, at * width + left, at * width + right);
    spans.set(top * width + left, { rows: bottom - top, columns: right - left, from: area });
  }

  let formulas = false;
  const shown = [...rows].map(([at, index]): DrawnCell[] => {
    const cells = new Map(rowAt.get(at)?.cells.map((cell) => [cell.column, cell]));
    return [...columns].flatMap(([number, column]): DrawnCell[] => {
      const span = spans.get(index * width + column);
      if (!span && covered[index * width + column]) return [];
      const cell = span ? (rowAt.get(span.from.top)?.cells ?? []).find((c) => c.column === span.from.left) : cells.get(number);
      const formula = cell !== undefined && cell.value === undefined;
      formulas ||= formula;
      const text = cell?.text ?? "";
      if (text.length > MAX_CELL_LETTERS) cut = true;
      return [
        {
          text: text.length > MAX_CELL_LETTERS ? `${text.slice(0, MAX_CELL_LETTERS)}…` : text,
          column,
          rows: span?.rows ?? 1,
          columns: span?.columns ?? 1,
          look: formula ? "formula" : cell?.number ? "number" : undefined,
        },
      ];
    });
  });

  // The heading of a column of numbers stands over them, at the right.
  const numbers = new Array<number>(width).fill(0);
  for (const row of shown.slice(head)) for (const cell of row) if (cell.text && cell.columns === 1) numbers[cell.column]! += cell.look === "number" ? 1 : -1;
  for (const row of shown.slice(0, head)) for (const cell of row) if (cell.columns === 1 && numbers[cell.column]! > 0) cell.look ??= "number";

  const hidden = [
    ...(hiddenSheets ? [count(hiddenSheets, "sheet")] : []),
    ...(hiddenRows ? [count(hiddenRows, "row")] : []),
    ...(hiddenColumns ? [count(hiddenColumns, "column")] : []),
  ];
  const part = [...(more ? [`the first ${count(rows.size, "row")}`] : []), ...(cutColumns ? [`the first ${count(width, "column")}`] : [])];
  return {
    rows: shown,
    head,
    notes: [
      ...(shown.length === 0 ? ["This sheet is empty."] : []),
      ...(part.length > 0 ? [`Only a part is shown: ${part.join(" and ")}.`] : []),
      ...(cut ? [`Long texts end after ${count(MAX_CELL_LETTERS, "letter")}.`] : []),
      ...(apart ? ["Some merged cells are shown apart."] : []),
      ...(hidden.length > 0 ? [`Hidden in the file and left out: ${hidden.join(", ")}.`] : []),
      ...(otherSheets ? [`${count(otherSheets, "more sheet")} can't be shown here.`] : []),
      ...(sheet.drawings ? ["Charts and pictures are not shown."] : []),
      ...(formulas ? ["Cells that begin with = show their formula: the file holds no result for them."] : []),
    ],
  };
}
