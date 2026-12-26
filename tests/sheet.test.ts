// The reader of Excel files and CSVs (ui/sheet.ts; Ümit #44209) on small files made here: every kind of cell, dates and
// numbers as Excel shows them, and a stranger's broken, locked or overblown file, which ends in one plain sentence.
import { expect, test } from "bun:test";
import { csvSeparators, csvText, drawn, formatted, MAX_COLUMNS, MAX_ROWS, NotShown, readCsv, readWorkbook, type Drawn, type Sheet } from "../packages/server/ui/sheet";
import { row, workbook, zip, type Entry } from "./support/xlsx";

const words = ({ rows }: Drawn): string[][] => rows.map((cells) => cells.map((cell) => cell.text));
const open = (entries: Entry[]) => readWorkbook(zip(entries));
/** The first sheet with `inside` as its <worksheet>. */
const only = async (inside: string, options?: Parameters<typeof workbook>[1]): Promise<Sheet> => (await open(workbook([{ name: "One", sheet: inside }], options))).read(0);
const refused = (work: Promise<unknown>): Promise<string> =>
  work.then(
    () => "shown",
    (error) => (error instanceof NotShown ? error.message : `not said plainly: ${error}`)
  );

for (const stored of [false, true]) {
  test(`every kind of cell is read, ${stored ? "stored" : "deflated"}`, async () => {
    const sheet = await only(
      `<sheetData>
        <row r="2"><c r="B2" t="s"><v>0</v></c><c r="D2" t="s"><v>1</v></c><c r="C2" t="inlineStr"><is><r><t>in</t></r><r><t>line</t></r></is></c></row>
        <row r="4"><c r="B4"><v>1.5</v></c><c r="C4" t="b"><v>1</v></c><c r="D4" t="e"><v>#DIV/0!</v></c></row>
        <row r="5"><c r="B5"><f>SUM(B4)*2</f><v>3</v></c><c r="C5" t="str"><f>"a"&amp;"b"</f><v>ab &lt;b&gt;</v></c><c r="D5"><f>B4+1</f></c><c r="E5" s="0"/></row>
      </sheetData>`,
      { stored, texts: ["<t>Name &amp; more</t>", "<r><rPr><b/></rPr><t>rich </t></r><r><t xml:space=\"preserve\">text_x000D_</t></r><rPh sb=\"0\" eb=\"1\"><t>aid</t></rPh>"] }
    );
    expect(sheet.rows.flatMap((r) => r.cells.map((c) => [r.row, c.column, c.value]))).toEqual([
      [2, 2, "Name & more"], [2, 4, "rich text\r"], [2, 3, "inline"],
      [4, 2, 1.5], [4, 3, true], [4, 4, "#DIV/0!"],
      [5, 2, 3], [5, 3, "ab <b>"], [5, 4, undefined],
    ]);
    // From the first filled row and column on, in the columns' order, the empty row between them kept.
    const shown = drawn(sheet);
    expect(words(shown)).toEqual([["Name & more", "inline", "rich text\r"], ["", "", ""], ["1.5", "TRUE", "#DIV/0!"], ["3", "ab <b>", "=B4+1"]]);
    expect(shown.head).toBe(1);
    expect(shown.notes).toEqual(["Cells that begin with = show their formula: the file holds no result for them."]);
  });
}

test("sheets come in their order without the hidden ones, which are counted, and each is read by its own path", async () => {
  const book = await open(
    workbook([
      { name: "Zeta & co", sheet: `<sheetData>${row(1, ["z"])}</sheetData>` },
      { name: "Draft", sheet: "", state: "hidden" },
      { name: "Chart", sheet: "", kind: "chartsheet" },
      { name: "Alpha", sheet: `<sheetData>${row(1, ["a"])}</sheetData>` },
      { name: "Deep", sheet: "", state: "veryHidden" },
    ])
  );
  expect([book.sheets, book.hiddenSheets, book.otherSheets]).toEqual([["Zeta & co", "Alpha"], 2, 1]);
  const shown = drawn(await book.read(1), book.hiddenSheets, book.otherSheets);
  expect(words(shown)).toEqual([["a"]]);
  expect(shown.notes).toEqual(["Hidden in the file and left out: 2 sheets.", "1 more sheet can't be shown here."]);
});

