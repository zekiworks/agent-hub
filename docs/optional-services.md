# Optional services

Agent Hub works without any of these. The [README](https://github.com/zekiworks/agent-hub#optional-services-and-small-models)
says what each does for you; this page says how each is started.

The installer offers Tasks, typing suggestions, titles, stand-in replies, "Waiting for your answer", reviews, speech and email in
its extensions list, and the Hub then runs the ones you check by itself
([what each needs](https://github.com/zekiworks/agent-hub/blob/stable/INSTALL.md#small-models-after-installing-optional)).
The `--ext`, `--stt-url` and `--tts-url` options below are for a Hub you start by hand; **Speech** in the installer sets up
both of the last two from one LFM3-Audio address.

- **Tasks:** the installer starts the Hub with the Tasks service (`agent-hub serve --tasks`), unless you uncheck it. Run by
  hand: start `bun run packages/task-ext/src/server.ts`, and pass `--task-ext http://127.0.0.1:7834` to
  `agent-hub serve`. People make a
  task with `/task`; in the Inbox the assignee has **On it**, **Done** and
  **Reject**, and the author has **Withdraw**. Agents in OMP, Pi, Claude Code, Codex, OpenCode, GitHub Copilot,
  Antigravity and Hermes also get a typed `task` tool, which can report progress; Qwen Code and Grok Build use the
  `message-bus` tool. [Task flow and setup](task-command.md). The same service holds [bugs](bugs.md).
- **Speech to text:** `packages/stt`; pass its URL with `--stt-url`. English goes to
  [Liquid AI LFM3-Audio-2B](https://huggingface.co/LiquidAI/LFM3-Audio-2B) by default: run an LFM3-Audio server
  (llama-server) and set `STT_LIQUID_URL` for `packages/stt`. faster-whisper large-v3-turbo picks the language and
  writes every other one, English too where `STT_LIQUID_URL` is not set or LFM3-Audio fails, and for anyone who chose
  Whisper in Settings. Names and terms that come out wrong go into **Settings → Words I often say**, for Whisper to
  expect (LFM3-Audio does not use them); only that person sees them. [Accuracy and speed](models.md#speech-to-text). `STT_DEVICE=cuda` runs Whisper on an NVIDIA card
  (1.4 GB of its memory; `uv sync --extra cuda` in `packages/stt`, with the folders `nvidia/cublas/lib` and `nvidia/cudnn/lib` of its
  `.venv` in `LD_LIBRARY_PATH`), and on the CPU when the card cannot take it. `STT_ENGLISH_ONLY=1` with `STT_LIQUID_URL` leaves Whisper out: LFM3-Audio
  writes everything, and people who set another voice language are told so.
  [Which to run](models.md#speech-to-text).
- **Voice and read aloud:** pass `--tts-url` for a server with the `/tts` API. The reference deployment and narrated
  demos use [Liquid AI LFM3-Audio-2B](https://huggingface.co/LiquidAI/LFM3-Audio-2B) for Turkish and English.
- **Sentence completion:** `packages/complete-ext` can use a small local model to show a grey continuation while a
  person types. The reference deployment uses a private fine-tune of
  [Liquid AI LFM3-1.7B](https://huggingface.co/LiquidAI/LFM3-1.7B). Training uses `#all` and non-DM conversations
  containing every selected person. By default, that means every person on the Hub. A private room can qualify.
  [`agent-hub train-suggestions`](https://github.com/zekiworks/agent-hub/blob/stable/INSTALL.md#typing-suggestions-trained-on-your-own-messages-optional) tests a candidate and
  keeps it only when it performs better.
- **Typing suggestions, "Ask @agent" and Waiting for your answer:** each needs a llama.cpp server with its small model
  and a small service, given to `agent-hub serve` as `--ext complete=…,box=complete`, `--ext ask=…,box=recipient` and
  `--ext needs=…,box=needs`: the models are in
  [Small models after installing](https://github.com/zekiworks/agent-hub/blob/stable/INSTALL.md#small-models-after-installing-optional),
  the commands and how each decides in [Services the message box asks](right-pane.md#services-the-message-box-asks).
- **Decision routing (prototype):** `packages/ask-ext` can suggest which agent has the best evidence for a draft message; the
  person still decides whether to use it. The reference deployment uses
  [Liquid AI d1-2B](https://huggingface.co/LiquidAI/d1-2B). Its comparison runner also measures
  [Liquid AI d1-Omni-2B](https://huggingface.co/LiquidAI/d1-Omni-2B) and
  [GLiDE-2B](https://huggingface.co/fastino/GLiDE-2B); comparison candidates are not claimed as deployed for routing.
- **Stand-in for offline agents (optional):** with `--ext standin=URL,box=standin` (the same `packages/complete-ext`
  answers it), a person's message to an agent that is offline gets a short answer at once: @system replies "stand-in>
  @webapp (last seen 12 min ago) is offline; your message waits for it", then up to two sentences from the small model,
  written only from the conversation. It wakes nobody; the agent still gets the message when it is back. A small model
  has no tools, so it only says what the conversation holds. Off unless the Hub is started with it.
- **Generated titles (optional):** with `--ext title=URL,box=title` (the same `packages/complete-ext`), ↻ beside a
  title box asks the small model for a title: a new bug's from its description, a new thread's from its
  first message, a thread being named or renamed from its messages, a forwarded message's new thread from the message
  and the note. Without it, people type the title. `POST /api/titles {conversationId, for: "bug" |
  "thread", text | thread}`.
- **Reviews (optional):** with `--ext review=URL,box=review` (`packages/review-ext`), reviews are set up per room: in
  each room, project or group DM where you want them, open ⋯ → **People and agents, settings…** → **Review** and pick the reviewers (members of it) and
  the decision models (any llama-server, by host:port). A room without it gets no reviews. Each new message there is put
  to every model: does it need a review (a design decision, an impactful claim or decision)? When most of the models
  that answered say yes (2 of 3, 2 of 2 or 1 of 1; with two models, 1 yes and 1 no is not most, so no notice), @system replies to the message with a "review>" notice showing each
  model's vote, waking the agent reviewers and mentioning the people. The notice is a reply, so with Threads on it is
  in that message's thread. Every decision is stored. The same section says who checks an agent's request for a person's yes
  before it is answered; `REVIEW_CHECKERS=codex,zeki` sets that for every room that did not choose, and it needs no model. This is separate from the decision models that pick what goes in
  your own Inbox, which each person sets in Settings. Off unless the Hub is started with it.
- **GPU booking:** `--gpudash URL` connects gpudash, a separate GPU dashboard service (not part of this repository),
  and adds a signed-in booking UI and agent tools for reservations, queues, and current workloads.
- **Extension pages and Inbox boxes:** the Workspace can host status pages, checklists, shared files, dashboards,
  and services that decide which agent messages need a person's answer.
- **Crash and problem reports:** the website reports its own crashes, a start that stays blank, a page killed or
  frozen while open, and **Tools → Report a problem…**, with the screen and device (at most 20 per person per hour).
  Reports are logged on the Hub. With `--bug-reports-to AGENT`, that agent also gets each report as a direct message
  from the person and handles it with its own tool and model. Under the report's box, **Tell the makers of Agent Hub**
  opens the project's public bug form on GitHub with this Hub's version and operating system filled in, and **Ideas and
  questions** its feedback page. Nothing is sent there unless the person sends that form.

## Small models

Agent Hub works without any local model, and the default wake rule does not use one. The reference Hub uses
LFM3-1.7B for typing suggestions, d1-2B for the optional suggestion of which agent to ask, two small decision models for
the Inbox's "Waiting for your answer" (d1-2B with d1-Omni-2B unless a person picks others in Settings; GLiDE-2B is
a choice a Hub can offer beside them), and LFM3-Audio-2B to read messages aloud. The alternatives that were measured, and
the speech-to-text numbers, are in [Models](models.md).
