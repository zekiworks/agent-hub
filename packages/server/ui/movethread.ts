// "Move thread…" in an open thread's ⋯ (Ümit #25684, #25686): a list like Forward's of the rooms, projects and groups
// I am in, newest first, with a search box (nothing written inside it: Ümit #24163) and ✕ to close (no Cancel). Under
// it, "Into": the thread goes in as a thread of its own, or into one of the picked room's titled threads (Ümit #34192;
// this room's too). The Hub moves the thread's first message and every reply, numbers kept, and leaves @system's
// `moved>` note in the room it left (POST /api/messages/:seq/move-thread); then the thread (or the one it went into)
// opens where it is now.
import type { Conversation, MoveThreadResponse, ThreadsResponse } from "@agent-bus/protocol";
import { api, postJson } from "./api";
import { PHONE } from "./dom";
import { errorText } from "./format";
import { h } from "./html";
import { hooks } from "./hooks";
import { loadEarlierUntil, loadMessages } from "./loading";
import { threadHash, viewHash } from "./routing";
import { pushAddress, replaceAddress } from "./nav";
import { conversationAddress, conversationTitle, state, type View } from "./state";

interface Place {
  conv: Conversation;
  label: string;
  hint: string;
}

/** The rooms, projects and groups I am in, `here` first (only into one of its threads), then the most recently active. */
function places(here: string): Place[] {
  return Array.from(state.conversations.values())
    .filter((c) => (c.kind === "group" || c.kind === "project") && c.members.includes(state.me) && !c.archived && !c.preview)
    .sort((a, b) => (a.id === here ? -1 : b.id === here ? 1 : b.lastMessageAt - a.lastMessageAt))
    .map((c) => {
      const label = conversationTitle(c);
      const address = conversationAddress(c);
      const kind = c.kind === "project" && !c.room ? "project" : c.kind === "group" ? "group" : "room";
      return { conv: c, label, hint: c.id === here ? `this ${kind}` : address && label !== address ? address : kind };
    });
}

/** Opens thread `root` in conversation `id`, where it has just moved: loaded afresh, back to its first message. */
async function openMoved(id: string, root: number): Promise<void> {
  state.caches.delete(id);
  await loadMessages(id);
  const view: View = { kind: "conversation", id };
  pushAddress(viewHash(view));
  hooks.applyView(view);
  await loadEarlierUntil(id, root);
  replaceAddress(threadHash(id, root));
  hooks.applyView(view);
}

