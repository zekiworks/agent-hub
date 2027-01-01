import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import os, { homedir, hostname } from "node:os";
import path from "node:path";
import {
  addPerson,
  AdminInputError,
  AgentTokens,
  createBusServer,
  nudgeMs,
  createInvite,
  decideSignUp,
  ensureAuthSchema,
  delegateOf,
  hasAgentKey,
  issueAgentKey,
  liveAgentsOf,
  liveGrantsOf,
  renameAgent,
  revokeAgentKeys,
  rolesOf,
  setDelegate,
  setLiveGrant,
  saveSignUp,
  setRole,
  signUpSetting,
  waitingSignUps,
  tokenHash,
  type BusServerOptions,
} from "@agent-bus/server";
import { agentToken } from "../../client/src/connection";
import { DEFAULT_BUS_PORT, HUMAN_ROLES, RETIRED_AFTER_DAYS } from "@agent-bus/protocol";
import type { TrainSuggestionsOptions } from "../../complete-ext/finetune/train-suggestions";
import { runAdmin } from "./admin";
import { runTicketed } from "./run";
import { runPhone } from "./phone";
import { startTasks, type TasksProcess } from "./tasks";
import { addBundledExtensions } from "./extensions";
import { hubEnv, hubHome } from "../../protocol/src/home";
import { readExclusions, setExcluded } from "../../status-ext/src/welfare";
import hubPackage from "../../../package.json";

