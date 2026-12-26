// Sending what the message box holds, and the box's keys.
import {
  ALL_CONVERSATION_ID,
  formatAddress,
  mentionedIds,
  SYSTEM_AGENT_ID,
  type Conversation,
  type FileRef,
  type Message,
  type PostMessageRequest,
  type PostMessageResponse,
} from "@agent-bus/protocol";
import { api, ApiError, postJson } from "./api";
import {
  autosize,
  chosenNow,
  destinationText,
  hideError,
  holdHours,
  readOnlyHere,
  renderStaged,
  setReplyTo,
  showError,
  stagedFor,
  unstage,
  updateComposerState,
  type Chosen,
} from "./composer";
import { askChoice } from "./dialogs";
import { dom, PHONE } from "./dom";
import { draftThread, readDraft, saveDraft } from "./drafts";
import { errorText, noConnection } from "./format";
import { chosenSession } from "./live";
import { loadMessages, receive } from "./loading";
import { closeMention, handleMentionKey, updateMention } from "./mentions";
import { placeConfirmed } from "./misplaced";
import { renderMessages } from "./render";
import { navigate, viewHash } from "./routing";
import { currentDirectAgent, state, type Staged, type View } from "./state";
import { draftReplaced } from "./suggest";
import { noteAttention } from "./attention";
import { clearProposal, proposalId } from "./commands";
import { refetchMessage, replyExpected, replyPath } from "./threads";
import { boxWhispered, markWhispered, whisperedIntoBox } from "./whispered";

export async function uploadFile(file: File): Promise<FileRef> {
  const params = new URLSearchParams({ from: state.me, name: file.name });
  const res = await api<{ file: FileRef }>(`/api/files?${params}`, {
    method: "POST",
    headers: { "Content-Type": file.type || "application/octet-stream" },
    body: file,
  });
  return res.file;
}

/** The id `file` is sent as: one already on the Hub is not uploaded again (Ümit #38444). */
export async function fileIdOf(file: Staged): Promise<string> {
  return file instanceof File ? (await uploadFile(file)).id : file.id;
}

/** The waits between automatic tries of a send that got no answer (Ümit #38190): about 10 s in all. */
const RETRY_WAITS = [500, 1500, 3000, 5000];
/**
 * No automatic try this long after the first (Codex #38254): a tab frozen in the background (iOS stops its timers) and
 * woken much later would post what its person may have given up on, perhaps after the Hub forgot its key.
 */
const RETRY_FOR_MS = 30_000;
/** How long an unconfirmed message may be replayed with its key: under the Hub's 10 minutes (PERSON_KEY_MS). */
const REPLAY_MS = 9 * 60_000;

const UNCONFIRMED_LEAD = "Couldn't confirm your message was delivered (the connection dropped)";
export const UNCONFIRMED_TEXT = `${UNCONFIRMED_LEAD}. Retry sends it only if it didn't arrive.`;
export const EXPIRED_TEXT = "Couldn't confirm delivery. Check the conversation before sending again.";
const RETRY_EARLIER = "Retry the earlier message";

/**
 * `attempt`, tried again while it gets no answer at all (Ümit #38190: a phone just woken sent its first request down a
 * dead connection while the Hub was up, and the one try failed), never after `until`. An answer of the Hub's, an error
 * too, is final.
 */
async function retried<T>(attempt: () => Promise<T>, until = Date.now() + RETRY_FOR_MS): Promise<T> {
  for (const wait of RETRY_WAITS) {
    try {
      return await attempt();
    } catch (err) {
      if (!noConnection(err)) throw err;
      await new Promise((resolve) => setTimeout(resolve, wait));
      if (Date.now() > until) throw err;
    }
  }
  return attempt();
}

/**
 * Every try of a message's post went unanswered (Codex #38254): one may have reached the Hub. `request`, with its
 * idempotencyKey, is what Retry replays (it posts only if nothing arrived), first tried at `since`.
 */
export class Unconfirmed extends Error {
  readonly request: PostMessageRequest;
  readonly since: number;
  constructor(request: PostMessageRequest, since: number) {
    super(UNCONFIRMED_TEXT);
    this.request = request;
    this.since = since;
  }
}

/** Whether `unsent` may still be replayed: the Hub still knows its key, so what did arrive is not posted twice. */
export function replayable(unsent: Unconfirmed): boolean {
  return Date.now() < unsent.since + REPLAY_MS;
}

/**
 * A message's idempotencyKey, made once per Send and sent with each of its tries and replays: one that reached the Hub
 * but whose answer was lost is not posted twice (Ümit #38190). randomUUID is missing on a Hub over plain http (a
 * tailnet address) and in older Safari.
 */
