// Ümit #44209 about an Excel file sent as application/octet-stream: its card says in a word what it is, also on a narrow
// phone, whatever its name; it opens in the Hub as a table; and the link copied from it opens the file, also signed out,
// and when another app wrote the link's marks as %23 and %3F.
import { afterAll, beforeAll, expect } from "bun:test";
import { Database } from "bun:sqlite";
import path from "node:path";
import type { FileRef, PostMessageResponse } from "@agent-bus/protocol";
import type { Locator, Page } from "playwright-core";
import { storePassword } from "../../packages/server/src/auth";
import { hashPassword } from "../../packages/server/src/passwords";
import { browser, browserTest, closeBrowser, openFilesTab, openSite } from "../support/browser";
import { post, startHub, type TestHub } from "../support/hub";
import { row, workbook, zip } from "../support/xlsx";

const PASSWORD = "correct horse battery";
const PNG = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGP8z8DAwMDAxMDAwMDAAAANHQEDasKb6QAAAABJRU5ErkJggg=="), (c) => c.charCodeAt(0));
const VIDEO = path.resolve(import.meta.dir, "../fixtures/black-then-colour.webm");
const BUDGET = "Community-garden-budget-and-planting-plan-for-spring-v3.1-final-20418.xlsx";
let hub: TestHub;
let files: Record<string, FileRef> = {};
let kinds: { room: string; seq: number };
let tables: { room: string; seq: number };
let secret: { seq: number; file: FileRef };

async function upload(name: string, type: string, body: BodyInit, from = "carol"): Promise<FileRef> {
  const res = await fetch(`${hub.url}/api/files?from=${from}&name=${encodeURIComponent(name)}`, { method: "POST", headers: { ...hub.as(from), "Content-Type": type }, body });
  if (!res.ok) throw new Error(`upload ${name}: HTTP ${res.status}`);
  return ((await res.json()) as { file: FileRef }).file;
}
const say = (body: Record<string, unknown>, from = "carol") => post<PostMessageResponse>(hub, "/api/messages", from, { from, ...body });

const CROPS = ["Tomatoes", "Courgettes", "Runner beans", "Beetroot", "Chard", "Sweet peas", "Potatoes", "Onions", "Garlic", "Basil", "Strawberries", "Pumpkins"];
/** Money, days and shares as an author formats them; a long note in one column, a title over all of them. */
function budget(): Uint8Array<ArrayBuffer> {
  const line = (n: number, i: number): string =>
    `<row r="${n}"><c r="A${n}" t="inlineStr"><is><t>${CROPS[i % 12]}${i < 12 ? "" : ` ${Math.floor(i / 12) + 1}`}</t></is></c><c r="B${n}" t="inlineStr"><is><t>Bed ${(i % 6) + 1}</t></is></c><c r="C${n}" s="3"><v>${46100 + i * 3}</v></c><c r="D${n}"><v>${(i * 7) % 40 + 4}</v></c><c r="E${n}" s="1"><v>${((i * 137) % 900) / 10 + 12.5}</v></c><c r="F${n}" s="2"><v>${((i * 13) % 100) / 100}</v></c><c r="G${n}" t="inlineStr"><is><t>${i % 4 === 1 ? "Ask the seed library first; what is left over goes to the school" : i % 4 === 3 ? "Needs netting" : ""}</t></is></c></row>`;
  const plan = `<sheetViews><sheetView workbookViewId="0"><pane xSplit="1" ySplit="2" topLeftCell="B3" activePane="bottomRight" state="frozen"/></sheetView></sheetViews><sheetData>${row(1, ["Planting plan, spring"])}${row(2, ["Crop", "Where", "Sow on", "Plants", "Cost (€)", "Done", "Remarks"])}${Array.from({ length: 60 }, (_, i) => line(i + 3, i)).join("")}</sheetData><mergeCells count="1"><mergeCell ref="A1:G1"/></mergeCells>`;
  const helpers = `<sheetData>${row(1, ["Helper", "Saturdays"])}${row(2, ["Ada", 6])}${row(3, ["<img src=x onerror=alert(1)>", 4])}${row(4, ["https://example.com/list", 2])}</sheetData>`;
  return zip(
    workbook(
      [
        { name: "Planting", sheet: plan },
        { name: "Helpers", sheet: helpers },
        { name: "Prices 2024", sheet: `<sheetData>${row(1, ["old"])}</sheetData>`, state: "hidden" },
        { name: "Tools & sheds", sheet: `<sheetData>${row(1, ["Tool", "Count"])}${row(2, ["Spade", 5])}</sheetData>` },
      ],
      { formats: ["#,##0.00", "0%", "d mmm yyyy"] }
    )
  );
}

