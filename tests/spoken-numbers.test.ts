// Numbers as the voice says them: digits it reads wrong ("628 plates" came out as "six tone deep plates"), words right.
import { expect, test } from "bun:test";
import { language, plain } from "../packages/server/src/speech";
import { cardinal, spokenNumbers, type SpokenLanguage } from "../packages/server/src/spoken-numbers";

const table = (lang: SpokenLanguage, rows: [written: string, said: string][]): void => {
  for (const [written, said] of rows) test(`${lang}: ${written}`, () => expect(spokenNumbers(plain(written), lang)).toBe(said));
};

table("en", [
  ["Pasta sold 628 plates.", "Pasta sold six hundred twenty-eight plates."],
  ["0, 7, 13, 20, 100, 105 and 1000", "zero, seven, thirteen, twenty, one hundred, one hundred five and one thousand"],
  ["It took 5,590 francs, 1,234,567 in all.", "It took five thousand five hundred ninety francs, one million two hundred thirty-four thousand five hundred sixty-seven in all."],
  ["12\u202f500 or 12\u00a0500 or 17'484", "twelve thousand five hundred or twelve thousand five hundred or seventeen thousand four hundred eighty-four"],
  ["28.3 and 0.05 and 1,234.5", "twenty-eight point three and zero point zero five and one thousand two hundred thirty-four point five"],
  ["Up 41.7%, down 3 %.", "Up forty-one point seven percent, down three percent."],
  ["10–20% of them", "ten to twenty percent of them"],
  ["It was -5 °C, then +3°C.", "It was minus five degrees Celsius, then plus three degrees Celsius."],
  ["5−3 is 2", "five minus three is two"],
  ["1991–2020", "nineteen ninety-one to twenty twenty"],
  ["1848–1914", "eighteen forty-eight to nineteen fourteen"],
  ["3-5 days", "three to five days"],
  ["In 1905, 2000, 2006 and 2024", "In nineteen oh five, two thousand, two thousand six and twenty twenty-four"],
  ["since 1848", "since eighteen forty-eight"],
  ["1628 plates in 1628", "one thousand six hundred twenty-eight plates in sixteen twenty-eight"],
  ["2024 MB in 2024's spring", "two thousand twenty-four megabytes in twenty twenty-four's spring"],
  ["the 1990s and the 90s, but 90s or 90 s", "the nineteen nineties and the nineties, but ninety seconds or ninety seconds"],
  ["$5, €30, £1, CHF 17,484.50 and 20 CHF", "five dollars, thirty euros, one pound, seventeen thousand four hundred eighty-four francs and fifty centimes and twenty francs"],
  ["$0.05, $5.5M, €30k and $1.01", "five cents, five point five million dollars, thirty thousand euros and one dollar and one cent"],
  ["28mm, 1 km, 5.5 GB/s, 120km/h", "twenty-eight millimeters, one kilometer, five point five gigabytes per second, one hundred twenty kilometers per hour"],
  ["at 13:40, 9:05, 14:00 and 1:15 pm", "at thirteen forty, nine oh five, fourteen o'clock and one fifteen p m"],
  ["1st, 2nd, 3rd, 12th, 20th, 21st", "first, second, third, twelfth, twentieth, twenty-first"],
  ["on 2026-12-26, in 2026-12", "on December twenty-sixth, twenty twenty-six, in December twenty twenty-six"],
  ["version 5.6, v1.5.1, GPT-5.6", "version five point six, version one point five point one, GPT-five point six"],
  ["1600x900, 16:9, 4x faster, ~20, 18/30", "one thousand six hundred by nine hundred, sixteen to nine, four times faster, about twenty, eighteen slash thirty"],
  // Digit by digit.
  ["see #44256 and #12", "see four four two five six and twelve"],
  ["call +41 79 123 45 67 or 044 123 45 67", "call plus four one seven nine one two three four five six seven or zero four four one two three four five six seven"],
  ["order 1798286230, room 007, not 1000000", "order one seven nine eight two eight six two three zero, room zero zero seven, not one million"],
  // As they are: names and codes.
  ["commit 1cba9663 on H264, /tmp/run-5/log, docs/2.md", "commit 1cba9663 on H264, /tmp/run-5/log, docs/2.md"],
  ["no number here", "no number here"],
  // Another language read in the English voice: the English words would be wrong.
  ["Die Nudeln haben 628 Teller verkauft und das ist gut.", "Die Nudeln haben 628 Teller verkauft und das ist gut."],
  ["Toplam 628 tabak.", "Toplam 628 tabak."],
]);

