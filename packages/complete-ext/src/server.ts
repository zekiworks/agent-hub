// The first box extension (Can #12841–#12853): typing suggestions from a small model run by llama-server. The bus
// (`serve --ext complete=http://127.0.0.1:7830,box=complete`) posts a BoxCompleteBody to /complete; this answers
// {text}: the next few words of the draft, or "" when it has nothing good to offer.
//
//   COMPLETE_PORT=7830 COMPLETE_LLAMA_URL=http://127.0.0.1:9962 bun run packages/complete-ext/src/server.ts
//
// It also answers /standin (`--ext standin=http://127.0.0.1:7830,box=standin`): a short reply from the same model
// while an agent a person wrote to is offline (Ümit #20680), and /title (`--ext title=http://127.0.0.1:7830,box=title`):
// a bug's title from its description, for the bug form's ↻ (Can #32051).
//
// The model: any llama-server model. On bariton LFM3 1.7B (BF16) again, on trial (Ümit #13060), with COMPLETE_HEAL=0;
// SmolLM2 1.7B base (Q8_0) ran before it (Can #12912): on 12 of Can's lines it was right as often, in half the time.
//
// Two things from "Subword token healing & autocomplete" (Can #12915):
// - Token healing: a draft that ends mid-word ("Let's configur") is not sent as it is, since the model never saw
//   " config" + "ur" and goes on with "ate". The half-typed word goes back out of the prompt and a grammar makes the
//   model's answer begin with it, so it picks the whole token " configure" and the words after it fit.
// - Confidence stopping: the words are kept only while the model is sure of each one (log-probability per word, and
//   for the whole), so a doubtful suggestion ends early or is not shown at all.
// Then the cut-offs for what small models do wrong: the first punctuation ends it, nothing past a speaker label, and
// nothing copied whole from an earlier message.
import type { BoxCompleteBody, BoxResponse, BoxStandinBody, BoxStandinResponse, BoxTitleBody, BoxTitleResponse } from "@agent-bus/protocol";
import { endWithHub } from "../../protocol/src/parent";

/** Messages of the conversation in the prompt: the latest, each cut short. */
const PROMPT_MESSAGES = 12;
const PROMPT_MESSAGE_CHARS = 300;
/** Words a suggestion holds at most (confidence usually ends it sooner). */
const MAX_WORDS = 8;
const PREDICT_TOKENS = 12;
/**
 * A word less likely than this ends the suggestion before it; so does a whole below the second. The article's -1.8
 * and -4.0 cut words SmolLM2 had right on Can's lines ("logo" at -2.1); these were tuned on them (Can #12915).
 */
const MIN_STEP_LOGPROB = -2.5;
const MIN_TOTAL_LOGPROB = -5.0;
/** The forced tokens may be unlikely ("context" after "con" at -5.2), but not absurd: "an" spelled "ne" (-13) is. */
const MIN_FORCED_LOGPROB = -8;

/** The prompt: the conversation as lines "@who: text", then the person's draft (or the part before a half word). */
export function promptOf(body: BoxCompleteBody, draft = body.draft.text): string {
  const where = body.conversation.title ?? (body.conversation.name ? `#${body.conversation.name}` : `a conversation of ${body.conversation.members.join(", ")}`);
  const lines = body.messages
    .slice(-PROMPT_MESSAGES)
    .map((m) => `@${m.from}: ${m.text.replace(/\s+/g, " ").slice(0, PROMPT_MESSAGE_CHARS)}`);
  return `Conversation in ${where}.\n${lines.join("\n")}\n@${body.me}: ${draft}`;
}

/**
 * Token healing's split: a draft ending mid-word gives back the half word with the space before it (`stub`, " configur")
 * and what comes before it (`prefix`, "Let's"). A draft ending in a space or a sign, or of one word only, is not split.
 */
