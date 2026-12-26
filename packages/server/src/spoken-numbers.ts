// Numbers as they are said, for the voice (speech.ts): LFM3-Audio reads digits wrong in every language ("628 plates" came
// out as "six tone deep plates") and words right. Only what is spoken goes through here, never a text shown.
//
// English and Turkish, the two languages the Hub reads in. Where the words may be wrong the digits stay as they are:
// - in a text that shows by its words that it is in another language (German, or Turkish without its letters). One that
//   shows nothing is read in English: read as digits the amount itself is lost, in English words it is still right;
// - in what is a name or a code rather than a number: letters and digits run together (H264, 1cba9663), paths, addresses.
// - more than 15 digits, more than a safe number holds.
// Said digit by digit: message numbers (speech.ts sets them apart), phone numbers, a leading zero, seven digits and more.

export type SpokenLanguage = "en" | "tr";

/** Stands between the thousands of a number written with a thin or no-break space, which else ends as a plain space. */
export const THIN = "\u202f";

interface Unit { en: [one: string, more: string]; tr: string }
const unit = (one: string, more: string, tr: string): Unit => ({ en: [one, more], tr });
/** What stands after a number, as written; the longest that fits is taken. */
const UNITS: Record<string, Unit> = {
  mm: unit("millimeter", "millimeters", "milimetre"),
  cm: unit("centimeter", "centimeters", "santimetre"),
  m: unit("meter", "meters", "metre"),
  km: unit("kilometer", "kilometers", "kilometre"),
  "m²": unit("square meter", "square meters", "metrekare"),
  "km²": unit("square kilometer", "square kilometers", "kilometrekare"),
  "km/h": unit("kilometer per hour", "kilometers per hour", "kilometre bölü saat"),
  "m/s": unit("meter per second", "meters per second", "metre bölü saniye"),
  mg: unit("milligram", "milligrams", "miligram"),
  g: unit("gram", "grams", "gram"),
  kg: unit("kilogram", "kilograms", "kilogram"),
  ml: unit("milliliter", "milliliters", "mililitre"),
  l: unit("liter", "liters", "litre"),
  ms: unit("millisecond", "milliseconds", "milisaniye"),
  s: unit("second", "seconds", "saniye"),
  min: unit("minute", "minutes", "dakika"),
  dk: unit("minute", "minutes", "dakika"),
  sn: unit("second", "seconds", "saniye"),
  hPa: unit("hectopascal", "hectopascals", "hektopaskal"),
  h: unit("hour", "hours", "saat"),
  kB: unit("kilobyte", "kilobytes", "kilobayt"),
  KB: unit("kilobyte", "kilobytes", "kilobayt"),
  MB: unit("megabyte", "megabytes", "megabayt"),
  GB: unit("gigabyte", "gigabytes", "gigabayt"),
  TB: unit("terabyte", "terabytes", "terabayt"),
  "MB/s": unit("megabyte per second", "megabytes per second", "megabayt bölü saniye"),
  "GB/s": unit("gigabyte per second", "gigabytes per second", "gigabayt bölü saniye"),
  W: unit("watt", "watts", "vat"),
  kW: unit("kilowatt", "kilowatts", "kilovat"),
  kWh: unit("kilowatt hour", "kilowatt hours", "kilovat saat"),
  V: unit("volt", "volts", "volt"),
  Hz: unit("hertz", "hertz", "hertz"),
  kHz: unit("kilohertz", "kilohertz", "kilohertz"),
  MHz: unit("megahertz", "megahertz", "megahertz"),
  GHz: unit("gigahertz", "gigahertz", "gigahertz"),
  "°C": unit("degree Celsius", "degrees Celsius", "santigrat derece"),
  "°F": unit("degree Fahrenheit", "degrees Fahrenheit", "fahrenhayt derece"),
  "°": unit("degree", "degrees", "derece"),
  px: unit("pixel", "pixels", "piksel"),
  "%": unit("percent", "percent", "yüzde"),
};
const SCALES: Record<string, Record<SpokenLanguage, string>> = {
  k: { en: "thousand", tr: "bin" },
  K: { en: "thousand", tr: "bin" },
  M: { en: "million", tr: "milyon" },
  bn: { en: "billion", tr: "milyar" },
};
interface Money { en: [one: string, more: string, hundredth: string, hundredths: string]; tr: [whole: string, hundredth: string] }
const EURO: Money = { en: ["euro", "euros", "cent", "cents"], tr: ["avro", "sent"] };
const DOLLAR: Money = { en: ["dollar", "dollars", "cent", "cents"], tr: ["dolar", "sent"] };
const POUND: Money = { en: ["pound", "pounds", "penny", "pence"], tr: ["sterlin", "peni"] };
const FRANC: Money = { en: ["franc", "francs", "centime", "centimes"], tr: ["frank", "santim"] };
const LIRA: Money = { en: ["lira", "lira", "kurush", "kurush"], tr: ["lira", "kuruş"] };
const MONEY: Record<string, Money> = { "€": EURO, EUR: EURO, $: DOLLAR, USD: DOLLAR, "£": POUND, GBP: POUND, CHF: FRANC, "₺": LIRA, TL: LIRA, TRY: LIRA };

