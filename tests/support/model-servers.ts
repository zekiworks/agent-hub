// Small fake model servers, one API each, as the installer and the Hub's extensions meet them. Each keeps what it was
// sent, so a test can see that the installer's check never sends a person's words.

export interface FakeModel {
  url: string;
  /** Every request: its path and its body as sent. */
  asked: { path: string; body: string }[];
  stop(): void;
}

function serve(answer: (path: string, body: Record<string, unknown>) => unknown): FakeModel {
  const asked: FakeModel["asked"] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      const body = await req.text();
      asked.push({ path, body });
      const value = await answer(path, body ? (JSON.parse(body) as Record<string, unknown>) : {});
      return value === undefined ? Response.json({ error: "not supported" }, { status: 501 }) : value instanceof Response ? value : Response.json(value);
    },
  });
  return { url: `http://127.0.0.1:${server.port}`, asked, stop: () => void server.stop(true) };
}

/** llama.cpp's own /completion, with word probabilities; nothing else. */
export const completionServer = () =>
  serve((path) => (path === "/completion" ? { completion_probabilities: [{ token: " build", logprob: -0.1 }, { token: " server", logprob: -0.2 }] } : undefined));

/** An OpenAI-style chat server: it answers questions, but has no /completion and no /v1/systemone. */
export const chatServer = () =>
  serve((path, body) => {
    if (path === "/v1/models") return { data: [{ id: "/models/Tiny-Chat.gguf" }] };
    if (path !== "/v1/chat/completions") return undefined;
    const asked = JSON.stringify(body.messages);
    const content = asked.includes("needs a review") ? "REVIEW" : asked.includes("short title") ? "Checkout page shows an empty cart" : "The disk is full.";
    return { model: "/models/Tiny-Chat.gguf", choices: [{ message: { content }, finish_reason: "stop" }] };
  });

/** A decision model: only /v1/systemone, the first option of each question. */
export const decisionServer = () =>
  serve((path, body) => {
    if (path !== "/v1/systemone") return undefined;
    const questions = body.questions as Record<string, { criteria: Record<string, string> }>;
    const answers = Object.entries(questions).map(([name, { criteria }]) => {
      const options = Object.keys(criteria);
      return [name, { type: "choice", choice: options[0], probabilities: Object.fromEntries(options.map((o, i) => [o, i === 0 ? 0.9 : 0.1])) }];
    });
    return { model: "d-test", answers: Object.fromEntries(answers) };
  });

/** Answers everything with HTTP 200 and nothing of use. */
export const nonsenseServer = () =>
  serve(() => ({ choices: [{ message: { content: "lorem ipsum" } }], completion_probabilities: [{ token: 7 }], answers: { needs: { choice: "banana", probabilities: { needs_you: 7 } }, review: { choice: "banana" } } }));

/** An address where nothing listens. */
export function deadUrl(): string {
  const server = serve(() => undefined);
  server.stop();
  return server.url;
}