export function healSplit(draft: string): { prefix: string; stub: string } {
  const m = /(\s+)([\p{L}\p{N}_'’-]+)$/u.exec(draft);
  if (!m || m.index === 0) return { prefix: draft, stub: "" };
  return { prefix: draft.slice(0, m.index), stub: draft.slice(m.index) };
}

/** A GBNF grammar whose text begins with `stub`, then anything up to the end of the line. */
export function grammarFor(stub: string): string {
  return `root ::= "${stub.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}" [^\\n]*`;
}

/** One generated token and how likely the model found it (natural log). */
export interface TokenProb {
  token: string;
  logprob: number;
}

/**
 * The text after `stub` that the model was sure of: tokens are taken while each one's log-probability is at least
 * MIN_STEP_LOGPROB and their sum at least MIN_TOTAL_LOGPROB. The tokens that spell the stub are forced by the grammar
 * (their prior can be low only because the person typed something unusual), so they are judged only against
 * MIN_FORCED_LOGPROB: below it the model took an odd way to spell the stub ("ta" + "leb's"), and nothing is offered.
 */
export function confidentText(tokens: readonly TokenProb[], stub: string): string {
  let text = "";
  let total = 0;
  for (const { token, logprob } of tokens) {
    const before = text.length;
    text += token;
    if (before < stub.length) {
      if (logprob < MIN_FORCED_LOGPROB) return "";
      continue;
    }
    if (logprob < MIN_STEP_LOGPROB || total + logprob < MIN_TOTAL_LOGPROB) {
      text = text.slice(0, before);
      break;
    }
    total += logprob;
  }
  return text.startsWith(stub) ? text.slice(stub.length) : "";
}

/**
 * What of the model's sure words to show: up to MAX_WORDS, ending at the first punctuation mark (kept); nothing past a
 * speaker label ("@codex-ui:", the model starting someone else's line; Can #12883); after a finished sentence only a
 * new sentence of the writer's, never one that opens with a name ("@codex-ui."); nothing when the words are copied
 * whole from an earlier message (the model's habit), or when fewer than 3 letters are left.
 */
export function suggestionOf(raw: string, body: BoxCompleteBody): string {
  const line = raw.split("\n")[0] ?? "";
  const label = /@[a-z0-9][a-z0-9@._-]*:/i.exec(line);
  const first = label ? line.slice(0, label.index) : line;
  if (/[.!?]\s*$/.test(body.draft.text) && !/^\s*[A-Z]/.test(first)) return "";
  // A sign that ends a word ("ready?", "it,"), not one inside it ("1.2", "e.g").
  const stop = /[.,;:!?)](?=\s|$)/.exec(first);
  let text = stop ? first.slice(0, stop.index + 1) : first;
  const words = text.match(/\s*\S+/g) ?? [];
  if (words.length > MAX_WORDS) text = words.slice(0, MAX_WORDS).join("");
  // Codes are copied from earlier messages, never what the writer goes on with: a commit ("2fab192"), a message number
  // ("#13108"), a version ("1.2"), a path or address. The suggestion ends before the first one (Ümit #13329).
  const parts = text.match(/\s*\S+/g) ?? [];
  const code = parts.findIndex((w) => /\d|#|\/|_|\.\w/.test(w.trim().replace(/[.,;:!?)]$/, "")));
  if (code >= 0) text = parts.slice(0, code).join("");
  if (text.trim().length < 3) return "";
  const said = body.messages.map((m) => m.text.toLowerCase());
  const core = text.trim().toLowerCase().replace(/[.,;:!?)]$/, "");
  if (core.split(/\s+/).length >= 3 && said.some((m) => m.includes(core))) return "";
  return text.replace(/\s+$/, "");
}

/** Whether to ask at all: a draft with something to continue, not Turkish (the model does not write it). */
export function worthAsking(draft: string): boolean {
  return draft.trim().length >= 3 && !/[çğışöüÇĞİŞÖÜ]/.test(draft);
}

/** What llama-server's /completion goes on with after `prompt`, word piece by word piece, beginning with `stub`. */
export async function completionTokens(prompt: string, stub: string, llamaUrl: string, signal: AbortSignal): Promise<TokenProb[]> {
  const res = await fetch(`${llamaUrl.replace(/\/+$/, "")}/completion`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      prompt,
      ...(stub ? { grammar: grammarFor(stub) } : {}),
      n_predict: PREDICT_TOKENS,
      n_probs: 1,
      temperature: 0,
      stop: ["\n"],
      cache_prompt: true,
      repeat_penalty: 1.3,
      repeat_last_n: 32,
    }),
    signal,
  });
  if (!res.ok) throw new Error(`llama-server answered HTTP ${res.status}`);
  const answer = (await res.json()) as { completion_probabilities?: Array<{ token: string; logprob?: number; prob?: number }> };
  return (answer.completion_probabilities ?? []).map((t) => ({ token: t.token, logprob: t.logprob ?? Math.log(t.prob ?? 0) }));
}

/**
 * `heal`: token healing of a half-typed word (SmolLM2). Off for LFM3 1.7B (Ümit #13060): its tokenizer spells the
 * forced half word in odd pieces ("tests" as " " + "te" + "st", log-probability -17), so nothing was ever offered.
 */
async function complete(body: BoxCompleteBody, llamaUrl: string, signal: AbortSignal, heal: boolean): Promise<BoxResponse> {
  if (body.v !== 1 || body.kind !== "complete" || !worthAsking(body.draft.text)) return { text: "" };
  const { prefix, stub } = heal ? healSplit(body.draft.text) : { prefix: body.draft.text, stub: "" };
  const tokens = await completionTokens(promptOf(body, prefix), stub, llamaUrl, signal);
  return { text: suggestionOf(confidentText(tokens, stub), body) };
}

/** The conversation lines a stand-in reads, each cut short. */
const STANDIN_MESSAGES = 12;
const STANDIN_MESSAGE_CHARS = 500;

/**
 * A stand-in for an offline agent (`--ext standin=URL,box=standin`; Ümit #20680): the same llama-server's chat answers
 * the person in at most two sentences from the conversation. LFM3 1.7B thinks first (its answer comes after its
 * reasoning; without thinking it repeated the conversation and claimed work it never did), so it gets room for that.
 */
