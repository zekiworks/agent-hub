// A room call's thread is titled with its start, which each reader sees in their own time (Ümit #42912: "25 Dec, 23:51",
// and for her it was 26 Dec, 1:51).
import { expect, test } from "bun:test";
import { callTitle, ownCallTimes } from "../packages/protocol/src/system";
import { onlyName } from "../packages/server/src/call-text";
import { soundsLike } from "../packages/server/src/spoken";

test("a call's title says its start in UTC, and reads in the reader's own time", () => {
  for (const at of ["2026-12-25T22:51:51Z", "2026-09-05T08:00:00Z", "2026-05-31T23:59:59Z"].map((iso) => new Date(iso))) {
    const own = at.toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
    const json = JSON.stringify({ threadTitle: callTitle(at), title: callTitle(at), text: callTitle(at), quote: { text: `"title":"${callTitle(at)}"` } });
    expect(callTitle(at)).toEndWith(` ${at.toISOString().slice(11, 16)} UTC`);
    expect(JSON.parse(ownCallTimes(json))).toEqual({ threadTitle: `Call, ${own}`, title: `Call, ${own}`, text: callTitle(at), quote: { text: `"title":"${callTitle(at)}"` } });
  }
  expect(ownCallTimes('{"title":"Call, some day, 25:99 UTC"}')).toBe('{"title":"Call, some day, 25:99 UTC"}');
});

test("an agent's name alone is no question, also misheard, greeted or said twice; a word more or another word is one", () => {
  const agents = ["codex", "zeki", "message-bus"].map((id) => ({ id, settings: {} }));
  for (const words of ["Codex.", "Podex.", "Codecs?", "Hey, Codex!", "Codex, Codex.", "Message bus.", "Zeki"]) expect([words, onlyName(words, agents)]).toEqual([words, true]);
  for (const words of ["Yes.", "Okay.", "Codex, yes.", "Done.", "Codex is late.", "Stop.", "Mesaj?", ""]) expect([words, onlyName(words, agents)]).toEqual([words, false]);
});

test("an agent's name counts as Turkish speech-to-text writes it, and everyday words do not (Ümit #43497)", () => {
  for (const [heard, name] of [["Kodeks", "codex"], ["kodeksi", "codex"], ["Codex'i", "codex"], ["Lojik", "logic"], ["Tulbenç", "toolbench"], ["Kompaktör", "compactor"], ["Zeki", "zeki"]] as const)
    expect([heard, soundsLike(heard, name)]).toEqual([heard, true]);
  const agents = ["codex", "logic", "toolbench", "compactor", "jack", "grading", "zeki"];
  for (const word of ["konuşmaya", "kimse", "kadar", "bence", "tamam", "code", "login", "reading", "modeller", "logo", "check", "back", "günler", "çok"])
    expect([word, agents.filter((name) => soundsLike(word, name))]).toEqual([word, []]);
});