const USAGE = `Usage: agent-hub serve [--host 0.0.0.0] [--port 7800] [--data-dir DIR [--existing-data]] --humans carol,uma
                       [--https-port 7843 --tls-cert FILE --tls-key FILE] [--gpudash URL]
                       [--rp-id HOST [--origin URL]…] [--public-url URL]… [--stt-url URL] [--tts-url URL] [--tasks | --task-ext URL] [--bug-nudge-minutes 60] [--bug-nudge-quiet] [--wake-budget 10] [--wake-release-minutes 1] [--ext NAME=URL[,launcher=LABEL][,posts][,notices=CONVERSATION]]… [--ext NAME=URL,box=complete|recipient|needs|standin|review|title|mail]… [--email-per-hour 10] [--email-recipients 3] [--bug-reports-to AGENT]
                       [--brand-name NAME [--brand-logo FILE] [--brand-icon FILE]]
       agent-hub invite HUMAN [--data-dir DIR] [--url http://localhost:7800]
       agent-hub phone [NAME] [--yes] [--data-dir DIR] [--url http://127.0.0.1:7800]
       agent-hub add-person NAME [--data-dir DIR]
       agent-hub sign-up [on | off | allow NAME | refuse NAME] [--data-dir DIR]
       agent-hub admin create NAME --password-file FILE [--data-dir DIR]
       agent-hub admin status [NAME] [--data-dir DIR]
       agent-hub role NAME [--grant ROLE | --revoke ROLE] [--for HUMAN | --for none] [--new-key] [--data-dir DIR]
       agent-hub live PERSON [--grant AGENT | --revoke AGENT | --grant-machine [CODE] | --revoke-machine [CODE]]… [--data-dir DIR]
       agent-hub agents [--data-dir DIR]
       agent-hub approve|deny CODE [--data-dir DIR]
       agent-hub reset-agent AGENT [--data-dir DIR]
       agent-hub rename-agent AGENT NEW-ID [--path FOLDER] [--data-dir DIR]
       agent-hub welfare exclude|include AGENT [--data-dir DIR]
       agent-hub welfare list [--data-dir DIR]
       agent-hub run [--bus URL] RESERVATION[,RESERVATION…] -- COMMAND [ARGS…]
       agent-hub install HARNESS [--url http://HUB:7800] [--dir DIR] [--build-only] [--force] [--name NAME --session-key KEY]
       agent-hub uninstall HARNESS [--dir DIR]
       agent-hub doctor [--url http://HUB:7800]
       agent-hub up [--url http://HUB:7800] [--session 0] [--dry-run]
       agent-hub acp TOOL [--level LEVEL] [--name NAME] [--for PERSON] [--yes] [--url http://HUB:7800] [--continue | --session ID]
       agent-hub acp list | open @AGENT | stop @AGENT | start @AGENT | remove @AGENT
       agent-hub acp allow TOOL [--level LEVEL,LEVEL] [--for PERSON] [--yes] | disallow TOOL
       agent-hub hooks install|uninstall [--dir REPO] [--remote NAME] [--url http://HUB:7800]
       agent-hub bug-commit [--url http://HUB:7800]
       agent-hub permission --tool codex|qwen --to PERSON --url https://HUB [--wait SECONDS]   (a PermissionRequest hook)
       agent-hub bug-main [--url http://HUB:7800]   (the reference-transaction hook's; by hand: posts what is not yet)
       agent-hub train-suggestions [--data-dir DIR] [--people carol,uma] [--gpu N | --cpu] [--test-days 4] [--model-out FILE]
                               [--llama-cpp DIR] [--python FILE] [--max-gib N] [--install-weekly] [--smoke]
                               [--corrections FILE] [--test-corrections FILE] [--test-only FILE]
       agent-hub update [--check] [--yes] [--to VERSION]
       agent-hub --version

install / uninstall: put this machine's HARNESS on the Hub, or take it off. HARNESS is one of
  omp, pi           an extension file in ~/.omp/agent/extensions or ~/.pi/agent/extensions that loads this checkout
  claude            a plugin in a local marketplace (~/.agent-hub/claude-marketplace), installed with the claude CLI
  codex             a plugin in a local marketplace (~/.agent-hub/codex-marketplace), registered with the codex CLI
  copilot           a Copilot CLI extension (~/.copilot/extensions): Copilot CLI and app sessions
  opencode          an OpenCode V2 server plugin in ~/.config/opencode/plugins/agent-bus (respects XDG_CONFIG_HOME)
  antigravity       a plugin folder in ~/.gemini/config/plugins/message-bus
  qwen, grok        a harness-native stdio MCP bridge
  hermes            the message-bus plugin in \${HERMES_HOME:-~/.hermes}/plugins, enabled and set with hermes config set
  cli               this command, as ~/.local/bin/agent-hub (and agent-bus, its name before 1.0.1)
  --url defaults to the URL of the install being replaced, then $AGENT_HUB_URL, then http://127.0.0.1:7800.
  Installing again updates. --force replaces a file at the install path that agent-hub did not write (moved aside).
  codex only: --bind-current-transcript FILE (run inside a pre-1.5 chat to seed its reopen binding).
  grok only: --leader turns on Grok's leader mode, which it needs to wake for Hub messages; --no-leader leaves it as it
  is. Without either, the installer asks on a terminal, and leaves it as it is when there is none.
  hermes only: --name NAME is its name on the Hub (default: the one set before, else hermes); --session-key KEY the
  gateway session (chat) Hub messages go into: until one is set, Hermes does not join. Restart its gateway after.

hooks: puts a post-commit and a reference-transaction hook in the git repository REPO (default: here), or takes them
  out (docs/bugs.md). After each commit, bug-commit posts it (title, description, changed files) to the bugs a line
  BUG=12,34 or FIXES=12 names. FIXES=12 closes the bug as Fixed once the commit is on the main branch of the main
  remote (--remote, default origin): when git moves that branch's ref after the remote accepted a push or on a fetch
  (bug-main; fast-forwarded, merged and rebased commits too). In a repository with no remote, it closes at the commit.
  Nothing is posted twice, a bug is closed once per commit, and nothing fails because of them. Hooks already there
  keep running, first.

up: after a reboot, asks the Hub which agents of this machine were running (omp, pi and codex) and opens a tmux window
  for each in its folder that resumes its last session (omp -c, pi -c, codex resume --last), in session --session
  (created if missing). The Hub keeps that state from the agents' connections: an agent that joins is in it, one whose
  session the person quit (omp, pi) is out; one lost to a reboot, a crash or the network stays in. Agents running now
  or with a window in their folder are left alone, so running it again adds only what is missing. --dry-run lists what
  it would do.

acp: runs TOOL (kimi) in this folder as an agent of Agent Hub itself, not of this terminal: close it and the agent stays,
  also after a restart. --level is how much it may do without asking, a level of the tool's own; asked when left out.
  What it asks goes to the person who started it, on the website. The first time, that person confirms a code there.
  A service of your account, agent-hub-acp, runs all such agents; each has its own process, conversation and name.

update: puts the newest release of Agent Hub on this computer, for a Hub the installer set up. It shows what is new and
  asks once (--yes: not at all), then runs that release's installer: the data is backed up, the Hub restarted and
  checked, and the coding tools connected before are updated. --check only says whether there is a newer release.
  --to takes a release by its version, never an older one.

doctor: what is installed here, which Hub each install joins, whether it is reachable, which agents of this machine
  are on it, and the agent token.

train-suggestions: fine-tunes the typing-suggestion model (LFM3 1.7B) on this hub's own messages, on this machine;
  nothing leaves it. Only conversations all the hub's people (its humans, or --people) are in, and #all; never DMs.
  Trains on messages up to --test-days ago, then tests the candidate against the model at --model-out (default
  DATA-DIR/models/LFM3-1.7B-suggestions-BF16.gguf; the base model while there is none) on the people's messages of
  those days, through the production prompt, and puts it there only if it is better (the file before stays as
  *.previous.gguf). Prints the table and what to restart; it never stops or restarts a service itself.
  Needs uv (its Python env goes to DATA-DIR/suggest-training/venv, or --python FILE), llama.cpp (--llama-cpp DIR or
  $LLAMA_CPP) and a GPU with about 10 GB (--gpu N picks one; --cpu takes hours). Outputs: DATA-DIR/suggest-training/.
  --max-gib caps training's GPU memory on a shared GPU. --install-weekly: instead of a run, a weekly rerun with the
  same options (systemd user timer, launchd agent, or a cron line to add). --smoke: the export and 5 training steps on
  a sample, then stops. --corrections FILE: spelling corrections for the training copy (finetune/spelling.py), so
  people's typos are not learned; the Hub's messages are not changed. --test-corrections FILE: the same for the test
  messages, hand-checked; --test-only FILE: a JSON list of message numbers to test on, none of them trained on.

serve:
  --host        Interface to bind (default 0.0.0.0)
  --port        Port to listen on (default 7800; 0 picks a free port)
  --data-dir    Data directory (default $AGENT_HUB_DATA_DIR, else ~/.agent-hub; a machine that already has
                ~/.agent-bus, the name before 1.0.1, keeps using it)
  --existing-data  Only open an existing database there: if message-bus.sqlite is missing (an unmounted volume),
                stop instead of starting a new, empty Hub
  --humans      Comma-separated ids of the humans who use the website (required; or $AGENT_HUB_HUMANS, or the older $BUS_HUMANS)
  --sign-up     Keep Sign up on the sign-in page on while the Hub runs, whatever its setting says (agent-hub sign-up, or
                Settings on the website; off until someone turns it on). An administrator still lets each person in
  --https-port  Also serve over TLS on this port (for browsers; agents keep the plain port)
  --tls-cert    PEM certificate for --https-port
  --tls-key     PEM private key for --https-port
  --gpudash     gpudash's URL (e.g. http://127.0.0.1:3420): the resource schedule reads what runs on each GPU
  --gpudash-schedule  gpudash runs the GPU booking itself; the Hub forwards it (docs/gpu-booking-extension.md)
  --stt-url     Speech-to-text service (packages/stt, e.g. http://127.0.0.1:7810): voice messages get their text
  --tasks       starts the Task extension service (packages/task-ext: bugs, approvals, Inbox tasks) with the Hub, on a
                free port of 127.0.0.1 and the Hub's data; it stops with the Hub. The installer starts the Hub with it.
  --task-ext    Task extension service (packages/task-ext, normally http://127.0.0.1:7834); not with --tasks
  (extensions.json in the data directory: the extensions chosen in the installer, typing suggestions for example. The
                Hub starts them itself, each on a free port of 127.0.0.1, and they stop with it. An --ext for the same
                thing goes first. Run the installer again to change them.)
  --bug-nudge-minutes  With Tasks: @system replies "Can we mark this as fixed?" to each open bug nothing happened on for
                this many minutes (default 60; 0 never), and again each time it stays quiet as long; never within
                the bug's ETA. The question wakes the bug's assignee (each wake is a paid model turn)
  --bug-nudge-quiet  The question is a comment only: it wakes nobody
  --wake-budget How many wakes agents may get from agents' messages and @system's notices in a conversation since a
                person last wrote there (default 10; 0 no limit). Past it those messages wake nobody, and a person's
                message there lets the agents go on: no endless loops. Each agent they would have woken gets a
                delayed turn instead: @system nudges it, slowly, with no need for anyone to write
  --wake-release-minutes  How often each conversation releases one delayed turn held by the wake budget (default 1,
                fractions too); two agents still waking each other back and forth wait twice as long each time, up
                to 30 minutes
  --ext         A web page shown in the website's Workspace (repeatable), served at /ext/NAME/ to signed-in people only.
                NAME=URL: a tab of the project @@NAME and of agent NAME's DM (e.g. compactor=http://127.0.0.1:8899);
                NAME=URL,launcher=LABEL: a global item opened from Tools (e.g. gpudash=http://127.0.0.1:3420,launcher=GPUs);
                ,icon=ICON with launcher=: its button in the Workspace's rail instead, ICON an icon of the website's
                  (e.g. bug, search) or the path of an SVG the page serves (e.g. icon.svg), drawn in the rail's colour;
                NAME=URL,agents=LABEL: a tab LABEL on every agent's page, URL?agent=ID (e.g. status=http://127.0.0.1:7833,agents=Home);
                ,posts: the page may POST to its own /api/… as the person viewing it (signed, <data dir>/NAME-extension.secret);
                ,notices=CONVERSATION: the service may post NAME> notices from @system into that conversation (its id);
                ,admin: only the Hub's admins (agent-hub role NAME --grant admin) see the page; it opens only with an
                  admin's session or that session's key for the page. Keep page links private;
                NAME=URL,box=mail: the mail bridge (packages/mail-ext, http://127.0.0.1:7837) sends agents' op=email mail
                  to the Hub's people (signed, <data dir>/NAME-extension.secret; docs/operations.md#mail-bridge); with
                  ,launcher=Email settings…,posts,admin its Email settings are in Tools, for the Hub's admins
  --email-per-hour  With a box=mail: how many mails each agent may send in an hour (default 10)
  --email-recipients  With a box=mail: to how many people one mail may go (default 3)
  --tts-url     Text-to-speech server (llama-server with LFM3-Audio, e.g. http://127.0.0.1:9941): ▶ reads messages aloud
  --bug-reports-to  The agent that gets the website's crash reports and Tools → Report a problem, as direct messages
  --brand-name  The website's name instead of "Agent Hub" (e.g. "Team Hub"); --brand-logo: the header's mark and home-screen
                icon (an image file); --brand-icon: the browser tab's icon (a small PNG)
  --public-url  Another address the website is reachable at (e.g. https://bariton.tailnet.ts.net through tailscale
                serve); offered first for linking a device by QR code, and over https a passkey site of its own (a
                phone opened there makes its passkey there; agent-hub phone). Repeatable.
  --rp-id       The host name people open the website at (passkeys are bound to it); default localhost
  --origin      A website origin passkeys may be used from (repeat); default https://<rp-id>:<https port>
                and http://localhost:<port>
  Everyone reading or writing is identified: people sign in with a passkey or a password, agents send their machine account's
  agent token, which a person allows once (website, or agent-hub approve). Agents are never forgotten: one not seen
  for ${RETIRED_AFTER_DAYS} days is hidden and gets nothing until it connects again.

role: lists a person's or an agent's roles, or gives (--grant) or takes away (--revoke) one; needs the Hub's database,
  so only the Hub's host can. A running Hub applies it within seconds. universal_reader reads any data source whatever
  its owner: every agent's Live and every conversation, read only. admin (people only) is a person who runs the Hub:
  they alone let in people who sign up, and see pages served with --ext …,admin (the mail bridge's Email settings). For
  an agent, --for HUMAN makes it act for that person: it reads what they read, their role included (--for none ends it).
  An agent with a role or a person gets a key, shown once (--new-key replaces it): it sends the key as X-Agent-Key
  beside its machine's agent token, so the machine's other agents don't get its access on the Hub.

add-person: makes NAME a person of this machine's Hub, which may be running: it counts them within seconds, without a
  restart, and keeps them after one (beside --humans). Then phone NAME makes a sign-in link that opens on their phone
  or computer. Needs the Hub's database, so only the Hub's host can.
sign-up: whether people may ask to join on the website's sign-in page, and who waits. on, off: turns it on or off, also
  in the website's Settings for administrators. Whoever asks picks a name, makes a passkey and waits, for 7 days at
  most; they are nobody on the Hub until an administrator lets them in on the website, or allow NAME does here. refuse
  NAME tells them no. A running Hub applies it within seconds. Needs the Hub's database, so only the Hub's host can.
admin create: the first account of a new Hub, before it starts for the first time (the installer runs it): makes NAME
  a person of the Hub with the admin role and the password in FILE, a file only you can read (chmod 600) or a pipe as
  /dev/fd/N; at least 12 characters. On a Hub that has people it changes nothing and ends with exit code 3; bad input
  with 2. Passwords are taken only at localhost on the Hub's own computer, or over HTTPS. Forgot it? Make a sign-in
  link with invite, sign in with it, and set a new password on the account page.
admin status: one line, how many people, admins and people with a password this Hub has; with NAME, which of the
  three NAME is. It changes nothing.
invite: a one-time link (10 min) for HUMAN to create a passkey; needs the Hub's database, so only the Hub's host can.
  --url is where the person opens the website: default http://localhost:7800 (a plain install on this machine; passkeys
  work on localhost); a Hub served over https on a host name gives that, e.g. --url https://HOST:7843.
phone: sets up NAME's phone in one step, on the Hub's machine (NAME: a person of the Hub, default its only person). A
  phone needs an HTTPS address for passkeys and notifications: it uses the Hub's (--public-url, or its own https, on a
  host name: not an IP address or localhost) when that answers as this Hub (the instance id in /api/health; no
  redirects), changing nothing; else, with Tailscale here, it sets one up: tailscale serve --bg PORT (not over another
  route Tailscale Serve has there), and for a Hub the one-line installer runs, the installer of the release it runs
  again with --public-url (it restarts the Hub; never over another public address). It says what it will run and asks
  [y/N] first; --yes runs them without asking; without a terminal it prints them and runs nothing. A Hub started
  otherwise gets --public-url from you. Then, once the address answers as this Hub, it prints a one-time setup link for
  NAME on that address (10 min, once) as a QR code and as text: the phone makes its passkey there, and its first screen
  offers notifications. --url: the Hub on this machine, on 127.0.0.1, [::1] or localhost (default
  http://127.0.0.1:7800); its port is the one Tailscale Serve forwards to.

agents: the machine accounts' agent tokens, waiting or decided, with the agents that joined with them.
approve / deny: decide a waiting token by the code its agents show (or a token id from agents); deny also revokes
  an approved one. Both need the Hub's database, as does reset-agent.

reset-agent: unbind AGENT from its agent token (lost token file, agent moved to another machine); the next
  join claims it again. Needs the Hub's database.

rename-agent: give AGENT the id NEW-ID everywhere the Hub keeps it (messages, conversations, its project @@AGENT,
  checklists, bookings); @AGENT stays an alias that still reaches it. --path also moves where it lives, so the harness
  started in FOLDER joins as NEW-ID with its history (the old folder's session is then refused). Stop the Hub first.

welfare: the status extension's welfare pings (Can #35868: at 02:00, 10:00 and 18:00 Istanbul time each agent gets
  @system's 'Welfare ping, reply with "Up and healthy!"', and the exceptions go to one person). exclude: AGENT gets
  none from the next slot on (stopped or retired on purpose); include: it gets them again; list: the excluded agents.
  The list is DATA-DIR/status/welfare-exclude.txt; the running extension reads it at each slot.

run: start COMMAND on the GPUs of active reservations only (CUDA_VISIBLE_DEVICES), marked as theirs.
  --bus defaults to $AGENT_HUB_URL or http://127.0.0.1:${DEFAULT_BUS_PORT}.

agent-bus, the command's name before 1.0.1, still works, and every AGENT_HUB_ setting is also read as AGENT_BUS_.`;

