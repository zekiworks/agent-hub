// Small .xlsx files made in a test: a ZIP put together by hand (stored or deflated entries) with the XML parts Excel
// writes. `sheet` is a <worksheet>'s inside, so a test writes the very cells it is about.
import { deflateRawSync } from "node:zlib";

export interface Entry {
  name: string;
  data: string | Uint8Array;
  /** Not packed. */
  stored?: boolean;
  /** Marked as locked with a password. */
  encrypted?: boolean;
  /** What the ZIP says of its unpacked size, when that is not true. */
  claims?: number;
}

export function zip(entries: Entry[]): Uint8Array<ArrayBuffer> {
  const parts: Uint8Array[] = [];
  const list: Uint8Array[] = [];
  let at = 0;
  for (const { name, data, stored, encrypted, claims } of entries) {
    const plain = typeof data === "string" ? new TextEncoder().encode(data) : data;
    const packed = stored ? plain : new Uint8Array(deflateRawSync(plain));
    const title = new TextEncoder().encode(name);
    const common = new DataView(new ArrayBuffer(26));
    common.setUint16(0, 20, true);
    common.setUint16(2, encrypted ? 1 : 0, true);
    common.setUint16(4, stored ? 0 : 8, true);
    common.setUint32(10, Bun.hash.crc32(plain), true);
    common.setUint32(14, packed.length, true);
    common.setUint32(18, claims ?? plain.length, true);
    common.setUint16(22, title.length, true);
    const head = new Uint8Array(common.buffer);
    const local = new Uint8Array([0x50, 0x4b, 3, 4, ...head, ...title]);
    const central = new Uint8Array(46 + title.length);
    central.set([0x50, 0x4b, 1, 2, 20, 0, ...head]);
    new DataView(central.buffer).setUint32(42, at, true);
    central.set(title, 46);
    parts.push(local, packed);
    list.push(central);
    at += local.length + packed.length;
  }
  const size = list.reduce((sum, one) => sum + one.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, entries.length, true);
  end.setUint16(10, entries.length, true);
  end.setUint32(12, size, true);
  end.setUint32(16, at, true);
  return new Uint8Array(Buffer.concat([...parts, ...list, new Uint8Array(end.buffer)]));
}

export interface SheetPart {
  name: string;
  /** What stands in its <worksheet>. */
  sheet: string;
  state?: "hidden" | "veryHidden";
  /** Its relation's kind, "worksheet" unless it is a chart. */
  kind?: string;
}

const HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const MAIN = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
const REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const relations = (all: Array<[id: string, kind: string, target: string]>): string =>
  `${HEAD}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${all.map(([id, kind, target]) => `<Relationship Id="${id}" Type="${REL}/${kind}" Target="${target}"/>`).join("")}</Relationships>`;

/** The entries of a workbook; `texts` are its shared strings (<si> insides), `formats` its cell styles' number formats. */
export function workbook(sheets: SheetPart[], options: { texts?: string[]; formats?: string[]; date1904?: boolean; stored?: boolean } = {}): Entry[] {
  const { texts = [], formats = [], date1904, stored } = options;
  const styles = `${HEAD}<styleSheet ${MAIN}><numFmts count="${formats.length}">${formats.map((code, i) => `<numFmt numFmtId="${164 + i}" formatCode="${Bun.escapeHTML(code)}"/>`).join("")}</numFmts><cellStyleXfs count="1"><xf numFmtId="9"/></cellStyleXfs><cellXfs count="${formats.length + 1}"><xf numFmtId="0"/>${formats.map((_, i) => `<xf numFmtId="${164 + i}" applyNumberFormat="1"><alignment wrapText="1"/></xf>`).join("")}</cellXfs></styleSheet>`;
  const entries: Entry[] = [
    { name: "[Content_Types].xml", data: `${HEAD}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>` },
    { name: "_rels/.rels", data: relations([["rId1", "officeDocument", "xl/workbook.xml"]]) },
    {
      name: "xl/workbook.xml",
      data: `${HEAD}<workbook ${MAIN}><workbookPr${date1904 ? ' date1904="1"' : ""}/><sheets>${sheets.map(({ name, state }, i) => `<sheet name="${Bun.escapeHTML(name)}" sheetId="${i + 1}"${state ? ` state="${state}"` : ""} r:id="rId${i + 1}"/>`).join("")}</sheets></workbook>`,
    },
    {
      name: "xl/_rels/workbook.xml.rels",
      data: relations([
        ...sheets.map(({ kind = "worksheet" }, i): [string, string, string] => [`rId${i + 1}`, kind, i % 2 ? `/xl/worksheets/sheet${i + 1}.xml` : `worksheets/sheet${i + 1}.xml`]),
        ["rId900", "styles", "styles.xml"],
        ["rId901", "sharedStrings", "sharedStrings.xml"],
      ]),
    },
    { name: "xl/styles.xml", data: styles },
    { name: "xl/sharedStrings.xml", data: `${HEAD}<sst ${MAIN}>${texts.map((text) => `<si>${text}</si>`).join("")}</sst>` },
    ...sheets.map(({ sheet }, i) => ({ name: `xl/worksheets/sheet${i + 1}.xml`, data: `${HEAD}<worksheet ${MAIN}>${sheet}</worksheet>` })),
  ];
  return stored === undefined ? entries : entries.map((entry) => ({ ...entry, stored }));
}

/** A row of plain cells from column A on: a text goes in as it is, a number as a number. */
export function row(number: number, values: Array<string | number | undefined>, style?: number): string {
  const cells = values.map((value, i) => {
    if (value === undefined) return "";
    const at = `r="${String.fromCharCode(65 + i)}${number}"${style === undefined ? "" : ` s="${style}"`}`;
    return typeof value === "number" ? `<c ${at}><v>${value}</v></c>` : `<c ${at} t="inlineStr"><is><t>${Bun.escapeHTML(value)}</t></is></c>`;
  });
  return `<row r="${number}">${cells.join("")}</row>`;
}
