// Sending what the message box holds, and the box's keys.
import {
  ALL_CONVERSATION_ID,
  formatAddress,
  mentionedIds,
  SYSTEM_AGENT_ID,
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
  showDestination,
  showError,
  unstage,
  updateComposerState,
  type Chosen,
} from "./composer";
import { dom, PHONE } from "./dom";
import { draftThread, readDraft, saveDraft } from "./drafts";
import { errorText } from "./format";
import { chosenSession } from "./live";
import { loadMessages, receive } from "./loading";
import { closeMention, handleMentionKey, updateMention } from "./mentions";
import { placeConfirmed } from "./misplaced";
import { navigate, viewHash } from "./routing";
import { currentDirectAgent, state, type View } from "./state";
import { draftReplaced } from "./suggest";
import { noteAttention } from "./attention";
import { clearProposal, proposalId } from "./commands";
import { refetchMessage, replyExpected, replyPath } from "./threads";

export async function uploadFile(file: File): Promise<FileRef> {
  const params = new URLSearchParams({ from: state.me, name: file.name });
  const res = await api<{ file: FileRef }>(`/api/files?${params}`, {
    method: "POST",
    headers: { "Content-Type": file.type || "application/octet-stream" },
    body: file,
  });
  return res.file;
}

/**
 * Posts `text` and `fileIds` to `view` (as a reply to `chosen`, taken when sending or recording started; a checklist
 * item goes in front as a quote), to the session picked on an agent's page, kept for the chosen hours, and shows it.
 * The reply it answered is cleared, not a newer one picked meanwhile. Typed text and staged files are the caller's.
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
  // @mentioning someone who is not in a group DM or project: add them, or only name them (as in Google Chat). Not
  // @system: it never joins, "@system ping me …" asks it for a reminder (reminders.ts; Can #24370).
  const target = view.kind === "conversation" ? state.conversations.get(view.id) : undefined;
  const known = new Set(state.participants.map((p) => p.id));
  const outsiders =
    target && target.kind !== "all" ? mentionedIds(text).filter((id) => known.has(id) && id !== SYSTEM_AGENT_ID && !target.members.includes(id)) : [];
  if (target && outsiders.length > 0) {
    const names = outsiders.map((id) => `@${id}`).join(", ");
    if (target.kind === "dm") {
      showError(`${names} ${outsiders.length > 1 ? "are" : "is"} not in this DM and will not see it: a DM stays between two. Use + Group or a project to bring them in.`);
    } else if (confirm(`${names} ${outsiders.length > 1 ? "are" : "is"} not in this conversation.\n\nOK: add ${outsiders.length > 1 ? "them" : "them"} and send (they also see the earlier messages).\nCancel: send only, without adding anyone.`)) {
      request.addMentioned = true;
    }
  }
  // On an agent's page with a session picked, the message goes to that session.
  const agent = currentDirectAgent();
  const session = agent ? chosenSession(agent) : undefined;
  if (session !== undefined) request.toSession = session;
  const hold = holdHours();
  if (hold !== undefined) request.holdHours = hold;

  const res = await postJson<PostMessageResponse>("/api/messages", request);
  if (proposal) clearProposal();
  if (replyTo) noteAttention(replyTo.seq, "replied");
  // Clear the reply this message answered, not a newer one chosen meanwhile (a message or a checklist item).
  const same = (replyTo && state.replyTo?.seq === replyTo.seq) || (item && state.itemReply === item);
  if (same) setReplyTo(undefined);
  // Groups not loaded yet (e.g. a draft that just became a group) get their history fetched.
  if (!state.caches.has(res.conversation.id)) void loadMessages(res.conversation.id);
  receive(res.message, res.conversation);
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
  showDestination();
  showError(`${refused} #${reply.seq} is now in ${destinationText(now.conversation, replyPath(now.conversation.id, now.message, now.where))}; your text is still here.`);
}

async function send(): Promise<void> {
  // Read-only while 🎤 writes into it: what is there is not her message yet (voice.ts finishIntoBox; Ümit #22806).
  if (state.sending || !state.me || dom.input.readOnly || readOnlyHere()) return;
  browsing = undefined;
  const text = dom.input.value;
  if (!text.trim() && state.staged.length === 0) return;
  const view = state.view;
  // The place it was written in: the conversation, or a thread of it (its draft is its own; codex-ui #14246).
  const thread = draftThread(view);
  const place = () => `${viewHash(state.view)}/${draftThread(state.view) ?? ""}`;
  const sentFrom = `${viewHash(view)}/${thread ?? ""}`;
  // Taken now: a reply picked or a conversation opened while files upload belongs to the next message (codex-ui
  // #11603, #11711), and so do files added meanwhile.
  const chosen = chosenNow(view);
  const files = [...state.staged];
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
        fileIds.push((await uploadFile(file)).id);
      } catch (err) {
        throw new Error(`Upload of ${file.name} failed: ${errorText(err)}`);
      }
    }
    await postToView(view, text, fileIds, chosen);
    // Clear what was sent, from the conversation it was sent in: another one opened meanwhile keeps its draft, and
    // text typed after Send stays (codex-ui #11711).
    const stillThere = place() === sentFrom;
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
  } catch (err) {
    showError(errorText(err));
    if (err instanceof ApiError && err.status === 409 && chosen.reply) void replyMoved(chosen.reply, errorText(err));
  } finally {
    state.sending = false;
    renderStaged();
    updateComposerState();
    // Not on a phone: focused from code, the box got no keyboard, and tapping the already-focused box brought none
    // either (Ümit #24465: "after I send, I can't type"). A keyboard that was up stays up (the touch handlers below).
    if (place() === sentFrom && !TOUCH.matches) dom.input.focus();
  }
}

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
