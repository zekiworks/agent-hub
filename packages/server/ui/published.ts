// Published files (Can #24644): in the Shared files pane, "Publish…" on a file gives it a name (a name already
// published in the conversation gets it as its next version), and the pane's Published view lists only the published
// names, newest activity first: each one's latest version (videos and audio play there) with its comments, the earlier
// versions folded under it. A comment on a video or audio file may say the moment it is about ("at 0:39"); a click on
// that mark plays that version from there, an earlier version's own player too (Codex #24647).
import { formatClock, type FileComment, type Message, type PublishedFilesResponse, type PublishedName, type PublishedVersion, type SharedFile } from "@agent-bus/protocol";
import { api, isGone, postJson } from "./api";
import { bookmarkButton } from "./bookmarks";
import { copyText } from "./copy-text";
import { openVideo } from "./deferred-video";
import { dictated } from "./dictate";
import { forgetSeen, inSight, keepUp, whenSeen, type Showing } from "./follow";
import { dateTime, errorText, fullFormat, updateTime } from "./format";
import { fileView, followedInSight, followPublished, type FileView } from "./files";
import { setReplyTo } from "./composer";
import { paneCovers } from "./dom";
import { openForward, sendFileButton } from "./forward";
import { hooks } from "./hooks";
import { h } from "./html";
import { setIcon, type IconName } from "./icons";
import { ownTaskButton } from "./inbox";
import { mentionsIn } from "./mentions";
import { fedInSight, feedPage, feedPublished } from "./page-data";
import { closePane, paneView, refreshPane, workspaceMenuChanged } from "./pane";
import { quietBefore } from "./quiet";
import { pinButton } from "./render";
import { speakFileButton } from "./speak";
import { isCurrent, state, type View } from "./state";
import { startVoiceReply } from "./voice";

/**
 * Published names per conversation, as request `load` brought them (no entry: not asked yet). `was`: they are being
 * asked for ("loading"), or something changed since and they are when they are next needed ("stale").
 */
interface Listed {
  load: number;
  list?: PublishedName[];
  error?: string;
  was?: "loading" | "stale";
}
const lists = new Map<string, Listed>();
let loads = 0;

const viewOf = (conversationId: string): View => ({ kind: "conversation", id: conversationId });

/** Any case is the same name, as for the Hub. */
export const sameName = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/** The conversation's published names, once loaded (asked for now if never, or if something was published since). */
export function publishedOf(conversationId: string): PublishedName[] | undefined {
  const entry = lists.get(conversationId);
  if (!entry || entry.was === "stale") void load(conversationId);
  return entry?.list;
}

/** As publishedOf, but none while they may be out of date: followPublished comes with the new ones (files.ts). */
export function publishedNow(conversationId: string): PublishedName[] | undefined {
  const list = publishedOf(conversationId);
  return lists.get(conversationId)!.was ? undefined : list;
}

/** A published name of a conversation, whose newest version a File tab shows (a conversation's page; Can #31568). */
export interface PublishedPage {
  conversationId: string;
  name: string;
}

/** The name in `conversationId` whose newest version is file `fileId`, and that version. */
export async function newestWith(conversationId: string, fileId: string): Promise<{ page: PublishedPage; version: PublishedVersion } | undefined> {
  const entry = lists.get(conversationId);
  const list = entry?.list && !entry.was ? entry.list : (await load(conversationId)).list;
  for (const { name, versions } of list ?? []) if (versions[0]!.file.id === fileId) return { page: { conversationId, name }, version: versions[0]! };
  return undefined;
}

/**
 * Name `name`'s newest version in `conversationId`, asked of the Hub now (↻ on a published page; Can #31842); the
 * Hub's error if it could not be asked, so a name not found means it is not published (Codex #34757). From the list
 * this request got: one asked for meanwhile may not have come back yet (Codex #34831).
 */
export async function latestPublished(conversationId: string, name: string): Promise<PublishedVersion | undefined> {
  const { list, failed } = await load(conversationId);
  if (!list) throw failed;
  return list.find((p) => sameName(p.name, name))?.versions[0];
}

/** Whether another file than `version`'s is the newest under its name now (asked of the Hub; the view shows it then). */
async function newerThan(conversationId: string, version: PublishedVersion): Promise<boolean> {
  const name = (await load(conversationId)).list?.find((p) => p.versions.some((v) => v.id === version.id));
  return !!name && name.versions[0]!.file.id !== version.file.id;
}