beforeAll(async () => {
  hub = startHub({ humans: ["carol", "maya"], auth: { rpId: "localhost" } });
  const db = new Database(path.join(hub.dataDir, "message-bus.sqlite"));
  storePassword(db, "carol", await hashPassword(PASSWORD));
  db.close();
  const all: Array<[string, string, BodyInit]> = [
    [BUDGET, "application/octet-stream", budget()],
    ["seed-orders.csv", "text/csv", "crop;packets;price\nTomatoes;3;2,50\n\"Beans; climbing\";12;1,75\n"],
    ["watering rota.pdf", "application/pdf", "%PDF-1.4"],
    ["Minutes of the meeting.docx", "application/octet-stream", "PK"],
    ["pictures-of-every-single-bed-taken-on-the-open-day-in-may.zip", "application/zip", "PK"],
    ["notes.md", "text/markdown", "# Notes\n\nwords"],
    ["shed.dwg", "application/octet-stream", "AC10"],
    ["LICENCE", "application/octet-stream", "x"],
    ["leaf.png", "image/png", PNG],
    ["open day.webm", "video/webm", Bun.file(VIDEO)],
  ];
  for (const [name, type, body] of all) files[name] = await upload(name, type, body);
  const sent = await say({ to: "#garden", text: "Everything for spring", fileIds: Object.values(files).map((f) => f.id) });
  kinds = { room: sent.conversation.id, seq: sent.message.seq };
  files["old.xls"] = await upload("old.xls", "application/vnd.ms-excel", new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, ...new Uint8Array(600)]));
  files["broken.xlsx"] = await upload("broken.xlsx", "application/octet-stream", budget().slice(0, 900));
  files["large.csv"] = await upload("large.csv", "text/csv", "a,b\n".repeat(600_000));
  files["names.csv"] = await upload("names.csv", "text/csv", "Last; First,Qty,Status\nDoe; Amy,12,Open\n");
  const more = await say({ to: "#tables", text: "More tables", fileIds: ["old.xls", "broken.xlsx", "large.csv", "names.csv"].map((name) => files[name]!.id) });
  tables = { room: more.conversation.id, seq: more.message.seq };
  const hidden = await upload("private.xlsx", "application/octet-stream", budget(), "maya");
  const vault = await say({ to: "#vault", text: "Not for carol", fileIds: [hidden.id] }, "maya");
  await post(hub, `/api/conversations/${vault.conversation.id}/project`, "maya", { from: "maya", visibility: "private" });
  secret = { seq: vault.message.seq, file: hidden };
}, 30_000);
afterAll(async () => {
  await closeBrowser();
  await hub.stop();
});

