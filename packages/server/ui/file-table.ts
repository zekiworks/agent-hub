// An Excel file or a CSV in the File tab, as a table (Ümit #44209: "I should be able to open it in the hub"), and a file
// the tab does not show, with its Download. What is in the file goes on the page as text only.
import { fileUrl } from "./api";
import type { FileRef } from "@agent-bus/protocol";
import { errorText } from "./format";
import { h } from "./html";
import type { Drawn, Sheet } from "./sheet";

/** The reader, asked for when the first table is opened: few pages need it. An address, not a module to build in. */
const reader = (address = "/sheet.js"): Promise<typeof import("./sheet")> => import(address);

/** The text of the CSV file `response` brings. */
export async function tableText(response: Response): Promise<string> {
  const bytes = new Uint8Array(await response.arrayBuffer());
  return (await reader()).csvText(bytes);
}

/** `text`, and Download beside it: the press goes to `download`, the file's own (in ⋯, out of sight). */
export function downloadNote(text: string, download: HTMLAnchorElement): HTMLElement {
  const note = h("div", "doc-note sheet-note");
  const button = h("button", "btn", "Download");
  button.type = "button";
  button.addEventListener("click", () => download.click());
  note.append(h("p", "", text), button);
  return note;
}

/** `view` and, behind the `toggle` in the file's ⋯, its source `text`; `toggled` hears which of the two is shown from now on. */
export function withSource(view: HTMLElement, text: string, toggle: HTMLButtonElement, what: "page" | "table", toggled?: (source: boolean) => void): HTMLElement[] {
  const source = h("pre", "doc-text", text);
  source.hidden = true;
  toggle.hidden = false;
  const name = (): void => {
    toggle.title = source.hidden ? `Show the ${what}'s source text` : `Show the ${what} again`;
    toggle.setAttribute("aria-label", toggle.title);
    toggle.dataset.label = source.hidden ? "Show the source" : `Show the ${what}`;
  };
  name();
  toggle.addEventListener("click", () => {
    source.hidden = !source.hidden;
    view.hidden = !source.hidden;
    name();
    toggled?.(!source.hidden);
  });
  return [view, source];
}

const SEPARATORS = [[",", "Comma"], [";", "Semicolon"], ["\t", "Tab"]] as const;

/** The CSV `text` of a file as a table, its text behind Source. Where more than one mark may separate its columns, a choice of them. */
export async function csvTable(text: string, name: string, download: HTMLAnchorElement, toggle: HTMLButtonElement): Promise<HTMLElement[]> {
  const { csvSeparators, drawn, readCsv } = await reader();
  // The name of a .tsv says it.
  const possible = /\.tsv$/i.test(name) && text.includes("\t") ? ["\t"] : csvSeparators(text);
  const draw = (separator: string): HTMLElement => tableView(drawn(readCsv(text, separator)), name, download);
  let table = draw(possible[0]!);
  if (possible.length === 1) return withSource(table, text, toggle, "table");
  const view = h("div", "sheet-view");
  const bar = h("div", "sheet-btns sheet-marks");
  bar.setAttribute("role", "group");
  bar.setAttribute("aria-label", "Columns are separated by");
  bar.append(h("span", "sheet-btns-name", "Columns separated by"));
  for (const [mark, label] of SEPARATORS) {
    const button = h("button", "shared-kind-btn sheet-btn", label);
    button.type = "button";
    button.setAttribute("aria-pressed", String(mark === possible[0]));
    button.addEventListener("click", () => {
      for (const other of bar.querySelectorAll("button")) other.setAttribute("aria-pressed", String(other === button));
      const next = draw(mark);
      table.replaceWith(next);
      table = next;
    });
    bar.append(button);
  }
  view.append(bar, table);
  return withSource(view, text, toggle, "table");
}