/** "Intro v2" for each published version of `fileId` in the loaded list. */
export function publishedLabels(conversationId: string, fileId: string): string[] {
  return (lists.get(conversationId)?.list ?? []).flatMap((p) => p.versions.filter((v) => v.file.id === fileId).map((v) => `${p.name} v${v.version}`));
}

/**
 * Something was published, replaced, unpublished or commented on in `conversationId`: fetched again now if something in
 * sight shows it (what is shown stays meanwhile: a playing video goes on, a comment being written keeps its box), else
 * when something does: a page kept up to date in another room says so every 20 s (Can #44376).
 */
export function publishedChanged(conversationId: string): void {
  const entry = lists.get(conversationId);
  if (!entry) return;
  if (listInSight(conversationId)) {
    void load(conversationId);
    return;
  }
  // As a newer request, so that an answer still on its way, perhaps from before this, does not pass for the list now.
  lists.set(conversationId, { ...entry, load: ++loads, was: "stale" });
  refreshPane("shared", viewOf(conversationId));
}

/** Whether what is published in `conversationId` shows somewhere now: that room's Workspace menu, a tab about it, a page. */
function listInSight(conversationId: string): boolean {
  if (document.hidden) return false;
  const pane = paneView();
  return isCurrent(conversationId) || (pane?.kind === "conversation" && pane.id === conversationId) || followedInSight(conversationId) || fedInSight(conversationId);
}
document.addEventListener("visibilitychange", () => {
  for (const [id, { was }] of [...lists]) if (was === "stale" && listInSight(id)) void load(id);
});

/** The connection was gone for a while: anything may have been published meanwhile. */
export function publishedMissed(): void {
  for (const id of [...lists.keys()]) publishedChanged(id);
}

/**
 * Asks for the conversation's published names, kept unless a newer request was made meanwhile; what this request got
 * either way: the list, or the error that kept it from it.
 */
async function load(conversationId: string): Promise<{ list?: PublishedName[]; failed?: unknown }> {
  const mine = ++loads;
  const before = lists.get(conversationId)?.list;
  lists.set(conversationId, { load: mine, ...(before ? { list: before } : {}), was: "loading" });
  let answer: { list?: PublishedName[]; failed?: unknown };
  try {
    answer = { list: (await api<PublishedFilesResponse>(`/api/conversations/${encodeURIComponent(conversationId)}/published`)).published };
  } catch (error) {
    answer = { failed: error };
  }
  if (lists.get(conversationId)?.load !== mine) return answer;
  const { list } = answer;
  if (!list && before && !isGone(answer.failed)) {
    // For a reason that may pass: what was known stays, and is asked for again when it is next needed.
    lists.set(conversationId, { load: mine, list: before, was: "stale" });
    return answer;
  }
  lists.set(conversationId, { load: mine, ...(list ? { list } : { error: errorText(answer.failed) }) });
  if (list && before && outline(list) === outline(before)) drawReplaced(conversationId, list);
  else {
    refreshPane("shared", viewOf(conversationId));
    workspaceMenuChanged();
  }
  followPublished(conversationId);
  feedPublished(conversationId);
  return answer;
}

/**
 * All that Files and the Workspace menu show of `list`, but which file a version has once it was replaced: with the same
 * outline only that version is drawn again (drawReplaced), not the list being read or the menu being used.
 */
const outline = (list: PublishedName[]): string =>
  JSON.stringify(list.map(({ name, versions }) => [name, versions.map(({ id, updatedAt, comments }) => [id, updatedAt !== undefined, comments])]));

/** A new list from a publish or unpublish answer: shown at once. */
function setList(conversationId: string, list: PublishedName[]): void {
  lists.set(conversationId, { load: ++loads, list });
  refreshPane("shared");
  workspaceMenuChanged();
}

/** ✕ at the top right of a dialog, as in New thread (Ümit #21678: no Cancel button). */
function closeX(dialog: HTMLDialogElement): HTMLButtonElement {
  const close = h("button", "link-btn dialog-x", "✕");
  close.type = "button";
  close.title = "Close (Esc)";
  close.setAttribute("aria-label", "Close");
  close.addEventListener("click", () => dialog.close());
  return close;
}