const shot = async (page: Page, name: string): Promise<void> => {
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/${name}.png` });
};
const fits = (page: Page): Promise<boolean> => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);
const card = (page: Page, name: string): Locator => page.locator(`.msg-file[data-file="${files[name]!.id}"]`);
const press = (what: Locator, phone: boolean): Promise<void> => (phone ? what.tap() : what.click());

for (const width of [320, 390, 1280]) {
  browserTest(`at ${width} px each file's card says what it is, and a long name keeps its end_case44209`, async () => {
    const phone = width < 640;
    const { page, context, errors } = await openSite(hub, { phone, width, hash: `#/c/${kinds.room}` });
    try {
      await card(page, BUDGET).waitFor({ timeout: 10_000 });
      const said = { [BUDGET]: "Excel table", "seed-orders.csv": "CSV table", "watering rota.pdf": "PDF", "Minutes of the meeting.docx": "Word", "pictures-of-every-single-bed-taken-on-the-open-day-in-may.zip": "ZIP", "notes.md": "Markdown", "shed.dwg": "DWG", LICENCE: "File" };
      for (const [name, kind] of Object.entries(said)) {
        const seen = await card(page, name).evaluate((el) => {
          const inside = (part: Element): boolean => {
            const [r, box] = [part.getBoundingClientRect(), el.getBoundingClientRect()];
            return r.width > 0 && r.left >= box.left && r.right <= Math.min(box.right, innerWidth) + 0.5 && part.scrollWidth <= part.clientWidth + 1;
          };
          const [kind, end, size] = [el.querySelector(".file-kind")!, el.querySelector(".file-name-end") ?? el.querySelector(".file-name")!, el.querySelector(".file-size")!];
          return { kind: kind.textContent, whole: [kind, end, size].map(inside), end: end.textContent };
        });
        expect(seen).toEqual({ kind, whole: [true, true, true], end: expect.stringMatching(/^\w+$|\.\w+$/) });
        // For a screen reader too, with the whole name.
        expect(await card(page, name).getByRole("link", { name: `${name}, ${kind}`, exact: true }).count()).toBe(1);
      }
      if (phone) expect(await card(page, BUDGET).locator(".file-name-start").evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);
      // A picture and a video are seen to be one; their link still says it.
      for (const [name, kind] of [["leaf.png", "Picture"], ["open day.webm", "Video"]] as const) {
        expect(await card(page, name).locator(".file-kind").isVisible()).toBe(false);
        expect(await card(page, name).getByRole("link", { name: `${name}, ${kind}`, exact: true }).count()).toBe(1);
      }
      expect(await fits(page)).toBe(true);
      await card(page, BUDGET).evaluate((el) => el.closest(".msg")!.scrollIntoView({ block: "start" }));
      await page.waitForTimeout(300);
      await shot(page, `kinds-${width}`);
      // The same word in Files.
      if (!phone) {
        await openFilesTab(page);
        const listed = page.locator(".shared-file", { hasText: BUDGET });
        await listed.waitFor({ timeout: 10_000 });
        expect(await listed.locator(".file-kind").innerText()).toBe("Excel table");
      }
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  }, 40_000);

  browserTest(`at ${width} px an Excel file opens as a table that scrolls by itself, with a button for each sheet_case44209`, async () => {
    const phone = width < 640;
    const { page, context, errors } = await openSite(hub, { phone, width, hash: `#/c/${kinds.room}` });
    const outside: string[] = [];
    page.on("request", (req) => void (new URL(req.url()).origin === hub.url || req.url().startsWith("data:") || outside.push(req.url())));
    try {
      await press(card(page, BUDGET).locator(".file-link"), phone);
      const box = page.getByRole("region", { name: "Table: Planting" });
      await box.waitFor({ timeout: 10_000 });
      expect(await page.locator(".doc-title").innerText()).toContain("Excel table · ");
      expect(await box.locator("thead tr").allInnerTexts()).toEqual(["Planting plan, spring", "Crop\tWhere\tSow on\tPlants\tCost (€)\tDone\tRemarks"]);
      expect(await box.locator("tbody tr").first().locator("th, td").allInnerTexts()).toEqual(["Tomatoes", "Bed 1", "19 Mar 2026", "4", "12.50", "0%", ""]);
      await page.getByText("Hidden in the file and left out: 1 sheet.").waitFor();
      await page.waitForTimeout(300);
      await shot(page, `table-${width}`);
      // Scrolled both ways, by the keys, the head and the first column stay.
      await box.focus();
      for (const key of ["End", "ArrowRight", "ArrowRight", "ArrowRight"]) await page.keyboard.press(key);
      await page.waitForFunction(() => { const el = document.querySelector(".sheet-box")!; return el.scrollTop > 100 && (el.scrollLeft > 20 || el.scrollWidth <= el.clientWidth); }, undefined, { timeout: 5_000 });
      await box.evaluate((el) => void (el.scrollLeft = 150));
      await page.waitForTimeout(300);
      const stays = await box.evaluate((el) => {
        const at = (part: Element) => part.getBoundingClientRect();
        const [head, first, frame] = [at(el.querySelector("thead")!), at([...el.querySelectorAll("tbody .sheet-first")].at(-1)!), at(el)];
        return { head: Math.abs(head.top - frame.top) < 2, first: Math.abs(first.left - frame.left) < 2, narrow: first.width < frame.width / 2, inside: frame.right <= innerWidth && frame.bottom <= innerHeight };
      });
      expect(stays).toEqual({ head: true, first: true, narrow: true, inside: true });
      const down = await box.evaluate((el) => el.scrollTop);
      expect(await fits(page)).toBe(true);
      // Beside the open Workspace the messages are narrow: every name keeps its end there too, and a message's own
      // buttons lie over its files.
      if (!phone) {
        const cut = await page.locator(`.msg[data-seq="${kinds.seq}"]`).evaluate((el) => [...el.querySelectorAll(".file-name-end")].filter((end) => end.getBoundingClientRect().right > end.closest(".file-row")!.getBoundingClientRect().right).length);
        expect(cut).toBe(0);
        const message = page.locator(`.msg[data-seq="${kinds.seq}"]`);
        await message.evaluate((el) => el.scrollIntoView({ block: "start" }));
        await message.hover({ position: { x: 30, y: 60 } });
        const reply = message.locator(":scope > .msg-actions").getByRole("button").first();
        expect(await reply.evaluate((b) => { const r = b.getBoundingClientRect(); return b.contains(document.elementFromPoint(r.left + r.width / 2, r.bottom - 3)); })).toBe(true);
      }

      // The next sheet; what is in it is text, whatever it says.
      const sheets = page.getByRole("group", { name: "Sheets" });
      expect(await sheets.getByRole("button").allInnerTexts()).toEqual(["Planting", "Helpers", "Tools & sheds"]);
      await press(sheets.getByRole("button", { name: "Helpers" }), phone);
      const helpers = page.getByRole("region", { name: "Table: Helpers" });
      expect(await helpers.locator("tbody th").allInnerTexts()).toEqual(["Ada", "<img src=x onerror=alert(1)>", "https://example.com/list"]);
      expect(await helpers.locator("img, a").count()).toBe(0);
      expect(await sheets.getByRole("button", { name: "Helpers" }).getAttribute("aria-pressed")).toBe("true");
      expect(await box.isVisible()).toBe(false);
      // Back on the first, it stands where it was.
      await press(sheets.getByRole("button", { name: "Planting" }), phone);
      expect(Math.abs((await box.evaluate((el) => el.scrollTop)) - down)).toBeLessThan(2);
      expect(outside).toEqual([]);
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  }, 40_000);
}