/** Shows the workbook `file` in `content`: a button per sheet, when there are several, over the sheet's table. */
export async function showWorkbook(content: HTMLElement, file: FileRef, download: HTMLAnchorElement): Promise<void> {
  try {
    const loaded = fetch(fileUrl(file.id)).then((res) => {
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.arrayBuffer();
    });
    const [{ drawn, NotShown, readWorkbook }, bytes] = await Promise.all([reader(), loaded]);
    const problem = (error: unknown): HTMLElement => {
      if (!(error instanceof NotShown)) throw error;
      return downloadNote(error.message, download);
    };
    const book = await readWorkbook(new Uint8Array(bytes)).catch(problem);
    if (book instanceof HTMLElement) return content.replaceChildren(book);
    if (book.sheets.length === 0) return content.replaceChildren(downloadNote("This file has no sheet that can be shown here.", download));
    const view = h("div", "sheet-view");
    // Each sheet is read when it is first shown, and kept: back on it, it stands where it was.
    const shown = new Map<number, Promise<HTMLElement>>();
    const show = async (index: number): Promise<void> => {
      buttons.forEach((button, i) => button.setAttribute("aria-pressed", String(i === index)));
      let table = shown.get(index);
      if (!table) {
        const draw = (sheet: Sheet): HTMLElement => tableView(drawn(sheet, book.hiddenSheets, book.otherSheets), book.sheets[index]!, download);
        shown.set(index, (table = book.read(index).then(draw).catch(problem)));
      }
      const element = await table;
      // Another was chosen meanwhile.
      if (buttons[index]!.getAttribute("aria-pressed") !== "true") return;
      if (!element.isConnected) view.append(element);
      for (const other of view.querySelectorAll<HTMLElement>(":scope > :not(.sheet-btns)")) other.hidden = other !== element;
    };
    const buttons = book.sheets.map((name, index) => {
      const button = h("button", "shared-kind-btn sheet-btn", name);
      button.type = "button";
      button.title = name;
      button.addEventListener("click", () => void show(index));
      return button;
    });
    if (buttons.length > 1) {
      const bar = h("div", "sheet-btns");
      bar.setAttribute("role", "group");
      bar.setAttribute("aria-label", "Sheets");
      bar.append(...buttons);
      view.append(bar);
    }
    content.replaceChildren(view);
    await show(0);
  } catch (error) {
    content.replaceChildren(h("p", "doc-note", `Could not load ${file.name}: ${errorText(error)}`));
  }
}

/** The keyboard goes into the opened file `view`: the arrows then scroll it, a table in its own box. */
export function focusFile(view: HTMLElement): void {
  const table = [...view.querySelectorAll<HTMLElement>(".sheet-box")].find((box) => box.checkVisibility());
  (table ?? view.querySelector<HTMLElement>(".doc-body"))?.focus();
}

/** What is said of a sheet, over its table: a box that scrolls by itself, its head and first column staying in sight. */
function tableView({ rows, head, notes }: Drawn, name: string, download: HTMLAnchorElement): HTMLElement {
  const view = h("div", "sheet-view");
  if (notes.length > 0) view.append(downloadNote(notes.join(" "), download));
  if (rows.length === 0) return view;
  const box = h("div", "sheet-box");
  // Reached with Tab, then scrolled with the arrows.
  box.tabIndex = 0;
  box.setAttribute("role", "region");
  box.setAttribute("aria-label", `Table: ${name}`);
  const table = h("table", "sheet");
  const draw = (cells: Drawn["rows"][number], inHead: boolean): HTMLTableRowElement => {
    const line = h("tr");
    for (const cell of cells) {
      const first = cell.column === 0 && cell.columns === 1;
      const element = h(inHead || first ? "th" : "td", [first ? "sheet-first" : "", cell.look ? `sheet-${cell.look}` : ""].join(" ").trim());
      // The text of a cell over several columns, often a title, stays in sight as they scroll by.
      element.append(cell.columns > 1 ? h("span", "sheet-wide", cell.text) : cell.text);
      if (inHead || first) (element as HTMLTableCellElement).scope = inHead ? "col" : "row";
      if (cell.rows > 1) element.rowSpan = cell.rows;
      if (cell.columns > 1) element.colSpan = cell.columns;
      line.append(element);
    }
    return line;
  };
  const body = h("tbody");
  body.append(...rows.slice(head).map((row) => draw(row, false)));
  if (head > 0) {
    const top = h("thead");
    top.append(...rows.slice(0, head).map((row) => draw(row, true)));
    table.append(top);
    // A head of long texts would leave no room for the rows under it: it then scrolls with them.
    new ResizeObserver(() => box.classList.toggle("sheet-tall-head", top.offsetHeight > box.clientHeight / 2)).observe(box);
  }
  table.append(body);
  box.append(table);
  view.append(box);
  return view;
}
