// Agents and viewers on their sockets (join after the machine account's token is approved, backlog, acks and seen,
// status, live output), the routes that approve agent tokens, and agent settings.
import {
  baseAgentId,
  isJsonObject,
  MAX_SPEECH_WORDS_LENGTH,
  SENDER_LEVELS,
  shownSender,
  RESOURCES_AGENT_ID,
  SYSTEM_AGENT_ID,
  type ActivityEvent,
  type AgentIdentity,
  type AgentSettings,
  type AgentStatus,
  type Conversation,
  type NotifyFromChoices,
  type NotifyFromResponse,
  type Participant,
  type SpeechWordsResponse,
  AGENT_VOICES,
  isAgentVoice,
  type ViewerServerFrame,
} from "@agent-bus/protocol";
import { tokenId } from "./agent-tokens";
import type { Calls } from "./calls";
import { AgentRenamedError, parseBugForm } from "./db";
import { tokenHash, type BusContext } from "./context";
import { HttpError, json, readJsonObject } from "./http";
import { redactActivity, sendFrame, type Socket, type SocketData } from "./hub";
import { ownTasksFor } from "./messages";

const BACKLOG_LIMIT = 100;

/** A valid `status` frame body, trimmed to display sizes; undefined otherwise. */
function parseStatus(raw: unknown): AgentStatus | undefined {
  if (!isJsonObject(raw)) return undefined;
  const { state, since, tool, toolSince, activity } = raw;
  if ((state !== "idle" && state !== "busy") || typeof since !== "number" || !Number.isFinite(since)) return undefined;
  const status: AgentStatus = { state, since };
  if (typeof tool === "string" && tool.length > 0) status.tool = tool.slice(0, 64);
  if (typeof toolSince === "number" && Number.isFinite(toolSince)) status.toolSince = toolSince;
  if (typeof activity === "string" && activity.length > 0) status.activity = activity.slice(0, 200);
  return status;
}

/** What `socketHandlers` gives the server: the `websocket` handlers, and admitting sockets once tokens are decided. */
export interface AgentSockets {
  handlers: Bun.WebSocketHandler<SocketData>;
  /**
   * Joins the sockets that waited for token `hash` if it is approved now, and refuses them if denied; closes the
   * connected agents of a token that was revoked. Called after a decision on the website, and every few seconds for
   * decisions made on the host (`agent-hub approve`).
   */
  settle(hash: string): void;
  /** `settle` for every token with waiting or connected sockets. */
  settleAll(): void;
  /** Stops the Live of every viewer no longer allowed it (role taken away, signed out); run every few seconds. */
  recheckLive(): void;
}