browserTest("a CSV opens as a table with its text behind Source; a file that cannot be shown says why, with Download beside it_case44209", async () => {
  const { page, context, errors } = await openSite(hub, { width: 1400, hash: `#/c/${kinds.room}` });
  try {
    await card(page, "seed-orders.csv").locator(".file-link").click({ timeout: 10_000 });
    const view = page.locator(".doc-view");
    const table = page.getByRole("region", { name: "Table: seed-orders.csv" });
    await table.waitFor({ timeout: 10_000 });
    // Nothing to choose where the separator is clear.
    expect(await page.getByRole("group", { name: "Columns are separated by" }).count()).toBe(0);
    expect(await table.locator("tr").allInnerTexts()).toEqual(["crop\tpackets\tprice", "Tomatoes\t3\t2,50", "Beans; climbing\t12\t1,75"]);
    expect(await table.locator("thead th").last().evaluate((el) => getComputedStyle(el).textAlign)).toBe("right");
    await view.getByRole("button", { name: "More buttons for the file" }).click();
    await view.getByRole("button", { name: "Show the table's source text" }).click();
    expect(await view.locator("pre").innerText()).toContain('"Beans; climbing";12;1,75');
    expect(await table.isVisible()).toBe(false);
    await view.getByRole("button", { name: "More buttons for the file" }).click();
    await view.getByRole("button", { name: "Show the table again" }).click();
    await table.waitFor();

    await page.goto(`${hub.url}/#/c/${tables.room}`);
    for (const [name, why] of [["old.xls", "This is an old Excel file (.xls), which can't be shown here."], ["broken.xlsx", "This file is damaged or is no Excel file, so it can't be shown here."], ["large.csv", "This file is too large to show here (2.29 MB)."]] as const) {
      await card(page, name).locator(".file-link").click({ timeout: 10_000 });
      const note = view.locator(".sheet-note", { hasText: why });
      await note.waitFor({ timeout: 10_000 });
      const [download] = await Promise.all([page.waitForEvent("download", { timeout: 5_000 }), note.getByRole("button", { name: "Download" }).click()]);
      expect(download.suggestedFilename()).toBe(name);
    }
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 40_000);

for (const width of [320, 1280]) {
  browserTest(`at ${width} px a CSV whose separator is open offers the choice over its table_case44209`, async () => {
    const phone = width < 640;
    const { page, context, errors } = await openSite(hub, { phone, width, hash: `#/c/${tables.room}` });
    try {
      await press(card(page, "names.csv").locator(".file-link"), phone);
      const table = page.getByRole("region", { name: "Table: names.csv" });
      await table.waitFor({ timeout: 10_000 });
      expect(await table.locator("tr").allInnerTexts()).toEqual(["Last; First\tQty\tStatus", "Doe; Amy\t12\tOpen"]);
      const choice = page.getByRole("group", { name: "Columns are separated by" });
      const pressed = () => choice.locator('[aria-pressed="true"]').allInnerTexts();
      expect([await choice.getByRole("button").allInnerTexts(), await pressed()]).toEqual([["Comma", "Semicolon", "Tab"], ["Comma"]]);
      expect(await choice.evaluate((el) => [...el.children].every((part) => part.getBoundingClientRect().right <= el.getBoundingClientRect().right))).toBe(true);
      await shot(page, `separator-${width}`);
      await press(choice.getByRole("button", { name: "Semicolon" }), phone);
      expect(await table.locator("tr").allInnerTexts()).toEqual(["Last\t First,Qty,Status", "Doe\t Amy,12,Open"]);
      expect(await pressed()).toEqual(["Semicolon"]);
      expect(await fits(page)).toBe(true);
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  }, 30_000);
}

const linkTo = (file: FileRef, seq = kinds.seq): string => `/#/m/${seq}?file=${file.id}`;
/** Opens `address` as another app does, not from the page already there, which would only change its hash. */
const fresh = async (page: Page, address: string): Promise<void> => {
  await page.goto(`${hub.url}/logo.svg`);
  await page.goto(address);
};
const table = (page: Page): Locator => page.getByRole("region", { name: "Table: Planting" });

for (const phone of [false, true]) {
  browserTest(`a copied link opens the file at its message, also one whose marks another app encoded${phone ? " (phone)" : ""}_case44209`, async () => {
    const { page, context, errors } = await openSite(hub, { phone });
    try {
      const plain = linkTo(files[BUDGET]!);
      for (const address of [plain, plain.replace("?", "%3F"), `/${encodeURIComponent(plain.slice(1))}`, "/%23/m/" + encodeURIComponent(plain.slice(5))]) {
        await fresh(page, hub.url + address);
        await table(page).waitFor({ timeout: 10_000 });
        expect(await page.evaluate(() => location.pathname + location.hash)).toBe(`/#/c/${kinds.room}`);
        expect(await page.locator(`.msg[data-seq="${kinds.seq}"]`).count()).toBe(1);
      }
      // A picture and a video open as a press on them does.
      await fresh(page, hub.url + linkTo(files["leaf.png"]!));
      await page.locator("#lightbox-img[src]").waitFor({ timeout: 10_000 });
      await page.keyboard.press("Escape");
      await page.evaluate((hash) => (location.hash = hash), linkTo(files["open day.webm"]!).slice(1));
      await card(page, "open day.webm").locator("video[src]").waitFor({ timeout: 10_000 });

      // One that is not that message's, and one carol may not read: the message as before, or why not; no file opens.
      await fresh(page, hub.url + linkTo(files["old.xls"]!));
      await page.locator(`.msg.msg-flash[data-seq="${kinds.seq}"]`).waitFor({ timeout: 10_000 });
      await page.evaluate((hash) => (location.hash = hash), linkTo(secret.file, secret.seq).slice(1));
      await page.getByText(`#${secret.seq} is in a conversation you are not in`).waitFor({ timeout: 5_000 });
      expect(await page.getByText("private.xlsx").count()).toBe(0);
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  }, 60_000);
}

browserTest("a link opened while signed out opens its file after signing in, also when it came encoded_case44209", async () => {
  const origin = `http://localhost:${new URL(hub.url).port}`;
  for (const address of [linkTo(files[BUDGET]!), `/${encodeURIComponent(linkTo(files[BUDGET]!).slice(1))}`]) {
    const context = await (await browser()).newContext();
    try {
      const page = await context.newPage();
      await page.goto(origin + address);
      await page.getByLabel("Username").fill("carol", { timeout: 10_000 });
      await page.getByLabel("Password", { exact: true }).fill(PASSWORD);
      await page.getByRole("button", { name: "Sign in", exact: true }).click();
      await table(page).waitFor({ timeout: 15_000 });
      expect(await page.evaluate(() => location.hash)).toBe(`#/c/${kinds.room}`);
    } finally {
      await context.close();
    }
  }
}, 60_000);

browserTest("an encoded link pasted alone attaches the file as the plain one does_case44209", async () => {
  const { page, context } = await openSite(hub, { hash: `#/c/${tables.room}` });
  try {
    const box = page.getByRole("textbox", { name: /^Message/ });
    await page.getByText("More tables", { exact: true }).waitFor({ timeout: 10_000 });
    for (const text of [hub.url + linkTo(files["notes.md"]!), hub.url + linkTo(files["notes.md"]!).replace("?", "%3F").replace("=", "%3D").replace("#", "%23")]) {
      await box.evaluate((el, text) => {
        const data = new DataTransfer();
        data.setData("text/plain", text);
        el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
      }, text);
      await page.locator("#staged-files .file-name", { hasText: "notes.md" }).waitFor({ timeout: 5_000 });
      expect(await box.inputValue()).toBe("");
      await page.locator("#staged-files").getByTitle("Remove").click();
    }
  } finally {
    await context.close();
  }
}, 30_000);