/**
 * "Publish…": asks for the name (a plain label over an empty box, Ümit #24163; 🎤 as in every box), publishes, and
 * shows the Published view. The names already published here are offered as the box's suggestions.
 */
export function openPublishDialog(item: SharedFile, conversationId: string, published: () => void): void {
  const dialog = h("dialog", "dialog ask-dialog publish-dialog");
  const form = h("form");
  const head = h("div", "group-head");
  const heading = h("h2", "publish-heading", `Publish ${item.file.name}`);
  heading.title = heading.textContent ?? "";
  head.append(heading, closeX(dialog));
  const input = h("input");
  input.type = "text";
  input.autocomplete = "off";
  input.maxLength = 80;
  const known = lists.get(conversationId)?.list ?? [];
  if (known.length > 0) {
    const options = h("datalist");
    options.id = `publish-names-${Date.now()}`;
    options.append(...known.map((p) => Object.assign(h("option"), { value: p.name })));
    input.setAttribute("list", options.id);
    form.append(options);
  }
  const label = h("label", "", "Name");
  label.append(dictated(input));
  const hint = h("p", "publish-hint", "A name already published here gets this file as its next version (v2, v3…).");
  const note = h("p", "publish-note");
  note.setAttribute("role", "status");
  const ok = h("button", "btn btn-primary", "Publish");
  ok.type = "submit";
  const actions = h("div", "dialog-actions");
  actions.append(ok);
  form.append(head, label, hint, note, actions);
  dialog.append(form);
  document.body.append(dialog);
  dialog.addEventListener("close", () => dialog.remove());
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const name = input.value.trim();
    if (!name) {
      note.textContent = "Give it a name.";
      return;
    }
    ok.disabled = true;
    note.textContent = "Publishing…";
    void (async () => {
      try {
        await postJson(`/api/conversations/${encodeURIComponent(conversationId)}/published`, { from: state.me, fileId: item.file.id, name });
        dialog.close();
        publishedChanged(conversationId);
        published();
      } catch (error) {
        note.textContent = `Not published: ${errorText(error)}`;
        ok.disabled = false;
      }
    })();
  });
  dialog.showModal();
  input.focus();
}

// ---- The Published view ----

/** One version as shown: its file (kept, so a playing video goes on), its comments, a comment box. */
interface Block {
  /** The version now, and whether it is its name's latest; `file`: the one its view shows, until that is brought up to date. */
  version: PublishedVersion;
  latest: boolean;
  file: string;
  view: FileView;
  showing: Showing;
  element: HTMLElement;
  meta: HTMLElement;
  comments: HTMLElement;
  media: HTMLMediaElement | null;
  /** Plays this version from `ms`. */
  seek: (ms: number) => void;
  /** Unpublish was pressed once: the next press does it. */
  armed: boolean;
}

/** One published name as shown, kept between redraws (by conversation and name). */
interface Card {
  element: HTMLElement;
  head: HTMLElement;
  latest: HTMLElement;
  older: HTMLElement;
  earlier: HTMLElement;
  /** Folds open: the comments on earlier versions, and the earlier versions. */
  olderOpen: boolean;
  earlierOpen: boolean;
  data?: PublishedName;
}

const blocks = new Map<number, Block>();
const cards = new Map<string, Card>();
const roots = new Map<string, HTMLElement>();

const timeOf = (at: number): HTMLElement => {
  const time = h("time", "pub-when", dateTime(at));
  time.dateTime = new Date(at).toISOString();
  time.title = fullFormat.format(at);
  return time;
};

/** "at 0:39": plays `play` from there. */
function atMark(ms: number, play: () => void, where = ""): HTMLButtonElement {
  const at = h("button", "link-btn pub-at", `at ${formatClock(ms)}`);
  at.type = "button";
  at.title = `Play${where} from ${formatClock(ms)}`;
  at.addEventListener("click", play);
  return at;
}

/** A comment's conversation, where it is deleted, and what to fetch again after (a shared file's list, or Published). */
export interface CommentActions {
  conversationId: string;
  path: string;
  changed: () => void;
}

function actionButton(icon: IconName, title: string): HTMLButtonElement {
  const b = h("button", "msg-action-btn pub-comment-btn");
  b.type = "button";
  setIcon(b, icon);
  b.title = title;
  b.setAttribute("aria-label", title);
  return b;
}