/** The `websocket` handlers of `Bun.serve` for `/ws/agent`, `/ws/viewer`, `/ws/call` and `/ws/call-video`. */
export function socketHandlers(ctx: BusContext, calls: Calls): AgentSockets {
  const { db, hub } = ctx;
  /** Ids no agent can take: humans and the built-in notice senders. */
  const reservedIds = new Set([...ctx.humans, RESOURCES_AGENT_ID, SYSTEM_AGENT_ID, "task"]);

  const refuse = (ws: Socket, code: number, error: string): void => {
    sendFrame(ws, { type: "error", error });
    ws.close(code, error.slice(0, 120));
  };

  const handleAgentOpen = (ws: Socket): void => {
    const data = ws.data;
    if (data.kind !== "agent") return;
    if (data.host === null) return refuse(ws, 1008, "Missing host query parameter");
    if ((data.path === null) === (data.name === null)) return refuse(ws, 1008, "Give exactly one of the path or name query parameters");
    if (data.name !== null && baseAgentId({ host: data.host, name: data.name }) === "") {
      return refuse(ws, 1008, `Name "${data.name}" has no usable id characters`);
    }
    if (data.tokenHash === null) {
      return refuse(ws, 4401, "This harness sends no agent token: update its plugin (agent-hub install <harness>) and restart it");
    }
    const state = ctx.tokens.state(data.tokenHash);
    if (state === "denied") return refuse(ws, 4403, "This machine's agent token was denied or revoked on this Hub");
    if (state === "approved") return join(ws);
    // First contact from this machine account: hold the socket and ask a person (like ssh's first connection).
    const code = ctx.tokens.request(data.tokenHash, { host: data.host, addr: data.addr, agent: data.path ?? data.name ?? "" });
    hub.addPending(data.tokenHash, ws);
    sendFrame(ws, { type: "pending", code });
    hub.agentTokensChanged();
  };

  const join = (ws: Socket): void => {
    const data = ws.data;
    if (data.kind !== "agent" || data.host === null || data.tokenHash === null) return;
    const identity: AgentIdentity =
      data.path !== null ? { host: data.host, path: data.path } : { host: data.host, name: data.name ?? "" };
    let joined: ReturnType<typeof db.joinAgent>;
    try {
      const tokenHash = data.tokenHash;
      joined = db.joinAgent(identity, data.harness, reservedIds, Date.now(), {
        hash: tokenHash,
        isLive: (id) => hub.sessionsOf(id).length > 0,
      });
    } catch (error) {
      if (error instanceof AgentRenamedError) return refuse(ws, 4401, error.message);
      throw error;
    }
    const { participant, isNew } = joined;
    // An agent id belongs to the first approved token that joins as it.
    const bound = db.agentTokenHash(participant.id);
    if (bound !== null && bound !== data.tokenHash) {
      return refuse(
        ws,
        4401,
        `@${participant.id} is bound to another agent token (another machine or account joined as it first). On the bus's host, \`agent-hub reset-agent ${participant.id}\` frees it.`
      );
    }
    // Freed (`agent-hub reset-agent`) while the account it had is still online: one agent never mixes two accounts'
    // sessions, whose Live and doing lines are for different people (Codex #33817). It joins once those leave; the
    // client tries again (not 4401).
    const online = hub.tokenHashesOf(participant.id);
    if (bound === null && [...online].some((hash) => hash !== data.tokenHash)) {
      return refuse(ws, 4409, `@${participant.id} is still online from the agent token it had; it can join as it once those sessions end.`);
    }
    if (bound === null) db.setAgentTokenHash(participant.id, data.tokenHash);
    // Back after being retired (Can #26173: "a no-op for them minus a backlog"): what was held for it before it retired
    // (a hold of up to a week) expires now, as when a hold runs out, so no later connection hands it over either; it
    // gets what is written from now on.
    let deliveredSeq = participant.deliveredSeq;
    if (!isNew && hub.isRetired({ ...participant, lastSeenAt: joined.seenBefore })) {
      hub.announceExpired(db.expireHeldFor(participant.id));
      deliveredSeq = db.maxSeq();
    }
    // The joined agent's id: two tools in one folder (webapp, webapp-codex) are two agents of this machine, and the
    // account page lists them by id (launch review, 26 Nov: folders showed only "webapp").
    ctx.tokens.noteAgent(data.tokenHash, participant.id);
    ctx.tokens.touch(data.tokenHash);
    data.id = participant.id;
    // Another session of this agent is already live: it got the unacked messages (or gets them handed over when it
    // goes away), so this one starts without backlog.
    const othersLive = hub.sessionsOf(participant.id).length > 0 && hub.liveSessionNumber(participant.id, data.sessionKey) === undefined;
    data.sessionNo = hub.sessionNumber(participant.id, data.sessionKey);
    data.activeAt = hub.activityStamp();
    data.joinedAt = data.activeAt;
    // Whoever still watches this id may watch it as it joins now (another machine account may have taken a freed id,
    // Codex #33810): checked before it is asked to stream, not at the next round, and before it counts as connected.
    recheckWatchers(participant.id);
    hub.addAgentSocket(participant.id, ws);

    sendFrame(ws, { type: "joined", id: participant.id, session: data.sessionNo, participants: hub.listParticipants() });
    if (hub.isWatched(participant.id)) sendFrame(ws, { type: "watch", on: true });
    if (!isNew && !othersLive) {
      const conversations = new Map<string, Conversation>();
      // All of it, oldest first, a page at a time (personal-assistant #22194: a 12-hour absence left 40 held messages
      // behind when only the newest 100 were handed over).
      for (let fromSeq = 0; ; ) {
        const page = db.backlogFor(participant.id, deliveredSeq, BACKLOG_LIMIT, fromSeq);
        for (const message of page) {
          if (hub.unfinished.has(message.seq)) continue;
          let conversation = conversations.get(message.conversationId);
          if (!conversation) {
            conversation = db.getConversation(message.conversationId) ?? undefined;
            if (!conversation) continue;
            conversations.set(conversation.id, conversation);
          }
          hub.deliver([ws], message, conversation, participant, true);
        }
        if (page.length < BACKLOG_LIMIT) break;
        fromSeq = page[page.length - 1]!.seq;
      }
    }
    hub.broadcastParticipants();
  };

  const settle = (hash: string): void => {
    const state = ctx.tokens.state(hash);
    if (state === "pending") return;
    const waiting = hub.takePending(hash);
    if (state === "approved") {
      for (const ws of waiting) join(ws);
      return;
    }
    for (const ws of waiting) refuse(ws, 4403, "This machine's agent token was denied on this bus");
    for (const ws of hub.agentSocketsOfToken(hash)) refuse(ws, 4403, "This machine's agent token was revoked on this bus");
  };

  const handleAgentMessage = (ws: Socket, raw: string | Buffer): void => {
    const data = ws.data;
    if (data.kind !== "agent" || data.id === "") return;
    let frame: unknown;
    try {
      frame = JSON.parse(typeof raw === "string" ? raw : raw.toString("utf8"));
    } catch {
      sendFrame(ws, { type: "error", error: "Frames must be JSON" });
      return;
    }
    if (
      isJsonObject(frame) &&
      (frame.type === "ack" || frame.type === "seen") &&
      typeof frame.seq === "number" &&
      Number.isSafeInteger(frame.seq) &&
      frame.seq >= 0
    ) {
      return hub.acknowledged(ws, frame.seq, frame.type);
    }
    if (isJsonObject(frame) && frame.type === "leaving") {
      data.leaving = true;
      return;
    }
    if (isJsonObject(frame) && frame.type === "status") {
      const status = parseStatus(frame.status);
      if (status) {
        // A session that starts working is the one the person is using: it gets messages that name no session.
        if (status.state === "busy" && data.status?.state !== "busy") data.activeAt = hub.activityStamp();
        data.status = status;
        data.statusAt = Date.now();
        data.reportingSince ??= data.statusAt;
        hub.scheduleViewerParticipants();
        return;
      }
    }
    if (isJsonObject(frame) && frame.type === "activity" && Array.isArray(frame.events)) {
      // Relayed as is (never stored) to the viewers watching this agent; the website renders it as text only.
      hub.relayActivity(
        {
          type: "activity",
          agentId: data.id,
          events: frame.events as ActivityEvent[],
          ...(frame.replay === true ? { replay: true } : {}),
        },
        data.sessionNo
      );
      return;
    }
    sendFrame(ws, {
      type: "error",
      error: 'Expected {"type":"ack"|"seen","seq":<integer>}, {"type":"status",…}, {"type":"activity",…} or {"type":"leaving"}',
    });
  };

  const handleViewerMessage = (ws: Socket, raw: string | Buffer): void => {
    const data = ws.data;
    if (data.kind !== "viewer") return;
    let frame: unknown;
    try {
      frame = JSON.parse(typeof raw === "string" ? raw : raw.toString("utf8"));
    } catch {
      return;
    }
    if (!isJsonObject(frame)) return;
    if (!data.signedIn) {
      // A browser cannot set headers on a WebSocket, so it signs in with its first frame.
      const session = typeof frame.session === "string" ? frame.session : undefined;
      const agentToken = typeof frame.agentToken === "string" ? frame.agentToken : undefined;
      const ok =
        frame.type === "auth" &&
        ((session !== undefined && ctx.auth.humanOfSession(session) !== undefined) ||
          (agentToken !== undefined && ctx.tokens.isApproved(tokenHash(agentToken))));
      if (!ok) return refuse(ws, 4401, "Sign in (passkey, /auth) or send an approved agent token");
      data.signedIn = true;
      const human = session !== undefined ? ctx.auth.humanOfSession(session) : undefined;
      if (human !== undefined) {
        data.human = human;
        data.session = session;
      } else if (agentToken !== undefined && typeof frame.agentKey === "string") {
        // One agent of the machine, named by its key (Can #29509): only beside the token it joined with.
        const agent = ctx.auth.agentOfKey(frame.agentKey);
        if (agent === undefined || db.agentTokenHash(agent) !== tokenHash(agentToken)) return refuse(ws, 4401, "Unknown agent key");
        data.agent = agent;
        data.agentKey = frame.agentKey;
      }
      hub.addViewer(ws);
      if (human !== undefined && ctx.presence) ws.send(ctx.presence.frame(human));
      // As they are now that changes are told: one made since the page read its state would show nowhere.
      if (human !== undefined) ws.send(JSON.stringify({ type: "ownTasks", ownTasks: ownTasksFor(ctx, human) } satisfies ViewerServerFrame));
      return;
    }
    if (frame.type === "ping") return sendFrame(ws, { type: "pong", id: typeof frame.id === "number" && Number.isSafeInteger(frame.id) ? frame.id : 0 });
    if (frame.type === "visible") {
      // The person's time in front, for the morning summary (Ümit #33323, i9): a page coming to the front while none of
      // theirs was there may end a time away; one in front (every 30 s), or leaving it, moves their last time there.
      const person = data.human;
      const looking = person !== undefined && hub.isLooking(person);
      if (frame.visible === true) data.visibleAt = Date.now();
      else delete data.visibleAt;
      if (person !== undefined && (frame.visible === true || looking)) {
        ctx.summary?.present(person, frame.visible === true && !looking);
        ctx.presence?.check();
      }
      return;
    }
    if (frame.type === "seen") {
      if (data.human !== undefined && typeof frame.seq === "number" && Number.isSafeInteger(frame.seq)) hub.noteSeen(data.human, frame.seq);
      return;
    }
    if (frame.type !== "watch") return;
    const agentId = typeof frame.agentId === "string" && frame.agentId !== "" ? frame.agentId : undefined;
    const session = typeof frame.session === "number" && Number.isSafeInteger(frame.session) && frame.session > 0 ? frame.session : undefined;
    if (agentId !== undefined && !mayWatchLive(ws, agentId)) {
      hub.setWatching(ws, undefined);
      sendFrame(ws, { type: "live-denied", agentId });
      return;
    }
    hub.setWatching(ws, agentId, session);
  };

  /** The person a viewer page is signed in as, while that sign-in is current. */
  const currentPerson = (ws: Socket): string | undefined => {
    const data = ws.data;
    if (data.kind !== "viewer" || data.human === undefined) return undefined;
    if (data.session !== undefined && ctx.auth.humanOfSession(data.session) !== data.human) return undefined;
    return data.human;
  };

  /**
   * Every conversation and every agent's Live (Can #29464): a signed-in person holding universal_reader, whose session
   * is still current. An agent token is no person and holds no role.
   */
  const mayReadPrivate = (ws: Socket): boolean => {
    const data = ws.data;
    if (data.kind !== "viewer") return false;
    if (data.human !== undefined) {
      const person = currentPerson(ws);
      return person !== undefined && ctx.auth.hasRole(person, "universal_reader");
    }
    // An agent named by its key (Can #29509): its own role, or that of the person it acts for, both read now.
    if (data.agent === undefined || data.agentKey === undefined || ctx.auth.agentOfKey(data.agentKey) !== data.agent) return false;
    const reach = ctx.auth.agentReach(data.agent);
    return reach.universal || reach.forHuman?.universal === true;
  };
  hub.mayReadPrivate = mayReadPrivate;

  /**
   * An agent's Live is private to it: universal_reader watches every agent; a person granted an agent's Live (for that
   * agent, or for the machine account it joins with) watches that agent only, and reads no more conversations than
   * before (Ümit #33597).
   */
  const mayWatchLive = (ws: Socket, agentId: string): boolean => {
    if (mayReadPrivate(ws)) return true;
    const person = currentPerson(ws);
    return person !== undefined && ctx.auth.liveGranted(person, agentId);
  };
  /** Stops the Live of viewers (of `only`, else all) that may no longer watch it, and tells them. */
  const recheckWatchers = (only?: string): void => {
    for (const ws of hub.liveViewers()) {
      const agentId = ws.data.kind === "viewer" ? ws.data.watching : undefined;
      if (agentId === undefined || (only !== undefined && agentId !== only) || mayWatchLive(ws, agentId)) continue;
      hub.setWatching(ws, undefined);
      sendFrame(ws, { type: "live-denied", agentId });
    }
  };
  hub.liveGranted = (ws) => {
    const person = currentPerson(ws);
    return new Set(person === undefined ? [] : ctx.auth.liveAgents(person));
  };

  const handleClose = (ws: Socket): void => {
    const data = ws.data;
    if (data.kind === "call") return calls.closed(ws);
    if (data.kind === "viewer") {
      hub.removeViewer(ws);
      return;
    }
    if (data.id === "") {
      hub.removePending(ws);
      return;
    }
    const remaining = hub.removeAgentSocket(data.id, ws);
    if (remaining === undefined) return;
    if (remaining === 0) {
      // An agent that never took part (no message written, in no group) is forgotten when it logs off.
      if (!db.removeIfIdle(data.id)) {
        db.touchParticipant(data.id);
        // Closed on purpose: not part of what `agent-hub up` restores. Any other close (a reboot, a crash, the network,
        // the Hub stopping) leaves the agent to be restored (Can #33240).
        if (data.leaving) db.markQuit(data.id);
      }
    } else {
      db.touchParticipant(data.id);
    }
    hub.broadcastParticipants();
  };

  return {
    handlers: {
      open(ws) {
        if (ws.data.kind === "call") calls.opened(ws);
        else if (ws.data.kind === "viewer") {
          if (ws.data.signedIn) hub.addViewer(ws);
        } else handleAgentOpen(ws);
      },
      message(ws, raw) {
        if (ws.data.kind === "call") calls.frame(ws, raw);
        else if (ws.data.kind === "viewer") handleViewerMessage(ws, raw);
        else handleAgentMessage(ws, raw);
      },
      close(ws) {
        handleClose(ws);
      },
    },
    settle,
    settleAll() {
      for (const hash of new Set([...hub.pendingTokenHashes(), ...hub.connectedTokenHashes()])) settle(hash);
    },
    recheckLive() {
      recheckWatchers();
      hub.refreshLiveScopes();
    },
  };
}

