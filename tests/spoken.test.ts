// "mention <name>" in a voice message's text becomes @name for names on the Hub (Can #19278).
import { expect, test } from "bun:test";
import { spokenMentions } from "../packages/server/ui/spoken";

const names = [{ id: "codex" }, { id: "message-bus", displayName: "Agent Hub assistant" }, { id: "umit" }, { id: "ml-train", displayName: "Trainer" }];

test("a spoken mention of a Hub name becomes @name, as speech-to-text writes it", () => {
  expect(spokenMentions("Get the numbers and crunch them, mention codexs, mention message-bus.", names)).toBe(
    "Get the numbers and crunch them, @codex, @message-bus."
  );
  expect(spokenMentions("Mention message bus and mention Codex please.", names)).toBe("@message-bus and @codex please.");
  expect(spokenMentions("mention trainer how far along", names)).toBe("@ml-train how far along");
  expect(spokenMentions("mention agent hub assistant now", names)).toBe("@message-bus now");
});

test("'mention' before anything that is not a Hub name is left as said", () => {
  expect(spokenMentions("I want to mention the numbers later", names)).toBe("I want to mention the numbers later");
  expect(spokenMentions("codex should check this", names)).toBe("codex should check this");
});
