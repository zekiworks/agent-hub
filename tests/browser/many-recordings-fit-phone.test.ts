// A message with nine recordings and a picture on a phone (Ümit #33543): each recording keeps a player of its own on
// its own line, with its name to download it and its size, and the message stays inside the screen; a voice message
// alone still has only its player and ⋯, on one line.
import { afterAll, beforeAll, expect } from "bun:test";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { post, startHub, type TestHub } from "../support/hub";

let hub: TestHub;
let room: string;
const PNG = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGP8z8DAwMDAxMDAwMDAAAANHQEDasKb6QAAAABJRU5ErkJggg=="), (c) => c.charCodeAt(0));

async function upload(name: string, type: string, body: Uint8Array<ArrayBuffer>): Promise<string> {
  const res = await fetch(`${hub.url}/api/files?from=maya&name=${name}`, { method: "POST", headers: { "Content-Type": type, ...hub.as("maya") }, body: new Blob([body], { type }) });
  if (!res.ok) throw new Error(`upload: ${res.status}`);
  return ((await res.json()) as { file: { id: string } }).file.id;
}

beforeAll(async () => {
  hub = startHub({ humans: ["maya"] });
  const lines: string[] = [];
  for (let i = 1; i <= 9; i++) lines.push(await upload(`0${i}.wav`, "audio/wav", new Uint8Array(2048).fill(i)));
  const picture = await upload("social-preview.png", "image/png", PNG);
  room = (await post(hub, "/api/messages", "maya", { from: "maya", to: "#demos", text: "The narration, and the card.", fileIds: [...lines, picture] })).conversation.id;
  await post(hub, "/api/messages", "maya", { from: "maya", to: "#demos", text: "", fileIds: [await upload("voice-1.webm", "audio/webm", new Uint8Array(2048).fill(7))] });
});
afterAll(async () => {
  await closeBrowser();
  await hub.stop();
});

browserTest("nine recordings and a picture fit a phone, each with its own player and download; a voice message keeps ⋯ beside it", async () => {
  const { page, context, errors } = await openSite(hub, { human: "maya", hash: `#/c/${room}`, phone: true });
  try {
    await page.getByRole("link", { name: /09\.wav/ }).waitFor({ timeout: 10_000 });
    const layout = await page.evaluate(() => {
      const message = [...document.querySelectorAll<HTMLElement>("li.msg")].find((m) => m.textContent?.includes("The narration"))!;
      const screen = document.documentElement.clientWidth;
      const players = [...message.querySelectorAll<HTMLElement>(".msg-audio audio")].map((a) => a.getBoundingClientRect());
      const downloads = [...message.querySelectorAll<HTMLAnchorElement>(".msg-audio a[download]")].map((a) => a.download);
      const files = [...message.querySelectorAll<HTMLElement>(".msg-file")].map((f) => f.getBoundingClientRect());
      return {
        overflow: document.documentElement.scrollWidth - screen,
        inside: files.every((r) => r.left >= 0 && r.right <= screen + 0.5),
        widths: players.map((r) => Math.round(r.width)),
        lines: new Set(players.map((r) => Math.round(r.top))).size,
        downloads,
      };
    });
    expect(layout.overflow).toBeLessThanOrEqual(0);
    expect(layout.inside).toBe(true);
    expect(layout.widths).toHaveLength(9);
    expect(Math.min(...layout.widths)).toBeGreaterThanOrEqual(200);
    expect(layout.lines).toBe(9);
    expect(layout.downloads).toEqual(["01.wav", "02.wav", "03.wav", "04.wav", "05.wav", "06.wav", "07.wav", "08.wav", "09.wav"]);

    // The voice message alone: its player and ⋯ side by side.
    const voice = await page.evaluate(() => {
      const list = document.querySelector<HTMLElement>('audio[title="voice-1.webm"]')!.closest<HTMLElement>(".msg-files")!;
      const player = list.querySelector("audio")!.getBoundingClientRect();
      const more = list.querySelector(".msg-more-btn")!.getBoundingClientRect();
      return { side: more.left >= player.right - 1, sameLine: more.top < player.bottom && more.bottom > player.top, row: list.querySelector(".audio-row") !== null };
    });
    expect(voice).toEqual({ side: true, sameLine: true, row: false });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);