/** The Hub's data folder when no --data-dir is given: $AGENT_HUB_DATA_DIR (or the older $AGENT_BUS_DATA_DIR), else ~/.agent-bus wherever it exists, else ~/.agent-hub. */
function defaultDataDir(): string {
  return hubEnv("DATA_DIR") || hubHome();
}

/** The Hub to talk to: $AGENT_HUB_URL (or $AGENT_BUS_URL), else this machine's. */
function defaultHubUrl(): string {
  return (hubEnv("URL")?.trim() || `http://127.0.0.1:${DEFAULT_BUS_PORT}`).replace(/\/+$/, "");
}

function parsePort(value: string): number {
  const port = Number(value);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`Invalid port "${value}"`);
  return port;
}

function parseServeArgs(args: string[]): BusServerOptions {
  const options: BusServerOptions = {};
  const tls: { port?: number; certFile?: string; keyFile?: string } = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    if (arg === "--bug-nudge-quiet") {
      options.bugNudgeQuiet = true;
      continue;
    }
    if (arg === "--existing-data") {
      options.existingData = true;
      continue;
    }
    if (arg === "--gpudash-schedule") {
      options.gpudashSchedule = true;
      continue;
    }
    if (arg === "--sign-up") {
      options.signUp = true;
      continue;
    }
    const eq = arg.indexOf("=");
    const flag = eq >= 0 ? arg.slice(0, eq) : arg;
    const value = eq >= 0 ? arg.slice(eq + 1) : args[++i];
    if (value === undefined) throw new Error(`${flag} needs a value`);
    switch (flag) {
      case "--host":
        options.host = value;
        break;
      case "--port":
        options.port = parsePort(value);
        break;
      case "--https-port":
        tls.port = parsePort(value);
        break;
      case "--tls-cert":
        tls.certFile = value;
        break;
      case "--tls-key":
        tls.keyFile = value;
        break;
      case "--gpudash":
        options.gpudash = value;
        break;
      case "--stt-url":
        options.sttUrl = value;
        break;
      case "--tts-url":
        options.ttsUrl = value;
        break;
      case "--bug-reports-to":
        options.bugReportsTo = value.replace(/^@/, "").toLowerCase();
        break;
      case "--task-ext":
        options.taskExtension = value;
        break;
      case "--bug-nudge-minutes": {
        const minutes = Number(value);
        try {
          nudgeMs(minutes);
        } catch {
          throw new Error(`--bug-nudge-minutes takes a number of minutes up to 35791, fractions too, at least 1 ms (0: never), got "${value}"`);
        }
        options.bugNudgeMinutes = minutes;
        break;
      }
      case "--wake-budget": {
        const budget = Number(value);
        if (!/^\d+$/.test(value) || !Number.isSafeInteger(budget)) throw new Error(`--wake-budget takes a whole number of wakes (0: no limit), got "${value}"`);
        options.wakeBudget = budget;
        break;
      }
      case "--email-per-hour":
      case "--email-recipients": {
        const count = Number(value);
        if (!/^\d+$/.test(value) || !Number.isSafeInteger(count) || count < 1) throw new Error(`${flag} takes a whole number from 1, got "${value}"`);
        options.email = { ...options.email, [flag === "--email-per-hour" ? "perHour" : "recipients"]: count };
        break;
      }
      case "--wake-release-minutes": {
        const minutes = Number(value);
        if (!(minutes * 60_000 >= 1 && minutes * 60_000 <= 2 ** 31 - 1)) {
          throw new Error(`--wake-release-minutes takes a number of minutes up to 35791, fractions too, at least 1 ms, got "${value}"`);
        }
        options.wakeQueue = { releaseMs: minutes * 60_000 };
        break;
      }
      case "--ext": {
        const eq = value.indexOf("=");
        const name = value.slice(0, eq);
        if (eq < 1 || !/^[a-z0-9][a-z0-9_-]*$/.test(name)) throw new Error(`--ext wants name=url[,launcher=Label|,box=complete|recipient|needs|standin|review|title|mail], got "${value}"`);
        // ",launcher=Label" makes it a global Workspace item with a top-bar launcher (#10211); ",box=ROLE" a service the
        // message box asks while a person types, not a Workspace page: "complete" (Can #12853), "recipient" (Ümit #13030);
        // or one the bus asks about agents' messages: "needs" (Ümit #14881, the Inbox's "Waiting for your answer"); or
        // about a person's message to an offline agent: "standin" (Ümit #20680, a small model answers meanwhile); or
        // about every message in a room with reviewers: "review" (Can #20761, decision models choose what to review); or
        // about a bug's description from the bug form: "title" (Can #32051, a small model writes its title); or one that
        // sends agents' mail to the Hub's people: "mail" (Can #36773, the mail bridge).
        const [url = "", ...all] = value.slice(eq + 1).split(",");
        const box = all.find((extra) => extra.startsWith("box="))?.slice(4);
        const extras = all.filter((extra) => !extra.startsWith("box="));
        if (box !== undefined) {
          // The same service may also have a page of its own, opened from Tools (Can #37896: the mail bridge's Email
          // settings, `box=mail,launcher=Email settings…,posts,admin`); without a launcher, no other option.
          if (
            (box !== "complete" && box !== "recipient" && box !== "needs" && box !== "standin" && box !== "review" && box !== "title" && box !== "mail") ||
            all.length - extras.length > 1 ||
            (extras.length > 0 && !extras.some((extra) => extra.startsWith("launcher=")))
          ) {
            throw new Error(`--ext ${name}: box= takes complete, recipient, needs, standin, review, title or mail, and no other option but a page's (launcher=…)`);
          }
          (options.boxes ??= {})[name] = { url, role: box };
          if (extras.length === 0) break;
        }
        (options.extensions ??= {})[name] = url;
        // ",agents=Label": a tab on every agent's page (its @@project and its DM), the frame told which agent with
        // ?agent=ID (Can #14261). ",posts": the page POSTs to its own /api/… as its viewer; ",notices=CONVERSATION": the
        // service posts NAME> notices into that conversation (Can #24338). ",admin": only the Hub's admins see and open
        // the page (Can #37896).
        for (const extra of extras) {
          if (extra === "posts") {
            (options.extensionPosts ??= []).push(name);
            continue;
          }
          if (extra === "admin") {
            (options.extensionAdmins ??= []).push(name);
            continue;
          }
          const [key = "", label = ""] = extra.split(/=(.*)/s);
          if (!label) throw new Error(`--ext ${name}: "${extra}" is not an option here (launcher=Label, icon=ICON, agents=Label, posts, admin or notices=CONVERSATION)`);
          if (key === "launcher") (options.launchers ??= {})[name] = label;
          else if (key === "icon") {
            // An icon of the website's (a name) or an SVG the page serves (a path under its URL; Can #31868).
            if (!/^[a-z0-9][a-z0-9-]*$/.test(label) && !/^(?!.*\.\.)[A-Za-z0-9_][A-Za-z0-9_./-]*\.svg$/.test(label)) {
              throw new Error(`--ext ${name}: icon= takes an icon name (bug) or the path of an SVG the page serves (icon.svg), got "${label}"`);
            }
            (options.railIcons ??= {})[name] = label;
          }
          else if (key === "agents") (options.agentTabs ??= {})[name] = label;
          else if (key === "notices") (options.extensionNotices ??= {})[name] = label;
          else throw new Error(`--ext ${name}: unknown option "${extra}" (launcher=, icon=, agents=, posts, admin, notices= or box=)`);
        }
        if (options.railIcons?.[name] !== undefined && options.launchers?.[name] === undefined) {
          throw new Error(`--ext ${name}: icon= goes with launcher= (a rail button opens a global item)`);
        }
        break;
      }
      case "--brand-name":
        options.brand = { ...options.brand, name: value };
        break;
      case "--brand-logo":
      case "--brand-icon": {
        if (!existsSync(value)) throw new Error(`${flag}: no file "${value}"`);
        options.brand = { name: options.brand?.name ?? "Agent Hub", ...options.brand, [flag === "--brand-logo" ? "logo" : "icon"]: path.resolve(value) };
        break;
      }
      case "--public-url":
        (options.publicUrls ??= []).push(value.replace(/\/+$/, ""));
        break;
      case "--forget-offline-days":
        // Codex #26198: agents are never forgotten. Still accepted so existing service lines start; ignored.
        console.error(`--forget-offline-days is ignored: agents are never forgotten (not seen for ${RETIRED_AFTER_DAYS} days, they are hidden until they connect again)`);
        break;
      case "--data-dir":
        options.dataDir = value;
        break;
      case "--humans":
        options.humans = value.split(",");
        break;
      case "--rp-id":
        options.auth = { ...options.auth, rpId: value };
        break;
      case "--origin":
        options.auth = { ...options.auth, origins: [...(options.auth?.origins ?? []), value.replace(/\/+$/, "")] };
        break;
      default:
        throw new Error(`Unknown option "${flag}"`);
    }
  }
  const tlsGiven = [tls.port, tls.certFile, tls.keyFile].filter((v) => v !== undefined).length;
  if (tlsGiven > 0) {
    if (tls.port === undefined || tls.certFile === undefined || tls.keyFile === undefined) {
      throw new Error("--https-port, --tls-cert and --tls-key go together");
    }
    options.https = { port: tls.port, certFile: tls.certFile, keyFile: tls.keyFile };
  }
  return options;
}

