// History (Can #34322): my own last 20 messages, wherever I wrote them, newest first, in the Workspace, from its rail
// (the button below Bugs). Each as the room draws it, under where it is and when; its place opens it in its
// conversation. Read from the bus (GET /api/sent), so it is the same on every device, and drawn again when I send one.
import type { Message, ReadResponse } from "@agent-bus/protocol";
import { api } from "./api";
import { paneCovers } from "./dom";
import { errorText, relativeTime } from "./format";
import { hooks } from "./hooks";
import { showActionsOnHover } from "./hoveractions";
import { h } from "./html";
import { closePane, refreshPane, registerExtension } from "./pane";
import { renderElsewhere } from "./render";
import { conversationTitle, state } from "./state";

const SHOWN = 20;

/** Phones: the list covers the conversation, so opening a message closes it (as Bookmarks does). */
function open(seq: number): void {
  if (paneCovers()) closePane();
  void hooks.showMessage(seq);
}

/** Bumped by every draw and every invalidation: an answer for an older one is dropped (Codex #34350). */
let asked = 0;
/** The messages drawn and the ones they quote: an edit or deletion of one draws the list again. */
let shown = new Set<number>();
/** Messages that changed while the list was being read: if it holds one of them, or quotes one, it is read again. */
let changedMeanwhile: Set<number> | undefined;

/**
 * The list may be out of date (I left or was taken out of a room, the page came back from a dropped connection, a
 * bookmark changed): it is drawn again from the bus if it is open, and an answer already on its way is dropped.
 */
export function historyStale(): void {
  asked++;
  changedMeanwhile = undefined;
  refreshPane("history");
}

/** A message changed or came: the list is drawn again if it is mine, or one drawn or quoted there. */
export function historyChanged(message: Message): void {
  if (message.from === state.me || shown.has(message.seq)) historyStale();
  else changedMeanwhile?.add(message.seq);
}

registerExtension({
  id: "history",
  // Below Bugs in the rail (Can #34322).
  order: 44,
  scope: "global",
  title: () => "Your last messages",
  applies: () => !!state.me,
  rail: { icon: "history", label: () => "History", title: () => `History: your last ${SHOWN} messages, wherever you wrote them` },
  render: (body) => {
    const root = h("div", "pinned pane-pad");
    root.append(h("p", "check-note", "Loading…"));
    body.replaceChildren(root);
    const mine = ++asked;
    const changed = (changedMeanwhile = new Set());
    void api<ReadResponse>(`/api/sent?from=${encodeURIComponent(state.me)}&limit=${SHOWN}`).then(
      ({ messages, conversations }) => {
        if (mine !== asked) return;
        changedMeanwhile = undefined;
        shown = new Set(messages.flatMap((m) => (m.quote ? [m.seq, m.quote.seq] : [m.seq])));
        if ([...shown].some((seq) => changed.has(seq))) {
          historyStale();
          return;
        }
        if (messages.length === 0) {
          root.replaceChildren(h("p", "check-note", "You have written no messages yet."));
          return;
        }
        // Labels from the answer itself: the page's own list of conversations is left as it is.
        const places = new Map(conversations.map((c) => [c.id, state.conversations.get(c.id) ?? c]));
        const list = h("div", "bookmark-list");
        showActionsOnHover(list);
        for (const message of messages) {
          const item = h("div", "bookmark-item");
          const where = h("div", "bookmark-where");
          const conversation = places.get(message.conversationId);
          const place = h("button", "link-btn bookmark-open", conversation ? conversationTitle(conversation) : `#${message.seq}`);
          place.type = "button";
          place.title = "Open it in its conversation";
          place.addEventListener("click", () => open(message.seq));
          where.append(place, h("span", "bookmark-saved", relativeTime(message.createdAt)));
          const drawn = h("ol", "message-list bookmark-message");
          drawn.append(renderElsewhere(message));
          item.append(where, drawn);
          list.append(item);
        }
        root.replaceChildren(list, h("p", "check-foot", `Your last ${SHOWN} messages, newest first; only you see this list.`));
      },
      (error) => {
        if (mine !== asked) return;
        changedMeanwhile = undefined;
        root.replaceChildren(h("p", "check-note", `Could not load your messages: ${errorText(error)}`));
      }
    );
  },
});
