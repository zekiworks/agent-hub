// A spoken "mention NAME" still becomes an @mention when speech-to-text writes it as "mention, NAME",
// "mention: NAME" or "Mentioned NAME".
import { expect, test } from "bun:test";
import { spokenMentions } from "../../packages/server/src/spoken";

const names = [{ id: "codex" }, { id: "message-bus", displayName: "Agent Hub assistant" }, { id: "umit" }];

test("mention followed by punctuation resolves to an @mention_case276", () => {
  const out = spokenMentions("This is a test, mention, message-bus.", names);
  expect(out).toContain("@message-bus");
  expect(out.toLowerCase()).not.toContain("mention");
  expect(spokenMentions("mention: codex please", names)).toBe("@codex please");
});

test("'Mentioned NAME' as transcribed resolves to an @mention_case276", () => {
  expect(spokenMentions("Mentioned codex, please.", names)).toBe("@codex, please.");
});

test("ordinary speech without a mention stays as said_case276", () => {
  expect(spokenMentions("I want to mention the numbers later", names)).toBe("I want to mention the numbers later");
});
