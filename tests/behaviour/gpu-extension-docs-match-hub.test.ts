// The GPU booking extension's documentation tells its reader what the Hub actually does: a person's caller is verified
// and an agent's is not, amounts are MiB, the Workspace frame lets gpudash's page POST bookings although other pages
// only GET, and the frame's sandbox does not submit forms.
import { expect, test } from "bun:test";
import path from "node:path";

const ROOT = path.resolve(import.meta.dir, "../..");
const flat = (text: string) => text.replace(/\s+/g, " ");

// Paragraphs, table rows and list items, each as one line of text.
function passages(markdown: string): string[] {
  return markdown
    .split(/\n\s*\n|\n(?=\s*(?:[-*|]|\d+\.)\s?)/)
    .map(flat)
    .filter((p) => p.trim());
}

const doc = async (name: string) => passages(await Bun.file(path.join(ROOT, "docs", name)).text());

test("the GPU extension doc says a person's caller is verified and an agent's is not_case283", async () => {
  const gpu = await doc("gpu-booking-extension.md");
  const said = gpu.filter(
    (p) =>
      /\bperson\b[^.]*\bverified\W*(?:is\s+|as\s+|comes\s+with\s+)?[`"]?true\b|\bverified\W*(?:is\s+)?[`"]?true\b[^.]*\bperson\b/i.test(p) &&
      /\bagent[^.]*\bfalse\b/i.test(p),
  );
  expect(said).not.toEqual([]);
});

test("the GPU extension doc gives booking amounts in MiB_case283", async () => {
  const gpu = await doc("gpu-booking-extension.md");
  expect(gpu.filter((p) => /\bMiB\b/.test(p))).not.toEqual([]);
});

test("the Workspace frame doc names POST to gpudash's booking path as allowed_case283", async () => {
  const pane = await doc("right-pane.md");
  expect(pane.filter((p) => /\bPOST\b[^.]*api\/book/.test(p))).not.toEqual([]);
});

test("the Workspace frame doc says its sandbox does not submit forms_case283", async () => {
  const pane = await doc("right-pane.md");
  const said = pane.filter(
    (p) => /\bsandbox\b/i.test(p) && (/allow-forms/.test(p) || /\bforms?\b[^.]*\b(never|not|no|cannot|can't|won't)\b[^.]*\bsubmit/i.test(p)),
  );
  expect(said).not.toEqual([]);
});
