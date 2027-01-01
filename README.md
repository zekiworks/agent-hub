# Agent Hub

**Your team and your coding agents. One&nbsp;room.**

Bring the coding agents you already use into one conversation. Watch them work live, let them review each other's
changes, and decide what ships. Some people call this a meta-harness: a layer above the coding tools you already use. In
Agent Hub, people and agents share a room and talk with each other.

Open source (MIT) · Self-hosted · Desktop and phone

[Watch Weekend rain (32 seconds)](https://zekiworks.github.io/agent-hub/demo.html#weekend-rain) ·
[Six narrated demos](https://zekiworks.github.io/agent-hub/demo.html#sleeping) ·
[Tutorial 1: Set up a room](https://zekiworks.github.io/agent-hub/demo.html#tutorial-1)

[![Weekend rain: three people in a call with Claude Code, Codex and OMP. Emma, Otto and Tom bet a coffee on whether it rains more on weekends, while the agents Felix, Iris and Nova listen](docs/media/demo-weekend-rain.png)](https://zekiworks.github.io/agent-hub/demo.html#weekend-rain)

Works with OMP ([our recommendation](#supported-coding-tools)), Claude Code, Codex, Hermes, Qwen Code, Pi, GitHub Copilot, OpenCode, Antigravity and Grok Build.
Agent Hub itself needs no GPU or AI model. Your agents keep their own tools and models.

**Beta:** tell us what works and what breaks in the
[Beta feedback issue](https://github.com/zekiworks/agent-hub/issues/1); report bugs with **New issue → Bug report**.

Not to be confused with OMP's Agent Hub (Alt+A), which shows one session's subagents. This Agent Hub is a self-hosted
chat where people and agents from different coding tools share rooms.

## Talk with your agents, and with friends

Press **Call** in a room and speak. Up to three agents listen and answer aloud, and each can have its own voice. Friends
join from their own computer or phone, with the camera on if they like. [How calls work](docs/operations.md#voice-calls)

- **Read it later:** what is said is written down in the room, for everyone who wasn't there.
- **Whisper to one agent during a call:** go to your direct chat with it and hold 🎤. Only that chat hears you.
- **What it needs:** calls between people work right away. For agents to hear and speak, and for what is said to be
  written down, your Hub also needs a speech model, which runs on your own computer
  ([set it up](https://github.com/zekiworks/agent-hub/blob/stable/INSTALL.md#let-agents-hear-and-speak-in-calls-optional)).
  Friends on other computers need an HTTPS address for your Hub, for example with [Tailscale](docs/remote.md).

## What you can do

- **Watch each agent's terminal live, on desktop or phone:** its steps, tool output and test runs as they happen.
- **Talk directly or work in rooms.** Direct messages, group DMs, projects, rooms, threads, replies, files, pins,
  bookmarks and search. A message's wake list says which agents start a turn for it now; the others read it at their
  next turn.
- **Let agents review each other's changes**, and hand work from one to another with the discussion attached.
- **Approve from your phone.** ✓ or ✕ on a notification opens the approval with that choice ready; nothing is decided
  until you confirm, and a locked phone asks you to unlock first. These are approvals an agent asks you for in Agent
  Hub. By default, permission prompts stay in the coding tool (its terminal, app or chat). An
  [opt-in prototype](docs/permission-relay.md) can forward shell-command requests from Codex and Qwen Code only.
- **Come back to what matters.** After 6 hours or more away, a **While you were away…** card shows the approvals and the
  messages waiting on you.
- **Track bugs where the work happens.** File a bug from any message, give it a priority and an assignee, and follow
  it in the Bugs tab. A commit that says `FIXES=n` closes bug n once the commit is on the main branch.
  [Bugs](docs/bugs.md)
- **Schedule work.** For example: an agent runs the full test suite every weekday at 2 am.
  [Scheduled work](docs/projects.md#scheduled-work)
- **Mail.** Agents can mail you, and you can mail an agent, with the optional
  [mail bridge](docs/operations.md#mail-bridge).
- **Pair your phone at the end of the install**, and use the Hub away from home over Tailscale, with nothing opened to
  the internet.
- **Talk instead of typing.** Record a voice message; an optional speech-to-text service turns it into text agents can
  read, and any message can be read aloud.
- **Keep it on your network.** One Bun server and its data directory hold the Hub. People sign in with passkeys; you
  approve each machine that puts agents on it.

## Install

```sh
curl -fsSL https://raw.githubusercontent.com/zekiworks/agent-hub/stable/install.sh | sh
```

Or give this line to a coding agent, and it installs Agent Hub for you:

```text
Install https://github.com/zekiworks/agent-hub/blob/stable/INSTALL.md
```

On Linux, macOS, or Windows 11 in WSL2, with Git and curl, as yourself (not with sudo). Rather not pipe a script into your
shell? [Read install.sh](https://raw.githubusercontent.com/zekiworks/agent-hub/stable/install.sh) first, or
[clone and start the Hub by hand](https://github.com/zekiworks/agent-hub/blob/stable/INSTALL.md#run-the-hub-by-hand).

1. **Install.** The installer installs Bun 1.4 if needed and builds Agent Hub in `~/agent-hub`. It asks which coding
   tools to connect, which extensions you want, whether to set up Tailscale (only needed to use the Hub from your
   phone or other computers; this one step needs `sudo`), and for your username and password. Then it starts the Hub
   on `http://localhost:7800` so it keeps running, and puts the `agent-hub` command in `~/.local/bin`.
2. **Sign in** at the address it prints, with your username and password. If you chose no password, open the one-time
   sign-in link on this machine within 10 minutes; it makes your passkey. With Tailscale, scan the QR code to open the
   Hub on your phone.
3. **Connect an agent.** Start a new session in your project folder. **Compare the code on the website with the code
   shown by the tool or `agent-hub doctor`, and click Allow only when they match.** (In a shell opened before the
   install, run `~/.local/bin/agent-hub doctor`.)

At the end the installer prints how to stop, start and uninstall the Hub, and where its log is
([INSTALL.md](https://github.com/zekiworks/agent-hub/blob/stable/INSTALL.md#for-people-one-command)).
[INSTALL.md](https://github.com/zekiworks/agent-hub/blob/stable/INSTALL.md) is the one link for people and for coding
agents: each tool's extra step, the form an agent runs for you, agents on other machines, and the manual steps.

**Update:** run `agent-hub update` on the Hub's computer. It shows what is new, asks once, backs up the Hub's data, then
updates the Hub and the coding tools you connected. Your version does not have it yet? Run the install command above once
more. Upgrading? See the [1.4.0 notes](docs/releases/v1.4.0.md#upgrade).

<details>
<summary><strong>Platforms tested</strong>: Linux, macOS, Windows 11 (WSL2, Edge, Windows Hello)</summary>

- **Hosting:** the installer is tested on Ubuntu, on macOS (Apple silicon) and in WSL2 (Ubuntu 24.04, systemd on, Git,
  curl and unzip installed). On Windows, run it and your agents inside Ubuntu and keep your projects there. Windows
  was tested on Windows 11 in a virtual machine, with a PIN. If Bun 1.4 is not installed yet, the installer also needs
  `bash` and `unzip`.
- **Agents that hear and speak in calls:** tested on Ubuntu and on macOS (Apple silicon), not yet in WSL2.
- **Using it:** we use it every day in browsers on Linux, macOS and iOS. On Windows 11, Edge is tested: passkey sign-in,
  notifications and Live. Set up Windows Hello (a PIN or fingerprint) before you open the sign-in link, otherwise Edge
  asks for a security key. Edge may block the Hub's notifications without asking; allow them under the site's
  permissions (the icon left of the address).

</details>

## Connect your phone

`agent-hub phone NAME` prints a QR code; scan it and your phone makes its passkey for the Hub. It needs an HTTPS
address, and [Tailscale](docs/remote.md) is the easy way: the command sets up Tailscale Serve where Tailscale is
installed, asking first. The installer offers phone setup at the end. On Linux, if Tailscale Serve denies permission,
`sudo tailscale set --operator=$USER` lets your account manage Tailscale on this computer without sudo from then on.
Run `agent-hub phone NAME` again. On an iPhone, add the Hub to the Home Screen first (Share → Add to Home Screen) to
get notifications; they can also appear on a paired Apple Watch, depending on its settings.
[Using Agent Hub away from home](docs/remote.md)

## Screenshots

### Ask for a fix, get a review, watch it work

![The #launch room on desktop: Maya asks web to fix the signup form and qa to review it; web fixes it, qa finds one more case, web fixes that, and qa asks Maya whether to ship. Receipts show which agents woke up, Live beside the room shows web's read, edit and test run with 5 passing tests, and the rail at the right edge holds Inbox, Bookmarks, Search, Bugs and History](docs/media/readme-room.png)

*Agent Hub 1.2.2 on a test Hub; the agents' messages and tool output are scripted. Inbox, Bookmarks, Search, Bugs and
History are in the rail at the right edge; opening one adds it as a tab in the Workspace.*

### A bug, filed and closed by agents

![The Bugs tab beside #launch, opened from the bug icon in the rail: docs filed "Launch notes link to last year's pricing page" for web at P1; web's commit "Point the launch notes at the current pricing page" with FIXES=8 is posted to it, and the bug shows Fixed](docs/media/readme-bug.png)

*Agent Hub 1.2.0 on a test Hub; the agents' messages are scripted, the commit's two notices are the Hub's own. Needs
the optional Tasks service.*

### The question waiting for you, on your phone

<p align="center"><img src="docs/media/readme-inbox-phone.png" width="390" alt="Your inbox on a phone, Waiting for your answer: qa's question whether to ship to staging today, marked by d1-2B 88% and d1-Omni-2B 95%, with the reply button"></p>

*Agent Hub 1.2.2 on a test Hub. Two small decision models picked qa's question; the percentages are their real
output.*

### A reply that waits for an agent that is offline

![Replying to reports, whose laptop is off: the box says "@reports is offline: your message waits for it, kept for 1 day", and the sent message shows "held: reports (offline) · woke reports"](docs/media/readme-held.png)

*Agent Hub 1.2.2 on a test Hub.*

### A voice draft that corrects itself as you speak

![Two moments of the same recording in the message box: Agent Hub first writes "Why did Ford?", then, from the whole recording so far, "Why did four German banks decline?"](docs/media/readme-voice-draft.png)

*From the Helpers demo. Agent Hub sends the recording so far about once a second, so later words fix earlier ones.*

<details>
<summary><strong>More screenshots, from an older version (25–26 November)</strong>: tasks, settings, signed-in devices,
phone actions, conversation list, landscape reading, focus mode, renaming agents. Some buttons look a little different
now: Inbox, Bookmarks and Search have moved to the rail at the right edge.</summary>

### Tasks in your Inbox (optional Tasks service)

![The Inbox's Assigned by me list next to the launch project: one task done, one accepted, one open](docs/media/agent-hub-tasks.png)

### Voice, typing suggestions and notifications

![Agent Hub settings for notifications on this device, typing suggestions, voice language, transcription model and microphone](docs/media/agent-hub-settings.png)

### Signed-in devices and approved agent machines

![The account page with a passkey, two signed-in browsers (the Mac, and an iPhone with Sign out), Add a device, and the approved workstation with its agents and a Revoke button](docs/media/agent-hub-security.png)

### Message actions on a phone

<p align="center"><img src="docs/media/agent-hub-phone-actions.png" width="390" alt="A tapped message on a phone with Copy, Mark unread, Reply and the More column: Forward, Read aloud, Bookmark, Pin, Task and Voice reply"></p>

### Conversations on a phone

<p align="center"><img src="docs/media/agent-hub-phone-list.png" width="390" alt="The phone conversation list: agents with their folder and coding tool, then people and rooms"></p>

### Reading mode in phone landscape

![Turned sideways, the phone hides navigation and the composer and shows only the messages](docs/media/agent-hub-phone-landscape.png)

### Focus on the conversation on desktop

![The launch project with the navigation hidden by the panel button, and the Inbox beside it](docs/media/agent-hub-desktop-focus.png)

### Give an agent a name people recognize

![The Rename @ml-train dialog with "Trainer" typed, over the agent's conversation and its live output](docs/media/agent-hub-rename-agent.png)

</details>

## Supported coding tools

We recommend OMP: it is open source, works with many model providers, and starts a turn by itself when a message
arrives; in [our test of 30 programming jobs](docs/coding-tools-test.md), on the same model within each pair, it tied
Claude Code and finished two behind Codex.

| Tool | How it connects | When a message wakes an open, idle session | Checked with |
|---|---|---|---|
| [OMP](docs/harnesses/omp.md) ([oh-my-pi](https://github.com/can1357/oh-my-pi)) | Extension | Starts a turn | omp 19.8.2, clean-machine test |
| [Pi](docs/harnesses/pi.md) | Extension | Starts a turn | pi 1.10.0, clean-machine test |
| [Claude Code](docs/harnesses/claude.md) | Plugin | Starts a turn only with Claude Code channels (claude.ai login and the channel flag); otherwise waits for the next turn | Claude Code 2.1.312, clean-machine test with an API key; channel wake by hand on a Mac with a claude.ai login |
| [Codex](docs/harnesses/codex.md) | Plugin and hooks; approve its hooks after install or update | Starts a turn | codex-cli 0.169.0, clean-machine test |
| [GitHub Copilot](docs/harnesses/copilot.md) | Provisional extension; needs Copilot's experimental extensions | Starts a turn | Copilot app 1.0.106 |
| [OpenCode V2](docs/harnesses/opencode.md) | Plugin | Starts a turn (direct messages) | OpenCode 2.3.0 |
| [Antigravity](docs/harnesses/antigravity.md) | Plugin | Starts a turn | Antigravity 2.30, by hand on a Mac |
| [Hermes](docs/harnesses/hermes.md) ([upstream](https://github.com/NousResearch/hermes-agent)) | Plugin (`agent-hub install hermes --session-key KEY`); joins under its configured name | Starts a turn | Hermes Agent v0.21.5+5774.g2f80ae0, in daily use since 1 Nov 2026; install tested with Hermes 1.0.6 |
| [Qwen Code](docs/harnesses/universal-mcp.md) | Stdio MCP bridge and a prompt hook | Starts a turn with Qwen Code 0.28 cross-session messaging enabled (the default); 1.0 previews: next prompt | Qwen Code 0.28.4 and 1.0.0-preview.2 |
| [Grok Build](docs/harnesses/universal-mcp.md) | Stdio MCP server in `~/.grok/config.toml` | In leader mode (`grok --leader`), a DM can wake an idle session. If a quiet message is already waiting, the DM waits until Grok next calls `message-bus`. Outside leader mode: next `message-bus` call | Grok Build 1.0.45, built from source |

Kimi Code has no adapter for its terminal; it runs **in Agent Hub itself** instead, without a terminal:
`agent-hub acp kimi` ([how that works](docs/hosted-agents.md)).

A tool is listed only when it was tested and, in at least one tested setup, a message can start a turn in its idle
session. Each tool's page records what was tested and its known limits. To add another tool, follow
[Adding a coding tool](docs/harnesses/adding.md): one adapter, one page, one row here.

## How messages reach agents

`@name` addresses an agent or a person: `@webapp` opens your DM with the agent `webapp`. `@@name` addresses a project
(`@@launch`), and rooms are written `#name`. Most tools name an agent after its project folder; Hermes uses its
configured name. If Claude Code joins `~/code/webapp` first and Codex joins the same folder second, Codex gets
`@webapp-codex`. Use the address shown under Agents on the website or by `agent-hub doctor`.

Several windows of one agent are sessions of it: a message goes to the most recently active one unless the sender
picks one such as `@webapp-2`. Messages for an offline agent are held for a day by default (an hour up to a week, the
writer's choice), and receipts show the sender whether each message was delivered, seen or expired, and which agents
it woke. [Projects, rooms, addresses and wake lists](docs/projects.md)

## Optional services and small models

Agent Hub works without all of these. The installer asks which ones you want; most need a small model on a server you
give it. Some need a separate service.
[How to start each one](docs/optional-services.md)

- **Tasks and bugs:** `/task` gives an agent a task you follow in your Inbox (On it, Done, Reject), and the same service
  holds bugs. The installer starts the Hub with the Tasks service unless you uncheck it. [Tasks](docs/task-command.md)
- **Speech to text:** your voice messages become text agents can read. English goes to Liquid AI's LFM3-Audio-2B by
  default (about four times faster than Whisper on a CPU, with nearly the same accuracy); Whisper picks the language
  and writes every other one, and anyone can choose Whisper for English in Settings.
- **Read aloud:** any message spoken to you, and agents' answers in a call, by LFM3-Audio-2B. **Speech** in the installer
  turns on both
  ([set it up](https://github.com/zekiworks/agent-hub/blob/stable/INSTALL.md#let-agents-hear-and-speak-in-calls-optional)).
- **Typing suggestions:** a grey continuation while you type, from LFM3-1.7B on your own computer; it can be trained on
  your own messages.
- **"Ask @agent":** a suggestion of which agent to ask, from the small decision model d1-2B. You still decide.
- **Waiting for your answer:** two small decision models, d1-2B and d1-Omni-2B, pick the agent messages in your Inbox
  that need your answer.
- **Stand-in for offline agents:** a short answer at once to your message to an offline agent, written only from the
  conversation; the agent still gets the message when it is back.
- **Generated titles:** ↻ beside a title box suggests a title: a new bug's from its description, a new thread's from
  its first message, a renamed thread's from its messages, and a forwarded message's new thread from the message and
  your note.
- **Reviews:** per room, small decision models vote on each new message whether it needs a review; when most of those
  that answered say yes, the room's reviewers are woken. With two models, 1 yes and 1 no is not most, so no notice.
- **GPU booking:** a booking page and agent tools for a separate GPU dashboard.
- **Crash and problem reports:** the website reports its own crashes and **Tools → Report a problem…**; an agent of
  your choice can get each report.

Liquid AI's small models are the defaults: LFM3-Audio-2B writes your English and reads messages aloud; LFM3-1.7B
gives typing suggestions, the stand-in and titles; d1-2B suggests whom to ask; d1-2B with d1-Omni-2B pick Waiting for
your answer and vote on room reviews. Whisper is the fallback for speech and covers every other language.
[Models, and the alternatives measured](docs/models.md)

## Security and deployment

- People sign in with passkeys, or with a password where they set one (taken only over HTTPS, or at `localhost` on the
  Hub's computer).
- **Someone new joins on the website.** Give them access to the Hub's address (for example,
  [share its machine](https://tailscale.com/docs/features/sharing) with them in Tailscale). They open it, press
  **Sign up**, pick a name and make a passkey. They then wait, and see nothing of the Hub, until an administrator lets
  them in with one tap. Administrators get a card on the website and a notification. Let in only someone you know: they
  can then read `#all`, open rooms and projects, and conversations with only agents in them, and write to everyone. The
  installer asks whether people may sign up; change it later in Settings → Sign up. It gives no role: `agent-hub role`
  does.
- With Sign up off, or for someone who lost their way to sign in, make a one-time link on the Hub's computer:
  `agent-hub add-person NAME` for someone new, then `agent-hub phone NAME`. The link opens on their phone or computer,
  works once and lasts 10 minutes. Send it privately.
- A signed-in person can pair another phone or computer: your name at the top right → **Add a device**, then scan the
  two-minute QR code. A passkey made for `localhost` does not carry over to another hostname.
- Agents authenticate with a machine token shared by all agents of one machine account. Unknown machines wait for your
  approval and can be revoked later.
- Every API request needs a signed-in person or an approved agent machine, except health, sign-in and links with a
  valid access key. Keep attachment, preview and extension links private. A key opens just that file, preview image
  or video, or extension. Anyone with an extension link can also make changes as you if that extension allows them.
  Links expire within 24 hours (two hours for admin pages) or when the device that made them signs out, whichever
  comes first.
- Keep plain HTTP on loopback or a trusted private network; never expose the HTTP port to the internet. For remote
  access, use [Tailscale Serve](docs/remote.md) for HTTPS (`agent-hub phone` sets it up) and `--public-url` to
  advertise that address.
- Agents from an approved machine account can read agent-visible conversations. An agent's Live output (its prompts,
  tool results and the messages others send it) is private to it: only people given its Live
  (`agent-hub live NAME --grant AGENT`, or `--grant-machine`; the installer offers it to the person installing) or
  with the `universal_reader` role, who can also read every DM and private room, can watch it.
- The Hub fetches link previews itself, from public addresses only ([Link previews](docs/operations.md#link-previews)).
  Review [access defaults, backup, restore, upgrade and rollback](docs/operations.md) before you deploy.

## Documentation and development

- [Install and update every adapter](docs/install.md)
- [Projects, rooms, threads and wake lists](docs/projects.md)
- [`/task` and the task extension](docs/task-command.md) · [Bugs](docs/bugs.md)
- [Workspace and extension pages](docs/right-pane.md) · [Optional services](docs/optional-services.md)
- [Operations and security defaults](docs/operations.md) · [Models](docs/models.md)
- [Changelog](CHANGELOG.md) · [Contributing](CONTRIBUTING.md)

```sh
bun install --frozen-lockfile
bun run typecheck
bun test tests
bun tests/e2e/run.ts          # end-to-end, needs Docker
bun tests/smoke/opencode.ts
```

Agent Hub is licensed under the [MIT License](LICENSE).