test("numbers show as Excel shows them", () => {
  const shows = (n: number, format: string): string => formatted(n, format);
  expect(
    [
      [0.1 + 0.2, "General"], [123456.789012, "General"], [1 / 3, "General"], [9007199254740991, "General"], [-4, "General"],
      [0.125, "0%"], [0.07, "0.0%"], [1234.5, "#,##0.00"], [1.005, "0.00"], [-1234.5, "#,##0.0;(#,##0.0)"], [-0.001, "0.00"],
      [12, '0" kg"'], [5, "[$€-407] #,##0.00"], [1234, '_(* #,##0_);_(* \\(#,##0\\);_(* "-"??_);_(@_)'], [0, '_(* #,##0_);_(* \\(#,##0\\);_(* "-"??_);_(@_)'],
      // Only its red colour says that it is below zero there; here the sign does.
      [-5, "0.00;[Red]0.00"], [1234567, "#,##0,"], [12345, "0.00E+00"], [7, "000"], [0.5, "# ?/?"], [3, "@"],
    ].map(([n, format]) => shows(n as number, format as string))
  ).toEqual([
    "0.3", "123456.789", "0.3333333333", "9007199254740991", "-4",
    "13%", "7.0%", "1,234.50", "1.01", "(1,234.5)", "0.00",
    "12 kg", "€ 5.00", "1,234", "-",
    "-5.00", "1,235", "1.23E+04", "007", "0.5", "3",
  ]);
});

test("each part of a format is done right, or the number shows plainly", () => {
  const cases: Array<[format: string, n: number, shown: string]> = [
    // Commas at the end, also after the decimals or before the point, leave out three digits each.
    ["#,##0.0,,", -1234500, "-1.2"], ["#,##0.0,,", 1234567890, "1,234.6"], ["0,", 1234567, "1235"], ["#,##0,", 1234567, "1,235"], ["0.00,\"k\"", 1234, "1.23k"],
    ["0.0,,\" M\"", 2500000, "2.5 M"], ["#,##0,.0", 1234567, "1,234.6"], ["0.0,%", 5000, "500.0%"], ["0,000", 5, "0,005"],
    // Parts for above zero, below, zero and texts.
    ["0;-0;\"none\"", 0, "none"], ["0;(0)", -3, "(3)"], ["0.0;[Red]0.0", -3, "-3.0"], ["0.0;[Red]0.0", -0.001, "0.0"], ["0;0\" CR\"", -3, "3 CR"], ["0;;", -3, ""], [";;;", 3, ""], ["0;0;-", 0, "-"],
    ["0;@", -3, "-3"], ["0.0;-0.0;0.0;@", 2, "2.0"], ["General;[Red]-General", -2.5, "-2.5"], ["General\" kg\"", -2, "-2 kg"], ["[Blue]\"up \"0;[Red]\"down \"0", -4, "down 4"],
    // Quoted and escaped words, room for a bracket, fill, colours, money.
    ["\"0,0 \"0", 7, "0,0 7"], ["\\#0", 7, "#7"], ["_-* #,##0.00_-;-* #,##0.00_-", -1234.5, "-1,234.50"], ["[Color 10]0.0", 1, "1.0"], ["[$₺-41F]#,##0.00", 1234.5, "₺1,234.50"], ["$#,##0", -5, "-$5"], ["#,##0.00 [$USD]", 5, "5.00 USD"],
    ["\"n/a\"", 5, "n/a"], ["0%", 0.256, "26%"], ["0.0 %", -0.256, "-25.6 %"],
    // Digits: # and ? write no 0 of their own.
    ["#.##", 0.5, ".5"], ["0.##", 5, "5."], ["0.0#", 5, "5.0"], ["0.#0", 5.1, "5.10"], ["#", 0, ""], ["0##", 5, "005"], ["0.0??", 1.25, "1.25"], [".00", 0.5, ".50"],
    ["0.00E+00", 0.000123, "1.23E-04"], ["0.0E-0", 12300, "1.2E4"], ["0E+0", -4567, "-5E+3"],
    // Not known here: the number itself.
    ["# ?/?", 1.5, "1.5"], ["0/100", 0.5, "0.5"], ["[>=1000]0.0,\"k\";0", 1500, "1500"], ["[=1]\"yes\";\"no\"", 1, "1"], ["##0.0E+0", 12345, "12345"], ["#,##0.0E+0", 12345, "12345"], ["000-00-0000", 123456789, "123456789"],
    ["# ##0", 12345, "12345"], ["[DBNum1]0", 12, "12"], ["0.0,0", 12, "12"], ["0 k", 12, "12"], ["0\"open", 12, "12"], ["0;0;0;0;0", 12, "12"], ["@", 12, "12"], ["", 12, "12"], ["[Red]", 12, "12"], ["ggge", 12, "12"], ["yyyy-mm-dd 0", 12, "12"],
  ];
  expect(cases.map(([format, n]) => [format, n, formatted(n, format)])).toEqual(cases);
});

