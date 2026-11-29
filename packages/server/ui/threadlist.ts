// "Threads…" in a conversation's name menu (Ümit #18992: she wanted the thread about the demo scripts and had only
// search): its titled threads, most recently active first; a click opens the thread's first message (with threads on,
// the thread itself). Read from the Hub, so threads older than the loaded pages are listed too.
import type { Conversation, ThreadsResponse } from "@agent-bus/protocol";
import { api } from "./api";
import { closeWindowButton } from "./dialogs";
import { errorText, relativeTime } from "./format";
import { hooks } from "./hooks";
import { h } from "./html";
import { conversationTitle } from "./state";

export async function showThreads(conv: Conversation): Promise<void> {
  const dialog = h("dialog", "dialog threads-dialog");
  const list = h("div", "threads-list", "Loading…");
  dialog.append(h("h2", "", `Threads in ${conversationTitle(conv)}`), list, closeWindowButton(dialog));
  dialog.addEventListener("close", () => dialog.remove());
  document.body.append(dialog);
  dialog.showModal();
  let threads: ThreadsResponse["threads"];
  try {
    threads = (await api<ThreadsResponse>(`/api/conversations/${encodeURIComponent(conv.id)}/threads`)).threads;
  } catch (error) {
    list.textContent = `Not loaded: ${errorText(error)}`;
    return;
  }
  if (threads.length === 0) {
    list.textContent = "No titled threads here yet. A thread gets its title from the agent that first answers in it.";
    return;
  }
  list.replaceChildren(
    ...threads.map((t) => {
      const b = h("button", "threads-item");
      b.type = "button";
      const replies = t.replies === 1 ? "1 reply" : `${t.replies} replies`;
      b.append(h("span", "threads-title", t.title), h("span", "threads-meta", `#${t.seq} · ${replies} · ${relativeTime(t.lastAt)}`));
      b.addEventListener("click", () => {
        dialog.close();
        void hooks.showMessage(t.seq);
      });
      return b;
    })
  );
}