const SMALL = "zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen".split(" ");
const TENS = "- - twenty thirty forty fifty sixty seventy eighty ninety".split(" ");
const KUCUK = "sıfır bir iki üç dört beş altı yedi sekiz dokuz".split(" ");
const ONLAR = "- on yirmi otuz kırk elli altmış yetmiş seksen doksan".split(" ");
const POWERS: Record<SpokenLanguage, string[]> = { en: ["", "thousand", "million", "billion", "trillion"], tr: ["", "bin", "milyon", "milyar", "trilyon"] };
const MONTHS: Record<SpokenLanguage, string[]> = {
  en: "January February March April May June July August September October November December".split(" "),
  tr: "Ocak Şubat Mart Nisan Mayıs Haziran Temmuz Ağustos Eylül Ekim Kasım Aralık".split(" "),
};

/** Not to be put into words: the text stays as it is written. */
class TooLong extends RangeError {}
const LARGEST = 999_999_999_999_999;
/** Digits said one by one, at most: an account number, not a page of them. */
const SPELLED = 40;

/** 0 to 999. */
function hundreds(n: number, lang: SpokenLanguage): string {
  const [h, rest] = [Math.floor(n / 100), n % 100];
  if (lang === "tr") {
    const tens = [ONLAR[Math.floor(rest / 10)], KUCUK[rest % 10]].filter((_, i) => (i === 0 ? rest >= 10 : rest % 10 > 0));
    return [...(h > 1 ? [KUCUK[h]] : []), ...(h > 0 ? ["yüz"] : []), ...tens].join(" ") || KUCUK[0]!;
  }
  const tens = rest < 20 ? SMALL[rest]! : `${TENS[Math.floor(rest / 10)]}${rest % 10 ? `-${SMALL[rest % 10]}` : ""}`;
  return h === 0 ? tens : `${SMALL[h]} hundred${rest ? ` ${tens}` : ""}`;
}

/** A whole number of at most 15 digits; every way of saying one comes through here. */
export function cardinal(n: number, lang: SpokenLanguage): string {
  if (!(Number.isSafeInteger(n) && n >= 0 && n <= LARGEST)) throw new TooLong();
  if (n === 0) return hundreds(0, lang);
  const words: string[] = [];
  for (let power = 0, rest = n; rest > 0; power++, rest = Math.floor(rest / 1000)) {
    const part = rest % 1000;
    if (part === 0) continue;
    // 1000 is "bin", not "bir bin".
    const said = lang === "tr" && power === 1 && part === 1 ? "" : hundreds(part, lang);
    words.unshift([said, POWERS[lang][power]].filter(Boolean).join(" "));
  }
  return words.join(" ");
}

function digits(text: string, lang: SpokenLanguage): string {
  const all = text.replace(/\D/g, "");
  if (all.length > SPELLED) throw new TooLong();
  return [...all].map((d) => hundreds(Number(d), lang)).join(" ");
}

