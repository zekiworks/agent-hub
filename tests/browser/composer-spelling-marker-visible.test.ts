// Misspelled words in the message box get a spelling marker that stands out clearly against the dark box.
import { afterAll, beforeAll, expect } from "bun:test";
import { browserTest, closeBrowser, openSite } from "../support/browser";
import { post, startHub, type TestHub } from "../support/hub";

let hub: TestHub;
let chat: string;
beforeAll(async () => {
  hub = startHub({ humans: ["carol"] });
  const r = await post(hub, "/api/messages", "carol", { from: "carol", to: "@@notes", text: "Hello" });
  chat = (r.conversation?.id ?? r.message?.conversationId ?? r.conversationId)!;
});
afterAll(async () => {
  await closeBrowser();
  await hub.stop();
});

type Rgba = [number, number, number, number];
const parse = (v: string): Rgba | null => {
  const m = /rgba?\(([^)]+)\)/.exec(v);
  if (!m) return null;
  const p = m[1]!.split(/[ ,/]+/).filter(Boolean).map(parseFloat);
  return [p[0] ?? NaN, p[1] ?? NaN, p[2] ?? NaN, p.length > 3 ? p[3]! : 1];
};
const luminance = ([r, g, b]: Rgba) => {
  const c = (x: number) => ((x /= 255) <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4);
  return 0.2126 * c(r) + 0.7152 * c(g) + 0.0722 * c(b);
};
const contrast = (a: Rgba, b: Rgba) => {
  const [hi, lo] = [Math.max(luminance(a), luminance(b)), Math.min(luminance(a), luminance(b))];
  return (hi + 0.05) / (lo + 0.05);
};

browserTest("misspelled words in the message box get a clearly visible marker on the dark box_case099", async () => {
  const { page, context } = await openSite(hub, { width: 390, height: 750, hash: `#/c/${encodeURIComponent(chat)}` });
  const box = page.getByRole("textbox", { name: "Message" });
  await box.waitFor();
  const seen = await box.evaluate((ta) => {
    // The box's own backdrop: the first opaque background from the box outwards.
    let backdrop = "rgb(0, 0, 0)";
    for (let el: Element | null = ta; el; el = el.parentElement) {
      const bg = getComputedStyle(el).backgroundColor;
      const a = /rgba?\(([^)]+)\)/.exec(bg)?.[1]?.split(/[ ,/]+/)[3];
      if (bg !== "transparent" && (a === undefined || parseFloat(a) > 0.9)) { backdrop = bg; break; }
    }
    const s = getComputedStyle(ta, "::spelling-error");
    return { backdrop, color: s.textDecorationColor, line: s.textDecorationLine, thickness: s.textDecorationThickness };
  });
  const color = parse(seen.color);
  const backdrop = parse(seen.backdrop);
  expect(color).not.toBeNull();
  expect(backdrop).not.toBeNull();
  // A drawn line, opaque, bold, and readable against the box (WCAG 4.5:1).
  expect(seen.line).toMatch(/underline/);
  expect(color![3]).toBeGreaterThan(0.8);
  expect(parseFloat(seen.thickness) || 0).toBeGreaterThanOrEqual(1.5);
  expect(contrast(color!, backdrop!)).toBeGreaterThanOrEqual(4.5);
  await context.close();
}, 30_000);