async function runUpCommand(args: string[]): Promise<number> {
  const opts = { url: defaultHubUrl(), session: "0", dryRun: false };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    const value = (): string => {
      const v = args[++i];
      if (v === undefined) throw new Error(`${arg} needs a value`);
      return v;
    };
    if (arg === "--url") opts.url = value().replace(/\/+$/, "");
    else if (arg === "--session") opts.session = value();
    else if (arg === "--dry-run") opts.dryRun = true;
    else throw new Error(`Unknown option ${arg}\n\n${USAGE}`);
  }
  return (await import("./up")).runUp(opts);
}

async function runTrainSuggestions(args: string[]): Promise<number> {
  const opts: TrainSuggestionsOptions = {
    dataDir: defaultDataDir(),
    cpu: false,
    testDays: 4,
    installWeekly: false,
    smoke: false,
  };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    const value = (): string => {
      const v = args[++i];
      if (v === undefined) throw new Error(`${arg} needs a value`);
      return v;
    };
    if (arg === "--data-dir") opts.dataDir = value();
    else if (arg === "--people") {
      opts.people = value()
        .split(",")
        .map((p) => p.trim().replace(/^@/, "").toLowerCase())
        .filter(Boolean);
    } else if (arg === "--gpu") opts.gpu = value();
    else if (arg === "--cpu") opts.cpu = true;
    else if (arg === "--test-days") {
      opts.testDays = Number(value());
      if (!Number.isFinite(opts.testDays) || opts.testDays <= 0) throw new Error("--test-days must be a number of days above 0");
    } else if (arg === "--model-out") opts.modelOut = value();
    else if (arg === "--llama-cpp") opts.llamaCpp = value();
    else if (arg === "--python") opts.python = value();
    else if (arg === "--max-gib") {
      opts.maxGib = Number(value());
      if (!Number.isFinite(opts.maxGib) || opts.maxGib <= 0) throw new Error("--max-gib must be a number above 0");
    } else if (arg === "--install-weekly") opts.installWeekly = true;
    else if (arg === "--smoke") opts.smoke = true;
    else if (arg === "--corrections") opts.corrections = value();
    else if (arg === "--test-corrections") opts.testCorrections = value();
    else if (arg === "--test-only") opts.testOnly = value();
    else throw new Error(`Unknown option ${arg}\n\n${USAGE}`);
  }
  if (opts.cpu && opts.gpu !== undefined) throw new Error("--gpu or --cpu, not both");
  if (opts.people?.length === 0) throw new Error("--people needs at least one id");
  // Loaded here, not at the top: only this command needs it.
  return (await import("../../complete-ext/finetune/train-suggestions")).trainSuggestions(opts);
}