/** GET /api/agent-tokens and POST /api/agent-tokens/<id or code>/(approve|deny): people decide which machines join. */
export async function handleAgentTokens(ctx: BusContext, sockets: AgentSockets, req: Request, url: URL): Promise<Response> {
  const me = ctx.requireHuman(req);
  if (req.method === "GET" && url.pathname === "/api/agent-tokens") return json({ tokens: ctx.tokens.list() });
  const match = /^\/api\/agent-tokens\/([^/]+)\/(approve|deny)$/.exec(url.pathname);
  if (req.method !== "POST" || !match?.[1]) throw new HttpError(404, `No route for ${req.method} ${url.pathname}`);
  const hash = ctx.tokens.resolve(decodeURIComponent(match[1]));
  if (!hash) throw new HttpError(404, `No agent token ${match[1]}`);
  ctx.tokens.decide(hash, match[2] === "approve" ? "approved" : "denied", me);
  sockets.settle(hash);
  ctx.hub.agentTokensChanged();
  return json({ token: ctx.tokens.list().find((t) => t.id === tokenId(hash)) });
}

/** POST /api/settings {from, key, value}: a person's own settings. */
export async function postSetting(ctx: BusContext, req: Request): Promise<{ participant: Participant } | NotifyFromResponse | SpeechWordsResponse | { showPresence: boolean }> {
  const body = await readJsonObject(req);
  const participant = typeof body.from === "string" ? ctx.db.getParticipant(body.from.trim().toLowerCase()) : null;
  if (!participant) throw new HttpError(400, "from must be a participant id; settings are per participant");
  ctx.checkWriter(req, participant);
  // Agents have none: their only one, `all` (whether another agent's @all starts a turn), is retired, as an agent's
  // message always has a wake list, which decides (i11; Codex #35131).
  if (participant.kind !== "human") throw new HttpError(400, "Agents have no settings: a message wakes the agents its wake list names. Nothing was changed.");
  // People's settings: voice transcription and whether the Inbox decision-model add-on concerns them.
  let settings: AgentSettings;
  let needsChanged = false;
  if (body.key === "englishSpeech" && (body.value === "whisper" || body.value === "liquid")) {
    settings = { ...participant.settings, englishSpeech: body.value };
  } else if (body.key === "voiceLanguage" && (body.value === "en" || body.value === "tr" || body.value === "auto" || body.value === "default")) {
    const { voiceLanguage: _, ...rest } = participant.settings;
    settings = body.value === "default" ? rest : { ...rest, voiceLanguage: body.value };
  } else if (body.key === "speechWords" && Array.isArray(body.value) && body.value.every((word) => typeof word === "string")) {
    // Names and terms this person often says (Ümit #49791): theirs alone, so nobody hears that they changed.
    const seen = new Set<string>();
    const speechWords = (body.value as string[])
      .flatMap((word) => word.split(/[,\n]/))
      .map((word) => word.replace(/\s+/g, " ").trim())
      .filter((word) => word !== "" && !seen.has(word.toLowerCase()) && seen.add(word.toLowerCase()));
    if (speechWords.join(",").length > MAX_SPEECH_WORDS_LENGTH) throw new HttpError(400, `Too long: ${MAX_SPEECH_WORDS_LENGTH} characters at the most. A short list works best.`);
    const { speechWords: _, ...rest } = participant.settings;
    ctx.db.setSettings(participant.id, speechWords.length > 0 ? { ...rest, speechWords } : rest);
    return { speechWords };
  } else if (body.key === "needsInbox" && typeof body.value === "boolean") {
    settings = { ...participant.settings, needsInbox: body.value };
    needsChanged = true;
  } else if (body.key === "needsTraining" && typeof body.value === "boolean") {
    // Whether this person's ✓ / ✕ are saved for fine-tuning, apart from using the models (Ümit #20950).
    const { needsTraining: _, ...rest } = participant.settings;
    settings = body.value ? { ...rest, needsTraining: true } : rest;
    needsChanged = true;
  } else if (
    body.key === "needsModels" &&
    Array.isArray(body.value) &&
    body.value.length >= 1 &&
    body.value.length <= 8 &&
    body.value.every((m): m is string => typeof m === "string" && /^[a-z0-9-]{1,32}$/.test(m))
  ) {
    // Which decision models judge this person's Inbox (Ümit #20878); applies to messages judged from now on.
    settings = { ...participant.settings, needsModels: [...new Set(body.value as string[])] };
  } else if (body.key === "threads" && typeof body.value === "boolean") {
    // Threads on or off for this person in every browser (Ümit #28999).
    settings = { ...participant.settings, threads: body.value };
  } else if (body.key === "showPresence" && typeof body.value === "boolean") {
    // Whether others see when this person is here (Ümit #47189): their dot goes from every open page now, and nobody else
    // hears that a setting changed (antigravity-benchmark #47260).
    ctx.db.setSettings(participant.id, { ...participant.settings, showPresence: body.value });
    ctx.presence?.check();
    return { showPresence: body.value };
  } else if (body.key === "bugForm" && isJsonObject(body.value)) {
    // What the Bugs form filed in and assigned to last (Can #31580), and per place how the last bug there was set up
    // (Can #33012); db.ts's parseBugForm keeps what is well formed.
    const bugForm = parseBugForm(body.value);
    settings = { ...participant.settings, ...(bugForm ? { bugForm } : {}) };
  } else if (body.key === "notifyFrom" && isJsonObject(body.value)) {
    // Whose messages may alert this person (Can #38941), one sender per request: two devices never undo each other.
    const { sender, level: wanted } = body.value;
    const level = SENDER_LEVELS.find((l) => l === wanted);
    if (typeof sender !== "string" || !level) throw new HttpError(400, `notifyFrom is {sender, level}, level one of ${SENDER_LEVELS.join(", ")}`);
    const asked = shownSender(sender.trim().replace(/^@/, "").toLowerCase());
    // Someone no longer on the Hub can only be put back to the default.
    const id = ctx.hub.knownParticipant(asked)?.id ?? (level === "for-me" ? asked : undefined);
    if (id === undefined) throw new HttpError(400, `Unknown participant "${sender}"`);
    if (id === participant.id) throw new HttpError(400, "Your own messages never notify you");
    const before = participant.settings.notifyFrom;
    const { [id]: _, ...others } = before?.levels ?? {};
    const notifyFrom: NotifyFromChoices = { levels: level === "for-me" ? others : { ...others, [id]: level }, rev: Math.max((before?.rev ?? 0) + 1, Date.now()) };
    // Theirs alone (hub.ts, toParticipant): nobody else hears that something changed.
    ctx.db.setSettings(participant.id, { ...participant.settings, notifyFrom });
    ctx.hub.notifyFromChanged(participant.id, notifyFrom);
    return { notifyFrom };
  } else {
    throw new HttpError(400, "People settings: englishSpeech, voiceLanguage, speechWords (a list), boolean needsInbox, needsTraining, threads or showPresence, needsModels (a list of model names), bugForm, or notifyFrom ({sender, level})");
  }
  ctx.db.setSettings(participant.id, settings);
  ctx.hub.broadcastParticipants();
  if (needsChanged) ctx.hub.needsChanged(participant.id);
  return { participant: redactActivity([ctx.hub.toParticipant({ ...participant, settings })])[0]! };
}