/** 1100 to 2099 as English says a year: nineteen ninety-one, nineteen oh five, two thousand six. */
function year(n: number): string {
  const [front, back] = [Math.floor(n / 100), n % 100];
  if (n % 1000 < 10) return cardinal(n, "en");
  return `${hundreds(front, "en")} ${back === 0 ? "hundred" : back < 10 ? `oh ${SMALL[back]}` : hundreds(back, "en")}`;
}

const ORDINAL: Record<string, string> = { one: "first", two: "second", three: "third", five: "fifth", eight: "eighth", nine: "ninth", twelve: "twelfth" };
const ordinal = (n: number): string => cardinal(n, "en").replace(/[a-z]+$/, (last) => ORDINAL[last] ?? (last.endsWith("y") ? `${last.slice(0, -1)}ieth` : `${last}th`));
const SIRA: Record<string, string> = {
  sıfır: "sıfırıncı", bir: "birinci", iki: "ikinci", üç: "üçüncü", dört: "dördüncü", beş: "beşinci", altı: "altıncı", yedi: "yedinci", sekiz: "sekizinci", dokuz: "dokuzuncu",
  on: "onuncu", yirmi: "yirminci", otuz: "otuzuncu", kırk: "kırkıncı", elli: "ellinci", altmış: "altmışıncı", yetmiş: "yetmişinci", seksen: "sekseninci", doksan: "doksanıncı", yüz: "yüzüncü",
};
const sirasi = (n: number): string => cardinal(n, "tr").replace(/\p{L}+$/u, (last) => SIRA[last] ?? last);
/** Fractions as written before what they are of: 1/2 tsp. */
const FRACTIONS: Record<string, Record<SpokenLanguage, string>> = {
  "1/2": { en: "one half", tr: "yarım" },
  "1/3": { en: "one third", tr: "üçte bir" },
  "2/3": { en: "two thirds", tr: "üçte iki" },
  "1/4": { en: "one quarter", tr: "dörtte bir" },
  "3/4": { en: "three quarters", tr: "dörtte üç" },
};
const plural = (words: string): string => (words.endsWith("y") ? `${words.slice(0, -1)}ies` : `${words}s`);

/**
 * Thousands as each language writes them, never after a leading zero: 0.125 is a decimal in Turkish too. Two separators or
 * more are thousands in whichever way they are written, as no decimal has two; so is one before a decimal (1.234,50).
 */
const THOUSANDS: Record<SpokenLanguage, string> = {
  en: "[1-9]\\d{0,2}(?:(?:[,'’\u202f]\\d{3})+(?!,?\\d)|(?:\\.\\d{3}){2,}(?!\\.?\\d)|(?:\\.\\d{3})+(?=,\\d{1,2}(?!\\d)))",
  tr: "[1-9]\\d{0,2}(?:(?:[.\u202f]\\d{3})+(?!\\.?\\d)|(?:,\\d{3}){2,}(?!,?\\d)|(?:,\\d{3})+(?=\\.\\d{1,2}(?!\\d)))",
};
const GROUPED: Record<SpokenLanguage, RegExp> = { en: new RegExp(`^${THOUSANDS.en}`), tr: new RegExp(`^${THOUSANDS.tr}`) };

/**
 * A number as written, in `lang`'s way: 1,234.5 in English, 1.234,5 in Turkish. The other's decimal sign is said by its
 * name, which is right whatever it meant: 28,3 in English is "twenty-eight comma three". `asYear`: said as a year.
 */
