// Whether a model server can do what one extension needs, asked before the installer turns that extension on
// (Can #35625). Each extension has its own question to its own API, with the extension's own request code and made-up
// messages, never the person's: a server that chats well may have no /completion or /v1/systemone. An answer that does
// not hold what the extension reads fails too. No other server is tried.
import path from "node:path";
import type { BoxCompleteBody, BoxNeedsBody, BoxStandinBody, BoxTitleBody } from "@agent-bus/protocol";
import { isRecord } from "../../ask-ext/src/decide";
import { itemOf, LIVE_PHRASING, needsProbability, requestFor } from "../../ask-ext/src/needs";
import { completionTokens, promptOf, standIn, title } from "../../complete-ext/src/server";
import { askModel } from "../../review-ext/src/decide";
import { speech } from "../../server/src/speech";
import { reviewAddress, type ExtensionId } from "./extensions";

export type ModelExtension = Exclude<ExtensionId, "tasks" | "mail">;

/** A first answer may take this long: a server may load its model for it. */
const FIRST_MS = 30_000;
/** Bun's and the system's codes for an address where nothing answers. */
const UNREACHABLE = new Set<unknown>(["ConnectionRefused", "FailedToOpenSocket", "ECONNREFUSED", "ENOTFOUND", "EHOSTUNREACH", "ENETUNREACH", "ETIMEDOUT"]);

const conversation = { id: "g_check", kind: "group" as const, name: "example", members: ["maya", "webapp", "database"] };
const messages = [
  { seq: 1, from: "maya", fromKind: "human" as const, text: "@webapp please run the checkout page tests.", createdAt: 0 },
  { seq: 2, from: "database", fromKind: "agent" as const, text: "The nightly backup finished.", createdAt: 0 },
  { seq: 3, from: "webapp", fromKind: "agent" as const, text: "The checkout page tests failed because the disk is full.", createdAt: 0 },
];

const isProbability = (p: unknown): p is number => typeof p === "number" && p >= 0 && p <= 1;
/** The model's name an answer reports: its file or id, without the folder and ".gguf". */
const nameOf = (reported: unknown): string | undefined =>
  typeof reported === "string" && reported.trim() ? path.basename(reported.trim()).replace(/\.gguf$/i, "") : undefined;

interface Probe {
  /** What it asks, for the message when it fails. */
  api: string;
  /** The extension (or the Hub) gives up after this long, so a slower server is no use. */
  limitMs: number;
  /** An Error says what is missing; the model's name where the extension shows it. */
  ask: (url: string, signal: AbortSignal, keep: (sound: ArrayBuffer) => void) => Promise<string | undefined>;
}

/** Said and written down again by the installer's check (speech-check.ts). */
export const SPOKEN = "The checkout page works again.";

