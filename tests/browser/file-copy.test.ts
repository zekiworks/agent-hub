// Every file has a copy button beside Share (Ümit #38166, #38444, #38480). A page can put only a picture on the clipboard,
// so any other file is copied as a link to its message that names it; pasted alone into a box that takes files it attaches
// that very file, uploading nothing. A picture the browser cannot copy goes as its link too. A file the paster may not read, a link among other words and another Hub's link stay text, and the
// link opens its message, and the file there (file-link-opens-file.test.ts). Copied and pasted with the browser's real clipboard and keys.
import { afterAll, beforeAll, expect } from "bun:test";
import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { formatBytes, type FileRef, type Message, type MessagesResponse, type PostMessageResponse, type PublishFileResponse } from "@agent-bus/protocol";
import type { BrowserContext, Locator, Page, Route } from "playwright-core";
import { startTaskExtension, type TaskExtension } from "../helpers";
import { browserTest, closeBrowser, openSite, type OpenOptions, openFilesTab } from "../support/browser";
import { post, startHub, type TestHub } from "../support/hub";

const VIDEO = path.resolve(import.meta.dir, "../fixtures/black-then-colour.webm");
const NOTE = "That file isn't available to you";
const PUBLIC = "https://hub.example.com";
let hub: TestHub;
let dataDir = "";
let taskExt: TaskExtension;
let site: ReturnType<typeof Bun.serve>;
let films = "";
let cuts = "";
let film: FileRef;
let filmSeq = 0;
/** The film as published. */
let launchDemo = 0;
/** The film's reply in a thread, a film in a room of maya's alone, a bug with one, a forwarded one. */
let reply: { seq: number; file: FileRef };
let secret: { seq: number; file: FileRef };
let bugSeq = 0;
let forwarded = { room: "", seq: 0 };
let linkedUrl = "";

const PNG = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGP8z8DAwMDAxMDAwMDAAAANHQEDasKb6QAAAABJRU5ErkJggg=="), (c) => c.charCodeAt(0));
/** One message with every kind of file, one with a long name. */
const KINDS: Array<[string, string, BodyInit]> = [
  ["notes.md", "text/markdown", "# Notes\n\nwords"],
  ["numbers.csv", "text/csv", "a,b\n1,2\n"],
  ["paper.pdf", "application/pdf", "%PDF-1.4"],
  ["the-quarterly-numbers-of-every-single-team-in-one-very-long-archive-name.zip", "application/zip", "PK"],
  ["theme.mp3", "audio/mpeg", "ID3"],
  ["photo.heic", "image/heic", "not a picture this browser draws"],
  ["dot.png", "image/png", PNG],
];
/** A voice message, and one whose picture and Markdown file are shown in its text (/inline). */
let voice: { room: string; seq: number; file: FileRef };
let inline: { room: string; seq: number; files: FileRef[] };
let kinds: { room: string; seq: number; files: FileRef[] };

async function upload(name: string, from = "carol", type = "video/webm", body: BodyInit = Bun.file(VIDEO)): Promise<FileRef> {
  const res = await fetch(`${hub.url}/api/files?from=${from}&name=${encodeURIComponent(name)}`, {
    method: "POST",
    headers: { ...hub.as(from), "Content-Type": type },
    body,
  });
  if (!res.ok) throw new Error(`upload: HTTP ${res.status}`);
  return ((await res.json()) as { file: FileRef }).file;
}
const say = (body: Record<string, unknown>, from = "carol") => post<PostMessageResponse>(hub, "/api/messages", from, { from, ...body });
const link = (seq: number, file: FileRef, origin = hub.url) => `${origin}/#/m/${seq}?file=${file.id}`;
/** The link Copy makes: the page is open at 127.0.0.1, which opens on this computer only, so it has the Hub's public address (Ümit #44209). */
const copiedLink = (seq: number, file: FileRef) => link(seq, file, PUBLIC);

beforeAll(async () => {
  dataDir = mkdtempSync(path.join(tmpdir(), "video-copy-"));
  taskExt = await startTaskExtension(dataDir);
  site = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response(Bun.file(VIDEO), { headers: { "Content-Type": "video/webm" } }) });
  hub = startHub({ humans: ["carol", "maya"], dataDir, taskExtension: taskExt.url, publicUrls: [PUBLIC], linkPreviewHosts: [`127.0.0.1:${site.port}`] });
  film = await upload("demo film.webm");
  const sent = await say({ to: "#films", text: "The demo film", fileIds: [film.id] });
  films = sent.conversation.id;
  filmSeq = sent.message.seq;
  launchDemo = (await post<PublishFileResponse>(hub, `/api/conversations/${films}/published`, "carol", { from: "carol", fileId: film.id, name: "Launch demo" })).version.id;
  const cut = await upload("second cut.webm");
  reply = { file: cut, seq: (await say({ replyToSeq: filmSeq, text: "A shorter cut", fileIds: [cut.id] })).message.seq };
  cuts = (await say({ to: "#cuts", text: "Cuts go here" })).conversation.id;
  const hidden = await upload("private film.webm", "maya");
  const vault = await say({ to: "#vault", text: "Not for carol", fileIds: [hidden.id] }, "maya");
  await post(hub, `/api/conversations/${vault.conversation.id}/project`, "maya", { from: "maya", visibility: "private" });
  secret = { file: hidden, seq: vault.message.seq };
  const broken = await upload("broken player.webm");
  bugSeq = (await say({ conversationId: cuts, text: "The player stops", fileIds: [broken.id], task: { type: "bug", title: "Player stops" } })).message.seq;
  const copy = await post(hub, `/api/messages/${filmSeq}/forward`, "carol", { from: "carol", to: "#archive", note: "kept" });
  forwarded = { room: copy.message.conversationId, seq: copy.message.seq };
  const files: FileRef[] = [];
  for (const [name, type, body] of KINDS) files.push(await upload(name, "carol", type, body));
  const all = await say({ to: "#kinds", text: "Every kind", fileIds: files.map((f) => f.id) });
  kinds = { room: all.conversation.id, seq: all.message.seq, files };
  const spoken = await upload("voice-1.webm", "carol", "audio/webm", new Uint8Array(2048).fill(7));
  const said = await say({ to: "#voices", text: "", fileIds: [spoken.id] });
  voice = { room: said.conversation.id, seq: said.message.seq, file: spoken };
  const shown = [files[6]!, files[0]!];
  const inText = await say({ to: "#inline", text: "A picture:\n\n/inline{#1}\n\nand the notes:\n\n/inline{#2}\n\nthat is all", fileIds: shown.map((f) => f.id) });
  inline = { room: inText.conversation.id, seq: inText.message.seq, files: shown };
  linkedUrl = `http://127.0.0.1:${site.port}/clips/launch%20film.webm`;
  await say({ to: "#linked", text: `Online: ${linkedUrl}` });
}, 30_000);
afterAll(async () => {
  site.stop(true);
  await closeBrowser();
  await hub.stop();
  taskExt.stop();
});