/** @system's notice of a comment, the message Reply and Forward act on: from the conversation's cache, else fetched. */
async function noticeOf(conversationId: string, seq: number): Promise<Message> {
  return state.caches.get(conversationId)?.messages.find((m) => m.seq === seq) ?? (await api<{ message: Message }>(`/api/messages/${seq}`)).message;
}

/**
 * One comment: who, when (a published version's comment under a later one: its version), "at 0:39" playing from there,
 * and a message's icons (Ümit #27586, #27762, #27784; not thread or sub-thread): copy and reply in view, and under ⋯
 * forward, a voice reply, read aloud, bookmark, pin, take it as a task, and on one's own edit and delete. Those that act
 * on a message act on its @system notice in the conversation, which quotes the comment and the file. Only the writer
 * edits or deletes a comment, as with a message.
 */
export function commentItem(comment: FileComment, play: ((ms: number) => void) | undefined, version?: number, on?: CommentActions): HTMLLIElement {
  const li = h("li", "pub-comment");
  const meta = h("div", "pub-comment-meta");
  meta.append(h("strong", "", `@${comment.from}`), timeOf(comment.createdAt));
  if (version !== undefined) meta.append(h("span", "pub-chip", `v${version}`));
  if (comment.atMs !== undefined && play) meta.append(atMark(comment.atMs, () => play(comment.atMs!), version === undefined ? "" : ` v${version}`));
  if (comment.editedAt !== undefined) {
    const edited = h("span", "pub-edited", "edited");
    edited.title = `Edited ${fullFormat.format(comment.editedAt)}`;
    meta.append(edited);
  }
  const text = h("p", "pub-comment-text", comment.text);
  const tools = h("span", "pub-comment-tools");
  const copy = actionButton("copy", "Copy the comment");
  copy.addEventListener("click", async () => {
    setIcon(copy, (await copyText(comment.text)) ? "check" : "x");
    setTimeout(() => setIcon(copy, "copy"), 1500);
  });
  tools.append(copy);
  const more = h("span", "pub-comment-more");
  more.hidden = true;
  const seq = comment.noticeSeq;
  if (on && seq !== undefined && state.me) {
    /** Runs `act` on the notice; a failure shows on the button. */
    const viaNotice = (button: HTMLButtonElement, icon: IconName, act: (notice: Message) => void) =>
      button.addEventListener("click", async () => {
        try {
          act(await noticeOf(on.conversationId, seq));
        } catch (error) {
          setIcon(button, "x");
          button.title = `Could not open the comment: ${errorText(error)}`;
          setTimeout(() => setIcon(button, icon), 1500);
        }
      });
    const reply = actionButton("reply", "Reply to the comment (quotes it)");
    viaNotice(reply, "reply", (notice) => {
      if (paneCovers()) closePane();
      setReplyTo(notice);
    });
    tools.append(reply);
    const forward = actionButton("forward", "Forward the comment to a person, an agent or a conversation");
    viaNotice(forward, "forward", (notice) => openForward(notice));
    const voice = actionButton("mic", "Record a voice reply to the comment");
    viaNotice(voice, "mic", (notice) => {
      if (paneCovers()) closePane();
      startVoiceReply({ kind: "conversation", id: on.conversationId }, notice);
    });
    more.append(forward, voice, speakFileButton(`comment-${on.path}`, `@${comment.from}'s comment`, text, comment.text), ownTaskButton(seq));
  } else {
    more.append(speakFileButton(`comment-${comment.id}`, `@${comment.from}'s comment`, text, comment.text));
  }
  if (on && comment.from === state.me) {
    const edit = actionButton("pencil", "Edit your comment");
    edit.addEventListener("click", () => editComment(li, text, comment, on));
    const del = actionButton("trash", "Delete your comment");
    del.addEventListener("click", () => {
      const ask = h("span", "pub-comment-ask", "Delete your comment?");
      const yes = h("button", "btn btn-danger", "Delete");
      yes.type = "button";
      const no = h("button", "btn", "Cancel");
      no.type = "button";
      no.addEventListener("click", () => ask.replaceWith(tools));
      yes.addEventListener("click", async () => {
        yes.disabled = true;
        yes.textContent = "Deleting…";
        try {
          await api(on.path, { method: "DELETE", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ from: state.me }) });
          on.changed();
        } catch (error) {
          ask.firstChild!.textContent = `Not deleted: ${errorText(error)}`;
          yes.disabled = false;
          yes.textContent = "Delete";
        }
      });
      ask.append(yes, no);
      tools.replaceWith(ask);
      no.focus();
    });
    more.append(edit, del);
  }
  // ⋯ unfolds the rest, as on a message; bookmark and pin need the notice itself, so they come with the first unfold.
  const overflow = h("button", "msg-action-btn pub-comment-btn pub-comment-overflow", "⋯");
  overflow.type = "button";
  overflow.title = "More comment actions";
  overflow.setAttribute("aria-label", overflow.title);
  overflow.setAttribute("aria-expanded", "false");
  let filled = false;
  overflow.addEventListener("click", async () => {
    more.hidden = !more.hidden;
    overflow.setAttribute("aria-expanded", String(!more.hidden));
    if (more.hidden || filled || !on || seq === undefined || !state.me) return;
    filled = true;
    try {
      const notice = await noticeOf(on.conversationId, seq);
      more.insertBefore(bookmarkButton(notice), more.children[3] ?? null);
      if (state.conversations.get(on.conversationId)?.members.includes(state.me)) more.insertBefore(pinButton(notice), more.children[4] ?? null);
    } catch {
      filled = false;
    }
  });
  tools.append(overflow, more);
  meta.append(tools);
  li.append(meta, text);
  return li;
}