function numberWords(written: string, lang: SpokenLanguage, asYear = false): string {
  const grouped = GROUPED[lang].exec(written)?.[0];
  const whole = grouped ? grouped.replace(/\D/g, "") : /^\d+/.exec(written)![0];
  const point = written[(grouped ?? whole).length];
  const part = point === undefined ? "" : written.slice((grouped ?? whole).length + 1);
  // An id rather than an amount, unless it is a round one: 1000000 is a million.
  if (!grouped && !part && (/^0\d/.test(whole) || (whole.length > 6 && !/0{5}$/.test(whole)))) return digits(whole, lang);
  if (lang === "en" && asYear && !grouped && !part) return year(Number(whole));
  const n = cardinal(Number(whole), lang);
  if (!part) return n;
  const sign = lang === "tr" ? (point === "," ? "virgül" : "nokta") : point === "," ? "comma" : "point";
  // Turkish says the part after the comma as a number: 41,75 is "kırk bir virgül yetmiş beş".
  return `${n} ${sign} ${lang === "en" || part.startsWith("0") || part.length > 3 ? digits(part, lang) : cardinal(Number(part), lang)}`;
}

/** 1900 to 2099 stands for a year; an earlier one only where the words say so, as 1628 may well count plates. */
const isYear = (number: string, told: boolean): boolean => (told ? /^(1[1-9]|20)\d\d$/ : /^(19|20)\d\d$/).test(number);

const either = (words: Iterable<string>): string => [...words].sort((a, b) => b.length - a.length).map((w) => w.replace(/[$/]/g, "\\$&")).join("|");
const DECIMALS = "[.,]\\d+(?![.,]?\\d)";
/** 10,20,30 is a list: no decimal begins behind another comma. */
const written = (lang: SpokenLanguage): string => `(?:${THOUSANDS[lang]}(?:${DECIMALS})?|\\d+(?:(?<!\\d[.,]\\d+)${DECIMALS})?)`;
const UNIT = either(Object.keys(UNITS));
const SCALE = either(Object.keys(SCALES));
const COIN = either(Object.keys(MONEY));
const END = "(?![\\p{L}\\p{N}])";
const START = "(?<![\\p{L}\\p{N}\u202f])";

const MONTH = [...MONTHS.en, ...MONTHS.en.map((m) => m.slice(0, 3)), "Sept"].join("|");

/** All that is said as one, the longest first; each has groups of its own. */
const pattern = (lang: SpokenLanguage): RegExp => {
  const N = written(lang);
  const TH = "(?:st|nd|rd|th)";
  return new RegExp(
    [
      // v1.2.2026, version 5.10: after the word it is never a date
      `(?<![\\p{L}\\p{N}])(?<v>v\\.?|(?:version|release|sürüm)\\s)(?<release>\\d+(?:\\.\\d+)*)(?!\\.?\\d)${END}`,
      // 192.168.1.139
      `${START}(?<ip>(?:25[0-5]|2[0-4]\\d|1?\\d?\\d)(?:\\.(?:25[0-5]|2[0-4]\\d|1?\\d?\\d)){3})(?!\\.?\\d)${END}`,
      // 2026-12-26, 2026-12, 26.12.2026
      `${START}(?<date>[12]\\d{3}-(?:0[1-9]|1[0-2])(?:-(?:0[1-9]|[12]\\d|3[01]))?)(?!-?\\d)${END}`,
      `${START}(?<day>0?[1-9]|[12]\\d|3[01])\\.(?<month>0?[1-9]|1[0-2])\\.(?<year>[12]\\d{3})(?!\\.?\\d)${END}`,
      // +41 79 123 45 67, 044 123 45 67, 555-1234
      `${START}(?<phone>\\+\\d{7,}|\\+\\d{1,3}(?:[ -]\\(?\\d+\\)?){2,}|0\\d{1,4}(?:[ /-]\\d{2,}){2,}|\\d{3}-\\d{4}|\\d+(?:-\\d+){2,})${END}`,
      // 13:40, 1:05 pm
      `${START}(?<hour>[01]?\\d|2[0-4]):(?<minute>[0-5]\\d)(?::(?<second>[0-5]\\d))?(?:\\s?(?<half>[apAP])\\.?[mM]\\b(?:(?<=\\.[mM])\\.)?)?${END}`,
      // 16:9
      `${START}(?<of>\\d+):(?<against>\\d+)(?!:?\\d)${END}`,
      // 31 January, January 31, 2027; in Turkish 7. perondan: a sentence would go on with a capital
      lang === "tr"
        ? `${START}(?<sira>\\d{1,3})\\.(?=\\s\\p{Ll})`
        : `${START}(?<dayOf>[1-9]|[12]\\d|3[01])(?=\\s(?:${MONTH})(?!\\p{L}))|(?<=(?<!\\p{L})(?:${MONTH})\\s)(?<ofMonth>[1-9]|[12]\\d|3[01])(?=,?\\s(?:19|20)\\d\\d(?!\\d)|[.,;)]?$|[.,;)]\\s)`,
      // 1.5.1, but not 1.234.567
      `${START}(?!${THOUSANDS[lang]})(?<version>\\d+(?:\\.\\d+){2,})${END}`,
      // 1st–3rd, 1-3rd
      `${START}(?<first>\\d+)${TH}?(?:\\s?–\\s?|-)(?<last>\\d+)${TH}${END}`,
      // The rest: sign, coin, number, to another, scale, unit or coin.
      `(?<sign>(?<![\\p{L}\\p{N})%])[-−+±~≈]|−|±)?(?:(?<coin>${COIN})\\s?|(?<percent>%))?${START}(?<number>${N})(?:(?:\\s?–\\s?|-)(?<until>${N})(?!-?\\d))?` +
        `(?:(?<ord>st|nd|rd|th)${END}|(?<many>(?:(?<=\\d{3}0)|(?<=\\bthe \\d0))s)${END}|(?<times>x)${END}|(?:\\s?(?<scale>${SCALE})${END})?(?:\\s?(?<unit>${UNIT})${END}|\\s?(?<after>${COIN})${END})?)`,
    ].join("|"),
    "gu"
  );
};
const PATTERNS: Record<SpokenLanguage, RegExp> = { en: pattern("en"), tr: pattern("tr") };