test("dates follow the 1900 calendar with its 29 February that never was, or the 1904 one", () => {
  const day = (n: number, from1904 = false): string => formatted(n, "yyyy-mm-dd", from1904);
  expect([1, 59, 60, 61, 44927].map((n) => day(n))).toEqual(["1900-01-01", "1900-02-28", "1900-02-29", "1900-03-01", "2023-01-01"]);
  expect([0, 1, 43465].map((n) => day(n, true))).toEqual(["1904-01-01", "1904-01-02", "2023-01-01"]);
  // Not a date: the number itself.
  expect([day(-3), day(3_000_000)]).toEqual(["-3", "3000000"]);
  const at = 44927 + (13 * 3600 + 5 * 60 + 9) / 86_400;
  expect(["dddd, d mmmm yyyy", "dd.mm.yy", "ddd d-mmm", "h:mm AM/PM", "yyyy-mm-dd hh:mm:ss", 'd" of "mmmm', "mm:ss", "m/d/yyyy h:mm"].map((format) => formatted(at, format))).toEqual([
    "Sunday, 1 January 2023", "01.01.23", "Sun 1-Jan", "1:05 PM", "2023-01-01 13:05:09", "1 of January", "05:09", "1/1/2023 13:05",
  ]);
  expect([formatted(1.25, "[h]:mm:ss"), formatted(0.7, "hh:mm:ss"), formatted(0.5, "h:mm"), formatted(1.25, "[h]:mm", true)]).toEqual(["30:00:00", "16:48:00", "12:00", "30:00"]);
});

test("a cell's style gives its format, by its own code or Excel's number for one", async () => {
  const cells = `<sheetData><row r="1"><c r="A1" s="1"><v>0.5</v></c><c r="B1" s="2"><v>366</v></c><c r="C1"><v>2</v></c><c r="D1" t="d"><v>2024-05-06T00:00:00</v></c></row></sheetData>`;
  const sheet = await only(cells, { formats: ["0.0%", "dd/mm/yyyy"], date1904: true });
  expect(sheet.rows[0]!.cells.map((c) => [c.text, c.number])).toEqual([["50.0%", true], ["01/01/1905", true], ["2", true], ["2024-05-06", true]]);
});

test("merged cells are one, hidden rows and columns are left out and said, and frozen rows are the head", async () => {
  const sheet = await only(`<sheetViews><sheetView><pane ySplit="2" topLeftCell="A3" state="frozen"/></sheetView></sheetViews><cols><col min="3" max="3" hidden="1"/></cols><sheetData>
    ${row(1, ["Title over all"])}${row(2, ["Name", "Unit", "secret", "Amount"])}${row(3, ["Team", "a", "x", 1])}${row(4, [undefined, "b", "x", 2])}<row r="5" hidden="1"><c r="A5"><v>9</v></c></row>${row(6, ["End", "c", "x", 3])}
    </sheetData><mergeCells><mergeCell ref="A1:D1"/><mergeCell ref="A3:A4"/><mergeCell ref="A900:B901"/></mergeCells><drawing r:id="rId1"/>`);
  const shown = drawn(sheet);
  expect(words(shown)).toEqual([["Title over all"], ["Name", "Unit", "Amount"], ["Team", "a", "1"], ["b", "2"], ["End", "c", "3"]]);
  expect([shown.head, shown.rows[0]![0]!.columns, shown.rows[2]![0]!.rows, shown.rows[3]![0]!.column]).toEqual([2, 3, 2, 1]);
  // The heading over numbers stands at the right as they do.
  expect(shown.rows[1]!.map((cell) => cell.look)).toEqual([undefined, undefined, "number"]);
  expect(shown.notes).toEqual(["Hidden in the file and left out: 1 row, 1 column.", "Charts and pictures are not shown."]);
});