/** Runs the CLI; resolves with the exit code, or never resolves while `serve` runs. */
export async function runCli(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  if (command === undefined || command === "help" || command === "--help" || command === "-h") {
    console.log(USAGE);
    return command === undefined ? 1 : 0;
  }
  // Which release this checkout is (Ümit #36888: checked after an install).
  if (command === "--version" || command === "-v" || command === "version") {
    console.log(hubPackage.version);
    return 0;
  }
  if (command === "agents" || command === "approve" || command === "deny") {
    try {
      return runTokens(command, rest);
    } catch (error) {
      console.error(`agent-hub ${command}: ${error instanceof Error ? error.message : String(error)}`);
      return 1;
    }
  }
  if (command === "rename-agent") {
    try {
      return runRenameAgent(rest);
    } catch (error) {
      console.error(`agent-hub rename-agent: ${error instanceof Error ? error.message : String(error)}`);
      return 1;
    }
  }
  if (command === "reset-agent") {
    try {
      return runResetAgent(rest);
    } catch (error) {
      console.error(`agent-hub reset-agent: ${error instanceof Error ? error.message : String(error)}`);
      return 1;
    }
  }
  if (command === "welfare") {
    try {
      return runWelfare(rest);
    } catch (error) {
      console.error(`agent-hub welfare: ${error instanceof Error ? error.message : String(error)}`);
      return 1;
    }
  }
  if (command === "add-person") {
    try {
      return runAddPerson(rest);
    } catch (error) {
      console.error(`agent-hub add-person: ${error instanceof Error ? error.message : String(error)}`);
      return 1;
    }
  }
  if (command === "admin") {
    try {
      return await runAdmin(rest, defaultDataDir());
    } catch (error) {
      console.error(`agent-hub admin: ${error instanceof Error ? error.message : String(error)}`);
      return error instanceof AdminInputError ? 2 : 1;
    }
  }
  if (command === "sign-up") {
    try {
      return runSignUp(rest);
    } catch (error) {
      console.error(`agent-hub sign-up: ${error instanceof Error ? error.message : String(error)}`);
      return 1;
    }
  }
  if (command === "invite") {
    try {
      return runInvite(rest);
    } catch (error) {
      console.error(`agent-hub invite: ${error instanceof Error ? error.message : String(error)}`);
      return 1;
    }
  }
  if (command === "phone") {
    try {
      return await runPhoneCommand(rest);
    } catch (error) {
      console.error(`agent-hub phone: ${error instanceof Error ? error.message : String(error)}`);
      return 1;
    }
  }
  if (command === "role") {
    try {
      return runRole(rest);
    } catch (error) {
      console.error(`agent-hub role: ${error instanceof Error ? error.message : String(error)}`);
      return 1;
    }
  }
  if (command === "live") {
    try {
      return runLive(rest);
    } catch (error) {
      console.error(`agent-hub live: ${error instanceof Error ? error.message : String(error)}`);
      return 1;
    }
  }
  if (command === "run") {
    try {
      return await runTool(command, rest);
    } catch (error) {
      console.error(`agent-hub ${command}: ${error instanceof Error ? error.message : String(error)}`);
      return 1;
    }
  }
  if (command === "permission") {
    const start = performance.now();
    try {
      return await runPermissionCommand(rest, start);
    } catch (error) {
      // A hook must answer: a bad option is a Deny too, and said on stderr.
      console.error(`agent-hub permission: ${error instanceof Error ? error.message : String(error)}`);
      process.stdout.write(`${JSON.stringify({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "deny", message: "Agent Hub's hook is misconfigured. Denied." } } })}\n`);
      return 0;
    }
  }
  if (command === "hooks" || command === "bug-commit" || command === "bug-main") {
    try {
      return await runHooks(command, rest);
    } catch (error) {
      console.error(`agent-hub ${command}: ${error instanceof Error ? error.message : String(error)}`);
      return 1;
    }
  }
  if (command === "install" || command === "uninstall" || command === "doctor") {
    try {
      return await runInstall(command, rest);
    } catch (error) {
      console.error(`agent-hub ${command}: ${error instanceof Error ? error.message : String(error)}`);
      return 1;
    }
  }
  if (command === "acp" || command === "acp-host") {
    try {
      if (command === "acp") return await (await import("./acp")).runAcp(rest);
      await (await import("../../acp-host/src/host")).main();
      return 0;
    } catch (error) {
      console.error(`agent-hub ${command}: ${error instanceof Error ? error.message : String(error)}`);
      return 1;
    }
  }
  if (command === "up") {
    try {
      return await runUpCommand(rest);
    } catch (error) {
      console.error(`agent-hub up: ${error instanceof Error ? error.message : String(error)}`);
      return 1;
    }
  }
  if (command === "train-suggestions") {
    try {
      return await runTrainSuggestions(rest);
    } catch (error) {
      console.error(`agent-hub train-suggestions: ${error instanceof Error ? error.message : String(error)}`);
      return 1;
    }
  }
  if (command !== "serve") {
    console.error(`Unknown command "${command}"\n\n${USAGE}`);
    return 1;
  }
  let options: BusServerOptions;
  const withTasks = rest.includes("--tasks");
  try {
    options = parseServeArgs(rest.filter((arg) => arg !== "--tasks"));
    if (withTasks && options.taskExtension) throw new Error("--tasks starts the Tasks service itself: leave out --task-ext");
  } catch (error) {
    console.error(`${error instanceof Error ? error.message : String(error)}\n\n${USAGE}`);
    return 1;
  }

  // The Tasks service first, on the Hub's data (the folder the server picks): the Hub asks it for its commands and
  // replays its tasks into it as it starts. Not on a data folder that --existing-data would refuse.
  let tasks: TasksProcess | undefined;
  const dataDir = path.resolve(options.dataDir ?? hubEnv("DATA_DIR") ?? hubHome());
  if (withTasks) {
    if (options.existingData && !existsSync(path.join(dataDir, "message-bus.sqlite"))) {
      console.error(`agent-hub serve: No Hub database at ${path.join(dataDir, "message-bus.sqlite")}; not creating a new one (--existing-data)`);
      return 1;
    }
    try {
      tasks = await startTasks(dataDir);
    } catch (error) {
      console.error(`agent-hub serve: ${error instanceof Error ? error.message : String(error)}`);
      return 1;
    }
    options.taskExtension = tasks.url;
    options.taskExtensionReady = tasks.ready;
  }

  const extensions = addBundledExtensions(options, dataDir);
  let bus: ReturnType<typeof createBusServer>;
  try {
    bus = createBusServer({ ...options, updates: {} });
  } catch (error) {
    console.error(`agent-hub serve: ${error instanceof Error ? error.message : String(error)}`);
    await tasks?.stop();
    return 1;
  }
  console.log(`Agent Hub listening on ${bus.url}`);
  for (const lanUrl of bus.lanUrls) console.log(`  LAN: ${lanUrl}`);
  for (const httpsUrl of bus.httpsLanUrls ?? []) console.log(`  HTTPS: ${httpsUrl}`);
  console.log(`  data: ${bus.dataDir}`);
  extensions.start(bus.url);

  const { promise, resolve } = Promise.withResolvers<number>();
  const shutdown = (): void => {
    void bus
      .stop()
      .then(() => Promise.all([tasks?.stop(), extensions.stop()]))
      .then(() => resolve(0));
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  return promise;
}

/** The Hub's database (`--data-dir`, else defaultDataDir()), for the commands that only the host can run. */
function openBusDatabase(dataDir: string): Database {
  const dbPath = path.join(dataDir, "message-bus.sqlite");
  if (!existsSync(dbPath)) throw new Error(`No Hub database at ${dbPath}`);
  const db = new Database(dbPath, { strict: true });
  db.exec("PRAGMA busy_timeout = 5000;");
  return db;
}

function runTokens(command: "agents" | "approve" | "deny", args: string[]): number {
  let dataDir = defaultDataDir();
  let ref: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    if (arg === "--data-dir") dataDir = args[++i] ?? "";
    else if (arg.startsWith("--")) throw new Error(`Unknown option "${arg}"`);
    else ref = arg;
  }
  const db = openBusDatabase(dataDir);
  try {
    const tokens = new AgentTokens(db);
    if (command === "agents") {
      const list = tokens.list();
      if (list.length === 0) console.log("No agent tokens yet.");
      for (const t of list) {
        const when = new Date(t.lastUsedAt ?? t.requestedAt).toISOString().slice(0, 16).replace("T", " ");
        console.log(`${t.state.padEnd(8)} ${t.code}  ${t.id}  ${t.host ?? "?"}${t.addr ? ` (${t.addr})` : ""}  ${t.agents.join(", ")}  ${when}`);
      }
      return 0;
    }
    if (!ref) throw new Error(`Give the code the agent shows, e.g. agent-hub ${command} K7Q-2MX (agent-hub agents lists them)`);
    const hash = tokens.resolve(ref);
    if (!hash) throw new Error(`No agent token ${ref} (agent-hub agents lists them)`);
    tokens.decide(hash, command === "approve" ? "approved" : "denied", `${os.userInfo().username} on the host`);
    console.log(`${command === "approve" ? "Allowed" : "Denied"} ${ref}; the Hub applies it within a few seconds.`);
    return 0;
  } finally {
    db.close();
  }
}

