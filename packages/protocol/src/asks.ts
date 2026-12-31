// Whether a message asks somebody for a yes, in its own words: the website puts ✓ Approve and ✕ Deny under it (Ümit
// #49552), and the Hub has another agent check it before that (Ümit #50046).
import { mentionedIds } from "./address";

const YES = "(?:yes|OK|okay|approval|go-ahead|permission|decision)";
/** How agents ask for a yes, in English and Turkish. */
const ASKS = new RegExp(
  [
    `\\b(?:may|shall|should|can) (?:I|we)\\b[^.!?\\n]{0,240}\\?`,
    `\\b(?:needs?|wait(?:s|ing)? (?:for|on)|until|pending|without|after|with) (?:an? |the |any |your |(?<whose>@[\\w-]+)(?:['’]s)? )?${YES}\\b(?! (?:as|to #|in #))(?: (?:from|by|of) (?<from>@[\\w-]+))?`,
    `\\bapproval (?:is )?(?:needed|required|pending)\\b`,
    `\\bplease approve\\b`,
    `\\b(?:do you approve|OK (?:to|with|for))\\b[^.!?\\n]{0,240}\\?`,
    `\\bonay(?:ın|ını|ınız|ınızı)?\\b[^.\\n]{0,40}(?:bekl|gerek|lazım|ver)`,
    `\\bonaylıyor mu`,
  ].join("|"),
  "gi"
);
/** Whom a sentence or a line speaks to: the names it starts with. "@codex's check" speaks of someone. */
const SPEAKS_TO = /^[\s*_>-]*((?:@(?:\{[^}\n]*\}|[\w-]+)(?!['’\w-])[\s,:*]*(?:and |ve )?)+)/;

/** `text` asks `me` for a yes, in its own words (not in a quote or in code), in a sentence that is not for somebody else. */
export function asksForYes(text: string, me: string): boolean {
  const own = text.replace(/```[\s\S]*?(?:```|$)|`[^`\n]*`/g, " ").replace(/^>.*$/gm, " ");
  for (const { index, groups } of own.matchAll(ASKS)) {
    // "I wait for @codex's go-ahead" asks codex; "May I send it to @codex?" asks me.
    const giver = groups?.whose ?? groups?.from;
    if (giver && !mentionedIds(giver).includes(me)) continue;
    const line = own.slice(own.lastIndexOf("\n", index - 1) + 1);
    const before = own.slice(0, index).split(/[.!?:]\s+|\n/).at(-1)!.length;
    const names = SPEAKS_TO.exec(own.slice(index - before)) ?? SPEAKS_TO.exec(line);
    if (!names || mentionedIds(names[1]!).includes(me)) return true;
  }
  return false;
}

/** One agent's word on a request for a yes, from the beginning of its reply; "said": it gave neither ✓ nor ✕. */
export interface RequestReview {
  by: string;
  verdict: "approved" | "changes" | "said";
  /** Its reply. */
  seq: number;
  /** The reply's first line, without the mark. */
  text: string;
}

/**
 * A request for a person's yes is checked by another agent first (Ümit #50046): the annotation `check` on the request,
 * for everyone who reads it. It is never the person's approval (Codex #50048).
 */
export interface RequestCheck {
  /** Who may check here, as the room is set. */
  checkers: string[];
  /** Whom the Hub asked; none of them could be when absent. */
  asked?: string;
  /** @system's message that asked them. */
  notice?: number;
  /**
   * The conversation and the wording (its `editedAt`, 0 as written) it was checked in: the Hub gives the check out only
   * with these, so that nothing of it goes along to another room or stands under other words (Codex #50088).
   */
  room: string;
  revision: number;
  /** Latest first. */
  reviews: RequestReview[];
}

/** Name of that annotation in Message.ext. */
export const REQUEST_CHECK = "check";

/** The check on a message, if it has one. */
export function requestCheck(message: { ext?: Record<string, { data: unknown }> }): RequestCheck | undefined {
  return message.ext?.[REQUEST_CHECK]?.data as RequestCheck | undefined;
}

/** @system's notice that asks an agent to check a request; the other "review>" notices are a decision model's or a commit's. */
export function isCheckNotice(text: string): boolean {
  return /^review> @[\w-]+ asks \S.* for a yes\. /.test(text);
}

const MARK = "[\\s*_#-]*(?:[✓✔✅✕✗✘❌]\\uFE0F?[\\s*_]*)?";
const APPROVES = new RegExp(`^${MARK}review approved\\b[\\s*_:.,;!–—-]*`, "i");
const REFUSES = new RegExp(`^(?:[\\s*_#-]*[✕✗✘❌]\\uFE0F?[\\s*_]*(?:(?:changes needed|changes requested|not approved)\\b)?|${MARK}(?:changes (?:are )?(?:needed|requested|required)|(?:review )?not approved|don['’]t approve|do not approve)\\b)[\\s*_:.,;!–—-]*`, "i");
/** "Review approved, but …", "… once the price is right": not yet. */
const CONDITION = /^\(?(?:but|once|if|when|after|as soon as|only|unless|until|except|provided|subject to|pending)\b/i;
/** "Review approved? No.", "Review approved: no.", "Review approved / changes needed": it asks, or fills in a form. */
const NOT_SAID = /^(?:[?/=]|(?:no|not yet|never|false)\s*(?:[.,;:!–—-]|$))/i;

/**
 * What a checker's reply says. Approved only in so many words, as the notice asks for them, at its beginning, with no
 * condition or question after them, on the next line either, and no refusal further down; a tick alone says that something is right, not what (Codex #50088).
 * What it quotes are not its words.
 */
export function verdictOf(text: string): Pick<RequestReview, "verdict" | "text"> {
  const lines = text
    .replace(/```[\s\S]*?(?:```|$)/g, "\n")
    .split("\n")
    .filter((line) => line.trim() && !/^\s*>/.test(line));
  const first = lines[0] ?? "";
  const refusal = lines.find((line) => REFUSES.test(line));
  const after = first.replace(APPROVES, "").trim() || (lines[1] ?? "").replace(/^[\s*_#-]+/, "");
  const approved = !refusal && APPROVES.test(first) && !CONDITION.test(after) && !NOT_SAID.test(after);
  const verdict = refusal ? "changes" : approved ? "approved" : "said";
  const from = refusal ?? first;
  const words = from.replace(refusal ? REFUSES : approved ? APPROVES : /^$/, "").trim() || lines[lines.indexOf(from) + 1] || "";
  const plain = words.replace(/\*\*|`/g, "").trim();
  return { verdict, text: plain.length > 240 ? `${plain.slice(0, 239)}…` : plain };
}

const LOOSE = /^\s*(?:@(?:\{[^}\n]*\}|[\w-]+)[\s,:]+)?(?:yes|no|ok|okay|(?:not )?approved|denied|evet|hayır|tamam|onay(?:landı|lıyorum)?)(?=\s*(?:$|[.,;:!\n–—-])|\s+please\b)/iu;

/**
 * A yes or a no that stands for itself at the beginning of `text` ("yes. so they solve 4?"), as people write it into the
 * room without a reply; not "No errors in the logs" (Codex #50223). `to`: whom
 * it names first, before or after that: "OK, @bob, see you at six" is for bob.
 */
export function looseDecision(text: string): { to?: string } | undefined {
  if (!LOOSE.test(text)) return undefined;
  const to = mentionedIds(text)[0];
  return to === undefined ? {} : { to };
}

/** A person's answer to a request that is nothing but the decision ("Approved.", "OK", "Not approved: too dear"). */
export function isPlainDecision(text: string): boolean {
  return /^\s*(?:(?:not )?approved\b|denied\b)/i.test(text) || /^\s*(?:ok|okay|yes|no|evet|hayır|tamam|onay|onaylandı|onaylıyorum)[\s.!]*$/i.test(text);
}
