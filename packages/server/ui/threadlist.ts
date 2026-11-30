// "Threads" in a conversation's name menu (Ümit #18992: she wanted the thread about the demo scripts and had only
// search): its titled threads, most recently active first; a click opens the thread's first message (with threads on,
// the thread itself). Read from the Hub, so threads older than the loaded pages are listed too. The box above the list
// searches the threads' titles and messages (Ümit #19056), with no sample text in it (Ümit #18820).
import type { Conversation, ThreadsResponse } from "@agent-bus/protocol";
import { api } from "./api";
import { closeWindowButton } from "./dialogs";
import { errorText, relativeTime } from "./format";
import { hooks } from "./hooks";
import { h } from "./html";
import { loadEarlierUntil } from "./loading";
import { conversationTitle } from "./state";
import { threadHash } from "./routing";
import { threadsOn } from "./threads";

export function showThreads(conv: Conversation): void {
  const dialog = h("dialog", "dialog threads-dialog");
  const list = h("div", "threads-list", "Loading…");
  // ✕ at the top right, like New room's (Ümit #19054); "Close window" stays at the bottom (Can, 15 Nov).
  const close = h("button", "link-btn dialog-x", "✕");
  close.type = "button";
  close.title = "Close (Esc)";
  close.setAttribute("aria-label", "Close");
  close.addEventListener("click", () => dialog.close());
  const head = h("div", "group-head");
  head.append(h("h2", "", `Threads in ${conversationTitle(conv)}`), close);
  const filter = h("input", "threads-filter");
  filter.type = "search";
  filter.autocomplete = "off";
  const label = h("label", "threads-filter-label", "Search the threads: their titles and messages");
  label.append(filter);
  dialog.append(head, label, list, closeWindowButton(dialog));
  dialog.addEventListener("close", () => dialog.remove());
  document.body.append(dialog);
  dialog.showModal();

  let asked = 0;
  const load = async (): Promise<void> => {
    const q = filter.value.trim();
    const mine = ++asked;
    let threads: ThreadsResponse["threads"];
    try {
      const query = q ? `?q=${encodeURIComponent(q)}` : "";
      threads = (await api<ThreadsResponse>(`/api/conversations/${encodeURIComponent(conv.id)}/threads${query}`)).threads;
    } catch (error) {
      if (mine === asked) list.textContent = `Not loaded: ${errorText(error)}`;
      return;
    }
    if (mine !== asked) return; // a newer search has started
    if (threads.length === 0) {
      list.textContent = q
        ? "No thread has all those words."
        : "No titled threads here yet. A thread gets its title from the agent that first answers in it.";
      return;
    }
    list.replaceChildren(
      ...threads.map((t) => {
        const b = h("button", "threads-item");
        b.type = "button";
        const replies = t.replies === 1 ? "1 reply" : `${t.replies} replies`;
        b.append(h("span", "threads-title", t.title), h("span", "threads-meta", `#${t.seq} · ${replies} · ${relativeTime(t.lastAt)}`));
        // With threads on, the thread itself (Opus review S17: it only flashed the first message in the room, so the
        // thread was a second click away), after loading earlier pages back to its first message: an older thread's
        // address with its first message not loaded falls back to the room (Astra review S18). With threads off, the
        // first message in the room.
        b.addEventListener("click", () => {
          dialog.close();
          if (!threadsOn()) return void hooks.showMessage(t.seq);
          void loadEarlierUntil(conv.id, t.seq).then(() => {
            location.hash = threadHash(conv.id, t.seq);
          });
        });
        return b;
      })
    );
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  filter.addEventListener("input", () => {
    clearTimeout(timer);
    timer = setTimeout(() => void load(), 250);
  });
  void load();
}