/** The move window for thread `root` of `conv`. */
export function moveThread(conv: Conversation, root: number): void {
  if (!state.me) return;
  const title = state.caches.get(conv.id)?.messages.find((m) => m.seq === root)?.threadTitle;
  const all = places(conv.id);
  let shown = all;
  let picked: Place | undefined;
  const dialog = h("dialog", "dialog forward-dialog move-thread-dialog");
  dialog.setAttribute("aria-label", "Move thread");
  const close = h("button", "link-btn dialog-x", "✕");
  close.type = "button";
  close.title = "Close (Esc)";
  close.setAttribute("aria-label", "Close");
  close.addEventListener("click", () => dialog.close());
  const head = h("div", "group-head");
  head.append(h("h2", "", title ? `Move "${title}"` : `Move thread #${root}`), close);
  const hint = h("p", "dialog-hint", "The thread, its replies and its sub-threads move to the room you pick, as a thread of its own or into one of its threads; only that room's members will see it.");
  const search = h("input", "forward-search");
  search.type = "search";
  search.setAttribute("aria-label", "Move to");
  search.setAttribute("role", "combobox");
  search.setAttribute("aria-controls", "move-thread-choices");
  search.setAttribute("aria-expanded", "true");
  search.autocomplete = "off";
  search.setAttribute("autocorrect", "off");
  search.autocapitalize = "off";
  search.spellcheck = false;
  const toRow = h("label", "forward-thread", "To");
  toRow.append(search);
  const list = h("ul", "forward-choices");
  list.id = "move-thread-choices";
  list.setAttribute("role", "listbox");
  // Into: a thread of its own, or one of the picked room's titled threads (a sub-thread then, if it has a title).
  const into = h("select", "review-select") as HTMLSelectElement;
  into.setAttribute("aria-label", "Into");
  const intoRow = h("label", "forward-thread", "Into");
  intoRow.append(into);
  intoRow.hidden = true;
  // The room whose threads Into lists, and which load that is: an older load answering late is ignored (Codex #34321).
  let threadsFor = "";
  let threadsLoad = 0;
  let threadsLoading = false;
  // A sub-thread is under this thread already: going "into" it again would only move it.
  const parentOf = state.caches.get(conv.id)?.messages.find((m) => m.seq === root)?.threadParent;
  const error = h("div", "composer-error");
  error.hidden = true;
  error.setAttribute("role", "alert");
  const send = h("button", "btn btn-primary", "Move thread");
  send.type = "button";
  const actions = h("div", "dialog-actions");
  actions.append(send);
  dialog.append(head, hint, toRow, list, intoRow, error, actions);

  /**
   * The Into choices for the picked room: its titled threads that it may go into (not sub-threads, not this one nor the
   * one it is under, begun before it), newest activity first. Moving waits until they are there.
   */
  const loadThreads = async (place: Place): Promise<void> => {
    const load = ++threadsLoad;
    threadsFor = place.conv.id;
    threadsLoading = true;
    send.disabled = true;
    intoRow.hidden = false;
    into.replaceChildren(h("option", "", "Loading threads…"));
    into.disabled = true;
    let threads: ThreadsResponse["threads"] | undefined;
    try {
      threads = (await api<ThreadsResponse>(`/api/conversations/${encodeURIComponent(place.conv.id)}/threads?movable=${root}`)).threads;
    } catch (err) {
      if (load !== threadsLoad) return;
      error.textContent = `Could not load its threads: ${errorText(err)}`;
      error.hidden = false;
    }
    if (load !== threadsLoad) return;
    threadsLoading = false;
    send.disabled = false;
    const options: HTMLOptionElement[] = [];
    if (place.conv.id !== conv.id) {
      const own = h("option", "", "A thread of its own") as HTMLOptionElement;
      own.value = "";
      options.push(own);
    }
    for (const t of (threads ?? []).filter((t) => t.seq !== parentOf)) {
      const option = h("option", "", `${t.title} · #${t.seq}`) as HTMLOptionElement;
      option.value = String(t.seq);
      options.push(option);
    }
    if (options.length === 0) {
      const none = h("option", "", threads ? "No older titled thread here" : "Its threads did not load") as HTMLOptionElement;
      none.value = "none";
      options.push(none);
    }
    into.replaceChildren(...options);
    into.disabled = options.length === 1 && options[0]?.value === "none";
  };

  /** Into follows the room picked: its threads, or nothing while none is (a search that hides it too). */
  const syncInto = (): void => {
    if (picked && threadsFor !== picked.conv.id) void loadThreads(picked);
    else if (!picked) {
      threadsFor = "";
      threadsLoad++;
      threadsLoading = false;
      send.disabled = false;
      intoRow.hidden = true;
    }
  };

  const draw = (): void => {
    if (shown.length === 0) {
      list.replaceChildren(h("li", "forward-empty", all.length === 0 ? "You are in no other room." : "No room by that name."));
      search.removeAttribute("aria-activedescendant");
      syncInto();
      return;
    }
    list.replaceChildren(
      ...shown.map((place, i) => {
        const on = place === picked;
        const li = h("li", `forward-choice${on ? " selected picked" : ""}`);
        li.id = `move-thread-choice-${i}`;
        li.setAttribute("role", "option");
        li.setAttribute("aria-selected", String(on));
        li.append(h("span", "forward-label", `${on ? "✓ " : ""}${place.label}`), h("span", "forward-hint", place.hint));
        li.addEventListener("click", () => {
          picked = place;
          error.hidden = true;
          draw();
        });
        return li;
      })
    );
    const at = picked ? shown.indexOf(picked) : -1;
    if (at >= 0) {
      search.setAttribute("aria-activedescendant", `move-thread-choice-${at}`);
      list.children[at]?.scrollIntoView({ block: "nearest" });
    } else search.removeAttribute("aria-activedescendant");
    syncInto();
  };

  let moving = false;
  const move = async (): Promise<void> => {
    // Not while Into is loading: the move would go without the thread being picked (Codex #34321).
    if (moving || threadsLoading) return;
    if (!picked) {
      error.textContent = "Pick the room to move it to.";
      error.hidden = false;
      return;
    }
    const intoThread = into.value && into.value !== "none" && !into.disabled ? Number(into.value) : undefined;
    if (picked.conv.id === conv.id && intoThread === undefined) {
      error.textContent = "It is in this room already: pick one of its threads, or another room.";
      error.hidden = false;
      return;
    }
    moving = true;
    send.disabled = true;
    send.textContent = "Moving…";
    error.hidden = true;
    try {
      const res = await postJson<MoveThreadResponse>(`/api/messages/${root}/move-thread`, {
        from: state.me,
        toConversationId: picked.conv.id,
        ...(intoThread === undefined ? {} : { intoThread }),
      });
      state.conversations.set(res.conversation.id, res.conversation);
      dialog.close();
      await openMoved(res.conversation.id, intoThread ?? root);
    } catch (err) {
      error.textContent = `Not moved: ${errorText(err)}`;
      error.hidden = false;
      send.disabled = false;
      send.textContent = "Move thread";
    } finally {
      moving = false;
    }
  };

  search.addEventListener("input", () => {
    const q = search.value.trim().toLowerCase().replace(/^[@#]+/, "");
    shown = all.filter((p) => !q || p.label.toLowerCase().includes(q) || p.hint.toLowerCase().includes(q));
    if (picked && !shown.includes(picked)) picked = undefined;
    draw();
  });
  // ↑ ↓ pick among the rooms shown; Enter picks the first while none is, and moves once one is.
  search.addEventListener("keydown", (event) => {
    if (event.isComposing) return;
    const n = shown.length;
    const at = picked ? shown.indexOf(picked) : -1;
    if (event.key === "ArrowDown" && n > 0) picked = shown[(at + 1) % n];
    else if (event.key === "ArrowUp" && n > 0) picked = shown[at <= 0 ? n - 1 : at - 1];
    else if (event.key === "Enter") {
      if (!picked && shown[0]) picked = shown[0];
      else void move();
    } else return;
    event.preventDefault();
    draw();
  });
  send.addEventListener("click", () => void move());
  dialog.addEventListener("close", () => dialog.remove());
  document.body.append(dialog);
  draw();
  dialog.showModal();
  // Phones: no keyboard over the list until the person taps the search (they mostly pick from the list).
  if (!PHONE.matches) search.focus();
}