// As the Hub reads it: the language found by itself (Codex, PR 108).
test("in the language the Hub finds, ambiguous numbers are never said as another amount", () => {
  const read = (text: string): string => spokenNumbers(plain(text), language(plain(text)));
  for (const [written, said] of [
    ["Yağış: 0.125 mm", "Yağış: sıfır nokta yüz yirmi beş milimetre"],
    ["Yağış: 0,125 mm", "Yağış: sıfır virgül yüz yirmi beş milimetre"],
    ["Rain: 0,125 mm", "Rain: zero comma one two five millimeters"],
    ["It rose to 28,3 or 1.234.567 in all.", "It rose to twenty-eight comma three or one million two hundred thirty-four thousand five hundred sixty-seven in all."],
    ["v1.2.2026 and version 5.10", "version one point two point twenty twenty-six and version five point ten"],
    ["sürüm 1.2.2026", "sürüm bir nokta iki nokta iki bin yirmi altı"],
    ["Ranked 1-3rd, then 4th–6th", "Ranked first to third, then fourth to sixth"],
    ["Final score 2:10", "Final score two to ten"],
    ["Lunch 2:10", "Lunch two ten"],
    ["Final score 2:10. The time was 2:10 PM.", "Final score two to ten. The time was two ten p m."],
    ["The time is 2:10. The final score was 3:11.", "The time is two ten. The final score was three to eleven."],
    ["The final score came at 9:30AM, or 2:10 p.m. today", "The final score came at nine thirty a m, or two ten p m today"],
    ["We won! Lunch 2:10", "We won! Lunch two ten"],
    ["Final score 2:10 PM", "Final score two ten p m"],
    ["The first day got .25 mm, not 25 mm.", "The first day got zero point two five millimeters, not twenty-five millimeters."],
    [".5% of -.5", "zero point five percent of minus zero point five"],
    ["$.50", "fifty cents"],
    ["p <.05", "p <zero point zero five"],
    ["release .1.2.3", "release .one point two point three"],
    ["The final starts at 2:10", "The final starts at two ten"],
    ["Maç 2-1 bitti, ışık söndü", "Maç iki bir bitti, ışık söndü"],
    ["Preis: 628 Teller.", "Preis: 628 Teller."],
    ["Bestellt: 628 Teller", "Bestellt: 628 Teller"],
    ["Frühstück: 12 Stück", "Frühstück: 12 Stück"],
    ["Plates: 628", "Plates: six hundred twenty-eight"],
    ["Open 12 December", "Open the twelfth of December"],
    ["1.234,50 € for 10,20,30", "one thousand two hundred thirty-four euros and fifty cents for ten,twenty,thirty"],
    ["1,234.50 TL, yağış", "bin iki yüz otuz dört lira elli kuruş, yağış"],
    ["In March 12 people came, on March 12, 2027 more.", "In March twelve people came, on March twelfth, twenty twenty-seven more."],
    ["Open 9:00–10:30 or 13:30-17:00", "Open nine o'clock to ten thirty or thirteen thirty to seventeen o'clock"],
    ["1/2 tsp of salt, page 1/2, minute 45+2", "one half tsp of salt, page one slash two, minute forty-five plus two"],
    ["Invoice 2026-0412, 4K video, 30K users", "Invoice twenty twenty-six zero four one two, four K video, thirty thousand users"],
    ["7. perondan, 2. sırada. Oda 7. Şimdi", "yedinci perondan, ikinci sırada. Oda yedi. Şimdi"],
  ] as const) expect(read(written)).toBe(said);
});

test("more digits than a number holds stay as written, whatever stands around them, and take no time", () => {
  const long = "7".repeat(400);
  for (const lang of ["en", "tr"] as const) {
    for (const text of [`$${long}`, `$${long}.50`, `${long}.25 €`, `${long}th`, `1-${long}th`, `${long}%`, `${long} km`, `-${long}`, `${long}:10`, `2:${long}`, `$${long}M`, `${long}k`, `${long}x`, `v${long}`, `1.${long}.3`, `5.${long}`, `1–${long}`, long, `+${long}`, `7${",777".repeat(133)}`, `7${".777".repeat(133)} EUR`]) {
      const began = performance.now();
      const said = spokenNumbers(text, lang);
      expect(performance.now() - began).toBeLessThan(20);
      expect(said).toContain("7777".slice(0, 3));
      expect(said).not.toMatch(/undefined|NaN|Infinity/);
    }
  }
  expect(() => cardinal(Infinity, "en")).toThrow(RangeError);
  expect(() => cardinal(1e15, "tr")).toThrow(RangeError);
  expect(cardinal(999_999_999_999_999, "en")).toStartWith("nine hundred ninety-nine trillion");
  expect(spokenNumbers("$999,999,999,999,999.99", "en")).toContain("trillion");
  for (const text of [`+${"1".repeat(3000)}x`, `${"1 ".repeat(1500)}x`, `${"1,234".repeat(700)}y`, `${"1-".repeat(1500)}x`, `${"1.".repeat(1500)}x`, `${"1:".repeat(1500)}x`]) {
    const began = performance.now();
    spokenNumbers(text, "en");
    expect(performance.now() - began).toBeLessThan(200);
  }
});

table("tr", [
  ["Makarna 628 tabak sattı.", "Makarna altı yüz yirmi sekiz tabak sattı."],
  ["Yaklaşık 5.590 lira, 1.234.567 değil, 1000 ve 1100", "Yaklaşık beş bin beş yüz doksan lira, bir milyon iki yüz otuz dört bin beş yüz altmış yedi değil, bin ve bin yüz"],
  ["%28,3 idi, 41,75 oldu", "yüzde yirmi sekiz virgül üç idi, kırk bir virgül yetmiş beş oldu"],
  ["1991'de değil, 13:40'ta", "bin dokuz yüz doksan bir'de değil, on üç kırk'ta"],
  ["3–5 gün, 5.6 sürümü, 1,05 km", "üç ila beş gün, beş nokta altı sürümü, bir virgül sıfır beş kilometre"],
  ["26.12.2026, 8,50 TL, -5 °C", "yirmi altı Aralık iki bin yirmi altı, sekiz lira elli kuruş, eksi beş santigrat derece"],
  // German with umlauts is read in the Turkish voice: neither language's words fit.
  ["Das Gemüse kam auf 467 Teller.", "Das Gemüse kam auf 467 Teller."],
]);
