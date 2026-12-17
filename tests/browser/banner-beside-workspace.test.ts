// An answer banner starts over the conversation, left of a Workspace open beside it (Ümit #32658: over the Workspace,
// it hid the right side of the page); with the Workspace closed it starts at the right, left of the rail.
import { afterAll, beforeAll, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { PostMessageResponse } from "@agent-bus/protocol";
import { startTaskExtension, type TaskExtension } from "../helpers";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { post, startHub, type TestHub } from "../support/hub";

let hub: TestHub;
let taskExt: TaskExtension;
let dataDir: string;
let room: string;
let decisions: string;

beforeAll(async () => {
  dataDir = mkdtempSync(path.join(tmpdir(), "banner-ws-"));
  taskExt = await startTaskExtension(dataDir);
  hub = await startHub({ humans: ["umit", "can"], dataDir, taskExtension: taskExt.url });
  room = (await post<PostMessageResponse>(hub, "/api/messages", "umit", { from: "umit", to: "#agent-hub", text: "hello hub" })).conversation.id;
  decisions = (await post<PostMessageResponse>(hub, "/api/messages", "umit", { from: "umit", to: "#decision-model-loads", text: "Questions follow." })).conversation.id;
  await post(hub, `/api/conversations/${decisions}/members`, "umit", { from: "umit", ids: ["can"] });
});

afterAll(async () => {
  await closeBrowser();
  await hub.stop();
  await taskExt.stop();
  rmSync(dataDir, { recursive: true, force: true });
});

for (const workspace of [true, false]) {
  browserTest(`an answer banner ${workspace ? "stays left of the open Workspace" : "starts at the right, left of the rail"}`, async () => {
    const { page, context, errors } = await openSite(hub, { hash: `#/c/${room}`, width: 1440, height: 860, human: "umit" });
    try {
      // Banners come over the live connection: the answer is sent once it is up.
      await page.waitForFunction(() => document.getElementById("link-status")?.dataset.state === "live", null, { timeout: 10_000 });
      if (workspace) await page.getByRole("button", { name: "Bugs", exact: true }).locator("visible=true").first().click({ timeout: 10_000 });
      // Ümit's question in another room; Can's answer arrives as a banner.
      const asked = await post<PostMessageResponse>(hub, "/api/messages", "umit", { from: "umit", conversationId: decisions, text: `Which model is fastest (${workspace})?` });
      await post(hub, "/api/messages", "can", { from: "can", replyToSeq: asked.message.seq, text: `GLiDE on our card (${workspace}).` });
      const banner = page.locator(".answer-toasts");
      await banner.waitFor({ timeout: 10_000 });
      const box = (await banner.boundingBox())!;
      const rail = (await page.locator("#ws-rail").boundingBox())!;
      if (workspace) {
        const pane = (await page.locator("#pane").boundingBox())!;
        expect(box.x + box.width).toBeLessThanOrEqual(pane.x);
      } else {
        expect(box.x + box.width).toBeLessThanOrEqual(rail.x);
        expect(rail.x - (box.x + box.width)).toBeLessThan(40);
      }
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  }, 60_000);
}