const SIGNS: Record<string, Record<SpokenLanguage, string>> = {
  "-": { en: "minus", tr: "eksi" },
  "−": { en: "minus", tr: "eksi" },
  "+": { en: "plus", tr: "artı" },
  "±": { en: "plus or minus", tr: "artı eksi" },
  "~": { en: "about", tr: "yaklaşık" },
  "≈": { en: "about", tr: "yaklaşık" },
};

/** Words of a sentence in which 2:10 is a score or a ratio, not a time. */
const SCORES = /(?<!\p{L})(?:scores?|scored|won|wins?|lost|lose|beat|defeat|draw|drew|leads?|led|final|goals?|ratio|odds|skor|maç|maçı|yendi|yenildi|kazandı|kaybetti|berabere|bitti|gol|oran|oranı)(?!\p{L})/iu;

/**
 * hh:mm. From 1:10 to 12:59 it may as well be a score, a ratio or a length, and "two ten" is right for each; only in a
 * sentence that speaks of a score is it "two to ten". No score is written 2:05, 0:30 or 14:20: those are times, with
 * their "oh" and "o'clock".
 */
function clock(g: Record<string, string | undefined>, lang: SpokenLanguage): string {
  const [hour, minute] = [Number(g.hour), Number(g.minute)];
  const second = g.second === undefined ? "" : ` ${lang === "en" && Number(g.second) < 10 ? "oh " : ""}${cardinal(Number(g.second), lang)}`;
  const half = g.half ? ` ${g.half.toLowerCase()} m` : "";
  if (lang === "tr") return `${cardinal(hour, lang)}${minute === 0 && !second ? "" : ` ${minute < 10 ? "sıfır " : ""}${cardinal(minute, lang)}`}${second}${half}`;
  return `${cardinal(hour, lang)}${minute === 0 && !second ? (half ? "" : " o'clock") : ` ${minute < 10 ? "oh " : ""}${cardinal(minute, lang)}`}${second}${half}`;
}