/** POST /api/participants/:id/display-name: a signed-in person's UI label; the stable address never changes. */
export async function postDisplayName(ctx: BusContext, req: Request, id: string): Promise<{ participant: Participant }> {
  ctx.requireHuman(req);
  const participant = ctx.db.getParticipant(id.trim().toLowerCase());
  if (!participant || participant.kind !== "agent") throw new HttpError(404, `Unknown agent "${id}"`);
  const body = await readJsonObject(req);
  const value = typeof body.value === "string" ? body.value.trim() : "";
  if (value.length > 40) throw new HttpError(400, "An agent display name may be at most 40 characters");
  const { displayName: _, ...rest } = participant.settings;
  const settings: AgentSettings = value ? { ...rest, displayName: value } : rest;
  ctx.db.setSettings(participant.id, settings);
  ctx.hub.broadcastParticipants();
  return { participant: redactActivity([ctx.hub.toParticipant({ ...participant, settings })])[0]! };
}

/** POST /api/participants/:id/voice {value}: the voice an agent's messages are read aloud in, for everyone (Ümit #42770). */
export async function postVoice(ctx: BusContext, req: Request, id: string): Promise<{ participant: Participant }> {
  ctx.requireHuman(req);
  const participant = ctx.db.getParticipant(id.trim().toLowerCase());
  if (!participant || participant.kind !== "agent") throw new HttpError(404, `Unknown agent "${id}"`);
  const { value } = await readJsonObject(req);
  if (!isAgentVoice(value)) throw new HttpError(400, `value is one of ${AGENT_VOICES.join(", ")}`);
  const settings: AgentSettings = { ...participant.settings, voice: value };
  ctx.db.setSettings(participant.id, settings);
  ctx.hub.broadcastParticipants();
  return { participant: redactActivity([ctx.hub.toParticipant({ ...participant, settings })])[0]! };
}