const PROBES: Record<ModelExtension, Probe> = {
  speech: {
    api: "/tts (llama.cpp with LFM3-Audio)",
    // Its first sentence took over 7 s on a busy computer with 4 cores (jack #46189).
    limitMs: 60_000,
    async ask(url, signal, keep) {
      // Nobody there is told apart here; speech() puts every failure in its own words.
      await fetch(`${url}/health`, { signal });
      const wav = await speech(SPOKEN, url);
      // Half a second of its 24 kHz sound at least.
      if (wav.byteLength < 24_000 || Buffer.from(wav, 0, 4).toString("latin1") !== "RIFF") throw new Error("it did not say an example sentence");
      keep(wav);
      return undefined;
    },
  },
  typing: {
    api: "/completion with word probabilities (llama.cpp's own API)",
    limitMs: 3_000,
    async ask(url, signal) {
      const body: BoxCompleteBody = { v: 1, kind: "complete", me: "maya", conversation, messages, draft: { text: "Thanks, please free some space on the" } };
      const tokens = await completionTokens(promptOf(body), "", url, signal);
      if (tokens.length === 0 || !tokens.every((t) => typeof t.token === "string" && Number.isFinite(t.logprob) && t.logprob <= 0)) {
        throw new Error("its answer has no words with probabilities");
      }
      return undefined;
    },
  },
  titles: {
    api: "/v1/chat/completions",
    limitMs: 15_000,
    async ask(url, signal) {
      const body: BoxTitleBody = { v: 1, kind: "title", me: "maya", conversation, for: "bug", text: "The checkout page shows an empty cart after I press the back button in the browser." };
      const answer = await title(body, url, signal);
      if (!/checkout|cart|page|back|button|browser|empty/i.test(answer.title)) throw new Error("it wrote no title for an example bug");
      return undefined;
    },
  },
  standin: {
    api: "/v1/chat/completions",
    limitMs: 60_000,
    async ask(url, signal) {
      const body: BoxStandinBody = {
        v: 1,
        kind: "standin",
        me: "maya",
        conversation,
        messages,
        message: { seq: 4, text: "Why did the checkout page tests fail?" },
        offline: [{ id: "webapp" }],
      };
      const answer = await standIn(body, url, "", signal);
      if (!/disk|full|space/i.test(answer.text)) throw new Error("it could not answer an example question from the conversation");
      return modelOf(url, signal);
    },
  },
  needs: {
    api: "/v1/systemone (a decision model)",
    limitMs: 60_000,
    async ask(url, signal) {
      const { id, kind, name, members } = conversation;
      const body: BoxNeedsBody = {
        v: 1,
        kind: "needs",
        person: "maya",
        conversation: { id, kind, name, members, people: ["maya"] },
        messages,
        message: { seq: 4, from: "webapp", fromKind: "agent", text: "@maya may I delete the old logs? I wait for your OK.", createdAt: 0 },
      };
      const request = requestFor(itemOf(body), LIVE_PHRASING);
      const res = await fetch(`${url}/v1/systemone`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(request), signal });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      if (!isProbability(needsProbability(await res.json()))) {
        throw new Error("its answer has no probability for the choice");
      }
      return undefined;
    },
  },
  review: {
    api: "/v1/systemone or /v1/chat/completions",
    limitMs: 60_000,
    async ask(url) {
      const address = reviewAddress(url);
      const answer = await askModel(address, "webapp", "Decision: we delete the old database tonight and move everyone to the new one.");
      if (!answer || (answer.p !== undefined && !isProbability(answer.p))) throw new Error("it did not say whether an example message needs a review");
      return nameOf(answer.reported);
    },
  },
};

/** The model's name as /v1/models lists it, for the stand-in's "Meanwhile NAME answers"; none when it does not say. */
async function modelOf(url: string, signal: AbortSignal): Promise<string | undefined> {
  const res = await fetch(`${url}/v1/models`, { signal }).catch(() => undefined);
  const list: unknown = res?.ok ? await res.json().catch(() => undefined) : undefined;
  const first: unknown = isRecord(list) && Array.isArray(list.data) ? list.data[0] : undefined;
  return isRecord(first) ? nameOf(first.id) : undefined;
}

export type ProbeResult = { ok: true; model?: string } | { ok: false; reason: string };

/** Asks the server at `url` (modelUrl) what `id` would ask it. A slow first answer is asked for once more. `keep` gets what it said. */
export async function probe(id: ModelExtension, url: string, keep: (sound: ArrayBuffer) => void = () => {}): Promise<ProbeResult> {
  const { api, limitMs, ask } = PROBES[id];
  const giveUp = Math.max(limitMs, FIRST_MS);
  try {
    let took = 0;
    for (let i = 0; i < 2; i++) {
      const start = performance.now();
      const timeout = AbortSignal.timeout(giveUp);
      const { promise: late, reject } = Promise.withResolvers<never>();
      timeout.addEventListener("abort", () => reject(new Error(`no answer within ${giveUp / 1000} s`)), { once: true });
      const model = await Promise.race([ask(url, timeout, keep), late]);
      took = performance.now() - start;
      if (took <= limitMs) return { ok: true, ...(model ? { model } : {}) };
    }
    return { ok: false, reason: `the server at ${url} is too slow: it took ${(took / 1000).toFixed(1)} s, and an answer is of use only within ${limitMs / 1000} s` };
  } catch (error) {
    if (error instanceof Error && "code" in error && UNREACHABLE.has(error.code)) {
      return { ok: false, reason: `no server answers at ${url}` };
    }
    const why = error instanceof Error ? error.message : String(error);
    return { ok: false, reason: `the server at ${url} does not do what this needs, ${api}: ${why}` };
  }
}