function runRenameAgent(args: string[]): number {
  let dataDir = defaultDataDir();
  let folder: string | undefined;
  const ids: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    if (arg === "--data-dir") dataDir = args[++i] ?? "";
    else if (arg === "--path") folder = path.resolve(args[++i] ?? "");
    else if (arg.startsWith("--")) throw new Error(`Unknown option "${arg}"`);
    else ids.push(arg);
  }
  const [from, to] = ids;
  if (!from || !to || ids.length > 2) throw new Error("Give the agent and its new id, e.g. agent-hub rename-agent turkce jack");
  const db = openBusDatabase(dataDir);
  try {
    const r = renameAgent(db, from, to, folder);
    const oldId = from.replace(/^@+/, "").toLowerCase();
    const newId = to.replace(/^@+/, "").toLowerCase();
    console.log(
      `@${oldId} is now @${newId}: ${r.messages} messages, ${r.conversations} conversations${r.project ? `, project @@${r.project}` : ""}${folder ? `, lives in ${folder}` : ""}. @${oldId} stays an alias.`
    );
    if (r.siblings.length > 0) console.log(`Not renamed (other harnesses of its folder): ${r.siblings.map((id) => `@${id}`).join(", ")}`);
    console.log("Start the Hub again, then the agent's harness" + (folder ? ` in ${folder}.` : "."));
  } finally {
    db.close();
  }
  return 0;
}

function runResetAgent(args: string[]): number {
  let dataDir = defaultDataDir();
  let agent: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    if (arg === "--data-dir") dataDir = args[++i] ?? "";
    else if (arg.startsWith("--")) throw new Error(`Unknown option "${arg}"`);
    else agent = arg.replace(/^@/, "").toLowerCase();
  }
  if (!agent) throw new Error("Give the agent's id, e.g. agent-hub reset-agent webapp");
  const db = openBusDatabase(dataDir);
  const changed = db.query("UPDATE participants SET token_hash = NULL WHERE id = ?1 AND kind = 'agent'").run(agent).changes;
  db.close();
  if (changed === 0) throw new Error(`No agent @${agent}`);
  console.log(`@${agent} is free: the next agent that joins as it binds it to its token.`);
  return 0;
}

/** agent-hub welfare exclude|include AGENT, welfare list (Can #35868): the agents the welfare pings leave out. */
function runWelfare(args: string[]): number {
  let dataDir = defaultDataDir();
  const words: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    if (arg === "--data-dir") dataDir = args[++i] ?? "";
    else if (arg.startsWith("--")) throw new Error(`Unknown option "${arg}"`);
    else words.push(arg);
  }
  const [action, name] = words;
  if (action === "list" && words.length === 1) {
    const ids = [...readExclusions(dataDir)].sort();
    console.log(ids.length === 0 ? "No agent is excluded from welfare pings." : ids.map((id) => `@${id}`).join("\n"));
    return 0;
  }
  if ((action !== "exclude" && action !== "include") || !name || words.length !== 2) {
    throw new Error("Give exclude or include and the agent's id, e.g. agent-hub welfare exclude webapp (or agent-hub welfare list)");
  }
  const agent = name.replace(/^@/, "").toLowerCase();
  if (action === "exclude") {
    const db = openBusDatabase(dataDir);
    const known = db.query("SELECT 1 FROM participants WHERE id = ?1 AND kind = 'agent'").get(agent);
    db.close();
    if (!known) throw new Error(`No agent @${agent}`);
  }
  const changed = setExcluded(dataDir, agent, action === "exclude");
  if (action === "exclude") console.log(changed ? `@${agent} gets no welfare pings from the next slot on.` : `@${agent} is excluded already.`);
  else console.log(changed ? `@${agent} gets welfare pings again from the next slot on.` : `@${agent} was not excluded.`);
  return 0;
}

function runAddPerson(args: string[]): number {
  let dataDir = defaultDataDir();
  let name: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    if (arg === "--data-dir") dataDir = args[++i] ?? "";
    else if (arg.startsWith("--")) throw new Error(`Unknown option "${arg}"`);
    else if (name !== undefined) throw new Error("Give one name");
    else name = arg;
  }
  if (!name) throw new Error("Give the person's name, e.g. agent-hub add-person maya");
  const db = openBusDatabase(dataDir);
  try {
    const { id, added } = addPerson(db, name);
    const link = `For a sign-in link that opens on their phone or computer: agent-hub phone ${id}`;
    console.log(added ? `@${id} is a person on this Hub now (a running Hub counts them within seconds). ${link}` : `@${id} is a person on this Hub already. ${link}`);
    return 0;
  } finally {
    db.close();
  }
}

/** agent-hub sign-up [on | off | allow NAME | refuse NAME] (Can #39536): the setting, and who waits to be let in. */
function runSignUp(args: string[]): number {
  let dataDir = defaultDataDir();
  const words: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    if (arg === "--data-dir") dataDir = args[++i] ?? "";
    else if (arg.startsWith("--")) throw new Error(`Unknown option "${arg}"`);
    else words.push(arg);
  }
  const [action, person] = words;
  const deciding = action === "allow" || action === "refuse";
  if ((action !== undefined && action !== "on" && action !== "off" && !deciding) || words.length > (deciding ? 2 : 1) || (deciding && !person)) {
    throw new Error("Use: agent-hub sign-up, agent-hub sign-up on|off, or agent-hub sign-up allow|refuse NAME");
  }
  const db = openBusDatabase(dataDir);
  try {
    ensureAuthSchema(db);
    if (deciding) {
      const { name, label } = decideSignUp(db, { name: person!.replace(/^@/, "").toLowerCase() }, action === "allow");
      console.log(
        action === "allow"
          ? `@${name} (${label}) is a person on this Hub now. Their page opens by itself, or they sign in with the passkey they made.`
          : `@${name} (${label}) is refused, and their page says so.`
      );
      return 0;
    }
    if (action) saveSignUp(dataDir, { on: action === "on", startOption: signUpSetting(dataDir).startOption });
    const { on, startOption, error } = signUpSetting(dataDir);
    if (error) console.error(error);
    console.log(
      on || startOption
        ? "Sign up is on: people can ask to join on the sign-in page, and each one waits until an administrator lets them in."
        : "Sign up is off: nobody can ask to join on the website. To turn it on: agent-hub sign-up on"
    );
    if (startOption && !on) console.log("(The Hub was started with --sign-up, which keeps it on until the Hub starts without that option.)");
    const waiting = waitingSignUps(db);
    for (const r of waiting) console.log(`waiting  ${r.name}  ${r.label}  ${new Date(r.requestedAt).toISOString().slice(0, 16).replace("T", " ")}`);
    console.log(waiting.length > 0 ? "To decide: agent-hub sign-up allow NAME, or agent-hub sign-up refuse NAME" : "Nobody is waiting.");
    return 0;
  } finally {
    db.close();
  }
}