const messageBox = (page: Page) => page.getByRole("textbox", { name: /^Message/ });
const chips = (page: Page) => page.locator("#staged-files .file-name").allInnerTexts();
const clipboard = (page: Page) => page.evaluate(() => navigator.clipboard.readText());
/** Waits until the clipboard holds `want` (page.waitForFunction takes a promise itself for a yes). */
const clipboardIs = async (page: Page, want: string): Promise<void> => {
  for (const end = Date.now() + 5_000; Date.now() < end && (await clipboard(page)) !== want; ) await Bun.sleep(50);
  expect(await clipboard(page)).toBe(want);
};
const go = (page: Page, id: string) => page.evaluate((hash) => (location.hash = hash), `#/c/${id}`);
const shownIn = async (page: Page, id: string, words: string) => {
  await go(page, id);
  await page.getByText(words, { exact: true }).first().waitFor({ timeout: 10_000 });
};
const lastIn = async (id: string): Promise<Message> => {
  const res = await fetch(`${hub.url}/api/conversations/${id}/messages`, { headers: hub.as("carol") });
  return ((await res.json()) as MessagesResponse).messages.at(-1)!;
};
const storedFiles = () => readdirSync(path.join(dataDir, "files")).length;

/** The site with the clipboard allowed, and the uploads it makes counted. */
async function open(options: OpenOptions): Promise<{ page: Page; context: BrowserContext; errors: string[]; uploads: () => number }> {
  const opened = await openSite(hub, options);
  await opened.context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: hub.url });
  let uploads = 0;
  opened.page.on("request", (req) => {
    if (req.method() === "POST" && new URL(req.url()).pathname === "/api/files") uploads++;
  });
  return { ...opened, uploads: () => uploads };
}

/** `text` on the clipboard and pasted into `box` with the keys. */
async function paste(page: Page, box: Locator, text: string): Promise<void> {
  await page.evaluate((t) => navigator.clipboard.writeText(t), text);
  await box.focus();
  await page.keyboard.press("Control+V");
}