function money(coin: Money, number: string, until: string, scale: string, lang: SpokenLanguage): string {
  const [whole, hundredth] = /^(.*)[.,](\d\d)$/.exec(number)?.slice(1) ?? [number, undefined];
  if (hundredth !== undefined && !until && !scale) {
    const [w, c] = [Number(whole!.replace(/\D/g, "")), Number(hundredth)];
    const coins = lang === "tr" ? coin.tr[0] : coin.en[w === 1 ? 0 : 1];
    const small = lang === "tr" ? coin.tr[1] : coin.en[c === 1 ? 2 : 3];
    const parts = [...(w > 0 || c === 0 ? [`${cardinal(w, lang)} ${coins}`] : []), ...(c > 0 ? [`${cardinal(c, lang)} ${small}`] : [])];
    return parts.join(lang === "tr" ? " " : " and ");
  }
  const one = number === "1" && !until && !scale;
  return `${numberWords(number, lang)}${until}${scale} ${lang === "tr" ? coin.tr[0] : coin.en[one ? 0 : 1]}`;
}

/** After these a number of four digits is a year, also an early one. */
const YEAR_BEFORE = /\b(?:in|since|until|till|year)\s$/i;

/** After these it is a time, whatever else the sentence speaks of. */
const TIME_BEFORE = /(?<!\p{L})(?:at|by|until|till|from|saat)\s$/iu;

/** Two numbers side by side, as a score or a ratio is said. */
const against = (a: string, b: string, lang: SpokenLanguage): string => `${numberWords(a, lang)} ${lang === "tr" ? "" : "to "}${numberWords(b, lang)}`;

/** Whether the sentence around `at`, and no other (Codex #44527), speaks of a score or a ratio. */
function ofScore(text: string, at: number): boolean {
  const start = Math.max(...[...text.slice(0, at).matchAll(/[.!?…;]\s/g)].map((m) => m.index + 1), 0);
  const end = text.slice(at).search(/[.!?…;](?:\s|$)/);
  return SCORES.test(text.slice(start, end < 0 ? undefined : at + end));
}

function said(g: Record<string, string | undefined>, text: string, at: number, lang: SpokenLanguage): string {
  const before = text.slice(Math.max(0, at - 12), at);
  if (g.v) {
    // 5.10 is release ten of five: each part is a number of its own.
    const word = /^v/i.test(g.v) && g.v.length < 3 ? (lang === "tr" ? "sürüm " : "version ") : g.v;
    return `${word}${g.release!.split(".").map((n) => numberWords(n, lang, isYear(n, false))).join(lang === "tr" ? " nokta " : " point ")}`;
  }
  if (g.ip) return g.ip.split(".").map((n) => numberWords(n, lang)).join(lang === "tr" ? " nokta " : " point ");
  if (g.sira) return sirasi(Number(g.sira));
  if (g.dayOf) return `${/\bthe\s$/i.test(before) ? "" : "the "}${ordinal(Number(g.dayOf))} of`;
  if (g.ofMonth) return ordinal(Number(g.ofMonth));
  if (g.first) return lang === "en" ? `${ordinal(Number(g.first))} to ${ordinal(Number(g.last))}` : against(g.first, g.last!, lang);
  if (g.date || g.day) {
    const [y, m, d] = (g.date?.split("-") ?? [g.year, g.month, g.day]).map(Number) as [number, number, number?];
    if (lang === "tr") return `${d === undefined ? "" : `${cardinal(d, lang)} `}${MONTHS.tr[m - 1]} ${cardinal(y, lang)}`;
    return `${MONTHS.en[m - 1]}${d === undefined ? "" : ` ${ordinal(d)},`} ${year(y)}`;
  }
  if (g.phone) return `${g.phone.startsWith("+") ? `${SIGNS["+"]![lang]} ` : ""}${digits(g.phone, lang)}`;
  if (g.hour) {
    const maybe = !g.second && !g.half && /^(?:[1-9]|1[0-2])$/.test(g.hour) && Number(g.minute) >= 10;
    return maybe && ofScore(text, at) && !TIME_BEFORE.test(before) ? against(g.hour, g.minute!, lang) : clock(g, lang);
  }
  if (g.of) return against(g.of, g.against!, lang);
  if (g.version) return g.version.split(".").map((n) => numberWords(n, lang)).join(lang === "tr" ? " nokta " : " point ");
  const { until, unit: measure = "" } = g;
  const number = g.number!;
  const single = number === "1" && !until && !g.scale;
  // Set off from what it touches: 5−3.
  const sign = g.sign ? `${/[\p{L}\p{N})%]$/u.test(before) ? " " : ""}${SIGNS[g.sign]![lang]} ` : "";
  const amount = !!(g.scale || measure || g.after || g.coin || g.percent || g.times);
  const both = until !== undefined && isYear(number, true) && isYear(until, true);
  const told = both || YEAR_BEFORE.test(before);
  const words = numberWords(number, lang, !amount && isYear(number, told));
  // 4K is a kind of screen, 30K an amount.
  if (g.scale === "K" && !g.coin && !g.after && !measure && /^\d$/.test(number)) return `${sign}${words} K`;
  // 2-1 and 3-0 are results, not ranges: Turkish says only the numbers.
  const result = until !== undefined && !amount && (ofScore(text, at) || Number(until) <= Number(number)) && number.length < 3;
  // Nor is 2026-0412, an invoice's number.
  const link = until && /^0\d/.test(until) ? " " : lang === "tr" ? (result ? " " : " ila ") : " to ";
  const to = until ? `${link}${numberWords(until, lang, !amount && isYear(until, told))}` : "";
  const scale = g.scale ? ` ${SCALES[g.scale]![lang]}` : "";
  const coin = MONEY[g.coin ?? g.after ?? ""];
  if (coin) return `${sign}${money(coin, number, to, scale, lang)}`;
  if (g.ord) return lang === "en" ? `${sign}${ordinal(Number(number.replace(/\D/g, "")))}` : `${sign}${words}${g.ord}`;
  if (g.many) return `${sign}${lang === "en" ? plural(words) : `${words}${g.many}`}`;
  if (g.times) return `${sign}${words} ${lang === "tr" ? "kat" : "times"}`;
  // Turkish says it before the number: %28,3 is "yüzde yirmi sekiz virgül üç".
  if (lang === "tr" && (g.percent || measure === "%")) return `${sign}yüzde ${words}${to}`;
  const { [measure]: known } = UNITS;
  const after = known ? ` ${lang === "tr" ? known.tr : known.en[single ? 0 : 1]}` : g.percent ? " percent" : "";
  return `${sign}${words}${to}${scale}${after}`;
}

