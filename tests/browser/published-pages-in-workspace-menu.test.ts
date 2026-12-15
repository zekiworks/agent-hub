// A conversation's own pages (Can #31568): an HTML, Markdown or text file published in a conversation is an item of
// its own in that conversation's Workspace menu, under its published name, and opens its latest version; other
// published files (a picture) are not.
import { afterAll, beforeAll, expect } from "bun:test";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { post, startHub, type TestHub } from "../support/hub";

let hub: TestHub;
let dm = "";

async function upload(name: string, type: string, body: string | Uint8Array<ArrayBuffer>): Promise<string> {
  const res = await fetch(`${hub.url}/api/files?from=carol&name=${encodeURIComponent(name)}`, {
    method: "POST",
    headers: { ...hub.as("carol"), "Content-Type": type },
    body,
  });
  if (!res.ok) throw new Error(`upload ${name}: HTTP ${res.status}`);
  return ((await res.json()) as { file: { id: string } }).file.id;
}

/** Shares `name` in the DM and publishes it as `published`. */
async function sharePublished(name: string, type: string, body: string | Uint8Array<ArrayBuffer>, published: string): Promise<void> {
  const fileId = await upload(name, type, body);
  await post(hub, "/api/messages", "carol", { from: "carol", conversationId: dm, text: `here is ${name}`, fileIds: [fileId] });
  await post(hub, `/api/conversations/${dm}/published`, "carol", { from: "carol", fileId, name: published });
}

beforeAll(async () => {
  hub = startHub({ humans: ["carol", "dave"] });
  const sent = await post<{ conversation: { id: string } }>(hub, "/api/messages", "carol", { from: "carol", to: "@dave", text: "results coming" });
  dm = sent.conversation.id;
  await sharePublished("results.html", "text/html", "<!doctype html><h1>Results page one</h1>", "Results");
  await sharePublished("results.html", "text/html", "<!doctype html><h1>Results page two</h1>", "Results");
  await sharePublished("notes.md", "text/markdown", "# Notes heading\n\nSome *notes*.", "Notes");
  await sharePublished("pixel.png", "image/png", new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), "Pixel");
});

afterAll(async () => {
  await closeBrowser();
  await hub.stop();
});

browserTest("published pages and notes have their own Workspace menu items, opening the latest version", async () => {
  const { page, context, errors } = await openSite(hub, { hash: `#/c/${dm}`, width: 1400, height: 900 });
  try {
    const openMenu = async () => {
      await page.getByRole("button", { name: /^Workspace/ }).click({ timeout: 10_000 });
      return page.getByRole("menu");
    };

    let menu = await openMenu();
    await menu.getByRole("menuitemcheckbox", { name: "Results" }).waitFor({ timeout: 10_000 });
    expect(await menu.getByRole("menuitemcheckbox", { name: "Notes" }).count()).toBe(1);
    // A picture is published too, but it is not a page.
    expect(await menu.getByRole("menuitemcheckbox", { name: "Pixel" }).count()).toBe(0);

    // The page opens at its latest version.
    await menu.getByRole("menuitemcheckbox", { name: "Results" }).click();
    const frame = page.frameLocator("iframe[title='The attached page']");
    await frame.getByRole("heading", { name: "Results page two" }).waitFor({ timeout: 10_000 });

    // The notes open rendered: the heading as text, not its "#" source.
    menu = await openMenu();
    await menu.getByRole("menuitemcheckbox", { name: "Notes" }).click();
    await page.getByText("Notes heading", { exact: true }).waitFor({ timeout: 10_000 });
    expect(await page.getByText("# Notes heading").count()).toBe(0);

    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 30_000);