test("a merged area over the head and the rows under it ends with the head, and every row keeps all its columns", async () => {
  const shown = drawn(await only(`<sheetData>${row(1, ["a", "b"])}${row(2, [undefined, "c"])}${row(3, ["d", "e"])}</sheetData><mergeCells><mergeCell ref="A1:A2"/></mergeCells>`));
  expect(shown.rows.map((cells) => cells.reduce((n, cell) => n + cell.columns, 0))).toEqual([2, 2, 2]);
  expect(shown.rows[0]![0]!.rows).toBe(1);
});

test("ordinary merged cells are all one cell each, thousands of them; those over each other show apart, which is said", async () => {
  const lines = (n: number, columns = 4): string => Array.from({ length: n }, (_, i) => row(i + 1, Array.from({ length: columns }, (_, c) => (c % 2 ? undefined : i)))).join("");
  const pairs = (n: number): string => Array.from({ length: n }, (_, i) => `<mergeCell ref="A${i + 1}:B${i + 1}"/><mergeCell ref="C${i + 1}:D${i + 1}"/>`).join("");
  // Those under the last row read are neither shown nor missed.
  const many = drawn(await only(`<sheetData>${lines(1500)}</sheetData><mergeCells>${pairs(30_000)}</mergeCells>`));
  expect([many.rows.length, many.notes]).toEqual([1500, []]);
  expect(many.rows.every((cells) => cells.map((cell) => cell.columns).join() === "2,2" || cells.map((cell) => cell.columns).join() === "2,1")).toBe(true);

  const over = drawn(await only(`<sheetData>${lines(4)}</sheetData><mergeCells><mergeCell ref="A2:B3"/><mergeCell ref="B3:C4"/><mergeCell ref="C2:C3"/></mergeCells>`));
  expect(over.rows[1]!.map((cell) => [cell.column, cell.rows, cell.columns])).toEqual([[0, 2, 2], [2, 2, 1]]);
  expect(over.notes).toEqual(["Some merged cells are shown apart."]);
});

test("a sheet of endless merged areas over each other is over quickly, and says what it leaves", async () => {
  const lines = `<sheetData>${Array.from({ length: 400 }, (_, i) => row(i + 1, Array.from({ length: 20 }, () => i))).join("")}</sheetData>`;
  const areas = (one: (i: number) => string): Promise<Sheet> => only(`${lines}<mergeCells>${Array.from({ length: 400_000 }, (_, i) => `<mergeCell ref="${one(i)}"/>`).join("")}</mergeCells>`);
  for (const one of [() => "A1:T400", (i: number) => `A${(i % 399) + 1}:T400`, (i: number) => `T${400 - (i % 399)}:T400`, () => "A1:XFD1048576", () => "Z1:XFD400"]) {
    const sheet = await areas(one);
    const started = performance.now();
    const shown = drawn(sheet);
    expect(performance.now() - started).toBeLessThan(1000);
    expect(sheet.merged.length).toBe(20_000);
    expect(shown.notes).toEqual(["Some merged cells are shown apart."]);
  }
}, 30_000);

test("only a part of a large sheet is shown, and it says so", async () => {
  const wide = Array.from({ length: MAX_COLUMNS + 5 }, (_, i) => `<c><v>${i}</v></c>`).join("");
  const long = (rows: number, after = ""): Promise<Sheet> => only(`<sheetData>${Array.from({ length: rows }, (_, i) => `<row r="${i + 1}"><c r="A${i + 1}"><v>${i}</v></c></row>`).join("")}${after}</sheetData>`);
  expect(drawn(await long(MAX_ROWS)).notes).toEqual([]);
  const cut = drawn(await long(MAX_ROWS + 1));
  expect([cut.rows.length, cut.notes]).toEqual([MAX_ROWS, ["Only a part is shown: the first 2,000 rows."]]);
  // Rows further down that only have a colour are no more of it.
  expect(drawn(await long(MAX_ROWS, '<row r="9999"><c r="A9999" s="1"/></row>')).notes).toEqual([]);
  const columns = drawn(await only(`<sheetData><row>${wide}</row></sheetData>`));
  expect([columns.rows[0]!.length, columns.notes]).toEqual([MAX_COLUMNS, ["Only a part is shown: the first 100 columns."]]);
  const text = drawn(await only(`<sheetData>${row(1, ["x".repeat(5000)])}</sheetData>`));
  expect([text.rows[0]![0]!.text.length, text.notes]).toEqual([2001, ["Long texts end after 2,000 letters."]]);
});