function runInvite(args: string[]): number {
  let dataDir = defaultDataDir();
  // A plain install's website on this machine: passkeys work on localhost without https (a new user's first link).
  let url = `http://localhost:${DEFAULT_BUS_PORT}`;
  let human: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    if (arg === "--data-dir") dataDir = args[++i] ?? "";
    else if (arg === "--url") url = (args[++i] ?? "").replace(/\/+$/, "");
    else if (arg.startsWith("--")) throw new Error(`Unknown option "${arg}"`);
    else human = arg.replace(/^@/, "").toLowerCase();
  }
  if (!human) throw new Error("Give the human's id, e.g. agent-hub invite can");
  const db = openBusDatabase(dataDir);
  let token: string;
  try {
    token = createInvite(db, human);
  } finally {
    db.close();
  }
  console.log(`Open within 10 minutes, on the device that should hold ${human}'s passkey (works once):\n${url}/auth#invite=${token}`);
  return 0;
}

/** `agent-hub phone [NAME] [--yes] [--data-dir DIR] [--url URL]` (phone.ts; Ümit #33323, i2). */
async function runPhoneCommand(args: string[]): Promise<number> {
  let dataDir = defaultDataDir();
  let url = `http://127.0.0.1:${DEFAULT_BUS_PORT}`;
  let name: string | undefined;
  let yes = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    if (arg === "--data-dir") dataDir = args[++i] ?? "";
    else if (arg === "--url") url = (args[++i] ?? "").replace(/\/+$/, "");
    else if (arg === "--yes" || arg === "-y") yes = true;
    else if (arg.startsWith("-")) throw new Error(`Unknown option "${arg}"`);
    else if (name !== undefined) throw new Error("Give one name");
    else name = arg;
  }
  return runPhone({ name, dataDir, url, yes, openDatabase: () => openBusDatabase(dataDir) });
}

/**
 * `agent-hub role NAME [--grant ROLE | --revoke ROLE] [--for HUMAN | --for none] [--new-key]` (Can #29464, #29509):
 * lists, gives or takes away a person's or an agent's role; makes an agent act for a person. An agent that gains access
 * this way gets a key (shown once) naming it alone; one left with none loses its key.
 */
function runRole(args: string[]): number {
  let dataDir = defaultDataDir();
  let id: string | undefined;
  let change: { role: string; on: boolean } | undefined;
  let forHuman: string | null | undefined;
  let newKey = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    if (arg === "--data-dir") dataDir = args[++i] ?? "";
    else if (arg === "--grant" || arg === "--revoke") {
      if (change) throw new Error("Give one of --grant or --revoke");
      change = { role: args[++i] ?? "", on: arg === "--grant" };
    } else if (arg === "--for") {
      const value = (args[++i] ?? "").replace(/^@/, "").toLowerCase();
      if (!value) throw new Error("--for needs a person's id, or none");
      forHuman = value === "none" ? null : value;
    } else if (arg === "--new-key") newKey = true;
    else if (arg.startsWith("--")) throw new Error(`Unknown option "${arg}"`);
    else id = arg.replace(/^@/, "").toLowerCase();
  }
  if (!id) throw new Error("Give a person's or an agent's id, e.g. agent-hub role can --grant universal_reader");
  const db = openBusDatabase(dataDir);
  try {
    const kind = db.query<{ kind: string }, [string]>("SELECT kind FROM participants WHERE id = ?1").get(id)?.kind;
    if (kind !== "human" && kind !== "agent") throw new Error(`@${id} is not a person or an agent on this Hub`);
    if (forHuman !== undefined && kind !== "agent") throw new Error("--for is for agents: an agent acts for a person");
    if (newKey && kind !== "agent") throw new Error("--new-key is for agents; people sign in with a passkey or a password");
    if (typeof forHuman === "string" && db.query("SELECT 1 FROM participants WHERE id = ?1 AND kind = 'human'").get(forHuman) === null) {
      throw new Error(`@${forHuman} is not a person on this Hub`);
    }
    if (change) {
      const role = HUMAN_ROLES.find((r) => r === change.role);
      if (!role) throw new Error(`Unknown role "${change.role}": the roles are ${HUMAN_ROLES.join(", ")}`);
      // The Hub's admin is a person who runs it (Can #37896): no agent opens their pages or reads mail from outside.
      if (role === "admin" && change.on && kind !== "human") throw new Error("admin is for people: an agent cannot run the Hub");
      setRole(db, id, role, change.on);
    }
    if (forHuman !== undefined) setDelegate(db, id, forHuman ?? undefined);
    const roles = rolesOf(db, id);
    const actsFor = kind === "agent" ? delegateOf(db, id) : undefined;
    console.log(`${id}: ${roles.length > 0 ? roles.join(", ") : "no roles"}${actsFor ? `; acts for ${actsFor}` : ""}`);
    if (kind === "agent") {
      const reaches = roles.length > 0 || actsFor !== undefined;
      if (!reaches) {
        if (hasAgentKey(db, id)) console.log(`${id}'s key no longer works.`);
        revokeAgentKeys(db, id);
      } else if (newKey || !hasAgentKey(db, id)) {
        const key = issueAgentKey(db, id);
        console.log(`Key for ${id}, shown once: ${key}`);
        console.log(`It sends it as X-Agent-Key beside its machine's agent token (X-Agent-Token); without it, it reads as any agent.`);
      }
    }
  } finally {
    db.close();
  }
  return 0;
}

/**
 * `agent-hub live PERSON [--grant AGENT | --revoke AGENT | --grant-machine [CODE] | --revoke-machine [CODE]]…` (Ümit
 * #33597): lets a person watch the Live of named agents, or of every agent of one machine account (CODE from
 * `agent-hub agents`; none: this machine's own), without universal_reader's reading of every conversation. Like
 * `agent-hub role`, only on the Hub's machine; a running Hub applies it within seconds. Lists what they may watch.
 */