/** ✎ on one's own comment: its text in a box, Save puts it (the notice in the conversation changes with it), Cancel. */
function editComment(li: HTMLLIElement, shown: HTMLElement, comment: FileComment, on: CommentActions): void {
  if (li.querySelector(".pub-comment-edit")) return;
  const form = h("form", "pub-comment-edit");
  const box = h("textarea", "pub-text");
  box.value = comment.text;
  box.rows = 2;
  box.maxLength = 4000;
  box.setAttribute("aria-label", "Your comment");
  const save = h("button", "btn btn-primary", "Save");
  save.type = "submit";
  const cancel = h("button", "btn", "Cancel");
  cancel.type = "button";
  const status = h("span", "pub-status");
  const row = h("div", "pub-edit-row");
  row.append(status, cancel, save);
  form.append(box, row);
  cancel.addEventListener("click", () => form.replaceWith(shown));
  box.addEventListener("keydown", (event) => {
    if (event.key === "Escape") form.replaceWith(shown);
  });
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const said = box.value.trim();
    if (!said || said === comment.text) {
      form.replaceWith(shown);
      return;
    }
    save.disabled = true;
    try {
      await api(on.path, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ from: state.me, text: said }) });
      on.changed();
    } catch (error) {
      status.textContent = `Not saved: ${errorText(error)}`;
      save.disabled = false;
    }
  });
  shown.replaceWith(form);
  box.focus();
  box.setSelectionRange(box.value.length, box.value.length);
}

/** Plays `media` from `ms`, brought into view (a comment's "at 0:39"). */
export function playFrom(media: HTMLMediaElement, ms: number): void {
  openVideo(media);
  const seek = () => { media.currentTime = ms / 1000; };
  if (media.readyState >= 1) seek();
  else media.addEventListener("loadedmetadata", seek, { once: true });
  // With a call in another tab it waits here, so that it begins at `ms` and nowhere else (Codex #43892).
  void (media instanceof HTMLAudioElement ? quietBefore(media) : Promise.resolve()).then(() => media.play()).catch(() => undefined);
  media.scrollIntoView({ block: "nearest", behavior: "smooth" });
}

/**
 * A comment box (a published version's, a shared file's: Ümit #25020), made like the room's message box (Ümit #27785,
 * #27789, #27790): one line that grows as you write, 🎤 and the paper plane inside its frame, no "Post comment" words;
 * Enter or Return posts, on a phone too (Ümit #27805; Shift+Enter a new line on a computer); @ and # complete as in
 * the room (Ümit #27788), and an agent named in it is woken. For video and audio "at m:ss" from its player under it.
 * `post` sends what was written and has the list fetched again.
 */
