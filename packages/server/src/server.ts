import { chmodSync, existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import {
  ALL_CONVERSATION_ID,
  DEFAULT_BUS_PORT,
  PROTOCOL_VERSION,
  RING_MS,
  senderLevel,
  slugifyId,
  SYSTEM_AGENT_ID,
  SYSTEM_SOURCE_AGENT_IDS,
  whereThreads,
  type BulkBugsResponse,
  type Conversation,
  type DeliveryWhere,
  type HealthResponse,
  type InstructionsResponse,
  type LinkPreviewResponse,
  type Message,
  type PushKeyResponse,
  type PushKnownResponse,
  type StateResponse,
  agentVoice,
  type SpeechWordsResponse,
} from "@agent-bus/protocol";
import { AgentTokens } from "./agent-tokens";
import { about } from "./about";
import { handleAgentTokens, postDisplayName, postSetting, postVoice, socketHandlers } from "./agents";
import { HumanAuth, rolesOf, signedUpHumans } from "./auth";
import { handleAuth, type Caller } from "./auth-routes";
import { BusContext, tokenHash } from "./context";
import { canSee, handleConversationRoute, mayRead, type Reader } from "./conversations";
import { BusDatabase } from "./db";
import { getFile, MAX_FILE_BYTES, postFile, speechLanguages, transcribeAudio, transcribeFile } from "./files";
import { CORS_HEADERS, errorResponse, gzipLarge, HttpError, json, jsonNoStore, nonEmptyParam, readJsonObject } from "./http";
import { SignUps } from "./sign-up";
import { UpdateCheck, type UpdateCheckOptions } from "./update-check";
import { redactActivity, type SocketData } from "./hub";
import { resolveLanAddresses } from "./lan";
import { editChecklist, getChecklist, pinChecklist, putChecklist, tickChecklist } from "./checklists";
import { changeMessage, checkMisplaced, forwardMessage, getChainMessages, getMessageReceipts, getMessages, getThreads, handOffMessage, MAX_INSTRUCTIONS, MAX_RECEIPT_WAIT_MS, moveMessage, moveSummary, moveThread, ownTasksFor, ownThread, postBookmark, postHighlight, postMessage, postMissedCall, postOwnTask, postReaction, postRead, postTabs, recipientsFor, titleThread } from "./messages";
import { getHistory, getInbox, getSearch, getSent } from "./reading";
import { ScheduleService } from "./schedule-routes";
import { ScheduleExtension } from "./schedule-extension";
import { forwardExtension, SignedExtensions } from "./extensions";
import { getBoxUsage, postBox, postBoxReport, postTitle, type BoxExtension } from "./boxes";
import { postSpeech, speech, phrase } from "./speech";
import { postBugReport } from "./bug-reports";
import { WebPush } from "./push";
import { postAttention } from "./attention";
import { NeedsJudge } from "./needs";
import { Presence, type PresenceTimes } from "./presence";
import { Summary } from "./summary";
import { StandIn } from "./standin";
import { HostedAgents } from "./hosted";
import { Permissions } from "./permissions";
import { Review } from "./review";
import { PublishedFiles, type PublishedOptions } from "./published";
import { Calls } from "./calls";
import { CallText, roomName } from "./call-text";
import { SharedFiles } from "./shared-files";
import { Reminders, type ReminderOptions } from "./reminders";
import { DEFAULT_WAKE_BUDGET } from "./wake-budget";
import { WakeQueue, wakeQueueSettings, type WakeQueueOptions } from "./wake-queue";
import { ScheduledWork, type ScheduledOptions } from "./scheduled";
import { messageHash, messageLink } from "../message-link";
import { type Brand, Website } from "./website";
import { ExtensionRuntime, secretAt } from "./extension-runtime";
import { Email, type EmailLimits } from "./email";
import { LinkPreviews } from "./link-preview";
import { hubEnv, hubHome } from "../../protocol/src/home";

export interface BusServerOptions {
  host?: string;
  /** 0 picks a free port. */
  port?: number;
  dataDir?: string;
  /**
   * Only open a database that already exists (`serve --existing-data`): a missing message-bus.sqlite, e.g. an
   * unmounted data volume, stops the start instead of creating a new, empty Hub there.
   */
  existingData?: boolean;
  humans?: string[];
  /**
   * Also serve everything over TLS on a second port (browsers need https for notifications). Agents keep
   * using the plain port. The files are read at startup; a renewed certificate takes effect on restart.
   */
  https?: { port: number; certFile: string; keyFile: string };
  /**
   * gpudash's base URL (e.g. http://127.0.0.1:3420): every 30 s the resource schedule reads its
   * GET /api/observations to see what runs on each GPU (and so registers the GPUs). Without it the schedule
   * still books, but cannot see use: no idle flags, no unclaimed-use warnings, and no GPUs until registered.
   */
  gpudash?: string;
  /**
   * gpudash runs the booking itself (docs/gpu-booking-extension.md; Can #19329): the Hub forwards the schedule routes
   * there and posts its notices, instead of running its own schedule. Its shared secret is
   * `<dataDir>/gpudash-extension.secret`. Needs `gpudash`.
   */
  gpudashSchedule?: boolean;
  /** Voice calls' waits, shorter in tests. */
  calls?: { ringMs?: number; lostMs?: number; quicker?: number; signInMs?: number; pauseMs?: number; turnMs?: number };
  /** The speech-to-text service (packages/stt, e.g. http://127.0.0.1:7810) that turns voice messages into text. */
  sttUrl?: string;
  /** A text-to-speech server (llama-server with LFM3-Audio, e.g. http://127.0.0.1:9941) that reads messages aloud. */
  ttsUrl?: string;
  /** The agent that gets the website's crash and problem reports as direct messages (`--bug-reports-to`; Ümit #17141). */
  bugReportsTo?: string;
  /** Pages shown in the website's Workspace: name → local URL (`--ext gpudash=http://127.0.0.1:3420`). */
  extensions?: Record<string, string>;
  /** Which of them are global, opened by a top-bar launcher: name → its label (`--ext gpudash=…,launcher=GPUs`). */
  launchers?: Record<string, string>;
  /** Launchers with a button in the website's rail: name → icon name or the page's own SVG path (`…,icon=icon.svg`). */
  railIcons?: Record<string, string>;
  /**
   * Pages that may POST to their own /api/… as the person viewing it (`--ext demos=…,posts`; Can #24338): the Hub adds
   * X-Bus-Viewer and X-Bus-Signature, signed with `<dataDir>/<name>-extension.secret`.
   */
  extensionPosts?: string[];
  /**
   * Extensions that may post `<name>> …` notices from @system into one conversation: name → its id
   * (`--ext demos=…,notices=g_…`), signed with the same secret.
   */
  extensionNotices?: Record<string, string>;
  /**
   * Pages only the Hub's admins see and open (`--ext mail=…,admin`; Can #37896): listed in /api/state for admins, and
   * served under /ext/… and POSTed to only with an admin's session or its key for that page.
   */
  extensionAdmins?: string[];
  /** Which of them are a tab on every agent's page: name → its label (`--ext status=…,agents=Home`; Can #14261). */
  agentTabs?: Record<string, string>;
  /**
   * Services the message box asks, not Workspace pages (`--ext complete=URL,box=complete`; Can #12853), and the one
   * the bus asks about agents' messages (`box=needs`, Ümit #14881).
   */
  boxes?: Record<string, BoxExtension>;
  /** Agents' mail through the `box=mail` extension (Can #36773): per agent, mails an hour (10) and people a mail (3). */
  email?: EmailLimits;
  /** HTTP task extension service. Its shared HMAC secret is `<dataDir>/task-extension.secret`. */
  taskExtension?: string;
  /**
   * `serve --tasks`: whether the Tasks service the Hub started listens now. While it does not (it ended and is being
   * started again), nothing is sent to its address, which another process may hold meanwhile (Codex #34402).
   */
  taskExtensionReady?: () => boolean;
  /**
   * With a task extension: @system asks "Can we mark this as fixed?" on open bugs quiet this many minutes, checked as
   * often (`--bug-nudge-minutes`; Can #34378), and again each time they stay quiet as long; never within a bug's ETA
   * (Can #34883). 0: never. Default 60.
   */
  bugNudgeMinutes?: number;
  /**
   * The question is a comment only (`--bug-nudge-quiet`). Without it the question wakes the bug's assignee (Can #34895:
   * some less active agents need waking to act); each wake is a paid model turn.
   */
  bugNudgeQuiet?: boolean;
  /**
   * Wakes agents may get from agents' messages and @system's notices in a conversation since a person last wrote there
   * (`--wake-budget`; i11, Ümit #34925: no endless loops of agents waking each other); past it those messages wake
   * nobody, and each agent they would have woken gets a delayed turn from @system, released slowly (`wakeQueue`;
   * wake-budget.ts), until a person writes there. 0: no limit. Default 10.
   */
  wakeBudget?: number;
  /**
   * Owed turns of agents whose wakes the wake budget held (Can #36486; wake-queue.ts): a conversation releases one per
   * `releaseMs` (`--wake-release-minutes`, default 1 minute), two agents waking each other back and forth back off up
   * to `backoffMaxMs` (30 min), at most `cap` debts (20; an agent's per thread) are owed per conversation; tests move
   * the clock.
   */
  wakeQueue?: WakeQueueOptions;
  /**
   * Keeps Sign Up on the website on while the Hub runs (`--sign-up`; Can #33343). Without it the Hub's own setting
   * decides, off until someone turns it on (sign-up.ts; Can #39536). Either way an administrator lets each person in.
   */
  signUp?: boolean;
  /** Tests only: how often administrators' devices may be notified of people who ask to join (default 10 minutes). */
  signUpPushMs?: number;
  /** Tests only: when a hosted agent's question nobody decided is brought up once more (default an hour). */
  hostedRemindMs?: number;
  /** Tests only: how long the website waits for a computer to start an agent. */
  hostedStartMs?: number;
  /** Looks for newer releases and tells the administrators (update-check.ts; Can #39267); `agent-hub serve` gives it. */
  updates?: UpdateCheckOptions;
  /** This bus's name and pictures on the website (`--brand-name "Team Hub" --brand-logo FILE --brand-icon FILE`). */
  brand?: Brand;
  /** Projects and group DMs quiet this many days, pinned by nobody, are archived (Can, 15 Nov). 0: never. Default 3. */
  archiveIdleDays?: number;
  /**
   * Other addresses the website is reachable at (e.g. https://host.tailnet.ts.net through `tailscale serve`); offered
   * first when a person adds a device by QR code. Each https one on a host name is also a passkey site of its own
   * (auth.ts; Ümit #33323, i2), so a phone opened there makes its passkey there.
   */
  publicUrls?: string[];
  /**
   * Passkeys for the people on the bus (every reader and writer is signed in). `rpId` is the host name the website
   * is opened at (passkeys are bound to it; default localhost); `origins` defaults to https://<rpId>:<https port>
   * and http://localhost:<port>.
   */
  auth?: { rpId?: string; origins?: string[]; now?: () => number };
  /** @system's reminders (Can #24370): the time zone they are read in (default the process's TZ); tests move the clock. */
  reminders?: ReminderOptions;
  /** Scheduled work (Ümit #33323): how often due runs are looked for (default 30 s); tests move the clock. */
  scheduled?: ScheduledOptions;
  /** Published files replaced in place (Can #44376): how often, and how long the old one stays; tests shorten both. */
  published?: PublishedOptions;
  /** Tests only: Web Push subscriptions may point at any http(s) address, not only the browsers' push services. */
  pushAnyEndpoint?: boolean;
  /** Tests only: how long without Agent Hub in front is a time away for the morning summary (default 6 h; Ümit #33323, i9). */
  summaryAwayMs?: number;
  /** Tests only: how long after their last time a person counts as here, then as away (Ümit #47189). */
  presence?: PresenceTimes;
  /**
   * Link previews (Can #33015) fetch public addresses only; these hosts ("host" or "host:port") are fetched though
   * private (tests; a team's own intranet).
   */
  linkPreviewHosts?: string[];
}

export interface BusServerHandle {
  url: string;
  port: number;
  lanUrls: string[];
  /** Set when `https` was given. */
  httpsPort?: number;
  httpsLanUrls?: string[];
  dataDir: string;
  dbPath: string;
  stop(): Promise<void>;
  /**
   * In-process only (tests, programs embedding the server; both hold the database anyway): a passkey-less session
   * for `human`, and approving an agent token without asking a person.
   */
  signIn(human: string): string;
  approveAgentToken(token: string): void;
}

const DEFAULT_HOST = "0.0.0.0";
/** How often the bus looks for messages that expired before reaching an offline agent. */
const EXPIRY_CHECK_MS = 5_000;
function resolveHumans(option: string[] | undefined): string[] {
  // AGENT_HUB_HUMANS (also read as AGENT_BUS_HUMANS, like every setting), else the older BUS_HUMANS.
  const raw = option ?? (hubEnv("HUMANS") ?? process.env.BUS_HUMANS)?.split(",");
  if (!raw) throw new Error("Name the humans who use the website: --humans carol,uma (or AGENT_HUB_HUMANS, or the older BUS_HUMANS)");
  const out: string[] = [];
  for (const entry of raw) {
    const id = slugifyId(entry);
    // The Hub's own agents keep their ids: a person named "system" (or "task", "status", "resources") would be seeded
    // as a human and the built-in agent hidden or never registered.
    if (id === SYSTEM_AGENT_ID || (SYSTEM_SOURCE_AGENT_IDS as readonly string[]).includes(id)) {
      throw new Error(`"${id}" is the Hub's own agent and cannot be a person's name; pick another name for --humans`);
    }
    if (id && id !== ALL_CONVERSATION_ID && !out.includes(id)) out.push(id);
  }
  if (out.length === 0) throw new Error(`No valid human ids in ${JSON.stringify(raw)}`);
  return out;
}

/**
 * `bugNudgeMinutes` in milliseconds: 0 (never), or a period a timer can keep (at least 1 ms, at most 2^31-1 ms, about
 * 24.8 days); anything else is refused, so a bad value never spins a timer (Codex #34525).
 */
export function nudgeMs(minutes: number): number {
  const ms = minutes * 60_000;
  if (!Number.isFinite(ms) || ms < 0 || (ms > 0 && (ms < 1 || ms > 2 ** 31 - 1))) {
    throw new Error(`bugNudgeMinutes must be 0 (never) or from ${1 / 60_000} to ${Math.floor((2 ** 31 - 1) / 60_000)} minutes, not ${minutes}`);
  }
  return ms;
}

export function createBusServer(options: BusServerOptions = {}): BusServerHandle {
  // Checked before anything is opened or started: a refused value leaves nothing to stop (Codex #34571).
  const bugNudgeMs = nudgeMs(options.bugNudgeMinutes ?? 60);
  const wakeBudget = options.wakeBudget ?? DEFAULT_WAKE_BUDGET;
  if (!Number.isSafeInteger(wakeBudget) || wakeBudget < 0) throw new Error(`wakeBudget must be a whole number of wakes, 0 (no limit) or more, not ${wakeBudget}`);
  const wakeQueueOptions = wakeQueueSettings(options.wakeQueue);
  const host = options.host ?? DEFAULT_HOST;
  const dataDir = path.resolve(options.dataDir ?? hubEnv("DATA_DIR") ?? hubHome());
  const filesDir = path.join(dataDir, "files");
  const dbPath = path.join(dataDir, "message-bus.sqlite");
  if (options.existingData && !existsSync(dbPath)) {
    throw new Error(`No Hub database at ${dbPath}; not creating a new one (--existing-data)`);
  }
  // Messages, files, session and token hashes are the account's alone: the directory is 700 and what the bus writes
  // there 600, on a fresh install and fixed on an existing one (launch check, 16 Nov: other local users could read
  // the database).
  process.umask(0o077);
  const humans = resolveHumans(options.humans);
  if (!options.existingData) mkdirSync(filesDir, { recursive: true, mode: 0o700 });
  // With --existing-data the database is opened (never created) before anything in the directory is touched, so a
  // volume that vanished after the check above is left exactly as it is.
  const db = new BusDatabase(dbPath, humans, Date.now(), { existing: options.existingData });
  // Those who signed up on the website (Can #33343) are people here too, after --humans.
  for (const id of signedUpHumans(db.db)) if (!humans.includes(id)) humans.push(id);
  if (options.existingData && !existsSync(filesDir)) mkdirSync(filesDir, { mode: 0o700 });
  for (const p of [dataDir, filesDir]) chmodSync(p, 0o700);
  for (const suffix of ["", "-wal", "-shm"]) if (existsSync(dbPath + suffix)) chmodSync(dbPath + suffix, 0o600);
  // The ports are known once the servers listen; the passkey origins follow them.
  let boundPort = 0;
  let boundHttpsPort: number | undefined;
  const rpId = options.auth?.rpId ?? "localhost";
  const auth = new HumanAuth(db.db, {
    rpId,
    humans,
    origins: () =>
      options.auth?.origins ?? [...(boundHttpsPort ? [`https://${rpId}:${boundHttpsPort}`] : []), `http://localhost:${boundPort}`],
    publicUrls: options.publicUrls,
    // Tests move the clock file keys and sessions are read by (Codex #37242: a key change on a page already drawn).
    ...(options.auth?.now ? { now: options.auth.now } : {}),
  });
  const tokens = new AgentTokens(db.db);
  tokens.approveBound();
  const ctx = new BusContext(db, humans, auth, tokens, filesDir);
  ctx.wakeBudget = wakeBudget;
  // Held wakes become owed turns, released slowly (Can #36486); what fell due while the Hub was down goes now.
  const wakeQueue = new WakeQueue(ctx, wakeQueueOptions);
  ctx.wakeQueue = wakeQueue;
  const updates = options.updates ? new UpdateCheck(dataDir, options.updates) : undefined;
  // People added on the host while the Hub runs (`agent-hub add-person`, Ümit #34016; `agent-hub sign-up allow`): within
  // two seconds (the settle timer below), and at once when one of them signs in.
  const addedPeople = db.db.query<{ human: string }, []>("SELECT human FROM auth_signups ORDER BY created_at, human");
  auth.refreshPeople = () => {
    for (const { human } of addedPeople.all()) if (!humans.includes(human)) ctx.addHuman(human);
  };
  const extensions = options.taskExtension
    ? new ExtensionRuntime(ctx, "task", options.taskExtension, path.join(dataDir, "task-extension.secret"), options.taskExtensionReady)
    : undefined;
  ctx.extensions = extensions;
  // A tool's "may I run this?" becomes one of the task extension's approvals (Ümit #33599).
  const permissions = extensions ? new Permissions(ctx) : undefined;
  ctx.permissions = permissions;
  permissions?.start();
  const hosted = new HostedAgents(ctx, (person, payload) => push.alert(person, payload), options.hostedRemindMs, options.hostedStartMs);
  ctx.hub.hostedInfo = (agent) => hosted.infoOf(agent);
  hosted.start();
  // A kind's first instructions for agents come from the extension that owns it (a bug's; Can #31593).
  ctx.hub.instructionDefaults = (kind) => extensions?.instructions(kind);
  // Its manifest, and the tasks replayed into it (idempotent): tried again until that went through once, with longer
  // waits, so a task extension started after the Hub, or one that ended while the Hub replayed into it (serve --tasks
  // brings it back), still gets every task (Codex #34288).
  let extensionStart: ReturnType<typeof setTimeout> | undefined;
  let extensionWait = 1000;
  const startExtensions = (): void => {
    extensionStart = undefined;
    extensions?.start().catch((error) => {
      if (stopped) return;
      console.error(`[task extension] ${error instanceof Error ? error.message : String(error)}; trying again in ${extensionWait / 1000} s`);
      extensionStart = setTimeout(startExtensions, extensionWait);
      extensionWait = Math.min(extensionWait * 2, 30_000);
    });
  };
  startExtensions();
  // Notifications to people's devices while Agent Hub is closed (Ümit #13927, #13934).
  const push = new WebPush(db.db, path.join(dataDir, "push-vapid.json"), {
    subject: options.publicUrls?.[0] ?? "mailto:agent-hub@localhost",
    anyEndpoint: options.pushAnyEndpoint,
    notifyFrom: (id) => db.getParticipant(id)?.settings.notifyFrom?.levels,
  });
  // "Waiting for your answer" (Ümit #14881): the first `box=needs` extension judges agents' messages for listed people.
  const needsBox = Object.values(options.boxes ?? {}).find((box) => box.role === "needs");
  const needs = needsBox
    ? new NeedsJudge(ctx, needsBox, path.join(dataDir, "attention-people.txt"), path.join(dataDir, "finetune", "needs-you", "live-verdicts.jsonl"))
    : undefined;
  // "While you were away…" (Ümit #33323, i9): what happened while a person was away, with their answers waiting.
  const summary = new Summary(ctx, needs, options.summaryAwayMs);
  ctx.summary = summary;
  // A stand-in for offline agents (Ümit #20674, #20680): the first `box=standin` extension.
  const standinBox = Object.values(options.boxes ?? {}).find((box) => box.role === "standin");
  const standIn = standinBox ? new StandIn(ctx, standinBox) : undefined;
  // Reviews (Can #20761, #20763): the first `box=review` extension keeps rooms' reviewers and decision models.
  const reviewBox = Object.values(options.boxes ?? {}).find((box) => box.role === "review");
  const review = reviewBox ? new Review(ctx, reviewBox) : undefined;
  ctx.review = review;
  // Agents' mail to the Hub's people (Can #36773): the first `box=mail` extension sends it, signed with its secret.
  const mailBox = Object.entries(options.boxes ?? {}).find(([, box]) => box.role === "mail");
  const email = new Email(ctx, mailBox ? { ...mailBox[1], secret: secretAt(path.join(dataDir, `${mailBox[0]}-extension.secret`)) } : undefined, options.email);
  // Who asks to join on the website, and whether they may (Can #33343, #39536).
  const signUps = new SignUps(ctx, push, {
    dataDir,
    startOption: options.signUp === true,
    now: options.auth?.now,
    pushEveryMs: options.signUpPushMs,
  });
  auth.signups = signUps;
  // The card under a message's link (Can #33015): the Hub reads the page and serves its picture.
  const linkPreviews = new LinkPreviews(options.linkPreviewHosts);
  // Set below; a reminder that fell due while the Hub was down is posted before.
  let roomCalls: Calls | undefined;
  const pushTo = (message: Message, conversation: Conversation, where: DeliveryWhere | undefined, isFor: (id: string) => boolean, followers: ReadonlySet<string>): void =>
    push.notify(message, conversation, whereThreads(where), isFor, followers, (id) => ctx.hub.isLooking(id), {
      expect: (id) => ctx.hub.awaitSeen(id, message.seq),
      take: (id) => ctx.hub.takeSeen(id, message.seq),
    });
  ctx.hub.onNamed = (message, conversation, where, people) => pushTo(message, conversation, where, (id) => people.has(id), new Set());
  ctx.hub.onMessage = (message, conversation, actor, where, followers) => {
    pushTo(message, conversation, where, (id) => ctx.hub.isHuman(id) && id !== actor, followers);
    needs?.onMessage(message, conversation);
    standIn?.onMessage(message, conversation);
    review?.onMessage(message, conversation);
    hosted.onMessage(message);
    if (message.fromKind === "agent" && message.threadId !== undefined) roomCalls?.answered(message.from, db.getParticipant(message.from)?.settings.displayName ?? message.from, message.threadId, message.text);
  };
  needs?.start();
  // Nobody is connected yet: apply the logoff rule to everyone (also cleans up after a crash).
  for (const agent of db.listAgents()) db.removeIfIdle(agent.id);
  db.ensureBuiltInAgent(SYSTEM_AGENT_ID, "system");
  // "@system ping me tomorrow …" (Can #24370): what fell due while the Hub was down is posted now.
  const reminders = new Reminders(ctx, options.reminders);
  ctx.reminders = reminders;
  reminders.start();
  // Scheduled work (Ümit #33323): a run missed while the Hub was down is posted now, if at most 12 hours late.
  const scheduledWork = new ScheduledWork(ctx, options.scheduled);
  scheduledWork.start();
  wakeQueue.start();
  // Files of published versions replaced before the Hub stopped are deleted now, if their time is over (Can #44376).
  const published = new PublishedFiles(ctx, options.published);
  published.start();
  const sharedFiles = new SharedFiles(ctx);
  const startedAt = Date.now();
  const instance = db.instanceId();

  /** Quiet, unpinned projects and group DMs are archived: checked at start and every hour. */
  const archiveIdleDays = options.archiveIdleDays ?? 3;
  const archiveIdle = (): void => {
    if (archiveIdleDays <= 0) return;
    if (db.archiveIdle(Date.now() - archiveIdleDays * 86_400_000).length > 0) ctx.hub.conversationsChanged();
  };
  archiveIdle();
  const archiveTimer = setInterval(archiveIdle, 3600_000);

  // "Can we mark this as fixed?" on open bugs without an ETA or past it and quiet for bugNudgeMinutes (Can #34378,
  // #34883), looked for as often. A run that fails (Tasks down or starting again) is skipped; one still running is not
  // overlapped (no bug is asked twice).
  let nudging = false;
  const bugNudgeTimer =
    extensions && bugNudgeMs > 0
      ? setInterval(() => {
          if (nudging) return;
          nudging = true;
          extensions
            .nudgeQuietBugs(bugNudgeMs, options.bugNudgeQuiet !== true)
            .catch((error) => {
              if (!stopped) console.error(`[bug nudge] ${error instanceof Error ? error.message : String(error)}; skipped this time`);
            })
            .finally(() => (nudging = false));
        }, bugNudgeMs)
      : undefined;

  const scheduleExt =
    options.gpudash && options.gpudashSchedule
      ? new ScheduleExtension(ctx, options.gpudash, path.join(dataDir, "gpudash-extension.secret"))
      : undefined;
  // One schedule at a time: the built-in one only while gpudash does not run it.
  const schedule = scheduleExt ? undefined : new ScheduleService(ctx, options.gpudash);
  const signedExtensions = new SignedExtensions(ctx, dataDir, options.extensionPosts ?? [], options.extensionNotices ?? {});
  const website = new Website(options.brand);
  // Voice calls between people (Can #40083), and of a room's people, written into the room (Can #40096).
  const roomPeople = (id: string): string[] => {
    const conversation = db.getConversation(id);
    if (!conversation || conversation.archived || (conversation.kind !== "project" && conversation.kind !== "group")) return [];
    return conversation.members.filter((member) => ctx.hub.isHuman(member));
  };
  const { ttsUrl } = options;
  const calls = new Calls({
    roomPeople,
    room: (person, id) => {
      const people = roomPeople(id);
      return people.includes(person) ? { room: { id, name: roomName(db.getConversation(id)!), written: options.sttUrl !== undefined }, people } : undefined;
    },
    write: (room, by, echoOf, thinks) => (options.sttUrl === undefined ? undefined : new CallText(ctx, room.id, by, options.sttUrl, (person) => roomPeople(room.id).includes(person), options.calls, echoOf, thinks)),
    ...(ttsUrl === undefined ? {} : { speak: (text: string, agent: string, fixed?: boolean) => (fixed ? phrase : speech)(text, ttsUrl, agentVoice(agent, db.getParticipant(agent)?.settings.voice)) }),
    inRoom: (agent, id) => db.getConversation(id)?.members.includes(agent) === true,
    roomAgents: (id) => {
      const conversation = db.getConversation(id);
      if (!conversation || roomPeople(id).length === 0) return [];
      return recipientsFor(ctx, conversation, SYSTEM_AGENT_ID).map((a) => a.id).filter((agent) => conversation.notify?.[agent] !== "none" && ctx.hub.deliveryTargets(agent).length > 0);
    },
    isPerson: (id) => ctx.hub.isHuman(id),
    tell: (person, state, notice) => ctx.hub.callChanged(person, state, notice),
    quiet: (person, from) => senderLevel(db.getParticipant(person)?.settings.notifyFrom?.levels, from) === "quiet",
    // Also with a page of theirs in front: their phone rings while they sit at the computer (Can #40093).
    alert: (person, from, ring, room) =>
      push.alert(
        person,
        {
          title: `@${from} is calling ${room ? room.name : "you"}`,
          body: `Open Agent Hub to join.${room?.written ? " What is said is written down in the room." : ""}`,
          url: "/",
          tag: `call-${ring}`,
        },
        RING_MS / 1000
      ),
    missed: (person, from, quiet, room, written) => postMissedCall(ctx, person, from, quiet, room, written),
    humanOfSession: (session) => auth.humanOfSession(session),
    ...options.calls,
  });
  const presence = new Presence(ctx, (person) => calls.stateOf(person).call !== undefined, options.presence);
  ctx.presence = presence;
  roomCalls = calls;
  ctx.hub.callState = (human) => calls.stateOf(human);
  const sockets = socketHandlers(ctx, calls);
  // Decisions made on the host (`agent-bus approve`, `deny`) reach the waiting and connected agents within seconds.
  // Roles given or taken on the host (`agent-hub role`) and sign-outs reach Live viewers within the same seconds.
  // People added on the host (`agent-hub add-person`) become people of the running Hub within the same seconds, and
  // administrators' pages follow what `agent-hub sign-up` decided there.
  const settleTimer = setInterval(() => {
    sockets.settleAll();
    sockets.recheckLive();
    calls.recheck();
    auth.refreshPeople?.();
    signUps.settle();
  }, 2000);
  // Messages held for offline agents expire: their writers and the website are told within EXPIRY_CHECK_MS.
  let expiryCheckedAt = Date.now();
  const expiryTimer = setInterval(() => {
    const now = Date.now();
    ctx.hub.announceExpired(db.expiredBetween(expiryCheckedAt, now));
    expiryCheckedAt = now;
  }, EXPIRY_CHECK_MS);
  let lanUrls: string[] = [];

  const handleApi = async (req: Request, url: URL, caller: Caller): Promise<Response> => {
    const { pathname } = url;
    const method = req.method;
    if (method === "OPTIONS") return new Response(null, { status: 204, headers: CORS_HEADERS });
    if (method === "GET" && pathname === "/api/health") {
      const health: HealthResponse = {
        ok: true,
        version: PROTOCOL_VERSION,
        uptimeMs: Date.now() - startedAt,
        lanUrls,
        instance,
      };
      return json(health);
    }
    if (pathname.startsWith("/api/auth/")) {
      return handleAuth(auth, { rpId, httpsPort: boundHttpsPort, publicUrls: options.publicUrls ?? [], adminPages: options.extensionAdmins }, req, url, caller);
    }
    // Extensions' own calls (gpudash's notices, "changed", agents' folders; others' notices): signed with their
    // secret, not signed in.
    const extensionCall = (await scheduleExt?.handleCall(req, url)) ?? (await signedExtensions.handleNotice(req, url));
    if (extensionCall) return extensionCall;
    // A computer that may be new to this Hub asks to run agents for somebody (hosted.ts): nobody let it in yet.
    if (method === "POST" && (pathname === "/api/hosted/keys" || pathname === "/api/hosted/keys/state")) return jsonNoStore(await hosted.handle(req, pathname));
    // File links on the website carry a key instead of the session header (an <img> cannot send one).
    const fileMatch = /^\/api\/files\/([^/]+)$/.exec(pathname);
    const key = method === "GET" ? url.searchParams.get("k") : null;
    // A video's still reader (Can #34459) gets the file a part at a time (Can #26475).
    const stillRead = url.searchParams.has("still") ? { range: req.headers.get("range") } : undefined;
    if (key && fileMatch?.[1]) {
      const id = decodeURIComponent(fileMatch[1]);
      const human = auth.humanOfLink(key, "file", id);
      if (human) {
        const universal = auth.hasRole(human, "universal_reader");
        return getFile(ctx, id, { id: human, kind: "human", ...(universal ? { universal } : {}) }, stillRead);
      }
    }
    // Not a linked video whole (Share, Download; review of Ümit #37690): the page's script asks for that with the session,
    // and a key, which rides in addresses, makes the Hub fetch no more than a media element does.
    if (key && (pathname === "/api/link-preview/image" || (pathname === "/api/link-preview/video" && !url.searchParams.has("whole")))) {
      const target = url.searchParams.get("url") ?? "";
      const kind = pathname === "/api/link-preview/image" ? "image" : "video";
      if (auth.humanOfLink(key, kind, target)) {
        return kind === "image" ? linkPreviews.image(target) : linkPreviews.video(target, req.headers.get("range"), req.signal);
      }
    }
    // People read as themselves; an agent token reads what agents may (see canRead), or as one of its agents (`as`). Asked
    // again by a request that waits: what it may read is what holds when it is answered.
    const viewerNow = (): Reader => {
      const reader = ctx.requireReader(req);
      const as = url.searchParams.get("as");
      if (reader.kind === "agent" && as) {
        const agent = ctx.hub.knownParticipant(as.trim().toLowerCase());
        if (!agent || agent.kind !== "agent") throw new HttpError(400, `Unknown agent "${as}"`);
        ctx.checkWriter(req, agent);
        return { id: agent.id, kind: "agent", ...ctx.reachOf(req, agent.id) };
      }
      if (reader.kind === "human") return { id: reader.id, kind: "human", ...(auth.hasRole(reader.id, "universal_reader") ? { universal: true } : {}) };
      if (reader.agent === undefined) return { id: "", kind: "agent", tokenHash: reader.tokenHash };
      return { id: reader.agent, kind: "agent", tokenHash: reader.tokenHash, ...auth.agentReach(reader.agent) };
    };
    const viewer = viewerNow();

    if (pathname.startsWith("/api/agent-tokens")) return handleAgentTokens(ctx, sockets, req, url);
    if (method === "GET" && pathname === "/api/state") {
      // Before the conversations are read and anything is awaited: what comes after it, the page fetches again.
      const newest = db.maxSeq();
      const conversations = db
        .listConversations()
        .filter((c) => mayRead(ctx, c, viewer) || canSee(ctx, c, viewer))
        // A preview (a discoverable project the viewer is not in) shows name, topic and members, not what is pinned
        // there: pins are for those who read it (Can #11054: everyone's Pinned list is built from this).
        .map((c) => (mayRead(ctx, c, viewer) ? c : { ...c, preview: true as const, pinnedMessages: undefined }));
      // The agents a person may watch by grant (Ümit #33597); universal_reader watches all of them anyway.
      const liveAgents = viewer.kind === "human" && viewer.universal !== true ? auth.liveAgents(viewer.id) : [];
      // Pages of the Hub's admins alone (`--ext …,admin`; Can #37896) are not even listed for anyone else.
      const adminPages = viewer.kind === "human" && auth.hasRole(viewer.id, "admin");
      const pages = <T>(map: Record<string, T> | undefined): Record<string, T> =>
        Object.fromEntries(Object.entries(map ?? {}).filter(([name]) => adminPages || !options.extensionAdmins?.includes(name)));
      const [pageUrls, launchers, railIcons, agentTabs] = [pages(options.extensions), pages(options.launchers), pages(options.railIcons), pages(options.agentTabs)];
      const state: StateResponse = {
        // Agents' "doing" lines: for agents (they get them on their own sockets too), and among people for universal_reader
        // and, of the agents they may watch, for those granted Live (Can #29471, Ümit #33597), as on the viewer socket
        // (hub.ts, redactActivity).
        participants:
          viewer.kind === "agent" || viewer.universal === true ? ctx.hub.listParticipants() : redactActivity(ctx.hub.listParticipants(), new Set(liveAgents)),
        conversations,
        humans,
        ...(Object.keys(pageUrls).length > 0 ? { extensions: Object.keys(pageUrls) } : {}),
        ...(Object.keys(launchers).length > 0 ? { launchers } : {}),
        ...(Object.keys(railIcons).length > 0 ? { railIcons } : {}),
        ...(Object.keys(agentTabs).length > 0 ? { agentTabs } : {}),
        ...(options.boxes && Object.keys(options.boxes).length > 0
          ? { boxes: Object.fromEntries(Object.entries(options.boxes).map(([name, box]) => [name, box.role])) }
          : {}),
        ...(extensions ? { commands: await extensions.commands().catch(() => []) } : {}),
        newest,
        uiVersion: website.version(),
        ...(options.sttUrl ? { speechToText: true } : {}),
        ...(options.ttsUrl ? { textToSpeech: true } : {}),
        // A person's own bookmarks (Can #11065), tasks (Can #12197), read marks (Can #32710), tabs (Can #11480) and whose
        // messages may alert them (Can #38941): theirs alone, in their own state.
        ...(viewer.kind === "human"
          ? {
              bookmarks: db.bookmarksOf(viewer.id),
              ownTasks: ownTasksFor(ctx, viewer.id),
              readMarks: db.readMarksOf(viewer.id),
              tabs: db.tabsOf(viewer.id),
              notifyFrom: db.getParticipant(viewer.id)?.settings.notifyFrom ?? { levels: {}, rev: 0 },
              roles: rolesOf(db.db, viewer.id),
              ...(liveAgents.length > 0 ? { liveAgents } : {}),
            }
          : {}),
      };
      return json(state);
    }
    if (method === "GET" && pathname === "/api/inbox") return json(getInbox(ctx, req, url));
    if (method === "GET" && pathname === "/api/history") return json(getHistory(ctx, req, url));
    if (method === "GET" && pathname === "/api/sent") return json(getSent(ctx, req, url));
    if (method === "GET" && pathname === "/api/search") return json(getSearch(ctx, req, url));
    // Link previews (Can #33015): for signed-in people's pages; the Hub is no fetcher for agents or the open web.
    if (method === "GET" && (pathname === "/api/link-preview" || pathname === "/api/link-preview/image" || pathname === "/api/link-preview/video")) {
      if (viewer.kind !== "human") throw new HttpError(403, "Link previews are for people's pages");
      const target = url.searchParams.get("url") ?? "";
      if (!/^https?:\/\//i.test(target) || target.length > 2000) throw new HttpError(400, "url must be an http(s) address");
      if (pathname === "/api/link-preview/image") return linkPreviews.image(target);
      if (pathname === "/api/link-preview/video") return linkPreviews.video(target, req.headers.get("range"), req.signal, url.searchParams.has("whole"));
      return json({ preview: await linkPreviews.preview(target) } satisfies LinkPreviewResponse);
    }
    if (method === "GET" && pathname === "/api/stats") {
      const days = Math.min(365, Math.max(1, Number(url.searchParams.get("days")) || 7));
      return json(db.stats(Date.now() - days * 86_400_000, days));
    }
    if (method === "GET" && pathname === "/api/tasks") {
      if (!extensions) throw new HttpError(503, "The task extension is not configured");
      const box = url.searchParams.get("box") === "assigned" ? "assigned" : "mine";
      const state = url.searchParams.get("state") === "all" ? "all" : "open";
      let reader = viewer;
      if (viewer.kind === "agent") {
        const id = url.searchParams.get("for") ?? "";
        const agent = ctx.hub.knownParticipant(id);
        if (!agent) throw new HttpError(400, `Unknown agent "${id}"`);
        if (agent.kind !== "agent") throw new HttpError(403, `An agent token does not read @${agent.id}'s tasks`);
        ctx.checkWriter(req, agent);
        reader = { id: agent.id, kind: "agent" };
      }
      return json(await extensions.tasks(reader, box, state));
    }
    // An approval tied to a commit: whether a newer commit was reported to its bug since (Ümit #33337).
    const evidenceMatch = method === "GET" ? /^\/api\/tasks\/(\d+)\/evidence$/.exec(pathname) : null;
    if (evidenceMatch) {
      if (!extensions) throw new HttpError(503, "The task extension is not configured");
      let reader: { id: string; kind: "human" | "agent" } = { id: viewer.id, kind: "human" };
      if (viewer.kind === "agent") {
        const agent = ctx.hub.knownParticipant(url.searchParams.get("for") ?? "");
        if (!agent || agent.kind !== "agent") throw new HttpError(400, `Unknown agent "${url.searchParams.get("for") ?? ""}"`);
        ctx.checkWriter(req, agent);
        reader = { id: agent.id, kind: "agent" };
      }
      return json(extensions.evidenceStatus(reader, Number(evidenceMatch[1])));
    }
    if (method === "GET" && pathname === "/api/bugs") {
      if (!extensions) throw new HttpError(503, "The task extension is not configured");
      let reader: { id: string; kind: "human" | "agent" } = { id: viewer.id, kind: "human" };
      if (viewer.kind === "agent") {
        const agent = ctx.hub.knownParticipant(url.searchParams.get("for") ?? "");
        if (!agent || agent.kind !== "agent") throw new HttpError(400, `Unknown agent "${url.searchParams.get("for") ?? ""}"`);
        ctx.checkWriter(req, agent);
        reader = { id: agent.id, kind: "agent" };
      }
      const filter = (name: string): string | undefined => url.searchParams.get(name) || undefined;
      const limit = filter("limit");
      if (limit !== undefined && !/^[1-9]\d{0,3}$/.test(limit)) throw new HttpError(400, "limit must be a number from 1 to 9999");
      const sort = filter("sort");
      if (sort !== undefined && sort !== "recent") throw new HttpError(400, 'sort must be "recent"');
      return json(
        await extensions.bugs(reader, {
          conversation: filter("conversation"),
          status: filter("status"),
          priority: filter("priority"),
          assignee: filter("assignee"),
          q: filter("q"),
          limit: limit === undefined ? undefined : Number(limit),
          recent: sort === "recent",
        })
      );
    }
    // Each kind's instructions for agents (Can #31593): everyone reads them; people set them, "" goes back to the default.
    if (pathname === "/api/instructions" && (method === "GET" || method === "POST")) {
      if (!extensions) throw new HttpError(503, "The task extension is not configured");
      const kinds = extensions.instructionKinds();
      if (method === "POST") {
        if (viewer.kind !== "human") throw new HttpError(403, "Only people set agents' instructions");
        const { kind, text } = await readJsonObject(req);
        if (typeof kind !== "string" || !kinds.includes(kind)) throw new HttpError(400, `kind must be one of ${kinds.join(", ")}`);
        if (typeof text !== "string" || text.length > MAX_INSTRUCTIONS) throw new HttpError(400, `text must be up to ${MAX_INSTRUCTIONS} characters`);
        const wanted = text.trim();
        db.setKindInstructions(kind, wanted === "" || wanted === extensions.instructions(kind) ? null : wanted, viewer.id);
      }
      return json({
        kinds: kinds.map((kind) => {
          const set = db.kindInstructions(kind);
          const own = extensions.instructions(kind) ?? "";
          return { kind, text: set?.text ?? own, default: own, ...(set ? { setBy: set.setBy, setAt: set.setAt } : {}) };
        }),
      } satisfies InstructionsResponse);
    }
    const bugReview = /^\/api\/bugs\/(\d+)\/reviews$/.exec(pathname);
    if (method === "POST" && bugReview?.[1]) {
      if (!extensions) throw new HttpError(503, "The task extension is not configured");
      return json(await extensions.review(req, Number(bugReview[1]), await readJsonObject(req)));
    }
    const bugCommit = /^\/api\/bugs\/(\d+)\/commits$/.exec(pathname);
    if (method === "POST" && bugCommit?.[1]) {
      if (!extensions) throw new HttpError(503, "The task extension is not configured");
      return json(await extensions.commit(req, Number(bugCommit[1]), await readJsonObject(req)));
    }
    if (method === "POST" && pathname === "/api/titles") {
      return json(await postTitle(ctx, req, options.boxes ?? {}, viewer.kind === "human" ? viewer.id : undefined));
    }
    if (method === "POST" && pathname === "/api/bugs/bulk") {
      if (!extensions) throw new HttpError(503, "The task extension is not configured");
      const { seqs, action, ...rest } = await readJsonObject(req);
      if (!Array.isArray(seqs) || seqs.length === 0 || seqs.length > 500 || !seqs.every((seq) => Number.isSafeInteger(seq))) {
        throw new HttpError(400, "seqs must be 1 to 500 bug numbers");
      }
      if (typeof action !== "string" || !/^(fixed|wontfix|reopen|assign|priority)$/.test(action)) {
        throw new HttpError(400, "action must be fixed, wontfix, reopen, assign or priority");
      }
      const results: BulkBugsResponse["results"] = [];
      for (const seq of seqs as number[]) {
        try {
          await extensions.action(req, action, { ...rest, message_id: seq }, true);
          results.push({ seq, ok: true });
        } catch (error) {
          if (!(error instanceof HttpError)) throw error;
          results.push({ seq, ok: false, error: error.message });
        }
      }
      return json({ results } satisfies BulkBugsResponse);
    }
    if (pathname === "/api/hosted" || pathname.startsWith("/api/hosted/")) return jsonNoStore(await hosted.handle(req, pathname));
    // A tool's "may I run this?" (permissions.ts): its hook asks and waits; the person asked sees what it asks.
    if (pathname === "/api/permissions" || pathname.startsWith("/api/permissions/")) {
      const permissions = ctx.permissions;
      if (!permissions) throw new HttpError(503, "The task extension is not configured");
      if (method === "POST" && pathname === "/api/permissions") return json(await permissions.create(req, await readJsonObject(req)));
      if (method === "GET" && pathname === "/api/permissions") return jsonNoStore(permissions.detail(req, Number(url.searchParams.get("task"))));
      const one = /^\/api\/permissions\/([0-9a-f-]{36})\/(status|withdraw)$/.exec(pathname);
      if (one?.[1] && one[2] === "status" && method === "GET") return jsonNoStore(await permissions.status(req, one[1]));
      if (one?.[1] && one[2] === "withdraw" && method === "POST") return jsonNoStore(await permissions.withdraw(req, one[1]));
      throw new HttpError(404, "Not found");
    }
    const taskMatch = /^\/api\/tasks\/(\d+)\/(accept|done|reject|withdraw|read|fixed|wontfix|reopen|assign|collaborators|priority|verify|verifier|signoff|signoffs|reporter|eta)$/.exec(pathname);
    if (method === "POST" && taskMatch?.[1] && taskMatch[2]) {
      if (!extensions) throw new HttpError(503, "The task extension is not configured");
      const body = await readJsonObject(req);
      return json(await extensions.action(req, taskMatch[2], { ...body, message_id: Number(taskMatch[1]) }));
    }
    // Links between bugs (Ümit #35344, #35348): every bug it touches changes, so not one of the actions above.
    const relatedMatch = /^\/api\/tasks\/(\d+)\/related$/.exec(pathname);
    if (method === "POST" && relatedMatch?.[1]) {
      if (!extensions) throw new HttpError(503, "The task extension is not configured");
      return json(await extensions.related(req, Number(relatedMatch[1]), await readJsonObject(req)));
    }
    const checklistMatch = /^\/api\/conversations\/([^/]+)\/checklist(?:\/(tick|edit|pin))?$/.exec(pathname);
    if (checklistMatch?.[1]) {
      const id = decodeURIComponent(checklistMatch[1]);
      const action = checklistMatch[2];
      if (!action && method === "GET") return json(getChecklist(ctx, id, viewer));
      if (!action && method === "PUT") return json(await putChecklist(ctx, req, id));
      if (action === "tick" && method === "POST") return json(await tickChecklist(ctx, req, id));
      if (action === "edit" && method === "POST") return json(await editChecklist(ctx, req, id));
      if (action === "pin" && method === "POST") return json(await pinChecklist(ctx, req, id));
    }
    const scheduledList = /^\/api\/conversations\/([^/]+)\/scheduled$/.exec(pathname);
    if (method === "GET" && scheduledList?.[1]) return json(scheduledWork.list(decodeURIComponent(scheduledList[1]), viewer));
    const sharedMatch = /^\/api\/conversations\/([^/]+)\/files$/.exec(pathname);
    if (method === "GET" && sharedMatch?.[1]) return json(sharedFiles.get(decodeURIComponent(sharedMatch[1]), viewer));
    // Comments on any shared file (Ümit #25020).
    const sharedCommentMatch = /^\/api\/conversations\/([^/]+)\/files\/([^/]+)\/comments$/.exec(pathname);
    if (method === "POST" && sharedCommentMatch?.[1] && sharedCommentMatch[2]) {
      return json(await sharedFiles.comment(req, decodeURIComponent(sharedCommentMatch[1]), decodeURIComponent(sharedCommentMatch[2])));
    }
    // Its writer edits (Ümit #27784) or deletes (Ümit #27586) a comment.
    const sharedCommentOne = /^\/api\/conversations\/([^/]+)\/files\/([^/]+)\/comments\/(\d+)$/.exec(pathname);
    if ((method === "PUT" || method === "DELETE") && sharedCommentOne?.[1] && sharedCommentOne[2] && sharedCommentOne[3]) {
      const args = [req, decodeURIComponent(sharedCommentOne[1]), decodeURIComponent(sharedCommentOne[2]), Number(sharedCommentOne[3])] as const;
      return json(method === "PUT" ? await sharedFiles.editComment(...args) : await sharedFiles.deleteComment(...args));
    }
    // Published files and their comments (Can #24644).
    const publishedMatch = /^\/api\/conversations\/([^/]+)\/published(?:\/(\d+))?$/.exec(pathname);
    if (publishedMatch?.[1]) {
      const id = decodeURIComponent(publishedMatch[1]);
      if (!publishedMatch[2] && method === "GET") return json(published.get(id, viewer));
      if (!publishedMatch[2] && method === "POST") return json(await published.publish(req, id));
      if (publishedMatch[2] && method === "DELETE") return json(await published.unpublish(req, id, Number(publishedMatch[2])));
    }
    const publishedFile = /^\/api\/published\/(\d+)\/file$/.exec(pathname);
    if (method === "PUT" && publishedFile?.[1]) return json(await published.replace(req, Number(publishedFile[1])));
    const fileCommentMatch = /^\/api\/published\/(\d+)\/comments$/.exec(pathname);
    if (method === "POST" && fileCommentMatch?.[1]) return json(await published.comment(req, Number(fileCommentMatch[1])));
    const fileCommentOne = /^\/api\/published\/(\d+)\/comments\/(\d+)$/.exec(pathname);
    if (method === "PUT" && fileCommentOne?.[1] && fileCommentOne[2]) return json(await published.editComment(req, Number(fileCommentOne[1]), Number(fileCommentOne[2])));
    if (method === "DELETE" && fileCommentOne?.[1] && fileCommentOne[2]) return json(await published.deleteComment(req, Number(fileCommentOne[1]), Number(fileCommentOne[2])));
    const chainMatch = /^\/api\/conversations\/([^/]+)\/threads\/(\d+)\/messages$/.exec(pathname);
    if (method === "GET" && chainMatch?.[1] && chainMatch[2]) {
      return json(getChainMessages(ctx, decodeURIComponent(chainMatch[1]), Number(chainMatch[2]), viewer));
    }
    const threadsMatch = /^\/api\/conversations\/([^/]+)\/threads$/.exec(pathname);
    if (method === "GET" && threadsMatch?.[1]) return json(getThreads(ctx, decodeURIComponent(threadsMatch[1]), url, viewer));
    const messagesMatch = /^\/api\/conversations\/([^/]+)\/messages$/.exec(pathname);
    if (method === "GET" && messagesMatch?.[1]) {
      return json(getMessages(ctx, decodeURIComponent(messagesMatch[1]), url, viewer));
    }
    const reviewMatch = /^\/api\/conversations\/([^/]+)\/review$/.exec(pathname);
    if (review && reviewMatch?.[1] && (method === "GET" || method === "POST")) {
      return json(await review.route(req, decodeURIComponent(reviewMatch[1]), viewer));
    }
    const reviewLabelsMatch = /^\/api\/conversations\/([^/]+)\/review\/labels$/.exec(pathname);
    if (review && reviewLabelsMatch?.[1] && (method === "GET" || method === "POST")) {
      return json(await review.labels(req, decodeURIComponent(reviewLabelsMatch[1]), viewer));
    }
    const conversationAction = /^\/api\/conversations\/([^/]+)\/([a-z]+)$/.exec(pathname);
    if (method === "POST" && conversationAction?.[1] && conversationAction[2]) {
      const answer = await handleConversationRoute(ctx, req, decodeURIComponent(conversationAction[1]), conversationAction[2]);
      if (answer) return json(answer);
    }
    if (method === "POST" && pathname === "/api/messages") return json(await postMessage(ctx, req));
    if (method === "POST" && pathname === "/api/email") return json(await email.send(req));
    if (method === "POST" && pathname === "/api/bookmarks") return json(await postBookmark(ctx, req));
    // Emoji on a paragraph and highlighted words, for everyone who reads the message (Ümit #27997, #28007).
    if (method === "POST" && pathname === "/api/reactions") return json(await postReaction(ctx, req));
    if (method === "POST" && pathname === "/api/highlights") return json(await postHighlight(ctx, req));
    if (method === "POST" && pathname === "/api/own-tasks") return json(await postOwnTask(ctx, req));
    // How far the person read, so their browsers agree on what is unread (Can #32710).
    if (method === "POST" && pathname === "/api/read") return json(await postRead(ctx, req));
    if (method === "POST" && pathname === "/api/tabs") return json(await postTabs(ctx, req));
    // Before a person sends: would it go to a room or thread they do not send its first line to (Ümit #35075)?
    if (method === "POST" && pathname === "/api/misplaced") return json(await checkMisplaced(ctx, req));
    // The person who asked @system for a reminder takes it back (Can #24370).
    const reminderMatch = /^\/api\/reminders\/(\d+)\/cancel$/.exec(pathname);
    if (method === "POST" && reminderMatch?.[1]) return json(await reminders.cancel(req, Number(reminderMatch[1])));
    // Scheduled work (Ümit #33323): a person who is a member sets it up, changes, pauses, resumes or deletes it; an agent
    // sets up and deletes its own (Can #50534).
    if (method === "POST" && pathname === "/api/scheduled") return json(await scheduledWork.create(req));
    const scheduledMatch = /^\/api\/scheduled\/(\d+)(?:\/(pause|resume|delete))?$/.exec(pathname);
    if (method === "POST" && scheduledMatch?.[1]) return json(await scheduledWork.change(req, Number(scheduledMatch[1]), scheduledMatch[2]));
    const messageMatch = /^\/api\/messages\/(\d+)$/.exec(pathname);
    if (method === "GET" && messageMatch?.[1]) return json(await getMessageReceipts(ctx, Number(messageMatch[1]), url, viewerNow));
    // The writer edits or deletes one of its messages (Ümit #10890).
    const changeMatch = /^\/api\/messages\/(\d+)\/(edit|delete)$/.exec(pathname);
    if (method === "POST" && changeMatch?.[1] && changeMatch[2]) {
      return json(await changeMessage(ctx, req, Number(changeMatch[1]), changeMatch[2] === "edit" ? "edit" : "delete"));
    }
    // Someone who may read a message shows it to someone else (Can #12470).
    const forwardMatch = /^\/api\/messages\/(\d+)\/forward$/.exec(pathname);
    if (method === "POST" && forwardMatch?.[1]) return json(await forwardMessage(ctx, req, Number(forwardMatch[1])));
    // An agent asked to (or anyone who may read it) titles a thread (Can #17615).
    const titleMatch = /^\/api\/messages\/(\d+)\/title$/.exec(pathname);
    if (method === "POST" && titleMatch?.[1]) return json(await titleThread(ctx, req, Number(titleMatch[1])));
    // A person moves a message into a thread of its conversation (Ümit #24785), or to another room (Ümit #36115).
    const moveMatch = /^\/api\/messages\/(\d+)\/move$/.exec(pathname);
    if (method === "POST" && moveMatch?.[1]) return json(await moveMessage(ctx, req, Number(moveMatch[1])));
    // A person moves a whole thread to another room they are in (Ümit #25686).
    const moveThreadMatch = /^\/api\/messages\/(\d+)\/move-thread$/.exec(pathname);
    if (method === "POST" && moveThreadMatch?.[1]) return json(await moveThread(ctx, req, Number(moveThreadMatch[1])));
    // What Move thread, or Move with a message's answers, would take, for its window to show first (Codex #36947, Ümit #40716).
    if (method === "GET" && moveThreadMatch?.[1]) return json(moveSummary(ctx, Number(moveThreadMatch[1]), viewer, "move thread"));
    if (method === "GET" && moveMatch?.[1]) return json(moveSummary(ctx, Number(moveMatch[1]), viewer, "move"));
    const ownThreadMatch = /^\/api\/messages\/(\d+)\/own-thread$/.exec(pathname);
    if (method === "POST" && ownThreadMatch?.[1]) return json(await ownThread(ctx, req, Number(ownThreadMatch[1])));
    const handoffMatch = /^\/api\/messages\/(\d+)\/handoff$/.exec(pathname);
    if (method === "POST" && handoffMatch?.[1]) return json(await handOffMessage(ctx, req, Number(handoffMatch[1])));
    if (method === "POST" && pathname === "/api/files") return json(await postFile(ctx, req, url));
    if (method === "GET" && fileMatch?.[1]) return getFile(ctx, decodeURIComponent(fileMatch[1]), viewer, stillRead);
    const transcriptMatch = /^\/api\/files\/([^/]+)\/transcript$/.exec(pathname);
    if (method === "POST" && transcriptMatch?.[1]) return json(await transcribeFile(ctx, decodeURIComponent(transcriptMatch[1]), options.sttUrl, viewer));
    if (method === "GET" && pathname === "/api/speech-languages") return json(await speechLanguages(options.sttUrl));
    if (method === "GET" && pathname === "/api/speech-words") {
      if (viewer.kind !== "human") throw new HttpError(403, "Only people have words they often say");
      return json({ speechWords: db.getParticipant(viewer.id)?.settings.speechWords ?? [] } satisfies SpeechWordsResponse);
    }
    if (method === "POST" && pathname === "/api/transcribe") {
      if (viewer.kind !== "human") throw new HttpError(403, "Only a signed-in person's box is written from speech");
      return json(await transcribeAudio(ctx, req, url, options.sttUrl, viewer.id));
    }
    if (method === "POST" && pathname === "/api/speech") return await postSpeech(req, options.ttsUrl);
    if (method === "POST" && pathname === "/api/bug-reports") {
      if (viewer.kind !== "human") throw new HttpError(403, "Only a signed-in person reports a problem");
      return json(await postBugReport(ctx, req, viewer.id, options.bugReportsTo));
    }
    const extensionCommand = /^\/api\/ext\/([a-z0-9][a-z0-9_-]*)\/command$/.exec(pathname);
    if (method === "POST" && extensionCommand?.[1]) {
      if (!extensions || extensionCommand[1] !== "task") throw new HttpError(404, `No command extension "${extensionCommand[1]}"`);
      if (viewer.kind !== "human") throw new HttpError(403, "Slash commands in the composer are for signed-in people");
      return json(await extensions.command(req, viewer.id, await readJsonObject(req)));
    }
    const extensionAction = /^\/api\/ext\/([a-z0-9][a-z0-9_-]*)\/actions\/([a-z]+)$/.exec(pathname);
    if (method === "POST" && extensionAction?.[1] && extensionAction[2]) {
      if (!extensions || extensionAction[1] !== "task") throw new HttpError(404, `No action extension "${extensionAction[1]}"`);
      return json(await extensions.action(req, extensionAction[2], await readJsonObject(req)));
    }
    const boxMatch = /^\/api\/box\/([a-z0-9][a-z0-9_-]*)$/.exec(pathname);
    if (method === "POST" && boxMatch?.[1]) return json(await postBox(ctx, req, boxMatch[1], options.boxes ?? {}, viewer.kind === "human" ? viewer.id : undefined));
    const boxReportMatch = /^\/api\/box\/([a-z0-9][a-z0-9_-]*)\/(report|usage)$/.exec(pathname);
    if (boxReportMatch?.[1]) {
      const person = viewer.kind === "human" ? viewer.id : undefined;
      const file = path.join(dataDir, "box-reports.jsonl");
      if (method === "POST" && boxReportMatch[2] === "report") return json(await postBoxReport(ctx, req, boxReportMatch[1], options.boxes ?? {}, person, file));
      if (method === "GET" && boxReportMatch[2] === "usage") return json(getBoxUsage(boxReportMatch[1], options.boxes ?? {}, person, file));
    }
    const displayNameMatch = /^\/api\/participants\/([^/]+)\/display-name$/.exec(pathname);
    if (method === "POST" && displayNameMatch?.[1]) {
      return json(await postDisplayName(ctx, req, decodeURIComponent(displayNameMatch[1])));
    }
    const voiceMatch = /^\/api\/participants\/([^/]+)\/voice$/.exec(pathname);
    if (method === "POST" && voiceMatch?.[1]) return json(await postVoice(ctx, req, decodeURIComponent(voiceMatch[1])));
    if (method === "GET" && pathname === "/api/about") return json(about());
    if (method === "POST" && pathname === "/api/settings") return json(await postSetting(ctx, req));
    if (pathname === "/api/updates" && (method === "GET" || method === "POST")) {
      if (viewer.kind !== "human" || !auth.hasRole(viewer.id, "admin")) throw new HttpError(403, "Updates are for the Hub's administrators");
      if (!updates) throw new HttpError(404, "This Hub does not look for updates");
      if (method === "POST") {
        const { daily, look } = await readJsonObject(req);
        if (typeof daily !== "boolean" && look !== true) throw new HttpError(400, "Give daily (true or false) or look: true");
        if (typeof daily === "boolean") updates.setDaily(daily);
        if (look === true) await updates.look();
      }
      return jsonNoStore(updates.state());
    }
    if (pathname === "/api/sign-up" || pathname.startsWith("/api/sign-up/")) return signUps.route(req, pathname, viewer);
    if (method === "POST" && pathname === "/api/attention") {
      const person = viewer.kind === "human" ? viewer.id : undefined;
      return json(await postAttention(ctx, req, person, path.join(dataDir, "attention.jsonl"), path.join(dataDir, "attention-people.txt")));
    }
    if (method === "GET" && pathname === "/api/needs/models") {
      if (viewer.kind !== "human") throw new HttpError(403, "Only a signed-in person chooses their Inbox's decision models");
      return json(needs ? await needs.models() : { models: [] });
    }
    if (pathname === "/api/needs" || pathname === "/api/needs/dismiss") {
      if (!needs) throw new HttpError(404, "No needs box extension on this bus (--ext NAME=URL,box=needs)");
      if (viewer.kind !== "human") throw new HttpError(403, "Only a signed-in person reads their own Waiting for your answer");
      const from = url.searchParams.get("from");
      if (from !== null && from !== viewer.id) throw new HttpError(403, `You are signed in as ${viewer.id}, not ${from}`);
      if (method === "GET" && pathname === "/api/needs") return json(needs.list(viewer.id));
      if (method === "POST" && pathname === "/api/needs/dismiss") return json(await needs.dismiss(viewer.id, req));
    }
    if (pathname === "/api/summary" || pathname === "/api/summary/dismiss") {
      if (viewer.kind !== "human") throw new HttpError(403, "Only a signed-in person reads their own summary");
      if (method === "GET" && pathname === "/api/summary") return json(await summary.get(viewer));
      if (method === "POST" && pathname === "/api/summary/dismiss") return json(await summary.dismiss(viewer.id, req));
    }
    if (method === "POST" && pathname.startsWith("/api/calls/")) {
      return jsonNoStore(calls.handle(ctx.requireHuman(req), pathname.slice("/api/calls/".length), await readJsonObject(req)));
    }
    if (pathname.startsWith("/api/push/")) {
      if (viewer.kind !== "human") throw new HttpError(403, "Only a signed-in person's device takes notifications");
      if (method === "GET" && pathname === "/api/push/key") return json({ publicKey: push.publicKey } satisfies PushKeyResponse);
      if (method === "POST" && pathname === "/api/push/subscribe") {
        push.subscribe(viewer.id, await readJsonObject(req));
        return json({ ok: true });
      }
      if (method === "POST" && pathname === "/api/push/unsubscribe") {
        push.unsubscribe(viewer.id, (await readJsonObject(req)).endpoint);
        return json({ ok: true });
      }
      if (method === "POST" && pathname === "/api/push/known") {
        return json({ known: push.known(viewer.id, (await readJsonObject(req)).endpoint) } satisfies PushKnownResponse);
      }
      if (method === "POST" && pathname === "/api/push/test") {
        return json({ ok: true, status: await push.test(viewer.id, (await readJsonObject(req)).endpoint) });
      }
    }
    const scheduled = scheduleExt ? await scheduleExt.handle(req, url) : await schedule?.handle(req, url);
    return scheduled ?? json({ error: `No route for ${method} ${pathname}` }, 404);
  };

  const listen = (listenPort: number, tls?: { cert: Bun.BunFile; key: Bun.BunFile }): Bun.Server<SocketData> =>
    Bun.serve<SocketData>({
      hostname: host,
      port: listenPort,
      tls,
      // Uploads are streamed and capped at MAX_FILE_BYTES in postFile; leave headroom for the cap check.
      maxRequestBodySize: MAX_FILE_BYTES + 1024 * 1024,
      // Bun closes requests idle for 10 s by default, which would cut GET /api/messages/:seq?waitMs= short.
      idleTimeout: MAX_RECEIPT_WAIT_MS / 1000 + 10,
      async fetch(req, srv) {
        const url = new URL(req.url);
        const { pathname } = url;
        if (pathname === "/ws/agent") {
          const token = nonEmptyParam(url, "token");
          const data: SocketData = {
            kind: "agent",
            host: nonEmptyParam(url, "host"),
            path: nonEmptyParam(url, "path"),
            name: nonEmptyParam(url, "name"),
            harness: nonEmptyParam(url, "harness"),
            tokenHash: token ? tokenHash(token) : null,
            addr: srv.requestIP(req)?.address ?? null,
            // One key per window or task, kept across reconnects; harnesses that send none get one per connection.
            sessionKey: nonEmptyParam(url, "session") ?? `connection:${crypto.randomUUID()}`,
            sessionNo: 0,
            activeAt: 0,
            joinedAt: 0,
            inflight: new Set(),
            again: new Map(),
            id: "",
          };
          if (srv.upgrade(req, { data })) return undefined;
          return json({ error: "Expected a WebSocket upgrade" }, 400);
        }
        if (pathname === "/ws/call" || pathname === "/ws/call-video") {
          // Signed in by its first frame, with the ticket its page was given (calls.ts).
          if (srv.upgrade(req, { data: { kind: "call", carries: pathname === "/ws/call" ? "sound" : "pictures" } satisfies SocketData })) return undefined;
          return json({ error: "Expected a WebSocket upgrade" }, 400);
        }
        if (pathname === "/ws/viewer") {
          // Scripts may sign in with headers here; browsers cannot, and send an `auth` frame first.
          const reader = ctx.readerOf(req);
          const bearer = /^Bearer (\S+)$/.exec(req.headers.get("authorization") ?? "")?.[1];
          const agentKey = req.headers.get("x-agent-key") ?? undefined;
          const viewer: SocketData = {
            kind: "viewer",
            signedIn: reader !== undefined,
            ...(reader?.kind === "human" ? { human: reader.id, ...(bearer ? { session: bearer } : {}) } : {}),
            ...(reader?.kind === "agent" && reader.agent !== undefined && agentKey ? { agent: reader.agent, agentKey } : {}),
          };
          if (srv.upgrade(req, { data: viewer })) return undefined;
          return json({ error: "Expected a WebSocket upgrade" }, 400);
        }
        if (pathname.startsWith("/ext/")) {
          const forwarded = await forwardExtension(
            req,
            url,
            options.extensions ?? {},
            auth,
            {
              // gpudash books as the viewer while it runs the schedule (its /api/book/…); a page with `posts`, its /api/….
              allows: (name, rest) => (name === "gpudash" && scheduleExt !== undefined && rest.startsWith("/api/book/")) || signedExtensions.allows(name, rest),
              sign: (name, person, body) =>
                name === "gpudash" && scheduleExt
                  ? { "X-Bus-Viewer": person, "X-Bus-Signature": scheduleExt.sign(`${person}\n${body}`) }
                  : signedExtensions.viewer(name, person, body),
            },
            // Check the admin role again on every request, including signed writes.
            options.extensionAdmins,
            // A page of a box extension (Email settings) is served by that same service.
            (name) => options.boxes?.[name]?.ready?.() !== false
          );
          if (forwarded) return forwarded;
        }
        if (pathname.startsWith("/api/")) {
          try {
            return await gzipLarge(req, await handleApi(req, url, { address: srv.requestIP(req)?.address ?? "", tls: tls !== undefined }));
          } catch (error) {
            const res = errorResponse(error);
            // Sign-in failures are invisible otherwise (they happen on someone's phone): the journal keeps why.
            if (pathname.startsWith("/api/auth/")) {
              const why = error instanceof Error ? error.message : String(error);
              console.warn(`sign-in: ${req.method} ${pathname} → ${res.status} ${why} (${srv.requestIP(req)?.address ?? "?"}, ${req.headers.get("user-agent") ?? "?"})`);
            }
            return res;
          }
        }
        // The address of a message or its file whose # another app wrote as %23, so that it reached the Hub as a path
        // (Ümit #44209). Put together anew from its number and file: it leads nowhere else.
        const link = req.method === "GET" ? messageLink(pathname + url.search) : undefined;
        if (link) return new Response(null, { status: 302, headers: { Location: messageHash(link) } });
        const page = req.method === "GET" ? website.serve(pathname, req.headers) : undefined;
        return page ?? new Response("Not found", { status: 404 });
      },
      websocket: sockets.handlers,
    });

  const server = listen(options.port ?? DEFAULT_BUS_PORT);
  const port = server.port;
  if (port === undefined) throw new Error("Server did not bind a port");
  boundPort = port;
  const lan = resolveLanAddresses(port, host);
  lanUrls = lan.lanUrls;

  let secure: Bun.Server<SocketData> | undefined;
  if (options.https) {
    const { certFile, keyFile } = options.https;
    for (const file of [certFile, keyFile]) {
      if (!existsSync(file)) throw new Error(`TLS file not found: ${file}`);
    }
    secure = listen(options.https.port, { cert: Bun.file(certFile), key: Bun.file(keyFile) });
  }
  const httpsPort = secure?.port;
  boundHttpsPort = httpsPort;

  let stopped = false;
  return {
    url: lan.localUrl,
    port,
    lanUrls,
    httpsPort,
    httpsLanUrls:
      httpsPort === undefined
        ? undefined
        : resolveLanAddresses(httpsPort, host).lanUrls.map((u) => u.replace(/^http:/, "https:")),
    dataDir,
    dbPath,
    async stop() {
      if (stopped) return;
      stopped = true;
      ctx.hub.stop();
      calls.stop();
      presence.stop();
      needs?.stop();
      schedule?.stop();
      reminders.stop();
      scheduledWork.stop();
      published.stop();
      wakeQueue.stop();
      updates?.stop();
      signUps.stop();
      permissions?.stop();
      hosted.stop();
      if (extensionStart) clearTimeout(extensionStart);
      clearInterval(archiveTimer);
      clearInterval(bugNudgeTimer);
      clearInterval(settleTimer);
      clearInterval(expiryTimer);
      await Promise.all([server.stop(true), secure?.stop(true)]);
      ctx.hub.dropSockets();
      db.close();
    },
    signIn: (human) => auth.signIn(human, "in-process"),
    approveAgentToken(token) {
      const hash = tokenHash(token);
      tokens.request(hash, { host: null, addr: null, agent: "(approved in-process)" });
      tokens.decide(hash, "approved", "in-process");
      sockets.settle(hash);
    },
  };
}