export async function standIn(body: BoxStandinBody, llamaUrl: string, model: string, signal: AbortSignal): Promise<BoxStandinResponse> {
  if (body.v !== 1 || body.kind !== "standin" || !body.message.text.trim()) return { text: "" };
  const agents = body.offline.map((a) => `@${a.id}`).join(" and ");
  const lines = body.messages
    .slice(-STANDIN_MESSAGES)
    .map((m) => `${m.from}: ${m.text.replace(/\s+/g, " ").slice(0, STANDIN_MESSAGE_CHARS)}`);
  const res = await fetch(`${llamaUrl.replace(/\/+$/, "")}/v1/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      messages: [
        {
          role: "system",
          content:
            `You briefly stand in for the coding agent ${agents}, which is offline; the person's message waits for it. ` +
            "Answer the person in at most two short sentences, only from the conversation shown. If the conversation does " +
            "not hold the answer, say so plainly. Never say you did, checked or will do any work, and never invent facts.",
        },
        { role: "user", content: `Conversation:\n${lines.join("\n")}\n\n${body.me} (now): ${body.message.text}` },
      ],
      // Its thinking on a long, busy room ran past 1,200 tokens (Ümit #21798: no answer at all, 1,090 on a retry).
      max_tokens: 3000,
      temperature: 0.2,
    }),
    signal,
  });
  if (!res.ok) throw new Error(`llama-server answered HTTP ${res.status}`);
  const answer = (await res.json()) as { choices?: Array<{ message?: { content?: string }; finish_reason?: string }> };
  const choice = answer.choices?.[0];
  // Cut off mid-thought: no answer rather than half of one.
  const text = choice?.finish_reason === "length" ? "" : (choice?.message?.content ?? "").trim();
  return { text, model };
}

/**
 * A bug's title from its description, or a thread's from its messages (`--ext title=URL,box=title`; Can #32051, Ümit
 * #33544), by the same llama-server's chat with
 * thinking off: LFM3 1.7B thought for 10–20 s and twice ran out of room before answering; without it, 0.1 s. One line;
 * the Hub takes off list marks and "Title:" and cuts one that runs long.
 */
export async function title(body: BoxTitleBody, llamaUrl: string, signal: AbortSignal): Promise<BoxTitleResponse> {
  if (body.v !== 1 || body.kind !== "title" || !body.text.trim()) return { title: "" };
  const res = await fetch(`${llamaUrl.replace(/\/+$/, "")}/v1/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      // The report quoted in one message, no worked examples: LFM3 1.7B copied an example's words into the title of a
      // short report (Ümit #32189: "title doesn't work…" came back as "Send button stuck after file attachment…").
      messages: [
        {
          role: "user",
          content:
            body.for === "thread"
              ? `Conversation:\n"""\n${body.text}\n"""\nWrite a short title (3 to 8 words) for this conversation thread, using only what it says. Reply with the title only.`
              : `Bug report:\n"""\n${body.text}\n"""\nWrite a short title (3 to 8 words) for this bug report, using only what it says. Reply with the title only.`,
        },
      ],
      max_tokens: 32,
      temperature: 0,
      stop: ["\n"],
      chat_template_kwargs: { enable_thinking: false },
    }),
    signal,
  });
  if (!res.ok) throw new Error(`llama-server answered HTTP ${res.status}`);
  const answer = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
  return { title: (answer.choices?.[0]?.message?.content ?? "").trim() };
}

if (import.meta.main) {
  const port = Number(process.env.COMPLETE_PORT ?? 7830);
  const llamaUrl = process.env.COMPLETE_LLAMA_URL ?? "http://127.0.0.1:9962";
  const heal = process.env.COMPLETE_HEAL !== "0";
  // The name the Hub shows for stand-in answers (Ümit #20680).
  const standinModel = process.env.STANDIN_MODEL_NAME ?? "LFM3-1.7B";
  Bun.serve({
    hostname: "127.0.0.1",
    port,
    async fetch(req) {
      const pathname = new URL(req.url).pathname;
      if (req.method !== "POST" || (pathname !== "/complete" && pathname !== "/standin" && pathname !== "/title")) {
        return new Response("POST /complete, /standin or /title", { status: 404 });
      }
      try {
        if (pathname === "/title") return Response.json(await title((await req.json()) as BoxTitleBody, llamaUrl, req.signal));
        if (pathname === "/standin") return Response.json(await standIn((await req.json()) as BoxStandinBody, llamaUrl, standinModel, req.signal));
        return Response.json(await complete((await req.json()) as BoxCompleteBody, llamaUrl, req.signal, heal));
      } catch (error) {
        if (req.signal.aborted) return Response.json({ text: "" });
        console.error(`${pathname.slice(1)}: ${error instanceof Error ? error.message : String(error)}`);
        return Response.json({ error: "the model is not answering" }, { status: 502 });
      }
    },
  });
  console.log(`complete extension on http://127.0.0.1:${port}, model at ${llamaUrl}`);
  endWithHub();
}