for (const phone of [false, true]) {
  browserTest(`Copy on a video, then paste in another room, sends the same file without an upload${phone ? " (phone, touch)" : ""}_case38444`, async () => {
    const { page, context, errors, uploads } = await open({ phone, hash: `#/c/${films}` });
    try {
      const copy = page.locator(`.msg[data-seq="${filmSeq}"] .file-row`).getByRole("button", { name: "Copy link to demo film.webm" });
      await copy.waitFor({ timeout: 10_000 });
      await (phone ? copy.tap() : copy.click());
      await page.getByRole("status").filter({ hasText: "Link copied" }).waitFor({ timeout: 5_000 });
      // Exactly the message's address with the file: no key, no address of the file itself.
      expect(await clipboard(page)).toBe(`${PUBLIC}/#/m/${filmSeq}?file=${film.id}`);

      await shownIn(page, cuts, "Cuts go here");
      const before = storedFiles();
      const box = messageBox(page);
      await box.fill("Look: ");
      await page.keyboard.press("Control+V");
      await page.locator("#staged-files .file-name").waitFor({ timeout: 5_000 });
      expect(await chips(page)).toEqual(["demo film.webm"]);
      expect(await page.locator("#staged-files .file-size").innerText()).toBe(formatBytes(film.size));
      expect(await box.inputValue()).toBe("Look: ");
      // Pasted again it is not there twice; it waits in its room's box, not in another's; × takes it off.
      await page.keyboard.press("Control+V");
      await page.waitForTimeout(300);
      expect(await box.inputValue()).toBe("Look: ");
      expect(await chips(page)).toEqual(["demo film.webm"]);
      await shownIn(page, films, "The demo film");
      expect(await chips(page)).toEqual([]);
      await shownIn(page, cuts, "Cuts go here");
      expect(await chips(page)).toEqual(["demo film.webm"]);
      await page.locator("#staged-files").getByTitle("Remove").click();
      expect(await chips(page)).toEqual([]);

      await box.fill(`the film ${phone}`);
      await page.keyboard.press("Control+V");
      await page.locator("#staged-files .file-name").waitFor({ timeout: 5_000 });
      const send = page.getByRole("button", { name: "Send", exact: true });
      await (phone ? send.tap() : send.click());
      await page.locator(".msg").filter({ hasText: `the film ${phone}` }).getByRole("button", { name: "Copy link to demo film.webm" }).waitFor({ timeout: 10_000 });
      const last = await lastIn(cuts);
      expect([last.text, last.files]).toEqual([`the film ${phone}`, [film]]);
      expect(await chips(page)).toEqual([]);
      expect([uploads(), storedFiles()]).toEqual([0, before]);
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  }, 40_000);
}

/** What the clipboard holds: its text, or "picture W×H" for a PNG. */
const holds = (page: Page) =>
  page.evaluate(async () => {
    const [item] = await navigator.clipboard.read();
    if (!item?.types.includes("image/png")) return navigator.clipboard.readText();
    const bitmap = await createImageBitmap(await item.getType("image/png"));
    return `picture ${bitmap.width}×${bitmap.height}`;
  });

for (const phone of [false, true]) {
  browserTest(`every kind of file copies and pastes as itself: a picture as the picture, any other as its link${phone ? " (phone)" : ""}_case38480`, async () => {
    const { page, context, errors, uploads } = await open({ phone, hash: `#/c/${kinds.room}` });
    try {
      const message = page.locator(`.msg[data-seq="${kinds.seq}"]`);
      await message.getByRole("button", { name: "Copy link to notes.md" }).waitFor({ timeout: 10_000 });
      // The one the browser cannot draw has lost its preview by now, and still has its button.
      await page.waitForFunction(() => !document.querySelector('.image-preview img[alt="photo.heic"]'), undefined, { timeout: 5_000 });
      for (const file of kinds.files) {
        await page.evaluate(() => navigator.clipboard.writeText("nothing yet"));
        const copy = message.getByRole("button", { name: `Copy ${/^image\/(?!heic)/.test(file.mimeType) ? "" : "link to "}${file.name}`, exact: true });
        await (phone ? copy.tap() : copy.click());
        await page.waitForFunction(() => document.querySelector(".copy-confirmed"), undefined, { timeout: 5_000 });
        expect(await holds(page)).toBe(file.name === "dot.png" ? "picture 2×2" : copiedLink(kinds.seq, file));
        await messageBox(page).focus();
        await page.keyboard.press("Control+V");
        await page.locator("#staged-files .file-name").waitFor({ timeout: 5_000 });
        // A picture is a new one, as before; any other is the file itself.
        expect(await chips(page)).toEqual([file.name === "dot.png" ? expect.stringMatching(/^pasted-.*\.png$/) : file.name]);
        expect(await messageBox(page).inputValue()).toBe("");
        await page.locator("#staged-files").getByTitle("Remove").click();
        await page.waitForFunction(() => !document.querySelector(".copy-confirmed"), undefined, { timeout: 5_000 });
      }
      expect([uploads(), errors]).toEqual([0, []]);
    } finally {
      await context.close();
    }
  }, 60_000);
}

for (const width of [390, 320]) {
  browserTest(`at ${width} px every file's buttons stay inside the message, whatever its name_case38480`, async () => {
    const { page, context } = await open({ phone: true, width, hash: `#/c/${kinds.room}` });
    try {
      const message = page.locator(`.msg[data-seq="${kinds.seq}"]`);
      await message.getByRole("button", { name: "Copy link to notes.md" }).waitFor({ timeout: 10_000 });
      const outside = await message.evaluate((el) => {
        const right = Math.min(innerWidth, el.getBoundingClientRect().right);
        return [...el.querySelectorAll<HTMLElement>(".file-row button")]
          .filter((b) => b.getBoundingClientRect().right > right || b.getBoundingClientRect().width < 24)
          .map((b) => b.title);
      });
      expect(outside).toEqual([]);
      // ↩ 🎤 ↪, Share and Copy of the one with the long name.
      const long = message.locator(".file-row", { hasText: "very-long-archive-name.zip" });
      expect(await long.getByRole("button").count()).toBe(5);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      // Opened, a text's tools are all in reach too, ⋯ and ✕ among them.
      await message.getByText("notes.md").click();
      const head = page.locator(".doc-head");
      // The last to come: in the row, or in ⋯.
      await head.locator(".msg-speak-btn").waitFor({ state: "attached", timeout: 10_000 });
      const cut = await head.evaluate((el) => {
        const right = el.getBoundingClientRect().right;
        return [...el.querySelectorAll<HTMLElement>("button")].filter((b) => b.checkVisibility() && b.getBoundingClientRect().right > right).map((b) => b.title);
      });
      expect(cut).toEqual([]);
    } finally {
      await context.close();
    }
  }, 30_000);
}

browserTest("an opened text file has Copy the text and Copy of the file, each its own_case38480", async () => {
  const { page, context, errors } = await open({ hash: `#/c/${kinds.room}`, width: 1400 });
  try {
    const notes = kinds.files[0]!;
    await page.locator(`.msg[data-seq="${kinds.seq}"]`).getByText("notes.md").click();
    const head = page.locator(".doc-head");
    await head.getByRole("button", { name: "Copy the text", exact: true }).click();
    await clipboardIs(page, "# Notes\n\nwords");
    // In ⋯, where the row has no room for it (Ümit #45012).
    const more = head.getByRole("button", { name: "More buttons for the file" });
    await more.click();
    await head.getByRole("button", { name: "Copy link to notes.md", exact: true }).click();
    await clipboardIs(page, copiedLink(kinds.seq, notes));
    // Kept over a refresh with the file.
    await page.reload();
    await more.click({ timeout: 10_000 });
    await head.getByRole("button", { name: "Copy link to notes.md", exact: true }).waitFor({ timeout: 10_000 });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 30_000);

browserTest("without the Clipboard API (plain http), Copy still copies, in a bug's window too_case38444", async () => {
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${cuts}` });
  try {
    await context.addInitScript(() => {
      Object.defineProperty(navigator, "clipboard", { value: undefined, configurable: true });
      Object.defineProperty(window, "ClipboardItem", { value: undefined, configurable: true });
    });
    // A picture, which this browser cannot put on the clipboard, goes as its link: beside it and in the viewer.
    await page.goto(`${hub.url}/?plain#/c/${kinds.room}`);
    const box = messageBox(page);
    await page.getByRole("button", { name: "Copy link to dot.png" }).click();
    await page.getByRole("status").filter({ hasText: "Link copied" }).waitFor({ timeout: 5_000 });
    await box.focus();
    await page.keyboard.press("Control+V");
    await page.locator("#staged-files .file-name").waitFor({ timeout: 5_000 });
    expect(await chips(page)).toEqual(["dot.png"]);
    await page.waitForFunction(() => document.querySelector<HTMLImageElement>("#staged-files img")?.naturalWidth === 2, undefined, { timeout: 5_000 });
    await page.locator("#staged-files").getByTitle("Remove").click();
    await page.locator('.image-preview:has(img[alt="dot.png"])').click();
    await page.getByRole("button", { name: "Copy the picture" }).click();
    await page.locator("#lightbox-copy", { hasText: "Copied" }).waitFor({ timeout: 5_000 });
    await page.keyboard.press("Escape");
    // Closed, the viewer lets its picture go and hands the focus back to the one in the message, a moment later.
    await page.waitForFunction(() => !document.querySelector("#lightbox-img")!.hasAttribute("src"), undefined, { timeout: 5_000 });
    await box.focus();
    await page.keyboard.press("Control+V");
    await page.locator("#staged-files .file-name").waitFor({ timeout: 5_000 });
    expect([await chips(page), await box.inputValue()]).toEqual([["dot.png"], ""]);
    await go(page, cuts);
    const message = page.locator(`.msg[data-seq="${bugSeq}"]`);
    await message.getByRole("button", { name: "Copy link to broken player.webm" }).waitFor({ timeout: 10_000 });
    await message.hover();
    await message.getByRole("button", { name: `Buttons for message #${bugSeq}` }).or(message.locator(".msg-overflow-btn")).first().click();
    await message.getByRole("button", { name: `Open bug #${bugSeq}'s page` }).click();
    const dialog = page.getByRole("dialog", { name: "Bugs" });
    await dialog.getByRole("button", { name: "Copy link to broken player.webm" }).click();
    await dialog.getByRole("status").filter({ hasText: "Link copied" }).waitFor({ timeout: 5_000 });
    // The comment box there takes it as well.
    const comment = dialog.getByLabel("Comment on this bug");
    await comment.focus();
    await page.keyboard.press("Control+V");
    await dialog.locator(".bug-reply .new-thread-files").getByText("broken player.webm").waitFor({ timeout: 5_000 });
    expect(await comment.inputValue()).toBe("");
    await comment.fill("Seen here");
    await dialog.getByRole("button", { name: "Send comment", exact: true }).click();
    await dialog.getByRole("list", { name: "Comments" }).getByRole("button", { name: "Copy link to broken player.webm" }).waitFor({ timeout: 10_000 });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 40_000);

browserTest("Copy also shows on a forwarded video, in Files, in Published, and as Copy link on a linked video_case38444", async () => {
  const { page, context, errors } = await open({ hash: `#/c/${forwarded.room}`, width: 1400 });
  try {
    // The forwarded copy's link names the message that carries it, which its readers may read.
    await page.locator(".msg-forwarded").getByRole("button", { name: "Copy link to demo film.webm" }).click();
    await page.getByRole("status").filter({ hasText: "Copied" }).first().waitFor({ timeout: 5_000 });
    const copied = copiedLink(forwarded.seq, film);
    expect(await clipboard(page)).toBe(copied);
    await paste(page, messageBox(page), copied);
    await page.locator("#staged-files .file-name").waitFor({ timeout: 5_000 });
    expect(await chips(page)).toEqual(["demo film.webm"]);

    await shownIn(page, films, "The demo film");
    // "Copied" lies where the menu opens.
    await page.locator(".forward-toast-close").click();
    await openFilesTab(page);
    const pane = page.locator(".shared-shell");
    await pane.getByText("demo film.webm").first().click();
    await pane.locator(".shared-host:not([hidden])").getByRole("button", { name: "Copy link to demo film.webm" }).click();
    await clipboardIs(page, copiedLink(filmSeq, film));
    await page.evaluate(() => navigator.clipboard.writeText(""));
    await pane.getByRole("button", { name: "Published", exact: true }).click();
    await pane.locator(".published-host").getByRole("button", { name: "Copy link to demo film.webm" }).click();
    // It names the version too, whose file may be another one later (Can #44376).
    await clipboardIs(page, `${copiedLink(filmSeq, film)}&published=${launchDemo}`);

    await page.goto(`${hub.url}/`);
    const linked = (await (await fetch(`${hub.url}/api/state`, { headers: hub.as("carol") })).json()) as { conversations: Array<{ id: string; name?: string }> };
    await go(page, linked.conversations.find((c) => c.name === "linked")!.id);
    const copyLink = page.locator(".link-preview-actions").getByRole("button", { name: "Copy link" });
    await copyLink.waitFor({ timeout: 15_000 });
    await copyLink.click();
    await page.getByRole("status").filter({ hasText: "Link copied" }).waitFor({ timeout: 5_000 });
    expect(await clipboard(page)).toBe(linkedUrl);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("a link copied at the Hub's public address pastes as the video; among words, from another Hub, or plain text pastes as text_case38444", async () => {
  const { page, context, errors } = await open({ hash: `#/c/${cuts}` });
  try {
    const box = messageBox(page);
    await box.waitFor();
    await page.getByText("Cuts go here", { exact: true }).waitFor({ timeout: 10_000 });
    for (const text of [`see ${link(filmSeq, film)}`, `${link(filmSeq, film)} please`, link(filmSeq, film, "https://other.example.com"), `${hub.url}/#/m/${filmSeq}`, "just words"]) {
      await box.fill("");
      await paste(page, box, text);
      await page.waitForTimeout(300);
      expect([await box.inputValue(), await chips(page)]).toEqual([text, []]);
    }
    // Ordinary text is still undone by the keys.
    await box.fill("");
    await page.keyboard.type("typed ");
    await paste(page, box, "pasted");
    expect(await box.inputValue()).toBe("typed pasted");
    await page.keyboard.press("Control+Z");
    expect(await box.inputValue()).toBe("typed ");
    // Typing around a pasted video keeps its undo as well.
    await paste(page, box, link(filmSeq, film, PUBLIC));
    await page.locator("#staged-files .file-name").waitFor({ timeout: 5_000 });
    expect([await box.inputValue(), await chips(page)]).toEqual(["typed ", ["demo film.webm"]]);
    await page.keyboard.type("more");
    expect(await box.inputValue()).toBe("typed more");
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 40_000);

browserTest("a file the paster may not read, or gone from its message, stays a link and the box says so_case38444", async () => {
  const { page, context, errors } = await open({ hash: `#/c/${cuts}` });
  try {
    const box = messageBox(page);
    await page.getByText("Cuts go here", { exact: true }).waitFor({ timeout: 10_000 });
    // The private film; the private file named with a message carol may read; a deleted message's film.
    const doomed = await upload("doomed.webm");
    const { message } = await say({ to: "#films", text: "soon gone", fileIds: [doomed.id] });
    await post(hub, `/api/messages/${message.seq}/delete`, "carol", { from: "carol" });
    for (const text of [link(secret.seq, secret.file), link(filmSeq, secret.file), link(message.seq, doomed)]) {
      await box.fill("");
      await paste(page, box, text);
      await page.getByText(NOTE).waitFor({ timeout: 5_000 });
      expect([await box.inputValue(), await chips(page)]).toEqual([text, []]);
      await page.reload();
      await page.getByText("Cuts go here", { exact: true }).waitFor({ timeout: 10_000 });
    }
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 40_000);

browserTest("New thread takes a pasted video, also in its title box; so does New bug's description_case38444", async () => {
  // New thread… is in the room's menu with threads on.
  await post(hub, "/api/settings", "carol", { from: "carol", key: "threads", value: true });
  const { page, context, errors, uploads } = await open({ hash: `#/c/${cuts}`, width: 1400 });
  try {
    await page.getByText("Cuts go here", { exact: true }).waitFor({ timeout: 10_000 });
    await page.getByRole("button", { name: "Bugs", exact: true }).locator("visible=true").first().click();
    await page.getByRole("button", { name: "+ New bug" }).click();
    const description = page.getByLabel("Description", { exact: true });
    await paste(page, description, link(filmSeq, film));
    await page.locator(".bug-form .new-thread-files").getByText("demo film.webm").waitFor({ timeout: 5_000 });
    expect(await description.inputValue()).toBe("");
    await page.getByLabel("Title", { exact: true }).fill("Film has no sound");
    await page.getByRole("button", { name: "Create", exact: true }).click();
    await page.getByRole("heading", { name: "Film has no sound" }).waitFor({ timeout: 10_000 });
    expect((await lastIn(cuts)).files).toEqual([film]);

    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "Conversation menu" }).click();
    await page.getByRole("menuitem", { name: "New thread…" }).click();
    const dialog = page.getByRole("dialog").filter({ hasText: "First message" });
    const title = dialog.getByLabel(/^Title/).first();
    await paste(page, title, link(filmSeq, film));
    await dialog.locator(".new-thread-files").getByText("demo film.webm").waitFor({ timeout: 5_000 });
    expect(await title.inputValue()).toBe("");
    await title.fill("About the film");
    await dialog.getByRole("button", { name: "Start thread" }).click();
    await dialog.waitFor({ state: "detached", timeout: 10_000 });
    const started = await lastIn(cuts);
    expect([started.text, started.files]).toEqual(["About the film", [film]]);
    expect([uploads(), errors]).toEqual([0, []]);
  } finally {
    await post(hub, "/api/settings", "carol", { from: "carol", key: "threads", value: false });
    await context.close();
  }
}, 40_000);

browserTest("an unconfirmed message with a pasted video is named and replayed by Retry with the same file_case38444", async () => {
  const { page, context, uploads } = await open({ hash: `#/c/${cuts}` });
  try {
    await page.getByText("Cuts go here", { exact: true }).waitFor({ timeout: 10_000 });
    let posts = 0;
    await page.route((url) => url.pathname === "/api/messages", (route) => (route.request().method() === "POST" && posts++ < 5 ? route.abort("connectionreset") : route.continue()));
    await paste(page, messageBox(page), link(filmSeq, film));
    await page.locator("#staged-files .file-name").waitFor({ timeout: 5_000 });
    await messageBox(page).fill("retry the film");
    await page.getByRole("button", { name: "Send", exact: true }).click();
    const again = page.getByRole("button", { name: "Retry", exact: true });
    await again.waitFor({ timeout: 25_000 });
    expect(await page.locator("#composer-error").innerText()).toContain('"retry the film" 📎 demo film.webm');
    expect(await chips(page)).toEqual(["demo film.webm"]);
    await again.click();
    await page.locator("#staged-files .file-name").waitFor({ state: "detached", timeout: 10_000 });
    const last = await lastIn(cuts);
    expect([last.text, last.files, await messageBox(page).inputValue(), uploads()]).toEqual(["retry the film", [film], "", 0]);
  } finally {
    await context.close();
  }
}, 50_000);

browserTest("the copied link opens its message, typed in, clicked in a message or from another app, also in a thread_case38444", async () => {
  const { page, context, errors } = await openSite(hub, { hash: `#/m/${filmSeq}?file=${film.id}` });
  const inView = async (seq: number) => {
    const message = page.locator(`.msg[data-seq="${seq}"]`);
    await message.waitFor({ timeout: 10_000 });
    await page.waitForFunction((n) => {
      const r = document.querySelector(`.msg[data-seq="${n}"]`)?.getBoundingClientRect();
      return !!r && r.top >= 0 && r.bottom <= innerHeight;
    }, seq, { timeout: 5_000 });
    return page.evaluate(() => location.hash);
  };
  try {
    expect(await inView(filmSeq)).toBe(`#/c/${films}`);
    await go(page, cuts);
    await page.getByText("Cuts go here", { exact: true }).waitFor({ timeout: 10_000 });
    await page.evaluate((hash) => (location.hash = hash), `#/m/${reply.seq}?file=${reply.file.id}`);
    expect(await inView(reply.seq)).toBe(`#/c/${films}`);
    // With threads on, its thread; an app that wrote ? as %3F.
    await post(hub, "/api/settings", "carol", { from: "carol", key: "threads", value: true });
    await page.goto(`${hub.url}/?cold#/m/${reply.seq}%3Ffile=${reply.file.id}`);
    expect(await inView(reply.seq)).toBe(`#/c/${films}/t/${filmSeq}`);
    // One carol may not read says what it says without the file.
    await page.evaluate((hash) => (location.hash = hash), `#/m/${secret.seq}?file=${secret.file.id}`);
    await page.getByText(`Message #${secret.seq}: #${secret.seq} is in a conversation you are not in`).waitFor({ timeout: 5_000 });
    expect(errors).toEqual([]);
  } finally {
    await post(hub, "/api/settings", "carol", { from: "carol", key: "threads", value: false });
    await context.close();
  }
}, 40_000);

/** Each GET of the film's message from now on, held until the returned function lets them go. */
async function holdFilm(page: Page): Promise<{ asked: () => Promise<void>; release: () => Promise<void> }> {
  const held: Route[] = [];
  await page.route((url) => url.pathname === `/api/messages/${filmSeq}`, (route) => void held.push(route));
  return {
    asked: async () => {
      for (const end = Date.now() + 5_000; held.length === 0 && Date.now() < end; ) await Bun.sleep(20);
      expect(held.length).toBe(1);
    },
    // One the page gave up on has nobody to answer. Then time for what an answer would still do.
    release: async () => {
      for (const route of held.splice(0)) await route.continue().catch(() => undefined);
      await page.waitForTimeout(500);
    },
  };
}

browserTest("a pasted link whose file is still being asked for stays text once the box is typed in or its room is left_case38444", async () => {
  const { page, context, errors } = await open({ hash: `#/c/${cuts}` });
  try {
    const box = messageBox(page);
    await page.getByText("Cuts go here", { exact: true }).waitFor({ timeout: 10_000 });
    const pasted = link(filmSeq, film);
    let hold = await holdFilm(page);
    await paste(page, box, pasted);
    await hold.asked();
    expect(await box.inputValue()).toBe(pasted);
    await page.keyboard.type(" look");
    await hold.release();
    expect([await box.inputValue(), await chips(page), await page.locator("#composer-error").isVisible()]).toEqual([`${pasted} look`, [], false]);

    // To another room and back before the answer.
    await box.fill("");
    await page.unrouteAll();
    hold = await holdFilm(page);
    await paste(page, box, pasted);
    await hold.asked();
    await shownIn(page, kinds.room, "Every kind");
    await shownIn(page, cuts, "Cuts go here");
    await hold.release();
    expect([await box.inputValue(), await chips(page)]).toEqual([pasted, []]);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 40_000);

browserTest("Send while a pasted link's file is still being asked for sends the link as text, once, without the file_case38444", async () => {
  const { page, context, errors } = await open({ hash: `#/c/${cuts}` });
  try {
    await page.getByText("Cuts go here", { exact: true }).waitFor({ timeout: 10_000 });
    let posts = 0;
    page.on("request", (req) => {
      if (req.method() === "POST" && new URL(req.url()).pathname === "/api/messages") posts++;
    });
    const hold = await holdFilm(page);
    await paste(page, messageBox(page), link(filmSeq, film));
    await hold.asked();
    await page.keyboard.press("Enter");
    await page.waitForFunction((el) => (el as HTMLTextAreaElement).value === "", await messageBox(page).elementHandle(), { timeout: 10_000 });
    await hold.release();
    const last = await lastIn(cuts);
    expect([last.text, last.files, posts, await messageBox(page).inputValue(), await chips(page)]).toEqual([link(filmSeq, film), [], 1, "", []]);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 40_000);

browserTest("New thread closed or started before a pasted link's file is known: nothing reaches another box, and the link goes as text; so in another thread_case38444", async () => {
  await post(hub, "/api/settings", "carol", { from: "carol", key: "threads", value: true });
  const { page, context, errors } = await open({ hash: `#/c/${cuts}` });
  const pasted = link(filmSeq, film);
  const dialog = page.getByRole("dialog").filter({ hasText: "First message" });
  const openNew = async () => {
    await page.getByRole("button", { name: "Conversation menu" }).click();
    await page.getByRole("menuitem", { name: "New thread…" }).click();
  };
  try {
    await page.getByText("Cuts go here", { exact: true }).waitFor({ timeout: 10_000 });
    let hold = await holdFilm(page);
    await openNew();
    await paste(page, dialog.getByLabel("First message"), pasted);
    await hold.asked();
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "detached", timeout: 5_000 });
    await messageBox(page).focus();
    await page.keyboard.type("my own words");
    await hold.release();
    expect([await messageBox(page).inputValue(), await chips(page)]).toEqual(["my own words", []]);

    await page.unrouteAll();
    hold = await holdFilm(page);
    await openNew();
    await paste(page, dialog.getByLabel("First message"), pasted);
    await hold.asked();
    await dialog.getByLabel(/^Title/).first().fill("Just the link");
    await dialog.getByRole("button", { name: "Start thread" }).click();
    await dialog.waitFor({ state: "detached", timeout: 10_000 });
    await hold.release();
    const started = await lastIn(cuts);
    expect([started.text, started.files]).toEqual([pasted, []]);

    // From that thread to its room: one room, two drafts.
    await page.unrouteAll();
    const thread = `#/c/${cuts}/t/${started.seq}`;
    await page.waitForFunction((want) => location.hash === want, thread, { timeout: 5_000 });
    hold = await holdFilm(page);
    await paste(page, messageBox(page), pasted);
    await hold.asked();
    await go(page, cuts);
    await page.getByText("Cuts go here", { exact: true }).waitFor({ timeout: 10_000 });
    await hold.release();
    expect([await messageBox(page).inputValue(), await chips(page)]).toEqual(["my own words", []]);
    await page.evaluate((hash) => (location.hash = hash), thread);
    await page.waitForFunction((el) => (el as HTMLTextAreaElement).value !== "my own words", await messageBox(page).elementHandle(), { timeout: 5_000 });
    expect([await messageBox(page).inputValue(), await chips(page)]).toEqual([pasted, []]);
    expect(errors).toEqual([]);
  } finally {
    await post(hub, "/api/settings", "carol", { from: "carol", key: "threads", value: false });
    await context.close();
  }
}, 60_000);

browserTest("a pasted file that comes while another box is typed in leaves that box and the focus alone_case38444", async () => {
  const { page, context, errors } = await open({ hash: `#/c/${cuts}`, width: 1400 });
  try {
    await page.getByText("Cuts go here", { exact: true }).waitFor({ timeout: 10_000 });
    await page.getByRole("button", { name: "Bugs", exact: true }).locator("visible=true").first().click();
    await page.getByRole("button", { name: "+ New bug" }).click();
    const hold = await holdFilm(page);
    const description = page.getByLabel("Description", { exact: true });
    await paste(page, description, link(filmSeq, film));
    await hold.asked();
    await page.getByLabel("Title", { exact: true }).focus();
    await page.keyboard.type("No sou");
    await hold.release();
    await page.keyboard.type("nd");
    expect(await page.getByLabel("Title", { exact: true }).inputValue()).toBe("No sound");
    expect(await description.inputValue()).toBe("");
    expect(await page.locator(".bug-form .new-thread-files").innerText()).toContain("demo film.webm");
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 40_000);

/** Whether a finger in the middle of `button` lands on it, and what of `content` it covers (none: 0). */
const reach = (button: Locator, content: Locator) =>
  content.elementHandle().then((el) =>
    button.evaluate((b, c) => {
      const [r, o] = [b.getBoundingClientRect(), (c as Element).getBoundingClientRect()];
      const covered = Math.max(0, Math.min(r.right, o.right) - Math.max(r.left, o.left)) * Math.max(0, Math.min(r.bottom, o.bottom) - Math.max(r.top, o.top));
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return { onTop: !!hit && b.contains(hit), covered, inView: r.left >= 0 && r.right <= innerWidth };
    }, el)
  );

for (const width of [390, 320, 1280]) {
  browserTest(`at ${width} px a voice message has Copy beside its player, and what /inline shows has Copy under it_case38480`, async () => {
    const phone = width < 640;
    const { page, context, errors } = await open({ phone, width, hash: `#/c/${voice.room}` });
    try {
      const spoken = page.locator(`.msg[data-seq="${voice.seq}"]`);
      const player = spoken.locator("audio");
      const copyVoice = spoken.getByRole("button", { name: "Copy link to voice-1.webm" });
      await copyVoice.waitFor({ timeout: 10_000 });
      expect(await reach(copyVoice, player)).toEqual({ onTop: true, covered: 0, inView: true });
      expect(await spoken.locator(".file-row").count()).toBe(0);
      const middle = (box: { y: number; height: number } | null) => box!.y + box!.height / 2;
      expect(Math.abs(middle(await copyVoice.boundingBox()) - middle(await player.boundingBox()))).toBeLessThan(4);
      expect((await player.boundingBox())!.width).toBeGreaterThan(120);
      if (phone) {
        const more = spoken.getByRole("button", { name: `Buttons for message #${voice.seq}` });
        expect(await reach(more, player)).toEqual({ onTop: true, covered: 0, inView: true });
        expect(Math.abs(middle(await more.boundingBox()) - middle(await player.boundingBox()))).toBeLessThan(4);
      }
      await (phone ? copyVoice.tap() : copyVoice.click());
      await clipboardIs(page, copiedLink(voice.seq, voice.file));

      await go(page, inline.room);
      const message = page.locator(`.msg[data-seq="${inline.seq}"]`);
      await message.locator(".msg-inline-doc").getByText("words").waitFor({ timeout: 10_000 });
      expect(await message.locator(".msg-files").count()).toBe(0);
      const copyPicture = message.getByRole("button", { name: "Copy dot.png" });
      const copyNotes = message.getByRole("button", { name: "Copy link to notes.md" });
      expect(await reach(copyPicture, message.locator(".msg-inline-image"))).toEqual({ onTop: true, covered: 0, inView: true });
      expect(await reach(copyNotes, message.locator(".msg-inline-doc"))).toEqual({ onTop: true, covered: 0, inView: true });
      await (phone ? copyPicture.tap() : copyPicture.click());
      await message.locator(".copy-confirmed").waitFor({ timeout: 5_000 });
      expect(await holds(page)).toBe("picture 2×2");
      await (phone ? copyNotes.tap() : copyNotes.click());
      await page.getByRole("status").filter({ hasText: "Link copied" }).waitFor({ timeout: 5_000 });
      expect(await holds(page)).toBe(copiedLink(inline.seq, inline.files[1]!));
      await messageBox(page).focus();
      await page.keyboard.press("Control+V");
      await page.locator("#staged-files .file-name").waitFor({ timeout: 5_000 });
      expect(await chips(page)).toEqual(["notes.md"]);
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  }, 40_000);
}

const MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.2 Safari/605.1.15";
const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.2 Mobile/15E148 Safari/604.1";

/** The site as an app of its own (a Mac's Dock, an iPhone's Home Screen), whose browser can share files; what was shared. */
async function openApp(userAgent: string, phone: boolean, size: OpenOptions = {}): Promise<{ page: Page; context: BrowserContext; errors: string[]; shared: () => Promise<string[]> }> {
  const opened = await openSite(hub, { phone, ...size });
  await opened.context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: hub.url });
  await opened.context.addInitScript(({ userAgent, phone }) => {
    Object.defineProperty(navigator, "userAgent", { get: () => userAgent });
    Object.defineProperty(navigator, "platform", { get: () => (phone ? "iPhone" : "MacIntel") });
    Object.defineProperty(navigator, "maxTouchPoints", { get: () => (phone ? 5 : 0) });
    Object.defineProperty(navigator, "standalone", { get: () => true });
    const shared: string[] = [];
    Object.assign(window, { shared });
    Object.defineProperty(navigator, "canShare", { value: () => true, configurable: true });
    Object.defineProperty(navigator, "share", { value: async (data: ShareData) => void shared.push(...(data.files ?? []).map((f) => f.name)), configurable: true });
  }, { userAgent, phone });
  await opened.page.goto(`${hub.url}/?app#/c/${films}`);
  return { ...opened, shared: () => opened.page.evaluate(() => (window as unknown as { shared: string[] }).shared) };
}

for (const width of [1280, 600]) browserTest(`in a Mac's Dock app a video is saved, by its name, beside Copy and after Copy; nothing opens the share sheet (${width} px)_case39400`, async () => {
  const { page, context, errors, shared } = await openApp(MAC, false, { width });
  try {
    const row = page.locator(`.msg[data-seq="${filmSeq}"] .file-row`);
    const saves = async (press: Locator): Promise<void> => {
      const [download] = await Promise.all([page.waitForEvent("download", { timeout: 5_000 }), press.click()]);
      expect(download.suggestedFilename()).toBe("demo film.webm");
      expect(Bun.file(await download.path()).size).toBe(film.size);
    };
    await saves(row.locator(".file-link"));
    await saves(row.getByRole("link", { name: "Save demo film.webm" }));
    await row.getByRole("button", { name: "Copy link to demo film.webm" }).click();
    const said = page.getByRole("status").filter({ hasText: "Link copied" });
    await said.getByText("Paste it in Agent Hub to attach the video. For any other app, save it:").waitFor({ timeout: 5_000 });
    // Longer than a plain notice: there is something to press.
    await page.waitForTimeout(3_000);
    if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/copy-computer-${width}.png` });
    await saves(said.getByRole("link", { name: "Save demo film.webm" }));
    await said.getByRole("button", { name: "Close" }).click();
    expect(await said.count()).toBe(0);
    expect(context.pages()).toHaveLength(1);
    expect(await shared()).toEqual([]);
    expect(await clipboard(page)).toBe(copiedLink(filmSeq, film));
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("the notice's Share outlives the notice's time while the video is fetched and until the second tap_case39400", async () => {
  // Turned sideways, wider than the phone layout: still a phone, so Share.
  const { page, context, errors, shared } = await openApp(IPHONE, true, { width: 844, height: 390 });
  try {
    await page.clock.install();
    let answer!: () => void;
    const held = new Promise<void>((resolve) => (answer = resolve));
    await page.route("**/api/files/**", async (route) => {
      if (route.request().resourceType() === "fetch") await held;
      await route.continue();
    });
    // The iPhone takes the tap for spent once the fetch is over: the first share is refused.
    await page.evaluate(() => {
      const share = navigator.share;
      let refused = false;
      Object.defineProperty(navigator, "share", {
        value: async (data: ShareData) => {
          if (refused) return share.call(navigator, data);
          refused = true;
          throw new DOMException("must be handling a user gesture", "NotAllowedError");
        },
      });
    });
    await page.locator(`.msg[data-seq="${filmSeq}"] .file-row`).getByRole("button", { name: "Copy link to demo film.webm" }).tap({ timeout: 10_000 });
    const said = page.getByRole("status").filter({ hasText: "Link copied" });
    await page.clock.runFor(11_000);
    await said.getByRole("button", { name: "Share" }).tap();
    await said.getByRole("button", { name: "Getting the file…" }).waitFor({ timeout: 5_000 });
    await page.clock.runFor(70_000);
    expect(await said.count()).toBe(1);
    answer();
    const again = said.getByRole("button", { name: "Ready — tap Share again" });
    await again.waitFor({ timeout: 5_000 });
    await page.clock.runFor(25_000);
    await again.tap();
    await page.waitForFunction(() => (window as unknown as { shared: string[] }).shared.length === 1, undefined, { timeout: 5_000 });
    expect(await shared()).toEqual(["demo film.webm"]);
    // Left alone, it goes.
    await page.clock.runFor(31_000);
    expect(await said.count()).toBe(0);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

browserTest("in an iPhone's Home Screen app the name and the notice after Copy share the video, never open it_case39400", async () => {
  const { page, context, errors, shared } = await openApp(IPHONE, true);
  try {
    let downloads = 0;
    page.on("download", () => downloads++);
    const row = page.locator(`.msg[data-seq="${filmSeq}"] .file-row`);
    await row.locator(".file-link").tap({ timeout: 10_000 });
    await page.waitForFunction(() => (window as unknown as { shared: string[] }).shared.length === 1, undefined, { timeout: 5_000 });
    expect(await row.getByRole("link", { name: "Save demo film.webm" }).count()).toBe(0);
    await row.getByRole("button", { name: "Copy link to demo film.webm" }).tap();
    const said = page.getByRole("status").filter({ hasText: "Link copied" });
    await said.getByText("For any other app, tap Share, then Save Video:").waitFor({ timeout: 5_000 });
    if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/copy-phone.png` });
    await said.getByRole("button", { name: "Share" }).tap();
    await page.waitForFunction(() => (window as unknown as { shared: string[] }).shared.length === 2, undefined, { timeout: 5_000 });
    expect(await shared()).toEqual(["demo film.webm", "demo film.webm"]);
    expect(downloads).toBe(0);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);