test("a ZIP bomb ends while it is unpacked, long before all of it is out", async () => {
  // 1 GB of spaces packs to 1 MB; it says it is small.
  const { deflateRawSync } = await import("node:zlib");
  const million = new Uint8Array(1024 * 1024).fill(32);
  const entries = workbook([{ name: "One", sheet: "" }]);
  const bomb = Array.from({ length: 200 }, () => million);
  const packed = new Uint8Array(deflateRawSync(Buffer.concat(bomb)));
  expect(packed.length).toBeLessThan(400_000);
  const file = zip(entries.map((entry) => (entry.name.endsWith("sheet1.xml") ? { ...entry, data: Buffer.concat(bomb), claims: 10 } : entry)));
  const book = await readWorkbook(file);
  // What comes out is counted: it ends at the first bound, 32 MB, not at 200.
  const decoded: number[] = [];
  const decode = TextDecoder.prototype.decode;
  TextDecoder.prototype.decode = function (this: TextDecoder, ...args: Parameters<typeof decode>) {
    if (args[0]) decoded.push((args[0] as Uint8Array).byteLength);
    return decode.apply(this, args);
  };
  try {
    expect(await refused(book.read(0))).toBe("This file is too large once unpacked, so it can't be shown here.");
  } finally {
    TextDecoder.prototype.decode = decode;
  }
  expect(decoded.reduce((sum, n) => sum + n, 0)).toBeLessThanOrEqual(32 * 1024 * 1024);
}, 30_000);

test("a damaged, locked, old or other file is one plain sentence", async () => {
  const damaged = "This file is damaged or is no Excel file, so it can't be shown here.";
  const good = workbook([{ name: "One", sheet: `<sheetData>${row(1, ["a".repeat(300), 1])}</sheetData>` }]);
  const whole = zip(good);
  expect(await refused(readWorkbook(whole))).toBe("shown");
  expect(await refused(readWorkbook(whole.slice(0, whole.length - 300)))).toBe(damaged);
  expect(await refused(readWorkbook(new Uint8Array()))).toBe(damaged);
  expect(await refused(readWorkbook(new TextEncoder().encode("<html>not a workbook</html>")))).toBe(damaged);
  expect(await refused(open([{ name: "word/document.xml", data: "<w/>" }]))).toBe(damaged);
  // Every byte of the packed parts in turn made wrong: never anything but a table or that sentence.
  for (let at = 0; at < whole.length; at += 7) {
    const broken = whole.slice();
    broken[at]! ^= 0xff;
    const said = await refused(readWorkbook(broken).then((book) => (book.sheets.length ? book.read(0) : undefined)).then((sheet) => sheet && drawn(sheet)));
    expect(["shown", damaged, "This file is protected with a password, so it can't be shown here."]).toContain(said);
  }
  const cutSheet = good.map((entry) => (entry.name.endsWith("sheet1.xml") ? { ...entry, data: (entry.data as string).slice(0, -40) } : entry));
  expect(await refused((await open(cutSheet)).read(0))).toBe(damaged);

  const locked = "This file is protected with a password, so it can't be shown here.";
  expect(await refused(open(good.map((entry) => ({ ...entry, encrypted: true }))))).toBe(locked);
  // As Excel locks one: an old Office file with the packed workbook inside; and an old workbook itself.
  const ole = (part: string) => new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, ...new Uint8Array(600), ...Buffer.from(part, "utf16le"), ...new Uint8Array(64)]);
  expect(await refused(readWorkbook(ole("EncryptedPackage")))).toBe(locked);
  expect(await refused(readWorkbook(ole("Workbook")))).toBe("This is an old Excel file (.xls), which can't be shown here.");
});

test("a sheet made to keep the page busy is over quickly", async () => {
  const started = performance.now();
  const n = 200_000;
  for (const inside of [`<sheetData>${"<row a=\"".repeat(n)}`, `<sheetData>${"<!-- ".repeat(n)}`, `<sheetData>${"<c ".repeat(n)}`]) expect(await refused(only(inside))).toStartWith("This file is damaged");
  // Merged areas all over each other, and columns without end.
  const merges = `<mergeCell ref="A1:CV2000"/>`.repeat(n);
  const shown = drawn(await only(`<cols>${'<col min="1" max="1" hidden="1"/>'.repeat(n)}</cols><sheetData>${row(1, [1, 2, 3])}${row(2000, [1, 2, 3])}</sheetData><mergeCells>${merges}</mergeCells>`));
  expect(shown.rows.length).toBe(MAX_ROWS);
  readCsv(`${"1".repeat(500_000)}x,2\n"${"a,".repeat(100_000)}`);
  expect(performance.now() - started).toBeLessThan(8000);
}, 30_000);

