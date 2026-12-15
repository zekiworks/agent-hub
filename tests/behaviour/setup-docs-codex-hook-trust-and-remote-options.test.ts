// The setup instructions a person or coding agent follows tell them that Codex needs its plugin's hooks trusted, and
// the away-from-home steps add the public address to the Hub's start command without dropping its other options.
import { expect, test } from "bun:test";
import path from "node:path";

const ROOT = path.resolve(import.meta.dir, "../..");
const flat = (text: string) => text.replace(/\s+/g, " ");

// Paragraphs and list items, each as one line of text.
function passages(markdown: string): string[] {
  return markdown
    .split(/\n\s*\n|\n(?=\s*(?:[-*]|\d+\.)\s)/)
    .map(flat)
    .filter((p) => p.trim());
}

test("install instructions say Codex needs the plugin's hooks trusted_case102", async () => {
  const install = await Bun.file(path.join(ROOT, "INSTALL.md")).text();
  const codexHookTrust = passages(install).filter(
    (p) => /\bcodex\b/i.test(p) && /\bhooks?\b/i.test(p) && /\btrust/i.test(p),
  );
  expect(codexHookTrust).not.toEqual([]);
});

test("remote setup adds the public address while keeping the Hub's other start options_case102", async () => {
  const remote = await Bun.file(path.join(ROOT, "docs/remote.md")).text();
  // The top-level numbered step that gives the Hub its public address.
  const steps = remote.split(/\n(?=\d+\.\s)/);
  const step = steps.find((s) => /^\d+\.\s/.test(s) && s.includes("--public-url"));
  expect(step).toBeDefined();
  // It tells the reader to keep what the existing command already has, not to replace it with the example.
  expect(flat(step!)).toMatch(
    /\b(keep|keeping|leave|leaving|existing|already|unchanged)\b[^.]{0,60}\b(options?|arguments?|flags?|everything)\b/i,
  );
});