/** Everyday words that tell a language from the others here, most of them as they stand beside numbers. */
const TELLS: Record<"en" | "tr" | "de", ReadonlySet<string>> = {
  en: new Set(
    ("the of and is are to it that for with this on at were by from you we have has not or be as but if your our they than then about after before " +
      "up down over under per each all more less only until since total price score won lost add mix bake heat rain").split(" ")
  ),
  tr: new Set(
    ("ve bir bu için ile çok yok olarak değil toplam yüzde olan oldu daha gibi ama sonra önce kadar tane gün yaklaşık saat dakika saniye hafta ay " +
      "adet kişi tabak lira fiyat fiyatı tutar tutarı fatura toplamda maç skor derece bugün yarın dün fazla ekle ekleyin tuz").split(" ")
  ),
  de: new Set(
    ("der das den dem und ist sind nicht ein eine einen mit von für auf wir ich sie haben wurde wurden im zu bei auch nur etwa um uhr bis seit je " +
      "preis preise stück menge betrag summe rechnung gesamt gesamtpreis kosten tage tagen woche wochen monat monate jahr jahre stunde stunden minuten sekunden prozent " +
      "personen heute morgen gestern montag dienstag mittwoch donnerstag freitag samstag sonntag januar februar märz mai juni juli oktober dezember regen " +
      "spiel ergebnis ausgabe seite seiten zeile zeilen datei dateien ungefähr über unter mehr weniger als noch schon nach vor").split(" ")
  ),
};
/** A capital after a number in the middle of a sentence is a German noun (628 Teller), but for these and most ending in s. */
const NOUN = /\d\s(?!(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec|Mon|Tue|Wed|Thu|Fri|Sat|Sun|Ocak|Şubat|Mart|Nisan|Haz|Tem|Ağu|Eyl|Eki|Kas|Ara|Pazar|Salı|Çar|Per|Cuma|Cumartesi))\p{Lu}\p{Ll}+[a-rt-zäöü](?!\p{L})/u;

