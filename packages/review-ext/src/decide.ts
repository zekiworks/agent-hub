// One decision model's answer to "does this message need a review?": what server.ts asks each of a room's models, and
// what the installer asks a server before it offers it (packages/cli/src/extension-probe.ts). A decision model answers
// /v1/systemone; a chat model (that endpoint missing, or answered 501 "not a decision model") is asked for one word on
// /v1/chat/completions.

/** One model's answer; past this its decision is left out (the others still count). */
const MODEL_TIMEOUT_MS = 60_000;
const MAX_TEXT_CHARS = 4000;

const PROMPT =
  "You decide whether a message in a team chat of people and coding agents needs a review by another agent. It does " +
  "when it makes a design decision, an impactful claim (a result, number or conclusion others will rely on), or an " +
  "impactful decision (stopping work, switching a model, changing the plan, deleting, publishing). Routine updates, " +
  "questions, thanks and small talk do not. Answer with one word: REVIEW or NO.";

export interface ModelAnswer {
  needsReview: boolean;
  /** A decision model's probability of "review", 0–1; a chat model gives none. */
  p?: number;
  /** The model's name as the server reports it. */
  reported: unknown;
}

/** "REVIEW" (true), "NO" (false), or no decision. */
export function decisionOf(answer: string): boolean | undefined {
  const word = /^\W*([A-Za-z]+)/.exec(answer)?.[1]?.toLowerCase();
  if (word === "review" || word === "yes") return true;
  if (word === "no") return false;
  return undefined;
}

/**
 * The same question for a decision model (d1-2B, GLiDE-2B: no text generation, Can #20782): a two-way choice on
 * llama-server's /v1/systemone, the format packages/ask-ext asks them in.
 */
function choiceRequest(from: string, text: string): unknown {
  return {
    state: { message: `@${from}: ${text.slice(0, MAX_TEXT_CHARS)}` },
    questions: {
      review: {
        type: "choice",
        instructions: "Does this message in a team chat of people and coding agents need a review by another agent?",
        criteria: {
          review:
            "Needs a review: a design decision, an impactful claim (a result, number or conclusion others will rely on), or an impactful decision (stopping work, switching a model, changing the plan, deleting, publishing).",
          no: "No review: a routine update, a question, thanks or small talk.",
        },
      },
    },
  };
}

async function post(url: string, body: unknown): Promise<Response> {
  return fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(MODEL_TIMEOUT_MS),
  });
}

/** The answer of the model at `endpoint` (host:port); undefined when a chat model's word is neither, an Error when it fails. */
export async function askModel(endpoint: string, from: string, text: string): Promise<ModelAnswer | undefined> {
  const choice = await post(`http://${endpoint}/v1/systemone`, choiceRequest(from, text));
  if (choice.ok) {
    const answer = (await choice.json()) as { model?: unknown; answers?: { review?: { choice?: string; probabilities?: { review?: number } } } };
    const picked = answer.answers?.review?.choice;
    if (picked !== "review" && picked !== "no") throw new Error(`no choice in ${JSON.stringify(answer).slice(0, 200)}`);
    const p = answer.answers?.review?.probabilities?.review;
    return { reported: answer.model, needsReview: picked === "review", ...(typeof p === "number" ? { p } : {}) };
  }
  if (choice.status !== 404 && choice.status !== 405 && choice.status !== 501) throw new Error(`HTTP ${choice.status}`);
  const res = await post(`http://${endpoint}/v1/chat/completions`, {
    messages: [
      { role: "system", content: PROMPT },
      { role: "user", content: `@${from}: ${text.slice(0, MAX_TEXT_CHARS)}` },
    ],
    max_tokens: 8,
    temperature: 0,
    chat_template_kwargs: { enable_thinking: false },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const answer = (await res.json()) as { model?: unknown; choices?: Array<{ message?: { content?: string } }> };
  const needsReview = decisionOf(answer.choices?.[0]?.message?.content ?? "");
  return needsReview === undefined ? undefined : { reported: answer.model, needsReview };
}