function sendKey(): string {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * `text` @mentions someone who is not in `target`, a group DM or project: asks whether to add them, or only name them (as
 * in Google Chat), and gives those to add: exactly the ones the question named. In a DM it says that they will not see
 * it. Those `before` named were asked about then. Not @system: it never joins, "@system ping me …" asks it for a
 * reminder (reminders.ts; Can #24370).
 */
export function outsidersToAdd(text: string, target: Conversation | undefined, verb: "send" | "save", before = ""): string[] {
  if (!target || target.kind === "all") return [];
  const known = new Set(state.participants.map((p) => p.id));
  // "@id-2", a session of agent `id`, names the agent, as on the Hub.
  const named = (words: string): string[] => mentionedIds(words).map((id) => (known.has(id) ? id : id.replace(/-\d+$/, "")));
  const had = named(before);
  const outsiders = [...new Set(named(text))].filter((id) => known.has(id) && id !== SYSTEM_AGENT_ID && !had.includes(id) && !target.members.includes(id));
  if (outsiders.length === 0) return [];
  const names = `${outsiders.map((id) => `@${id}`).join(", ")} ${outsiders.length > 1 ? "are" : "is"}`;
  if (target.kind === "dm") {
    showError(`${names} not in this DM and will not see it: a DM stays between two. Use + Group or a project to bring them in.`);
    return [];
  }
  const add = confirm(`${names} not in this conversation.\n\nOK: add them and ${verb} (they also see the earlier messages).\nCancel: ${verb} only, without adding anyone.`);
  return add ? outsiders : [];
}

/**
 * Posts `text` and `fileIds` to `view` (as a reply to `chosen`, taken when sending or recording started; a checklist
 * item goes in front as a quote), to the session picked on an agent's page, kept for the chosen hours, and shows it.
 * The reply it answered is cleared, not a newer one picked meanwhile. Typed text and staged files are the caller's.
 * With a new key: each call is a new message.
 */
export async function postToView(view: View, text: string, fileIds: string[], chosen: Chosen): Promise<void> {
  const { reply: replyTo, item } = chosen;
  const request: PostMessageRequest = { from: state.me, text: item ? `> ${item.item}\n\n${text}` : text };
  const proposal = proposalId();
  if (proposal) request.proposal = proposal;
  if (fileIds.length > 0) request.fileIds = fileIds;
  if (replyTo) {
    request.replyToSeq = replyTo.seq;
    if (chosen.part) request.quoteText = chosen.part;
    // Where the box said it goes (Codex #35131): moved since, the Hub refuses it and the text stays.
    const expected = replyExpected(replyTo.conversationId, replyTo);
    request.expectedConversationId = expected.expectedConversationId;
    request.expectedThreadRoot = expected.expectedThreadRoot;
  } else if (view.kind === "draft") request.to = view.project !== undefined ? `@@${view.project}` : formatAddress(view.to);
  else if (view.id === ALL_CONVERSATION_ID) request.to = "@all";
  else request.conversationId = view.id;
  const add = outsidersToAdd(text, view.kind === "conversation" ? state.conversations.get(view.id) : undefined, "send");
  if (add.length > 0) request.addMentioned = add;
  // On an agent's page with a session picked, the message goes to that session.
  const agent = currentDirectAgent();
  const session = agent ? chosenSession(agent) : undefined;
  if (session !== undefined) request.toSession = session;
  const hold = holdHours();
  if (hold !== undefined) request.holdHours = hold;
  request.idempotencyKey = sendKey();
  await deliver(view, request, chosen);
}

/**
 * Posts `request` as postToView made it for `view` and `chosen`, tried again while unanswered, and shows it. Every try
 * unanswered: Unconfirmed. Replayed (Retry) with the `since` of its first try, never past its key's window.
 */
export async function deliver(view: View, request: PostMessageRequest, chosen: Chosen, since = Date.now()): Promise<void> {
  const { reply: replyTo, item } = chosen;
  const until = Math.min(Date.now() + RETRY_FOR_MS, since + REPLAY_MS);
  const res = await retried(() => postJson<PostMessageResponse>("/api/messages", request), until).catch((err: unknown) => {
    throw noConnection(err) ? new Unconfirmed(request, since) : err;
  });
  if (request.proposal && proposalId() === request.proposal) clearProposal();
  if (replyTo) noteAttention(replyTo.seq, "replied");
  // Clear the reply this message answered, not a newer one chosen meanwhile (a message or a checklist item).
  const same = (replyTo && state.replyTo?.seq === replyTo.seq) || (item && state.itemReply === item);
  if (same) setReplyTo(undefined);
  // Groups not loaded yet (e.g. a draft that just became a group) get their history fetched.
  if (!state.caches.has(res.conversation.id)) void loadMessages(res.conversation.id);
  if (chosen.whispered) markWhispered(res.message.seq);
  receive(res.message, res.conversation);
  // Its line is there also when the message itself came first over the socket.
  if (chosen.whispered) renderMessages();
  // A draft became a conversation, or the bus put it elsewhere (a person writing in a DM between others goes to the
  // group DM of its members and them): follow it there.
  if (view.kind === "draft" || res.conversation.id !== view.id) navigate({ kind: "conversation", id: res.conversation.id });
}

/**
 * Whether to send `text` to `view` as `chosen` answers (Ümit #35075): asked first when its first line names a room or
 * thread I send that line elsewhere (misplaced.ts). A checklist item's reply starts with the item, quoted: never asked.
 */
export async function placeConfirmedIn(view: View, text: string, chosen: Chosen): Promise<boolean> {
  if (view.kind !== "conversation" || chosen.item) return true;
  return placeConfirmed(text, chosen.reply ? { replyToSeq: chosen.reply.seq } : { conversationId: view.id });
}

/**
 * The Hub refused a reply because the message it answers moved (409, Codex #35131): the box learns where that message
 * is now and says so; the text stays. Moved to another conversation, the reply is cancelled (it is answered there);
 * into another thread, the box names that thread, and Send posts it there.
 */
async function replyMoved(reply: Message, refused: string): Promise<void> {
  const now = await refetchMessage(reply.seq).catch(() => undefined);
  if (!now) return;
  // Another 409 (someone in the DM left the bus): nothing moved.
  const was = replyExpected(reply.conversationId, reply);
  const is = replyExpected(now.conversation.id, now.message, now.where);
  if (was.expectedConversationId === is.expectedConversationId && was.expectedThreadRoot === is.expectedThreadRoot) return;
  if (state.replyTo?.seq === reply.seq) {
    if (now.message.conversationId !== reply.conversationId) setReplyTo(undefined);
    else state.replyTo = now.message;
  }
  showError(`${refused} #${reply.seq} is now in ${destinationText(now.conversation, replyPath(now.conversation.id, now.message, now.where))}; your text is still here.`);
}

/** Where the box is now: the conversation, or a thread of it (its draft is its own; codex-ui #14246). */
export function placeNow(): string {
  return `${viewHash(state.view)}/${draftThread(state.view) ?? ""}`;
}

interface Pending {
  view: View;
  thread: number | null;
  text: string;
  files: Staged[];
  chosen: Chosen;
  unsent: Unconfirmed;
}

/**
 * The message each place (conversation and thread) last could not confirm (Codex #38254), for its Retry: kept per
 * place, so a send elsewhere never touches it. A new Send from the place asks first: Retry it, or send anew.
 */
const pending = new Map<string, Pending>();

/** The message waiting for Retry, as its offer and question name it: its text, shortened, and its files. */
function waitingText({ text, files }: Pending): string {
  const line = text.trim().replace(/\s+/g, " ");
  const quoted = line.length > 60 ? `"${line.slice(0, 59)}…"` : line ? `"${line}"` : "";
  return [quoted, ...files.map((f) => `📎 ${f.name}`)].filter(Boolean).join(" ");
}

/**
 * Clears `text` and `files`, sent from `at`, from the box of that place: another one opened meanwhile keeps its draft,
 * and text typed after Send stays (codex-ui #11711).
 */
function clearSent(at: string, view: View, thread: number | null, text: string, files: readonly Staged[]): void {
  const stillThere = placeNow() === at;
  const left = stillThere ? dom.input.value : readDraft(view, thread);
  const rest = left === text ? "" : left.startsWith(text) ? left.slice(text.length).replace(/^\n+/, "") : left;
  saveDraft(view, rest, thread);
  unstage(files);
  if (stillThere) {
    dom.input.value = rest;
    autosize();
    // What was suggested for the sent text is no suggestion for what comes next (codex-ui #12875).
    draftReplaced();
  }
}

/**
 * Under the box of a place whose last message could not be confirmed (Codex #38254): Retry, while the Hub knows its key;
 * after that only the advice to look first, and it is never replayed. Called on arriving at a place too.
 */
export function offerRetry(): void {
  const at = placeNow();
  const unconfirmed = pending.get(at);
  if (!unconfirmed) return;
  if (!replayable(unconfirmed.unsent)) {
    pending.delete(at);
    showError(EXPIRED_TEXT);
    return;
  }
  showError(`${UNCONFIRMED_LEAD}: ${waitingText(unconfirmed)}. Retry sends it only if it didn't arrive.`, { label: "Retry", run: () => void retry(at) });
  // Retry goes when its window ends, if it is still offered then (a frozen tab: retry() checks again).
  setTimeout(() => {
    if (pending.get(at) === unconfirmed && placeNow() === at && dom.composerError.textContent?.startsWith(UNCONFIRMED_LEAD)) offerRetry();
  }, unconfirmed.unsent.since + REPLAY_MS - Date.now());
}

/**
 * Replays the message place `at` could not confirm, with its key: it is posted only if it did not arrive. Its box is
 * cleared only while it holds just that message: an edited draft, and files staged since, stay as they are.
 */
async function retry(at: string): Promise<void> {
  const unconfirmed = pending.get(at);
  if (!unconfirmed || state.sending) return;
  if (!replayable(unconfirmed.unsent)) return offerRetry();
  const { view, thread, text, files, chosen, unsent } = unconfirmed;
  state.sending = true;
  hideError();
  updateComposerState();
  renderStaged();
  try {
    await deliver(view, unsent.request, chosen, unsent.since);
    pending.delete(at);
    const staged = stagedFor(viewHash(view));
    const box = placeNow() === at ? dom.input.value : readDraft(view, thread);
    if (box === text && staged.length === files.length && files.every((f) => staged.includes(f))) clearSent(at, view, thread, text, files);
    else unstage(files);
  } catch (err) {
    if (err instanceof Unconfirmed) offerRetry();
    else {
      pending.delete(at);
      showError(errorText(err));
      if (err instanceof ApiError && err.status === 409 && chosen.reply) void replyMoved(chosen.reply, errorText(err));
    }
  } finally {
    state.sending = false;
    renderStaged();
    updateComposerState();
  }
}

async function send(): Promise<void> {
  // Read-only while 🎤 writes into it: what is there is not her message yet (voice.ts finishIntoBox; Ümit #22806).
  if (state.sending || !state.me || dom.input.readOnly || readOnlyHere()) return;
  browsing = undefined;
  const text = dom.input.value;
  if (!text.trim() && state.staged.length === 0) return;
  const view = state.view;
  const thread = draftThread(view);
  const sentFrom = placeNow();
  // Taken now: a reply picked or a conversation opened while files upload belongs to the next message (codex-ui
  // #11603, #11711), and so do files added meanwhile.
  const chosen: Chosen = { ...chosenNow(view), ...(boxWhispered(sentFrom) ? { whispered: true as const } : {}) };
  const files = [...state.staged];
  // The message this place could not confirm may have arrived: asked first whether to replay it or send this anew
  // (Codex review of #38254), so Send never quietly posts what may then appear twice. Cancel leaves both as they are.
  const waiting = pending.get(sentFrom);
  if (waiting && replayable(waiting.unsent)) {
    const choice = await askChoice(
      "Your last message may already have arrived",
      ["Retry it, or send this as a new message (it may then appear twice)?", `Waiting: ${waitingText(waiting)}`],
      [RETRY_EARLIER, "Send as new"]
    );
    // Another room or thread opened under the question (history, a link) took its own draft and files along: neither
    // choice is about it, so nothing is sent (Codex #38276).
    if (choice === null || placeNow() !== sentFrom) return;
    if (choice === RETRY_EARLIER) return retry(sentFrom);
  }
  pending.delete(sentFrom);
  state.sending = true;
  hideError();
  updateComposerState();
  renderStaged();
  try {
    // Asked first when it seems meant for another room or thread (Ümit #35075); Cancel leaves it in the box.
    if (!(await placeConfirmedIn(view, text, chosen))) return;
    const fileIds: string[] = [];
    for (const file of files) {
      try {
        fileIds.push(await fileIdOf(file));
      } catch (err) {
        throw new Error(`Upload of ${file.name} failed: ${errorText(err)}`);
      }
    }
    await postToView(view, text, fileIds, chosen);
    if (chosen.whispered) whisperedIntoBox(undefined);
    clearSent(sentFrom, view, thread, text, files);
  } catch (err) {
    if (err instanceof Unconfirmed) {
      pending.set(sentFrom, { view, thread, text, files, chosen, unsent: err });
      if (placeNow() === sentFrom) offerRetry();
    } else showError(errorText(err));
    if (err instanceof ApiError && err.status === 409 && chosen.reply) void replyMoved(chosen.reply, errorText(err));
  } finally {
    state.sending = false;
    renderStaged();
    updateComposerState();
    // Not on a phone: focused from code, the box got no keyboard, and tapping the already-focused box brought none
    // either (Ümit #24465: "after I send, I can't type"). A keyboard that was up stays up (the touch handlers below).
    if (placeNow() === sentFrom && !TOUCH.matches) dom.input.focus();
  }
}

// Emptied by hand, what is written next is no whisper.
dom.input.addEventListener("input", () => {
  if (!dom.input.value) whisperedIntoBox(undefined);
});

dom.composer.addEventListener("submit", (event) => {
  event.preventDefault();
  void send();
});

// iPhone Safari sometimes consumes the synthetic click when the focused textarea keeps the keyboard open, especially
// after a pasted screenshot changes the composer. Use its native touch lifecycle: keep focus on touchstart, then submit
// exactly once on touchend if the finger is still over Send (Ümit #13345, #15089, #16153). Mouse/keyboard use the form.
export const TOUCH = window.matchMedia("(hover: none) and (pointer: coarse)");
let touchingSend = false;
dom.sendBtn.addEventListener(
  "touchstart",
  (event) => {
    if (!TOUCH.matches || document.activeElement !== dom.input) return;
    touchingSend = true;
    event.preventDefault();
  },
  { passive: false }
);
dom.sendBtn.addEventListener("touchcancel", () => (touchingSend = false));
dom.sendBtn.addEventListener(
  "touchend",
  (event) => {
    if (!touchingSend) return;
    touchingSend = false;
    event.preventDefault();
    const touch = event.changedTouches[0];
    const rect = dom.sendBtn.getBoundingClientRect();
    const inside = !!touch && touch.clientX >= rect.left && touch.clientX <= rect.right && touch.clientY >= rect.top && touch.clientY <= rect.bottom;
    if (inside && !dom.sendBtn.disabled) dom.composer.requestSubmit(dom.sendBtn);
  },
  { passive: false }
);

/**
 * Enter sends; Shift+Enter starts a new line. A system input method keeps Enter while composing. Touch keyboards use
 * Return for a new line and the visible Send button, as in phone messaging apps.
 */
dom.input.addEventListener("keydown", (event) => {
  if (state.mention.open && handleMentionKey(event)) return;
  if (event.key === "Escape" && (state.replyTo || state.itemReply)) {
    event.preventDefault();
    setReplyTo(undefined);
    return;
  }
  if ((event.key === "ArrowUp" || event.key === "ArrowDown") && recall(event)) {
    event.preventDefault();
    return;
  }
  if (event.key === "Enter" && !event.shiftKey && !event.isComposing && !TOUCH.matches) {
    event.preventDefault();
    dom.composer.requestSubmit();
  }
});

/**
 * ↑ and ↓ in the box go through what I sent here, newest first, as a shell's history does (Can #14522): ↑ on the box's
 * first line starts, and while one is shown ↑ / ↓ go on to the one before / after; past the newest the draft I had
 * comes back. Typing ends it, keeping what is shown as the new draft. Otherwise the arrows move the cursor as usual.
 */
let browsing: { conversationId: string; at: number; draft: string } | undefined;

function recall(event: KeyboardEvent): boolean {
  const view = state.view;
  const step = event.key === "ArrowUp" ? 1 : -1;
  if (view.kind !== "conversation" || event.shiftKey || event.altKey || event.metaKey || event.ctrlKey || event.isComposing) return false;
  if (browsing?.conversationId !== view.id) browsing = undefined;
  const caret = dom.input.selectionStart;
  const value = dom.input.value;
  // Not yet going through them: only ↑ on the first line (with nothing selected) starts.
  if (!browsing && (step === -1 || caret !== dom.input.selectionEnd || value.slice(0, caret).includes("\n"))) return false;
  const mine = (state.caches.get(view.id)?.messages ?? []).filter((m) => m.from === state.me && !m.deletedAt && m.text.trim()).reverse();
  const at = (browsing?.at ?? -1) + step;
  if (at >= mine.length) return browsing !== undefined;
  const draft = browsing?.draft ?? value;
  browsing = at === -1 ? undefined : { conversationId: view.id, at, draft };
  dom.input.value = at === -1 ? draft : mine[at]!.text;
  dom.input.setSelectionRange(dom.input.value.length, dom.input.value.length);
  autosize();
  updateComposerState();
  return true;
}

dom.input.addEventListener("input", () => {
  browsing = undefined;
  autosize();
  updateComposerState();
  updateMention();
  saveDraft(state.view, dom.input.value);
});
dom.input.addEventListener("click", () => updateMention());
dom.input.addEventListener("blur", () => closeMention());
