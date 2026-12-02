// Message search matching (Can #20088, #20094): typos, word starts, Turkish letters, words written together, and
// whole words only. packages/protocol/src/search.ts is what the Hub picks hits with and the website marks them with.
import { expect, test } from "bun:test";
import { matchText, searchQuery, type SearchMatch } from "../packages/protocol/src/search";

const finds = (text: string, query: string, mode: SearchMatch = "fuzzy") => matchText(text, searchQuery(query, mode)) !== undefined;
const marked = (text: string, query: string, mode: SearchMatch = "fuzzy") =>
  (matchText(text, searchQuery(query, mode))?.spans ?? []).map(([a, b]) => text.slice(a, b));

test("fuzzy: typos, word starts, parts of words, Turkish letters, words written together", () => {
  expect(finds("Created a passkey on the phone", "paskey")).toBe(true); // one letter missing
  expect(finds("Created a passkey on the phone", "psaskey")).toBe(true); // two letters swapped
  expect(finds("the microphone did not open", "micorphnoe")).toBe(true); // two typos in a long word
  expect(finds("deployed it at five", "deplo")).toBe(true);
  expect(finds("the signup-form fix", "form")).toBe(true);
  expect(finds("Şifre sıfırlama çalışmıyor", "sifre sifirlama")).toBe(true);
  expect(finds("ŞİFRE", "şifre")).toBe(true);
  expect(finds("Created a passkey", "pass key")).toBe(true);
  // Every typed word has to match, and short words take no typos.
  expect(finds("the launch checklist", "launch budget")).toBe(false);
  expect(finds("the cat sat", "car")).toBe(false);
  // The query as typed still matches anywhere, punctuation and all, as search always did.
  expect(finds("see packages/server/src/db.ts:2050", "src/db.ts")).toBe(true);
});

test("fuzzy: exact matches rank above typos; marks are the words as written", () => {
  const q = searchQuery("passkey");
  expect(matchText("a passkey", q)!.score).toBeLessThan(matchText("a paskey", q)!.score);
  expect(marked("Şifre sıfırlama", "sifre")).toEqual(["Şifre"]);
  expect(marked("Release review: ship it", "relese ship")).toEqual(["Release", "ship"]);
});

test("whole words only: no typos, no word starts, no parts of words", () => {
  expect(finds("the launch checklist", "launch", "words")).toBe(true);
  expect(finds("the launch checklist", "LAUNCH checklist", "words")).toBe(true);
  expect(finds("the launch checklist", "launc", "words")).toBe(false);
  expect(finds("the launch checklist", "lanuch", "words")).toBe(false);
  expect(finds("a passkey", "pass", "words")).toBe(false);
  expect(finds("Şifre", "sifre", "words")).toBe(true); // letters still fold
  expect(marked("mic and microphone", "mic", "words")).toEqual(["mic"]);
});

test("@name finds only that mention, never the plain word (Can #21772)", () => {
  expect(finds("@can, demo time?", "@can")).toBe(true);
  expect(finds("Can you check this?", "@can")).toBe(false);
  expect(finds("we can ship it", "@can")).toBe(false);
  expect(finds("ask @candidate", "@can")).toBe(false);
  expect(finds("mail basaran.can@gmail.com", "@gmail")).toBe(false);
  expect(finds("thanks @message-bus.", "@message-bus")).toBe(true);
  expect(finds("@can please review the fix", "@can revew")).toBe(true);
  expect(finds("@can please merge", "@can review")).toBe(false);
  expect(finds("@Can, see this", "@can", "words")).toBe(true);
  expect(marked("@can, can you look?", "@can")).toEqual(["@can"]);
});
