// The Inbox's completed-task filter does not read as a way to close the Workspace, and ticking it keeps the inbox open.
import { afterAll, beforeAll, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { post, startHub, type TestHub } from "../support/hub";

let hub: TestHub;
let dataDir: string;
let taskExt: ReturnType<typeof Bun.spawn> | undefined;

/** The real task extension the inbox lists tasks from, on a free port, keeping its secret where the Hub reads it. */
async function startTaskExtension(dir: string): Promise<string> {
  const child = Bun.spawn(["bun", "run", path.join(import.meta.dir, "../../packages/task-ext/src/server.ts")], {
    env: { ...process.env, TASK_EXT_PORT: "0", AGENT_BUS_DATA_DIR: dir, AGENT_HUB_DATA_DIR: dir, TASK_EXT_SECRET_FILE: path.join(dir, "task-extension.secret") },
    stdout: "pipe",
    stderr: "inherit",
  });
  taskExt = child;
  const reader = child.stdout.getReader();
  let out = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) throw new Error(`task extension exited before listening: ${out}`);
    out += new TextDecoder().decode(value);
    const url = /task-ext on (\S+)/.exec(out)?.[1];
    if (url) {
      reader.releaseLock();
      return url;
    }
  }
}

beforeAll(async () => {
  dataDir = mkdtempSync(path.join(tmpdir(), "inbox-filter-"));
  hub = startHub({ humans: ["maya", "carol"], dataDir, taskExtension: await startTaskExtension(dataDir) });
  // Two of maya's own tasks: one still open, one done.
  const seqs: number[] = [];
  for (const text of ["Book the venue", "Send the invoice"]) {
    const r = await post<{ message?: { seq: number }; seq?: number }>(hub, "/api/messages", "maya", { from: "maya", to: "@carol", text });
    seqs.push((r.message?.seq ?? r.seq)!);
  }
  await post(hub, "/api/own-tasks", "maya", { from: "maya", seq: seqs[0], state: "open" });
  await post(hub, "/api/own-tasks", "maya", { from: "maya", seq: seqs[1], state: "open" });
  await post(hub, "/api/own-tasks", "maya", { from: "maya", seq: seqs[1], state: "done" });
});
afterAll(async () => {
  await closeBrowser();
  await hub.stop();
  taskExt?.kill();
  await taskExt?.exited;
  rmSync(dataDir, { recursive: true, force: true });
});

interface Box {
  top: number;
  bottom: number;
  left: number;
  right: number;
}

for (const [width, height] of [
  [390, 750],
  [1280, 800],
] as const) {
  browserTest(`completed-task filter does not look like closing the inbox at ${width} px_case180`, async () => {
    const { page, context } = await openSite(hub, { human: "maya", width, height });
    try {
      const inboxButton = page.getByRole("button", { name: /^Your inbox/ }).locator("visible=true").first();
      await inboxButton.waitFor({ state: "visible", timeout: 10_000 });
      await inboxButton.click();
      const forMe = page.getByRole("button", { name: "For me", exact: true });
      await forMe.waitFor({ state: "visible", timeout: 10_000 });
      // The task rows show their ticks once loaded: the open task's.
      const taskTicks = page.getByRole("listitem").getByRole("checkbox");
      await taskTicks.first().waitFor({ state: "visible", timeout: 10_000 });

      // The filter: the one visible checkbox in the inbox that is not a task row's tick.
      const filter = page.locator("input[type=checkbox]:not(li input):visible");
      expect(await filter.count()).toBe(1);
      const label = await filter.evaluate((el) => ((el as HTMLInputElement).labels?.[0]?.textContent ?? el.getAttribute("aria-label") ?? "").trim());
      const rect = async (l: { boundingBox(): Promise<{ x: number; y: number; width: number; height: number } | null> }): Promise<Box> => {
        const b = (await l.boundingBox())!;
        return { top: b.y, bottom: b.y + b.height, left: b.x, right: b.x + b.width };
      };
      const close = await rect(page.getByRole("button", { name: /^Hide the Workspace/ }));
      const tabs = await rect(forMe);
      const box = await rect(filter.locator("xpath=ancestor-or-self::label[1]").or(filter).first());

      // Either its words are about tasks and not "closed" on their own, or it sits clearly apart from the ✕: below the
      // For me / Assigned by me tabs and outside the ✕'s column.
      const closeLike = /\bclosed?\b/i.test(label) && !/task/i.test(label);
      const wordingClear = !closeLike && /complet|done|finish|task/i.test(label);
      const placedApart = box.top >= tabs.bottom - 1 && (box.right <= close.left || box.left >= close.right);
      expect({ label, wordingClear, placedApart, clear: wordingClear || placedApart }).toMatchObject({ clear: true });

      // Ticking it keeps the inbox open and brings the done task in; unticking takes it away again.
      const checkedTicks = page.getByRole("listitem").getByRole("checkbox", { checked: true });
      expect(await checkedTicks.count()).toBe(0);
      await filter.click();
      expect(await filter.isChecked()).toBe(true);
      await checkedTicks.first().waitFor({ state: "visible", timeout: 5_000 });
      expect(await checkedTicks.count()).toBe(1);
      expect(await forMe.isVisible()).toBe(true);
      await filter.click();
      await checkedTicks.first().waitFor({ state: "detached", timeout: 5_000 });
      expect(await forMe.isVisible()).toBe(true);
    } finally {
      await context.close();
    }
  }, 30_000);
}