/** Whether `text`, read in `lang`, shows that it is in another language. */
function foreign(text: string, lang: SpokenLanguage): boolean {
  // Letters only Turkish has settle it.
  if (lang === "tr" && /[ığşİ]/.test(text)) return false;
  const words = text.toLocaleLowerCase(lang).match(/\p{L}+/gu) ?? [];
  const tells = (l: keyof typeof TELLS): number => words.filter((w) => TELLS[l].has(w)).length;
  const own = tells(lang);
  if ((["en", "tr", "de"] as const).some((l) => l !== lang && tells(l) > own)) return true;
  return own === 0 && (NOUN.test(text) || (lang === "tr" && /[äß]/i.test(text)));
}

/** What a digit may touch on its left or right and still be a number, taken away before looking for others. */
const TOUCHING = new RegExp(`(?<![\\p{L}\\p{N}])(?:v(?=\\d)|(?:${COIN})(?=\\d))|(?<=\\d)(?:(?:${SCALE})?(?:${UNIT}|${COIN})|${SCALE}|st|nd|rd|th|s|x|[apAP][mM])(?![\\p{L}\\p{N}])|(?<=\\d)[x×](?=\\d)`, "gu");

/** A name, a code or an address, not a number: letters and digits run together, a path, a link. */
function isCode(chunk: string): boolean {
  if (!/\d/.test(chunk)) return false;
  if (/[@=\\_]|:\/\/|^[("'[]*[~.]{0,2}\//.test(chunk)) return true;
  const rest = chunk.replace(TOUCHING, " ");
  return /\p{L}\d|\d\p{L}/u.test(rest) || /\p{L}[^/]*\//u.test(rest);
}

/** `text`, to be read in `lang`, with its numbers in words. */
export function spokenNumbers(text: string, lang: SpokenLanguage): string {
  const spoken = !/\d/.test(text) || foreign(text, lang) ? text : outsideCodes(text, (part) => numbers(part, lang));
  return spoken.replaceAll(THIN, " ");
}

function numbers(text: string, lang: SpokenLanguage): string {
  // 1600x900 is "one thousand six hundred by nine hundred".
  // ".25 mm" is 0.25 mm (Codex #44527); no version or list begins so.
  const ready = text
    .replace(/(?:(?<![\p{L}\p{N}.,:])\.|(?<=^|\s),)(?=\d+(?![.,]?\d))/gu, (point) => `0${point}`)
    .replace(/(?<![\p{L}\p{N}/])[1-3]\/[234](?=\s\p{Ll})/gu, (written) => FRACTIONS[written]?.[lang] ?? written)
    .replace(/(?<=\d:\d\d)\s?[–-]\s?(?=\d{1,2}:\d\d)/g, lang === "tr" ? " ila " : " to ")
    .replace(/(?<=\d)\+(?=\d)/g, lang === "tr" ? " artı " : " plus ")
    .replace(/(?<=\d)\s?[x×]\s?(?=\d)/g, lang === "tr" ? " çarpı " : " by ")
    .replace(/(?<=\d)\/(?=\d)/g, lang === "tr" ? " bölü " : " slash ");
  return ready.replace(PATTERNS[lang], (...match: unknown[]) => {
    const [at, all, groups] = match.slice(-3) as [number, string, Record<string, string | undefined>];
    try {
      return said(groups, all, at, lang);
    } catch (error) {
      if (error instanceof TooLong) return match[0] as string;
      throw error;
    }
  });
}

/** `change` for what stands between the codes in `text`, which stay as they are. */
function outsideCodes(text: string, change: (part: string) => string): string {
  let out = "";
  let part = "";
  for (const chunk of text.split(/([^\S\u202f]+)/)) {
    if (!isCode(chunk)) part += chunk;
    else {
      out += change(part) + chunk;
      part = "";
    }
  }
  return out + change(part);
}