export function commentBox(id: string, media: HTMLMediaElement | null, post: (comment: { text: string; atMs?: number }) => Promise<void>): HTMLElement {
  const box = h("form", "pub-composer");
  const text = h("textarea", "pub-text");
  text.id = `comment-${id}`;
  text.rows = 1;
  text.maxLength = 4000;
  text.setAttribute("aria-label", "Comment");
  const grow = () => {
    text.style.height = "auto";
    text.style.height = `${Math.min(text.scrollHeight + 2, 160)}px`;
  };
  // Its @/# menu sits in the frame and takes ↑ ↓ Enter Tab Escape first, so it is wired before Enter posts.
  const frame = h("div", "pub-composer-box");
  mentionsIn(text, frame);
  const row = h("div", "pub-composer-row");
  let at: HTMLInputElement | undefined;
  let touched = false;
  if (media) {
    const mark = h("label", "pub-at-check");
    at = h("input");
    at.type = "checkbox";
    const said = h("span", "", "at 0:00");
    mark.append(at, said);
    // Ticked once the player was moved, unless she unticked it herself (Can #24644).
    const follow = () => {
      said.textContent = `at ${formatClock(media.currentTime * 1000)}`;
      if (!touched) at!.checked = media.currentTime > 0;
    };
    media.addEventListener("timeupdate", follow);
    media.addEventListener("seeked", follow);
    at.addEventListener("change", () => (touched = true));
    row.append(mark);
  }
  const send = h("button", "send-btn pub-send");
  send.type = "submit";
  setIcon(send, "send");
  send.title = "Post comment";
  send.setAttribute("aria-label", send.title);
  const status = h("p", "pub-status");
  status.setAttribute("role", "status");
  row.append(status);
  text.addEventListener("input", grow);
  text.addEventListener("keydown", (event) => {
    if (event.defaultPrevented) return;
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      box.requestSubmit();
    }
  });
  box.addEventListener("submit", (event) => {
    event.preventDefault();
    if (send.disabled) return;
    const said = text.value.trim();
    if (!said) {
      status.textContent = "Write a comment first.";
      return;
    }
    send.disabled = true;
    status.textContent = "Sending…";
    const atMs = media && at?.checked ? Math.round(media.currentTime * 1000) : undefined;
    void (async () => {
      try {
        await post({ text: said, ...(atMs === undefined ? {} : { atMs }) });
        text.value = "";
        grow();
        touched = false;
        status.textContent = "Sent.";
      } catch (error) {
        status.textContent = `Not sent: ${errorText(error)}`;
      } finally {
        send.disabled = false;
      }
    })();
  });
  frame.append(dictated(text), send);
  box.append(frame, row);
  return box;
}

/** The file of `version`, in its block. */
function versionView(version: PublishedVersion, conversationId: string): FileView {
  const source = h("button", "link-btn doc-download", `#${version.seq}`);
  source.type = "button";
  source.title = "Show the message that shared it";
  source.addEventListener("click", () => void hooks.showMessage(version.seq));
  const visible = [source];
  if (state.me) visible.push(sendFileButton(version.file, { seq: version.seq, conversationId }, true));
  return feedPage(fileView(version.file, visible, version.seq, undefined, () => newerThan(conversationId, version), version.id), version.file, conversationId);
}

function blockOf(version: PublishedVersion, conversationId: string): Block {
  const known = blocks.get(version.id);
  if (known) return known;
  const view = versionView(version, conversationId);
  const media = view.element.querySelector<HTMLMediaElement>("video, audio");
  const meta = h("div", "pub-version-meta");
  const comments = h("ol", "pub-comments");
  const element = h("div", "pub-version");
  element.append(
    meta,
    view.element,
    comments,
    commentBox(`pub-${version.id}`, media, async (comment) => {
      await postJson(`/api/published/${version.id}/comments`, { from: state.me, ...comment });
      publishedChanged(conversationId);
    })
  );
  const block: Block = {
    version,
    latest: false,
    file: version.file.id,
    view,
    showing: {
      element: () => block.view.element,
      newer: () => (block.version.file.id === block.file ? undefined : block.version),
      view: async (now) => versionView(now, conversationId),
      took: (next, now) => Object.assign(block, { view: next, file: now.file.id }),
    },
    element,
    meta,
    comments,
    media,
    armed: false,
    seek: (ms) => {
      if (media) playFrom(media, ms);
    },
  };
  blocks.set(version.id, block);
  whenSeen(element, () => showReplaced(block, conversationId));
  return block;
}

function dropBlock(block: Block): void {
  blocks.delete(block.version.id);
  forgetSeen(block.element);
}