const csv = (text: string): string[][] => words(drawn(readCsv(text)));

test("CSV: separators found from the content, quotes, line breaks, BOM and CRLF", () => {
  expect(csv('\uFEFFname,note\r\n"Doe, Jane","said ""hi""\r\nand left"\r\nBo,\r\n')).toEqual([["name", "note"], ["Doe, Jane", 'said "hi"\r\nand left'], ["Bo", ""]]);
  expect(csv("ad;fiyat\nelma;1,5\narmut;2,5\n")).toEqual([["ad", "fiyat"], ["elma", "1,5"], ["armut", "2,5"]]);
  expect(csv("1,5;2,5\n3,5;4,5")).toEqual([["1,5", "2,5"], ["3,5", "4,5"]]);
  expect(csv("a\tb, c\td\n1\t2, 3\t4")).toEqual([["a", "b, c", "d"], ["1", "2, 3", "4"]]);
  expect(csv("id,text\n1,a;b;c\n2,d")).toEqual([["id", "text"], ["1", "a;b;c"], ["2", "d"]]);
  expect(csv("sep=;\na;b,c\n1;2,3")).toEqual([["a", "b,c"], ["1", "2,3"]]);
  expect(csv("one\ntwo\n\nfour")).toEqual([["one"], ["two"], [""], ["four"]]);
  expect(csv('a,b\n"never closed,1\n2')).toEqual([["a", "b"], ["never closed,1\n2", ""]]);
  expect(drawn(readCsv("")).notes).toEqual(["This sheet is empty."]);
});

test("CSV: where the first lines leave the separator open, the likeliest comes first and the others are offered", () => {
  const cases: Array<[text: string, separators: string[]]> = [
    ["Last; First,Qty,Status\nDoe; Amy,12,Open\nRoe; Bo,3,Closed", [",", ";"]],
    // Commas that are parts of numbers separate nothing.
    ["1,5;2,5", [";"]], ["1,5;2,5\n3,5;4,5", [";"]], ["1.234,50;2\n7,25;3", [";"]], ["1,5\t2,5\n3,5\t4,5", ["\t"]],
    // Also beside names that have one: the semicolon first, but it may be otherwise.
    ["Doe, Jane;1,5\nRoe, Ann;2,5", [";", ","]],
    ["a,b\n1,2", [","]], ["ad;fiyat\nelma;1,5", [";"]], ["id,text\n1,a;b;c\n2,d", [","]], ["one\ntwo", [","]], ["", [","]], ["sep=;\na;b,c,d", [";"]],
    ["name\tplace\nAda\tParis, France", ["\t"]],
  ];
  expect(cases.map(([text]) => [text, csvSeparators(text)])).toEqual(cases);
  const text = cases[0]![0];
  expect(csv(text)[1]).toEqual(["Doe; Amy", "12", "Open"]);
  expect(words(drawn(readCsv(text, ";")))[1]).toEqual(["Doe", " Amy,12,Open"]);
});

test("CSV: numbers stand at the right with their heading, and a formula stays the text it is", () => {
  const shown = drawn(readCsv("what,sum\nx,\"1,234.50\"\ny,-3%\n=1+1,n/a"));
  expect(shown.rows.map((cells) => cells.map((cell) => cell.look))).toEqual([[undefined, "number"], [undefined, "number"], [undefined, "number"], [undefined, undefined]]);
  expect(shown.rows[3]![0]!.text).toBe("=1+1");
  const cut = drawn(readCsv("a,b\n".repeat(MAX_ROWS + 10)));
  expect([cut.rows.length, cut.notes]).toEqual([MAX_ROWS, ["Only a part is shown: the first 2,000 rows."]]);
});

test("CSV: UTF-8, and what Excel on Windows writes", () => {
  expect(csvText(new TextEncoder().encode("ğüş"))).toBe("ğüş");
  expect(csvText(new Uint8Array([0xff, 0xfe, ...Buffer.from("ğ\tş", "utf16le")]))).toBe("ğ\tş");
  expect(csvText(new Uint8Array([0xf0, 0xfc, 0xfe]))).toBe("ğüş");
});
