// "mention <name>", "at <name>" and an opening "<name>," in a voice message's text become @name for names on the Hub
// (Can #19278, Ümit #20662).
import { expect, test } from "bun:test";
import { spokenMentions } from "../packages/server/src/spoken";

const names = [{ id: "codex" }, { id: "message-bus", displayName: "Agent Hub assistant" }, { id: "umit" }, { id: "ml-train", displayName: "Trainer" }];

test("a spoken mention of a Hub name becomes @name, as speech-to-text writes it", () => {
  expect(spokenMentions("Get the numbers and crunch them, mention codexs, mention message-bus.", names)).toBe(
    "Get the numbers and crunch them, @codex, @message-bus."
  );
  expect(spokenMentions("Mention message bus and mention Codex please.", names)).toBe("@message-bus and @codex please.");
  expect(spokenMentions("mention trainer how far along", names)).toBe("@ml-train how far along");
  expect(spokenMentions("mention agent hub assistant now", names)).toBe("@message-bus now");
});

test("what speech-to-text made of Can's test recordings still mentions (Can #19280, #19281)", () => {
  expect(spokenMentions("This is a test. Mentioned message box.", names)).toBe("This is a test. @message-bus.");
  expect(spokenMentions("This is a test, mention, message-bus.", names)).toBe("This is a test, @message-bus.");
  expect(spokenMentions("mention codex and mention umit, please", names)).toBe("@codex and @umit, please");
  // Can #20900, #20902: "mentioning" counts too.
  expect(spokenMentions("This is it, test for mentioning codex.", names)).toBe("This is it, test for @codex.");
});

test("a name after a comma that ends the sentence mentions; a list ending a sentence does not (Can #20906)", () => {
  expect(spokenMentions("Will this create a mention, like, without saying that before, message bus?", names)).toBe(
    "Will this create a mention, like, without saying that before, @message-bus?"
  );
  expect(spokenMentions("Can you check the numbers, codex.", names)).toBe("Can you check the numbers, @codex.");
  expect(spokenMentions("We saw codex, umit.", names)).toBe("We saw codex, umit.");
  expect(spokenMentions("Thanks, umit", names)).toBe("Thanks, @umit");
});

test("'mention' before anything that is not a Hub name is left as said", () => {
  expect(spokenMentions("I want to mention the numbers later", names)).toBe("I want to mention the numbers later");
  // Can #20908: a Hub name as the very first word mentions, comma or not.
  expect(spokenMentions("codex should check this", names)).toBe("@codex should check this");
  expect(spokenMentions("message bus trying it as the first word", names)).toBe("@message-bus trying it as the first word");
  expect(spokenMentions("Ml train is done?", names)).toBe("@ml-train is done?");
  expect(spokenMentions("Status is fine", [...names, { id: "status" }])).toBe("Status is fine");
});

test("'at NAME' at a sentence's start, or an opening 'NAME,', also mentions (Ümit #20662: 'mention' is heard as 'mansion')", () => {
  expect(spokenMentions("At codex, please rerun the bench.", names)).toBe("@codex, please rerun the bench.");
  expect(spokenMentions("Thanks. At message bus, check this too.", names)).toBe("Thanks. @message-bus, check this too.");
  expect(spokenMentions("Codex, the numbers look off.", names)).toBe("@codex, the numbers look off.");
  expect(spokenMentions("ml train: how far along?", names)).toBe("@ml-train: how far along?");
});

test("a name addressed later in the message also mentions; a list of names stays as said (Ümit #20715, #20719)", () => {
  expect(spokenMentions("This and that. Codex, review this.", names)).toBe("This and that. @codex, review this.");
  expect(spokenMentions("It's a test, Codex, review this, and only this.", names)).toBe("It's a test, @codex, review this, and only this.");
  expect(spokenMentions("Here are the numbers and then codex review this", names)).toBe("Here are the numbers and then @codex review this");
  expect(spokenMentions("  Codex, review this.", names)).toBe("  @codex, review this.");
  expect(spokenMentions("Codex, umit is offline. Please finish the rerun.", names)).toBe("@codex, umit is offline. Please finish the rerun.");
  expect(spokenMentions("Ask codex, umit, and ml train.", names)).toBe("Ask codex, umit, and ml train.");
  expect(spokenMentions("We saw codex, then umit.", names)).toBe("We saw codex, then umit.");
});