/**
 * The version's file was replaced in place (Can #44376): in sight, its block shows the new one, the comment being written
 * staying. A recording plays on, and stays while a comment that may be about a moment of it is written: the new one
 * comes when the block is next in sight or drawn.
 */
function showReplaced(block: Block, conversationId: string): void {
  if (block.version.file.id === block.file || !inSight(block.element)) return;
  if (!block.media) return void keepUp(block.showing);
  if (!block.media.paused || block.element.querySelector("textarea")?.value) return;
  dropBlock(block);
  const next = blockOf(block.version, conversationId);
  drawBlock(next, block.version, conversationId, block.latest);
  block.element.replaceWith(next.element);
}

/** Only files were replaced in `list`: each such version's line says when, and its block shows the new one. */
function drawReplaced(conversationId: string, list: PublishedName[]): void {
  for (const name of list) {
    const card = cards.get(cardKey(conversationId, name.name));
    if (!card) continue;
    card.data = name;
    for (const version of name.versions) {
      const block = blocks.get(version.id);
      if (!block || block.version.updatedAt === version.updatedAt) continue;
      block.version = version;
      drawLine(block, conversationId);
      showReplaced(block, conversationId);
    }
  }
}

/** Draws `version`'s line and comments into its kept block. */
function drawBlock(block: Block, version: PublishedVersion, conversationId: string, latest: boolean): void {
  Object.assign(block, { version, latest });
  drawLine(block, conversationId);
  const removeOf = (c: FileComment) => ({ conversationId, path: `/api/published/${version.id}/comments/${c.id}`, changed: () => publishedChanged(conversationId) });
  block.comments.replaceChildren(...version.comments.map((c) => commentItem(c, block.media ? block.seek : undefined, undefined, removeOf(c))));
  block.comments.hidden = version.comments.length === 0;
  showReplaced(block, conversationId);
}

/** "v2 · @umit · 12/26/2026 at 1:05pm · updated 13:40 · Unpublish", over a version's file. */
function drawLine(block: Block, conversationId: string): void {
  const { version, latest } = block;
  const updated = h("time", "pub-when");
  if (version.updatedAt !== undefined) {
    updated.textContent = `updated ${updateTime(version.updatedAt)}`;
    updated.dateTime = new Date(version.updatedAt).toISOString();
    updated.title = fullFormat.format(version.updatedAt);
  }
  const unpublish = h("button", "link-btn pub-unpublish", block.armed ? `Unpublish v${version.version}? Press again` : "Unpublish");
  unpublish.type = "button";
  unpublish.title = "Take this version out of Published (the file stays shared)";
  unpublish.addEventListener("click", () => {
    if (!block.armed) {
      block.armed = true;
      unpublish.textContent = `Unpublish v${version.version}? Press again`;
      setTimeout(() => {
        block.armed = false;
        unpublish.textContent = "Unpublish";
      }, 4000);
      return;
    }
    unpublish.disabled = true;
    void (async () => {
      try {
        const answer = await api<PublishedFilesResponse>(`/api/conversations/${encodeURIComponent(conversationId)}/published/${version.id}`, {
          method: "DELETE",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ from: state.me }),
        });
        dropBlock(block);
        setList(conversationId, answer.published);
      } catch (error) {
        unpublish.disabled = false;
        unpublish.textContent = `Not unpublished: ${errorText(error)}`;
      }
    })();
  });
  block.meta.replaceChildren(
    h("span", latest ? "pub-chip pub-chip-latest" : "pub-chip", `v${version.version}`),
    h("span", "pub-by", `@${version.publishedBy}`),
    timeOf(version.publishedAt),
    ...(version.updatedAt === undefined ? [] : [updated]),
    unpublish
  );
}

/** Puts `children` into `parent` in order, moving only what is out of place (a moved player would pause). */
function place(parent: HTMLElement, children: HTMLElement[]): void {
  const keep = new Set<Element>(children);
  for (const child of [...parent.children]) if (!keep.has(child)) child.remove();
  children.forEach((child, i) => {
    if (parent.children[i] !== child) parent.insertBefore(child, parent.children[i] ?? null);
  });
}

function fold(label: string, open: boolean, toggle: () => void): HTMLButtonElement {
  const button = h("button", "link-btn pub-fold", `${open ? "▾" : "▸"} ${label}`);
  button.type = "button";
  button.setAttribute("aria-expanded", String(open));
  button.addEventListener("click", toggle);
  return button;
}