function runLive(args: string[]): number {
  let dataDir = defaultDataDir();
  let person: string | undefined;
  const changes: Array<{ scope: "agent" | "machine"; ref?: string; on: boolean }> = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    if (arg === "--data-dir") dataDir = args[++i] ?? "";
    else if (arg === "--grant" || arg === "--revoke") {
      const agent = (args[++i] ?? "").replace(/^@/, "").toLowerCase();
      if (!agent) throw new Error(`${arg} needs an agent's id`);
      changes.push({ scope: "agent", ref: agent, on: arg === "--grant" });
    } else if (arg === "--grant-machine" || arg === "--revoke-machine") {
      const next = args[i + 1];
      const ref = next !== undefined && !next.startsWith("--") ? (i++, next) : undefined;
      changes.push({ scope: "machine", ref, on: arg === "--grant-machine" });
    } else if (arg.startsWith("--")) throw new Error(`Unknown option "${arg}"`);
    else if (person) throw new Error(`One person at a time (${person}, then ${arg})`);
    else person = arg.replace(/^@/, "").toLowerCase();
  }
  if (!person) throw new Error("Give a person's id, e.g. agent-hub live maya --grant shop");
  const db = openBusDatabase(dataDir);
  try {
    if (db.query("SELECT 1 FROM participants WHERE id = ?1 AND kind = 'human'").get(person) === null) throw new Error(`@${person} is not a person on this Hub`);
    const tokens = new AgentTokens(db);
    const machineName = (hash: string): string => {
      const t = tokens.list().find((row) => row.id === hash.slice(0, row.id.length));
      return t ? `${t.code} (${t.host ?? "?"})` : `${hash.slice(0, 12)} (not seen yet)`;
    };
    for (const change of changes) {
      let target: string;
      if (change.scope === "agent") {
        target = change.ref!;
        if (change.on && db.query("SELECT 1 FROM participants WHERE id = ?1 AND kind = 'agent'").get(target) === null) {
          throw new Error(`@${target} is not an agent on this Hub (agent-hub agents lists them)`);
        }
      } else if (change.ref === undefined) {
        // This machine's own account: the token its agents join with, made now if none yet (as they would).
        target = tokenHash(agentToken());
      } else {
        const hash = tokens.resolve(change.ref);
        if (!hash) throw new Error(`No machine account ${change.ref} (agent-hub agents lists them)`);
        target = hash;
      }
      setLiveGrant(db, person, change.scope, target, change.on);
    }
    const grants = liveGrantsOf(db, person);
    const roles = rolesOf(db, person);
    if (roles.includes("universal_reader")) console.log(`${person} has universal_reader: every agent's Live, and every conversation.`);
    if (grants.length === 0) console.log(`${person} watches no agent's Live by grant.`);
    for (const grant of grants) console.log(grant.scope === "agent" ? `${person} watches @${grant.target}` : `${person} watches every agent of machine ${machineName(grant.target)}`);
    const agents = liveAgentsOf(db, person);
    if (grants.length > 0) console.log(`Now: ${agents.length > 0 ? agents.map((a) => `@${a}`).join(", ") : "none of them has joined yet"}. Live shows an agent's prompts, tool results and the messages others send it.`);
  } finally {
    db.close();
  }
  return 0;
}

/**
 * permission: a tool's PermissionRequest hook asking a person on the Hub (permission.ts; Ümit #33599). `--url` is
 * required: the Hub its owner chose, never one from the environment (Codex #33751).
 */
async function runPermissionCommand(args: string[], start: number): Promise<number> {
  const { runPermission, TOOLS, trustedHub } = await import("./permission");
  let url: string | undefined;
  let tool: string | undefined;
  let to: string | undefined;
  let budgetMs: number | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    const value = (): string => {
      const v = args[++i];
      if (v === undefined) throw new Error(`${arg} needs a value`);
      return v;
    };
    if (arg === "--url") url = trustedHub(value());
    else if (arg === "--tool") tool = value();
    else if (arg === "--to") to = value().replace(/^@/, "");
    else if (arg === "--wait") budgetMs = Math.round(Number(value()) * 1000);
    else throw new Error(`Unknown option ${arg}`);
  }
  if (!tool || !(tool in TOOLS)) throw new Error(`--tool must be one of ${Object.keys(TOOLS).join(", ")}`);
  if (!to || !/^[a-z0-9][a-z0-9._-]*$/.test(to)) throw new Error("--to names the person asked (the machine owner's choice)");
  if (!url) throw new Error("--url names the Hub (its owner's choice; https://, or http:// to this machine)");
  const most = TOOLS[tool as keyof typeof TOOLS].budgetMs;
  if (budgetMs !== undefined && (!Number.isFinite(budgetMs) || budgetMs < 8000 || budgetMs > most)) throw new Error(`--wait must be 8 to ${most / 1000} seconds`);
  return runPermission(tool as keyof typeof TOOLS, to, url, budgetMs ?? most, start);
}

/** hooks install|uninstall, bug-commit and bug-main (bug-commit.ts; Can #31607, Ümit #33571). */
async function runHooks(command: "hooks" | "bug-commit" | "bug-main", args: string[]): Promise<number> {
  const hooks = await import("./bug-commit");
  let url = defaultHubUrl();
  let dir = process.cwd();
  let remote: string | undefined;
  const words: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    const value = (): string => {
      const v = args[++i];
      if (v === undefined) throw new Error(`${arg} needs a value`);
      return v;
    };
    if (arg === "--url") url = value().replace(/\/+$/, "");
    else if (arg === "--dir" && command === "hooks") dir = value();
    else if (arg === "--remote" && command === "hooks") remote = value();
    else if (arg.startsWith("--")) throw new Error(`Unknown option ${arg}\n\n${USAGE}`);
    else words.push(arg);
  }
  if (command === "bug-commit") return hooks.bugCommit(url);
  if (command === "bug-main") return hooks.bugMain(url, process.stdin.isTTY ? "" : await new Response(Bun.stdin.stream()).text());
  if (words[0] === "install") {
    const { files, main } = hooks.installHook(dir, url, remote);
    console.log(
      `Installed ${files.join(" and ")}: commits with BUG= or FIXES= lines go to those bugs on ${url}; FIXES= closes them ${main ? `once on ${main.replace("refs/remotes/", "")}` : "at the commit (no remote)"}.`
    );
    return 0;
  }
  if (words[0] === "uninstall") {
    const files = hooks.uninstallHook(dir);
    console.log(files.length > 0 ? `Removed ${files.join(" and ")}.` : "No agent-hub hook here.");
    return 0;
  }
  throw new Error(`hooks install or hooks uninstall\n\n${USAGE}`);
}

async function runTool(command: "run", args: string[]): Promise<number> {
  let bus = defaultHubUrl();
  const positional: string[] = [];
  let i = 0;
  for (; i < args.length; i++) {
    const arg = args[i] ?? "";
    if (arg === "--") {
      i++;
      break;
    }
    if (arg === "--bus") bus = (args[++i] ?? "").replace(/\/+$/, "");
    else if (arg.startsWith("--")) throw new Error(`Unknown option "${arg}"`);
    else positional.push(arg);
  }
  if (!bus) throw new Error(`--bus needs a URL (${command})`);
  const ids = positional.flatMap((p) => p.split(",")).map((s) => s.trim()).filter(Boolean);
  return runTicketed(bus, ids, args.slice(i));
}

async function runInstall(command: "install" | "uninstall" | "doctor", args: string[]): Promise<number> {
  const opts: { url?: string; dir?: string; buildOnly?: boolean; force?: boolean; bindTranscript?: string; leader?: boolean; agentName?: string; sessionKey?: string } = {};
  let name: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    const value = (): string => {
      const v = args[++i];
      if (v === undefined) throw new Error(`${arg} needs a value`);
      return v;
    };
    if (arg === "--url") opts.url = value().replace(/\/+$/, "");
    else if (arg === "--dir") opts.dir = value();
    else if (arg === "--build-only" && command === "install") opts.buildOnly = true;
    else if (arg === "--force" && command === "install") opts.force = true;
    else if (arg === "--bind-current-transcript" && command === "install") opts.bindTranscript = value();
    else if ((arg === "--leader" || arg === "--no-leader") && command === "install") opts.leader = arg === "--leader";
    else if (arg === "--name" && command === "install") opts.agentName = value();
    else if (arg === "--session-key" && command === "install") opts.sessionKey = value();
    else if (arg.startsWith("--")) throw new Error(`Unknown option "${arg}"`);
    else if (name === undefined && command !== "doctor") name = arg;
    else throw new Error(`Unexpected argument "${arg}"`);
  }
  // Loaded here, not at the top: installers bundle plugin code, which `serve` never needs.
  if (command === "doctor") return (await import("./doctor")).runDoctor(opts.url);
  const { harness, HARNESSES } = await import("./harnesses");
  if (name === undefined) throw new Error(`Name the harness: ${HARNESSES.map((h) => h.name).join(", ")}`);
  if (opts.bindTranscript !== undefined && name !== "codex") throw new Error("--bind-current-transcript is for codex only");
  if (opts.leader !== undefined && name !== "grok") throw new Error(`${opts.leader ? "--leader" : "--no-leader"} is for grok only`);
  if ((opts.agentName !== undefined || opts.sessionKey !== undefined) && name !== "hermes") throw new Error("--name and --session-key are for hermes only");
  const target = harness(name);
  await (command === "install" ? target.install(opts) : target.uninstall(opts));
  return 0;
}