test("'at' inside a sentence, a near-miss name, or a name not opening the message stays as said", () => {
  expect(spokenMentions("Please look at codex output later.", names)).toBe("Please look at codex output later.");
  expect(spokenMentions("At message box, check this.", names)).toBe("At message box, check this.");
  expect(spokenMentions("Tell codex, then go.", names)).toBe("Tell codex, then go.");
  expect(spokenMentions("Okay, at home now.", names)).toBe("Okay, at home now.");
});

test("a name said alone at the start mentions even a letter or two off (Ümit #20916–#20921)", () => {
  expect(spokenMentions("Message was, explain this to John.", names)).toBe("@message-bus, explain this to John.");
  expect(spokenMentions("A message bus. Explain this to John.", names)).toBe("@message-bus. Explain this to John.");
  expect(spokenMentions("Message box. Explain this to John.", names)).toBe("@message-bus. Explain this to John.");
  expect(spokenMentions("Codets. Explain this to John.", names)).toBe("@codex. Explain this to John.");
  // Not alone (no punctuation after it), the whole message, or an everyday-word name: as said.
  expect(spokenMentions("Message was sent to John.", names)).toBe("Message was sent to John.");
  expect(spokenMentions("Codets.", names)).toBe("Codets.");
  expect(spokenMentions("Status. All good.", [...names, { id: "status" }])).toBe("Status. All good.");
});

test("a long first part of an agent's id is its name when no other has it (Ümit #20932)", () => {
  const more = [...names, { id: "antigravity-benchmark" }, { id: "personal-assistant" }, { id: "agbench-workspace" }];
  expect(spokenMentions("anti-gravity is it working?", more)).toBe("@antigravity-benchmark is it working?");
  expect(spokenMentions("Personal, is it working?", more)).toBe("Personal, is it working?");
  expect(spokenMentions("Message is it working?", more)).toBe("Message is it working?");
});

test("a name said alone as the last sentence mentions, even a letter or two off (Ümit #20935)", () => {
  expect(spokenMentions("We use only Liquid's models. Change that. Message pass.", names)).toBe("We use only Liquid's models. Change that. @message-bus.");
  expect(spokenMentions("Ship it. Thanks.", names)).toBe("Ship it. Thanks.");
});

test("a person's name with marks mentions; a person's name opening a sentence without a comma does not (Can #20979)", () => {
  const people = [...names, { id: "can", person: true }, { id: "umit", person: true }];
  expect(spokenMentions("Ümit, this test is for you.", people)).toBe("@umit, this test is for you.");
  expect(spokenMentions("Can you check this?", people)).toBe("Can you check this?");
  expect(spokenMentions("Can, this is for you.", people)).toBe("@can, this is for you.");
});

test("a name before \"review\" is an agent told to review, not someone's review", () => {
  const people = [...names, { id: "leo", person: true }, { id: "system" }];
  expect(spokenMentions("Ship it after Leo's review.", people)).toBe("Ship it after Leo's review.");
  expect(spokenMentions("Ship it after Leo review.", people)).toBe("Ship it after Leo review.");
  expect(spokenMentions("Wait for codex's review.", people)).toBe("Wait for codex's review.");
  expect(spokenMentions("Here are the numbers and then codex review this", people)).toBe("Here are the numbers and then @codex review this");
  // "this system review" is the Hub's review notice, not @system told to review (Ümit #22644).
  expect(spokenMentions("show this system review, it's very nice", people)).toBe("show this system review, it's very nice");
});

test("in a call's talk only someone addressed counts, not one named in passing", () => {
  const strict = (text: string) => spokenMentions(text, names, true);
  expect(strict("Mention codex, look at the log.")).toBe("@codex, look at the log.");
  expect(strict("Codex, look at the log.")).toBe("@codex, look at the log.");
  for (const said of ["Codex is slow today.", "We wait for codex review tomorrow.", "Fine by me. Codecs.", "I like it, codex.", "We mentioned codex earlier.", "He mentions codex."]) expect(strict(said)).toBe(said);
});