function drawCard(card: Card, conversationId: string): void {
  const data = card.data;
  if (!data) return;
  const [latest, ...earlier] = data.versions;
  if (!latest) return;
  card.head.replaceChildren(h("h3", "pub-name", data.name), h("span", "pub-head-version", `v${latest.version}`));
  const latestBlock = blockOf(latest, conversationId);
  drawBlock(latestBlock, latest, conversationId, true);
  place(card.latest, [latestBlock.element]);
  // An at-mark under the latest version for an earlier one opens that version and plays it there (Codex #24647).
  const playEarlier = (version: PublishedVersion) => (ms: number) => {
    card.earlierOpen = true;
    drawCard(card, conversationId);
    blockOf(version, conversationId).seek(ms);
  };
  const olderComments = earlier.flatMap((v) => v.comments.map((c) => ({ c, v })));
  if (olderComments.length > 0) {
    const n = olderComments.length;
    const list = h("ol", "pub-comments pub-older-comments");
    list.hidden = !card.olderOpen;
    list.append(
      ...olderComments.map(({ c, v }) =>
        commentItem(c, v.file.mimeType.startsWith("video/") || v.file.mimeType.startsWith("audio/") ? playEarlier(v) : undefined, v.version, {
          conversationId,
          path: `/api/published/${v.id}/comments/${c.id}`,
          changed: () => publishedChanged(conversationId),
        })
      )
    );
    card.older.replaceChildren(
      fold(`${n} comment${n === 1 ? "" : "s"} on earlier versions`, card.olderOpen, () => {
        card.olderOpen = !card.olderOpen;
        drawCard(card, conversationId);
      }),
      list
    );
  } else card.older.replaceChildren();
  if (earlier.length > 0) {
    const n = earlier.length;
    const button = fold(`${n} earlier version${n === 1 ? "" : "s"}`, card.earlierOpen, () => {
      card.earlierOpen = !card.earlierOpen;
      drawCard(card, conversationId);
    });
    // Built when first opened: each earlier version loads its file only then.
    const shown = card.earlierOpen
      ? earlier.map((v) => {
          const block = blockOf(v, conversationId);
          drawBlock(block, v, conversationId, false);
          return block.element;
        })
      : [];
    const list = card.earlier.querySelector<HTMLElement>(".pub-earlier-list") ?? h("div", "pub-earlier-list");
    place(list, shown);
    list.hidden = !card.earlierOpen;
    place(card.earlier, [button, list]);
  } else card.earlier.replaceChildren();
}

const cardKey = (conversationId: string, name: string): string => `${conversationId}\n${name.toLowerCase()}`;

function cardOf(conversationId: string, name: PublishedName): Card {
  const key = cardKey(conversationId, name.name);
  let card = cards.get(key);
  if (!card) {
    const element = h("article", "pub-card");
    card = { element, head: h("div", "pub-head"), latest: h("div", "pub-latest"), older: h("div", "pub-older"), earlier: h("div", "pub-earlier"), olderOpen: false, earlierOpen: false };
    element.append(card.head, card.latest, card.older, card.earlier);
    cards.set(key, card);
  }
  card.data = name;
  return card;
}

/** The Published view of `conversationId` into `host`, updating what is shown in place. */
export function renderPublished(host: HTMLElement, conversationId: string): void {
  // Asked for again if something was published since; shown as it was meanwhile.
  publishedOf(conversationId);
  const entry = lists.get(conversationId);
  if (!entry || (!entry.list && !entry.error)) {
    host.replaceChildren(h("p", "doc-note pane-pad", "Loading…"));
    return;
  }
  if (entry.error) {
    host.replaceChildren(h("p", "doc-note pane-pad", `Could not load what is published: ${entry.error}`));
    return;
  }
  const list = entry.list ?? [];
  if (list.length === 0) {
    host.replaceChildren(h("p", "doc-note pane-pad", "Nothing published here yet. In All files, “Publish…” on a file gives it a name."));
    return;
  }
  let root = roots.get(conversationId);
  if (!root) {
    root = h("div", "pub-list");
    roots.set(conversationId, root);
  }
  const shown = list.map((name) => {
    const card = cardOf(conversationId, name);
    drawCard(card, conversationId);
    return card.element;
  });
  place(root, shown);
  if (host.firstElementChild !== root || host.children.length !== 1) host.replaceChildren(root);
}
