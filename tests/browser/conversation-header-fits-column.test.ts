// A conversation's long heading, its description and its Sub-groups stay inside the message column on a wide screen.
import { afterAll, beforeAll, expect } from "bun:test";
import type { Page } from "playwright-core";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { connectAgent, post, startHub, type TestHub } from "../support/hub";

const TOPIC =
  "Coordinates the quarterly release train across the server, the website, the client library and all plugins; owns the checklists, the freeze calendar and the rollback runbook for every!!".slice(0, 200);

let hub: TestHub;
const agents: { id: string; connection: { close(): void } }[] = [];
let projectId = "";
let groupId = "";

const conversationOf = (r: { conversation?: { id: string }; message?: { conversationId: string }; conversationId?: string }): string =>
  (r.conversation?.id ?? r.message?.conversationId ?? r.conversationId)!;

beforeAll(async () => {
  hub = startHub({ humans: ["maya"] });
  for (let i = 0; i < 14; i++) agents.push(await connectAgent(hub, `release-coordinator-agent-${String(i).padStart(2, "0")}`));
  // A project with a long description; under it a group of maya and every agent (its heading is the member list)
  // and a child project with a long description.
  projectId = conversationOf(await post(hub, "/api/messages", "maya", { from: "maya", to: "@@release-train-coordination-for-all-packages-2026", text: "start" }));
  await post(hub, `/api/conversations/${projectId}/project`, "maya", { from: "maya", topic: TOPIC });
  groupId = conversationOf(await post(hub, "/api/messages", "maya", { from: "maya", to: `@{${agents.map((a) => a.id).join(",")}}`, text: "hello all" }));
  await post(hub, `/api/conversations/${groupId}/parent`, "maya", { from: "maya", parent: projectId });
  const childId = conversationOf(await post(hub, "/api/messages", "maya", { from: "maya", to: "@@release-train-child-project-with-a-long-name-xx", text: "x" }));
  await post(hub, `/api/conversations/${childId}/project`, "maya", { from: "maya", topic: TOPIC });
  await post(hub, `/api/conversations/${childId}/parent`, "maya", { from: "maya", parent: projectId });
}, 30_000);

afterAll(async () => {
  for (const a of agents) a.connection.close();
  await closeBrowser();
  await hub.stop();
});

/** Right edges of the header's visible parts, measured against the message column. */
async function measure(page: Page) {
  return page.evaluate(() => {
    const column = document.querySelector<HTMLElement>(".chat")!.getBoundingClientRect();
    const visible = (el: Element | null): el is HTMLElement => !!el && (el as HTMLElement).offsetParent !== null;
    const textRight = (el: Element) => {
      const r = document.createRange();
      r.selectNodeContents(el);
      return Math.max(0, ...[...r.getClientRects()].filter((x) => x.width > 0).map((x) => x.right));
    };
    const parts: { name: string; textRight: number; boxRight?: number; clipped: boolean; height: number }[] = [];
    const add = (name: string, el: Element | null, box: boolean) => {
      if (!visible(el)) return;
      const b = el.getBoundingClientRect();
      parts.push({ name, textRight: textRight(el), boxRight: box ? b.right : undefined, clipped: el.scrollWidth > el.clientWidth + 1, height: b.height });
    };
    add("title", document.getElementById("conv-title"), false);
    add("description", document.getElementById("conv-subtitle"), true);
    add("sub-groups", document.getElementById("subgroups-panel"), true);
    document.querySelectorAll("#subgroups-list li").forEach((li, i) => add(`sub-group ${i}`, li, false));
    const buttons = [...document.querySelectorAll(".conv-bar button")].filter(visible).map((b) => b.getBoundingClientRect().right);
    const titleLine = parseFloat(getComputedStyle(document.getElementById("conv-title")!).lineHeight) || 30;
    return { columnRight: column.right, columnWidth: column.width, parts, buttons, titleLine };
  });
}

browserTest("long conversation heading, description and sub-groups wrap inside the message column_case031", async () => {
  const { page, context, errors } = await openSite(hub, { human: "maya", width: 1600, height: 800, hash: `#/c/${projectId}` });
  try {
    for (const [view, id] of [["project", projectId], ["group", groupId]] as const) {
      await page.goto(`${hub.url}/#/c/${id}`);
      await page.waitForFunction(() => (document.getElementById("conv-title")?.textContent ?? "").length > 5);
      if (view === "project") await page.getByText("release-train-child-project", { exact: false }).first().waitFor();
      const m = await measure(page);
      expect(m.columnWidth).toBeGreaterThan(300);
      const limit = m.columnRight + 2;
      const names = m.parts.map((p) => p.name);
      if (view === "project") {
        expect(names).toContain("description");
        expect(names).toContain("sub-groups");
        expect(names.some((n) => n.startsWith("sub-group "))).toBe(true);
      } else expect(names).toContain("title");
      for (const p of m.parts) {
        expect({ view, part: p.name, textRight: p.textRight <= limit, boxRight: p.boxRight === undefined || p.boxRight <= limit, clipped: p.clipped })
          .toEqual({ view, part: p.name, textRight: true, boxRight: true, clipped: false });
      }
      for (const right of m.buttons) expect(right).toBeLessThanOrEqual(limit);
      // The input really is longer than one line of the column.
      const long = m.parts.find((p) => p.name === (view === "project" ? "description" : "title"))!;
      expect(long.height).toBeGreaterThan(view === "project" ? 25 : m.titleLine * 1.5);
    }
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 30_000);
