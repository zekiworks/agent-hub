// An answer elsewhere (Ümit, 16 Nov: "I write in one room and go to another; how do I know an answer came?"): a banner
// at the top, "↩ @logic in #toolbench-models: …", that opens the message when tapped. Phones show no browser
// notifications in a Safari tab, and the conversation list is hidden while a conversation is open. A banner stays
// until tapped, closed with ✕, or its conversation is opened (Ümit #10168: 12 s was too short to catch). One banner per
// conversation, with how many answers it holds; no limit on how many conversations (Can #11976: dropping the oldest
// silently was worse than a timer).
import { awaitsTask, destinationPath, mayAlert, whereThreads, type Conversation, type DeliveryWhere, type Message, type PostMessageResponse } from "@agent-bus/protocol";
import { ApiError, postJson } from "./api";
import { destinationText } from "./composer";
import { dom, PHONE } from "./dom";
import { errorText } from "./format";
import { hooks } from "./hooks";
import { h } from "./html";
import { setIcon } from "./icons";
import { setOwnTask } from "./inbox";
import { copyText } from "./render";
import { speakButton } from "./speak";
import { conversationTitle, state } from "./state";
import { cardText, mentionsMe } from "./text";
import { markAnsweredRead, pathOf, refetchMessage, replyExpected, replyPath } from "./threads";
import { markRead } from "./unread";
import { noteAttention } from "./attention";
import { startVoiceReply } from "./voice";
import { closePane, onWorkspaceChange } from "./pane";
import { placeConfirmed } from "./misplaced";
import { dictated } from "./dictate";

let box: HTMLElement | undefined;
/**
 * "▾ N more answers" under the banners that fit whole (Can #35690), the banner the shown page starts with, and the one
 * its last press showed: that one stays shown, also next to a reply that takes all the room, until the next press or
 * until it goes (Codex #35740: the next refit hid it again, and the next press showed it again, never the others).
 */
let moreButton: HTMLButtonElement | undefined;
let firstShown: HTMLElement | undefined;
let paged: HTMLElement | undefined;
/**
 * Each banner's height when the stack was last fitted. A banner that grows or shrinks since (a refused reply's
 * reasons, a count, a note) fits the stack again (Codex #35714); fit()'s own showing and hiding changes none of these.
 */
const fitted = new WeakMap<Element, number>();
let refit = 0;
const resized = new ResizeObserver((entries) => {
  if (refit || !entries.some(({ target }) => target.isConnected && !(target as HTMLElement).hidden && (target as HTMLElement).offsetHeight !== fitted.get(target))) return;
  refit = requestAnimationFrame(() => {
    refit = 0;
    place(savedPosition());
  });
});

/** How long a pulse of unread messages lasts; banners leave in the same time (styles.css msg-pulse, answer-leave). */
export const PULSE_MS = 1600;

/**
 * `message` answers me: it quotes me, is a task or approval that waits for me (its @names are taken off its text; not
 * one I decided meanwhile on another device), is for me without naming me (Message.notifies: its assignee's comment on a
 * bug I report, Can #35929), mentions me, follows my own last message there, or is in a DM with me. What I chose for its
 * sender decides then (Settings → Who may notify me, Can #38941): less, or also a thread I follow (`following`, as the
 * Hub said).
 */
export function answersMe(message: Message, conversation: Conversation, previous: Message | undefined, following: boolean): boolean {
  if (!state.me || message.from === state.me) return false;
  if (conversation.kind !== "all" && !conversation.members.includes(state.me)) return false;
  // Muted here: no banner either, as there is no push and no notification (ui/notify.ts, push.ts).
  if (conversation.notify?.[state.me] === "none") return false;
  const needs =
    message.quote?.from === state.me ||
    awaitsTask(message, state.me) ||
    !!message.notifies?.includes(state.me) ||
    previous?.from === state.me ||
    conversation.kind === "dm" ||
    mentionsMe(message.text);
  return mayAlert(message, conversation, state.me, state.notifyFrom.levels, { needs, follows: following });
}

/**
 * Where the person moved the banners to (Ümit #10814, codex-ui #10815: she wants to move them to read what is under
 * them), kept per browser; the banners stay on screen and above the message box.
 */
const POSITION_KEY = "agent-bus.bannerPosition";
type Position = { x: number; y: number };

function savedPosition(): Position | undefined {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(POSITION_KEY) ?? "null");
    if (value && typeof value === "object" && typeof (value as Position).x === "number" && typeof (value as Position).y === "number") return value as Position;
  } catch {
    // Not ours, or broken: the default place.
  }
  return undefined;
}

/**
 * Fit even a moved or expanded stack inside the visual viewport, so ✕ remains reachable. `keep`: a banner that stays
 * shown (its More was pressed, its reply box opened); by default the one with the focus.
 */
function place(position: Position | undefined, keep?: HTMLElement): void {
  if (!box) return;
  const vv = window.visualViewport;
  const top = vv?.offsetTop ?? 0;
  const height = vv?.height ?? innerHeight;
  const bottom = top + height;
  const left = vv?.offsetLeft ?? 0;
  // Left of the Workspace's rail when it shows (Can #31860): its buttons stay reachable under the banners.
  const rail = dom.wsRail.getBoundingClientRect();
  const right = Math.min(left + (vv?.width ?? innerWidth), rail.width > 0 ? rail.left : Infinity);
  const composerTop = dom.composer.getBoundingClientRect().top || bottom;
  // If the keyboard leaves almost no room above the composer, at least the 44 px close control can still fit.
  const limit = Math.max(Math.min(bottom, top + 60), Math.min(bottom, composerTop));
  const phone = PHONE.matches;
  // A tall desktop window shows more banners, up to 60% of what is visible so the conversation stays readable beside
  // them (Can #35690: a fixed 420 px cut the third one); never less than the 420 px it had. A phone shows one whole
  // banner and "N more", with the messages under them in sight.
  const cap = phone ? Math.max(260, Math.round(height * 0.4)) : Math.max(420, Math.round(height * 0.6));
  const available = Math.max(0, limit - top - 16);
  const room = Math.min(cap, available);
  box.style.maxWidth = `${Math.max(0, right - left - 16)}px`;
  // The banners shown fit in `room`; only one alone taller than that (expanded, a reply being written in it) takes what
  // is available, and scrolls past that.
  box.style.maxHeight = `${available}px`;
  box.classList.toggle("answer-toasts-tight", room < 140);
  // Lines of the message on a phone: what its first line and two rows of buttons leave (Ümit #41605: two were too few
  // to read what it says).
  box.style.setProperty("--phone-lines", String(Math.min(6, Math.max(2, Math.floor((room - 150) / 20)))));
  fit(room, keep ?? document.activeElement?.closest<HTMLElement>(".answer-toast") ?? undefined);
  const r = box.getBoundingClientRect();
  const maxX = Math.max(left + 8, right - r.width - 8);
  const maxY = Math.max(top + 8, limit - r.height - 8);
  // Unmoved, the banners sit over the conversation, left of a Workspace open beside it (Ümit #32658: over it, they hid
  // the right side of the page). Moved there by hand, they stay.
  const pane = dom.pane.getBoundingClientRect();
  const beside = pane.width > 0 && pane.left > dom.main.getBoundingClientRect().left + 200;
  const startX = beside ? Math.max(left + 8, Math.min(maxX, pane.left - r.width - 8)) : maxX;
  box.style.left = `${Math.round(Math.min(Math.max(position?.x ?? startX, left + 8), maxX))}px`;
  box.style.top = `${Math.round(Math.min(Math.max(position?.y ?? top + (phone ? 108 : 150), top + 8), maxY))}px`;
}

/**
 * No banner is shown cut (Can #35690: the last one showed only its first line, the rest hidden in a scroll box with no
 * sign of it). A banner with a reply written in it always shows (its draft is never put away), then the banners from
 * `firstShown` on that fit whole in `room` px; the others are hidden and counted by "▾ N more answers" under them,
 * which shows the next ones. Paging by whole banners, not scrolling: a scrolled stack cuts one at its edges again.
 * `keep` and `paged` (or else the page's first banner, when no reply holds the room) show even when taller than
 * `room`; only what must show and is taller than the screen leaves (the keyboard is up) scrolls, ✕ kept at the top.
 */
function fit(room: number, keep: HTMLElement | undefined): void {
  if (!box || !moreButton) return;
  const toasts = [...box.querySelectorAll<HTMLElement>(":scope > .answer-toast")];
  for (const toast of toasts) toast.hidden = false;
  moreButton.hidden = false;
  box.classList.remove("answer-toasts-squeezed");
  for (const toast of toasts) {
    // Cut, its text fades out and More shows the rest: as there is room now, not as it was when the banner came.
    const text = toast.querySelector<HTMLElement>(".answer-toast-text");
    const more = toast.querySelector<HTMLElement>(".answer-toast-more");
    if (text && more && !text.classList.contains("expanded")) {
      const cut = text.scrollHeight > text.clientHeight + 1;
      text.classList.toggle("clipped", cut);
      more.hidden = !cut;
    }
    fitted.set(toast, toast.offsetHeight);
  }
  const gap = parseFloat(getComputedStyle(box).rowGap) || 0;
  /** What a banner takes in the stack, with the gap after it. */
  const cost = (toast: HTMLElement) => fitted.get(toast)! + gap;
  // Too low for a first line and the count under it (Codex #35714: the count covered ✕): the count goes into the
  // first line, between who answered and ✕, and takes no room of its own.
  const squeezed = room < 2 * moreButton.offsetHeight + gap;
  const row = squeezed ? 0 : moreButton.offsetHeight + gap;
  const pinned = toasts.filter(holdsReply);
  const others = toasts.filter((toast) => !pinned.includes(toast));
  const budget = room + gap - pinned.reduce((sum, toast) => sum + cost(toast), 0);
  /** The index in `others` after the last one that fits from `from` on, room left for the count if any stay hidden. */
  const end = (from: number, must: boolean): number => {
    let used = 0;
    let to = from;
    while (to < others.length && (used + cost(others[to]!) <= budget || (must && to === from))) used += cost(others[to++]!);
    if (from === 0 && to === others.length) return to;
    while (to > from + (must ? 1 : 0) && used + row > budget) used -= cost(others[--to]!);
    return to;
  };
  const must = pinned.length === 0;
  // All fit: from the first. Otherwise from where "N more" went (the next one, if a reply was written in that one
  // since), and from the one "N more" showed or `keep` if it would be hidden.
  const at = firstShown ? toasts.indexOf(firstShown) : -1;
  let from = end(0, must) === others.length ? 0 : Math.max(0, others.findIndex((toast) => toasts.indexOf(toast) >= at));
  let to = end(from, must);
  for (const shown of [paged, keep]) {
    const i = shown ? others.indexOf(shown) : -1;
    if (i >= 0 && (i < from || i >= to)) to = end((from = i), true);
  }
  if (to > from) firstShown = others[from];
  let hidden = 0;
  others.forEach((toast, i) => {
    toast.hidden = i < from || i >= to;
    // One fading out while hidden is gone already: not counted.
    if (toast.hidden && !toast.classList.contains("answer-toast-leaving")) hidden++;
  });
  moreButton.hidden = hidden === 0;
  moreButton.lastChild!.textContent = `${hidden} more answer${hidden === 1 ? "" : "s"}`;
  box.classList.toggle("answer-toasts-squeezed", squeezed);
}

/**
 * "▾ N more answers": the banners after the shown ones, or from the first again after the last (Can #35690). Always
 * one not shown before, also when a long banner or a reply takes all the room; scrolled to the top of the stack, where
 * it is seen also when a reply above it takes the room on screen (Codex #35740).
 */
function showMore(): void {
  if (!box) return;
  const others = [...box.querySelectorAll<HTMLElement>(":scope > .answer-toast")].filter((toast) => !holdsReply(toast));
  const last = others.findLastIndex((toast) => !toast.hidden);
  const next = last < 0 ? (firstShown && others.includes(firstShown) ? firstShown : others[0]!) : (others[last + 1] ?? others[0]!);
  firstShown = paged = next;
  place(savedPosition(), next);
  box.scrollTop += next.getBoundingClientRect().top - box.getBoundingClientRect().top - box.clientTop;
}

/**
 * Pressing anywhere on a banner and dragging moves all of them (mouse and touch: pointer events); a tap opens its
 * message (Ümit #12199: the hand cursor says it moves, no "Reset position"). Its buttons and reply box keep their own
 * clicks. Not relying on the browser's click: after a touch drag Chrome sometimes sends none for the next tap.
 */
function makeHandle(handle: HTMLElement, tap: () => void): void {
  handle.addEventListener("pointerdown", (down) => {
    if (!box || down.button !== 0 || (down.target as Element).closest("button:not(.answer-toast-open), textarea, input, a, .answer-toast-form")) return;
    const start = box.getBoundingClientRect();
    let moving = false;
    // Captured at once: a quick mouse move leaves the line before the drag is recognised.
    handle.setPointerCapture(down.pointerId);
    const move = (event: PointerEvent) => {
      const dx = event.clientX - down.clientX;
      const dy = event.clientY - down.clientY;
      if (!moving && Math.hypot(dx, dy) < 6) return; // a tap stays a tap
      moving = true;
      event.preventDefault();
      place({ x: start.left + dx, y: start.top + dy });
    };
    const cleanup = () => {
      handle.removeEventListener("pointermove", move);
      handle.removeEventListener("pointerup", end);
      handle.removeEventListener("pointercancel", cleanup);
    };
    // A cancelled gesture (the system took it: a scroll, a call) only cleans up; it opens nothing (codex-ui #12455).
    const end = (up: PointerEvent) => {
      cleanup();
      if (!moving) {
        swallowClickAt(up.clientX, up.clientY);
        return tap();
      }
      if (!box) return;
      const r = box.getBoundingClientRect();
      localStorage.setItem(POSITION_KEY, JSON.stringify({ x: Math.round(r.left), y: Math.round(r.top) }));
    };
    handle.addEventListener("pointermove", move);
    handle.addEventListener("pointerup", end);
    handle.addEventListener("pointercancel", cleanup);
  });
}

/**
 * After a tap opens a message its banner is gone, and the browser's own click for that tap lands on whatever was under
 * the finger: on a phone the tab row or the conversation's header, which took Ümit somewhere else (#12447). Only that
 * click is dropped: the first click after the tap, if it comes where the finger lifted and within half a second. Any
 * other click (the browser sent none for the tap, and this is a new one elsewhere) goes through (codex-ui #12455).
 */
function swallowClickAt(x: number, y: number): void {
  const until = performance.now() + 500;
  const first = (event: MouseEvent) => {
    document.removeEventListener("click", first, { capture: true });
    if (performance.now() > until || Math.hypot(event.clientX - x, event.clientY - y) > 12) return;
    event.preventDefault();
    event.stopPropagation();
  };
  document.addEventListener("click", first, { capture: true });
  setTimeout(() => document.removeEventListener("click", first, { capture: true }), 500);
}

// Rotation, a resized window, or the phone keyboard opening: the moved banners are fitted into what is visible again.
window.addEventListener("resize", () => place(savedPosition()));
// The Workspace opening or closing moves where the banners start.
onWorkspaceChange(() => place(savedPosition()));
window.visualViewport?.addEventListener("resize", () => place(savedPosition()));

/**
 * The messages that had their banner. One that comes live while the page still fetches what it missed (after a
 * reconnect) is in what it fetches too, and counted twice.
 */
const answered = new Set<number>();

/**
 * Shows `message` in its conversation's banner; false when it had one. `at`: where it is, as the Hub said in its frame
 * (ViewerServerFrame.where); without it (answers that came while the page was away) from the message's own thread
 * fields.
 */
export function showAnswer(message: Message, conversation: Conversation, at?: DeliveryWhere): boolean {
  if (answered.has(message.seq)) return false;
  answered.add(message.seq);
  // On a phone it lay over the call's own buttons, hanging up among them.
  if (hooks.shownInCall(message)) return false;
  if (!box || !moreButton) {
    box = h("div", "answer-toasts");
    box.setAttribute("aria-live", "polite");
    // A real button, last in the stack, so the keyboard reaches it after the banners; ▾ is not part of its name.
    moreButton = h("button", "answer-toasts-more");
    moreButton.type = "button";
    moreButton.title = "Show the answers that do not fit here";
    const arrow = h("span", "", "▾ ");
    arrow.setAttribute("aria-hidden", "true");
    moreButton.append(arrow, h("span", "", ""));
    moreButton.addEventListener("click", showMore);
    tapOnTouchEnd(moreButton);
    box.append(moreButton);
    document.body.append(box);
    // A banner coming, or going in any way (✕, ✓ Seen, opened, faded out, replaced), fits the stack again and counts
    // what does not fit (Can #35690). The page shown stays where it is (Codex #35714: opening a hidden banner before
    // it moved the page on): if its first banner went, it starts with that one's neighbour.
    new MutationObserver((records) => {
      for (const record of records) {
        for (const node of record.removedNodes) {
          resized.unobserve(node as Element);
          if (node === paged) paged = undefined;
          if (node !== firstShown) continue;
          firstShown = [record.nextSibling, record.previousSibling].find((n): n is HTMLElement => n instanceof HTMLElement && n.classList.contains("answer-toast"));
        }
      }
      place(savedPosition());
    }).observe(box, { childList: true });
  }
  // A newer answer in the same conversation takes the old banner's place and counts it.
  const previous = box.querySelector<HTMLElement>(`.answer-toast[data-conversation="${CSS.escape(conversation.id)}"]:not(.answer-toast-leaving)`);
  const count = Number(previous?.dataset.count ?? 0) + 1;
  // A reply being written there stays as it is, as does a newer answer (this one was missed before it); only the
  // count moves.
  if (previous && (previous.querySelector(".answer-toast-form") || Number(previous.dataset.seq) > message.seq)) {
    previous.dataset.count = String(count);
    const where = previous.querySelector(".answer-toast-where");
    if (where) where.textContent = `${where.textContent?.replace(/ · \d+ new$/, "")} · ${count} new`;
    return true;
  }
  previous?.remove();
  const toast = h("div", "answer-toast");
  toast.dataset.conversation = conversation.id;
  toast.dataset.count = String(count);
  toast.dataset.seq = String(message.seq);
  const activate = () => {
    // A reply being written in it stays: going to the message must not throw it away (codex-ui #12361).
    if (!holdsReply(toast)) toast.remove();
    void hooks.showMessage(message.seq);
    if (message.fromKind === "agent") noteAttention(message.seq, "banner-opened");
  };
  // The header row: a visible grip, who/where, and ✕ (codex-ui #10866: the grip says it moves). Where: the room, its
  // thread and sub-thread (Ümit #35065: she answered in the wrong one).
  const head = h("div", "answer-toast-head");
  toast.title = "Drag the grip to move these notifications; tap to open the message";
  const path = destinationPath([conversationTitle(conversation)], pathOf(conversation.id, message, at), "short");
  const where = `↩ @${message.from} in ${path}${count > 1 ? ` · ${count} new` : ""}`;
  head.append(h("span", "answer-toast-grip", "⠿"), h("span", "answer-toast-where", where));
  makeHandle(toast, activate);
  const dismiss = h("button", "answer-toast-close", "✕");
  dismiss.type = "button";
  dismiss.title = "Close, leaving it unseen (✓ Seen marks it seen)";
  dismiss.setAttribute("aria-label", "Close this notification");
  head.append(dismiss);
  // Not a <button>, which may hold no list or table.
  const open = h("div", "answer-toast-open");
  open.tabIndex = 0;
  open.setAttribute("role", "button");
  // The whole text, a few lines of it shown; "More" lets the rest out (Ümit #10782: she could not read them).
  const body = cardText(message);
  open.append(body);
  // A tap opens it through the handle above; a screen reader through click, the keyboard through its keys.
  open.addEventListener("click", (event) => {
    if (event.detail === 0) activate();
  });
  open.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    if (!event.repeat) activate();
  });
  dismiss.addEventListener("click", (event) => {
    event.stopPropagation();
    toast.remove();
  });
  tapOnTouchEnd(dismiss);
  toast.append(head, open);
  resized.observe(toast);
  moreButton.before(toast);
  const row = h("div", "answer-toast-row");
  // Shown while the text is cut (fit).
  const more = h("button", "link-btn answer-toast-more", "More");
  more.type = "button";
  more.hidden = true;
  more.addEventListener("click", () => {
    const expanded = body.classList.toggle("expanded");
    more.textContent = expanded ? "Less" : "More";
    place(savedPosition(), toast);
  });
  row.append(more);
  // Answer it here, without going to its conversation (Ümit #12130): a box in the banner, sent as a reply to it.
  const reply = h("button", "link-btn answer-toast-reply");
  reply.type = "button";
  setIcon(reply, "reply", "Reply");
  reply.title = `Reply to @${message.from} here, without leaving this conversation`;
  reply.addEventListener("click", () => replyIn(toast, message, conversation, at));
  // Or keep it as a task for myself, in my inbox (Can #12197).
  const take = h("button", "link-btn answer-toast-reply");
  take.type = "button";
  const drawTake = (taken: boolean) => {
    setIcon(take, "task", taken ? "In your inbox ✓" : "Task for me");
    take.disabled = taken;
    take.title = taken ? "One of your tasks, in your inbox" : "Put it in your inbox as a task for yourself (only you see it)";
  };
  drawTake(state.ownTasks.some((t) => t.seq === message.seq));
  take.addEventListener("click", () => {
    take.disabled = true;
    setOwnTask(message.seq, "open").then(
      () => drawTake(true),
      (error) => {
        take.disabled = false;
        take.title = `Not saved: ${errorText(error)}`;
      }
    );
  });
  // Copy its text (Ümit #12447): dragging leaves no way to select it, so a button does it, and says whether it worked.
  const copy = h("button", "link-btn answer-toast-reply");
  copy.type = "button";
  setIcon(copy, "copy", "Copy");
  copy.title = "Copy the whole message";
  copy.setAttribute("aria-live", "polite");
  copy.addEventListener("click", async () => {
    const copied = await copyText(message.text);
    setIcon(copy, copied ? "check" : "x", copied ? "Copied" : "Not copied: open the message and copy it there");
    setTimeout(() => setIcon(copy, "copy", "Copy"), copied ? 1500 : 4000);
  });
  // Answer it by voice, or hear it (Ümit #12766): the message box's recording panel, sent to this conversation as a
  // reply to this message; and the same ▶ as on messages, read by the bus's speech server. On a phone an open
  // Workspace covers the message box, so Voice closes it first; otherwise the recording would run out of sight
  // (ad review N28).
  const voice = h("button", "link-btn answer-toast-reply");
  voice.type = "button";
  setIcon(voice, "mic", "Voice");
  voice.title = `Reply to @${message.from} with a voice message, without leaving this conversation (Send sends it)`;
  voice.addEventListener("click", () => {
    if (PHONE.matches) closePane();
    startVoiceReply({ kind: "conversation", id: conversation.id }, message);
  });
  const listen = speakButton(message);
  listen.classList.add("answer-toast-speak");
  // ✓ Seen (Ümit #13983, #15088, #15316): mark it without opening its conversation. Green confirmation remains long
  // enough to be perceived, then the transient banner closes. Full-size phone action prevents near-edge open gestures.
  const seen = h("button", "link-btn answer-toast-reply answer-toast-seen-btn");
  seen.type = "button";
  setIcon(seen, "check", "Seen");
  seen.title = "I've seen it: mark its conversation seen without opening it";
  seen.addEventListener("click", () => {
    if (seen.disabled) return;
    seen.disabled = true;
    toast.classList.add("answer-toast-seen");
    setIcon(seen, "check", "Seen ✓");
    markRead(conversation.id);
    markAnsweredRead(conversation.id, message);
    if (message.fromKind === "agent") noteAttention(message.seq, "banner-read");
    if (!holdsReply(toast)) setTimeout(() => toast.remove(), 700);
  });
  row.prepend(seen, reply, voice, listen, take, copy);
  for (const button of row.querySelectorAll("button")) tapOnTouchEnd(button);
  toast.append(row);
  return true;
}

/**
 * A finger's tap on `button` acts when it lifts, not on the browser's click: on the iPhone a banner button sometimes
 * took several taps (Ümit #13664), the click going astray while the keyboard closed and the banner moved. A tap that
 * moved more than a few pixels is a scroll or a drag and does nothing; touchend is kept from the page, so the browser's
 * own click for it never comes and nothing runs twice. Mouse and keyboard keep the plain click.
 */
function tapOnTouchEnd(button: HTMLButtonElement): void {
  let start: { x: number; y: number } | undefined;
  button.addEventListener("click", (event) => event.stopPropagation());
  button.addEventListener("touchstart", (event) => {
    event.stopPropagation();
    const t = event.touches[0];
    start = event.touches.length === 1 && t ? { x: t.clientX, y: t.clientY } : undefined;
  }, { passive: true });
  button.addEventListener("touchend", (event) => {
    event.stopPropagation();
    const t = event.changedTouches[0];
    const was = start;
    start = undefined;
    if (!was || !t || button.disabled || Math.hypot(t.clientX - was.x, t.clientY - was.y) > 10) return;
    event.preventDefault();
    button.click();
  });
  button.addEventListener("touchcancel", () => (start = undefined));
}

/**
 * Opening a conversation clears its banners: they fade out while its unread messages pulse back (render.ts pulseUnread;
 * Can #11972, #11976). Others stay.
 */
export function clearAnswersFor(conversationId: string): void {
  for (const toast of box?.querySelectorAll<HTMLElement>(".answer-toast") ?? []) {
    if (toast.dataset.conversation !== conversationId || toast.classList.contains("answer-toast-leaving")) continue;
    // One with a reply written in it, or on its way, stays until sent or closed (codex-ui #12361).
    if (holdsReply(toast)) continue;
    // One not shown goes at once, nothing to see fade; the count drops with it (Can #35690).
    if (toast.hidden) {
      toast.remove();
      continue;
    }
    toast.classList.add("answer-toast-leaving");
    // A timer, not animationend: with reduced motion there is no animation to end.
    setTimeout(() => toast.remove(), PULSE_MS);
  }
}

// A voice reply sent from a banner (voice.ts) answers it: the conversation and its thread count as read and its
// banners go.
document.addEventListener("agent-hub:voice-reply-sent", (event) => {
  const { conversationId, message } = (event as CustomEvent<{ conversationId: string; message: Message }>).detail;
  markRead(conversationId);
  markAnsweredRead(conversationId, message);
  clearAnswersFor(conversationId);
});

/** A banner whose reply box has text in it, or whose reply is being sent. */
function holdsReply(toast: HTMLElement): boolean {
  const input = toast.querySelector<HTMLTextAreaElement>(".answer-toast-input");
  return !!input && (input.readOnly || input.value.trim() !== "");
}

/**
 * The reply box inside a banner: Enter sends it as a reply to `message`, Shift+Enter is a new line, Esc closes it. The
 * reply goes only where the banner says the message is (Codex #35131); no "To:" line shows it (Ümit #35351, #35371):
 * `message` moved since, the Hub refuses it, a warning above the box names where it is now until the reply is sent, and
 * Send again posts it there.
 */
function replyIn(toast: HTMLElement, message: Message, conversation: Conversation, at: DeliveryWhere | undefined): void {
  const existing = toast.querySelector<HTMLTextAreaElement>(".answer-toast-input");
  if (existing) return existing.focus();
  const form = h("form", "answer-toast-form");
  const input = h("textarea", "answer-toast-input");
  input.rows = 2;
  // Where the reply goes: the message as the banner had it, or as the Hub has it after a refusal.
  let target = { message, conversation, at };
  input.setAttribute("aria-label", `Reply to @${message.from} in ${destinationText(conversation, replyPath(conversation.id, message, at))}`);
  const send = h("button", "answer-toast-send");
  send.type = "submit";
  setIcon(send, "send");
  send.setAttribute("aria-label", "Send the reply");
  const note = h("div", "answer-toast-note");
  note.setAttribute("role", "status");
  // Where the reply goes now that the message moved: kept apart from the note's passing "Sending…" and refusals, so
  // the only place naming where Send posts stays until it is sent (Codex #35379: Cancel blanked it, the banner named
  // the old room).
  const moved = h("div", "answer-toast-note answer-toast-moved");
  moved.setAttribute("role", "alert");
  form.append(moved, dictated(input), send, note);
  toast.append(form);
  place(savedPosition(), toast);
  input.focus();
  let sending = false;
  const submit = async () => {
    const text = input.value.trim();
    if (!text || sending) return;
    sending = true;
    send.disabled = true;
    // Read-only while on its way: what is in the box is what was sent, nothing typed after it is lost (codex-ui #12361).
    input.readOnly = true;
    note.textContent = "Sending…";
    const { conversation: answered } = target;
    // Where the reply is expected to land, taken before the place is confirmed (Codex #35131, #35197).
    const expected = replyExpected(answered.id, target.message, target.at);
    try {
      // Asked first when it seems meant for another room or thread (Ümit #35075); Cancel keeps the text in the banner.
      if (!(await placeConfirmed(text, { replyToSeq: message.seq }))) {
        note.textContent = "";
        input.readOnly = false;
        send.disabled = false;
        sending = false;
        return;
      }
      const res = await postJson<PostMessageResponse>("/api/messages", { from: state.me, text, replyToSeq: message.seq, ...expected });
      // Answering it is having read it, as ✓ Seen does (demo recording, 30 Nov: after a banner reply the
      // conversation kept its unread count, its tab stayed bold and its thread said "1 new").
      markRead(answered.id);
      markAnsweredRead(answered.id, target.message);
      // Sent: the banner says so for a moment and goes; the reply is where the Hub put it.
      toast.classList.add("answer-toast-leaving");
      form.replaceChildren(h("div", "answer-toast-note", `Sent to ${destinationText(res.conversation, whereThreads(res.where))} ✓`));
      setTimeout(() => toast.remove(), PULSE_MS);
    } catch (err) {
      // A refusal for the move keeps the box locked until the Hub says where the message is now (Codex #35379: Send
      // could go to the old place meanwhile), then says it once.
      const now = err instanceof ApiError && err.status === 409 ? await refetchMessage(message.seq).catch(() => undefined) : undefined;
      const is = now && replyExpected(now.conversation.id, now.message, now.where);
      // Another 409 (someone in the DM left the bus) moved nothing: its own reason is the whole note.
      if (now && is && (is.expectedConversationId !== expected.expectedConversationId || is.expectedThreadRoot !== expected.expectedThreadRoot)) {
        target = { message: now.message, conversation: now.conversation, at: now.where };
        const path = destinationText(target.conversation, replyPath(target.conversation.id, target.message, target.at));
        input.setAttribute("aria-label", `Reply to @${message.from} in ${path}`);
        moved.textContent = `#${message.seq} moved to ${path} while you were writing; Send posts your reply there.`;
      }
      note.textContent = `Not sent: ${errorText(err)} Your text is still here.`;
      input.readOnly = false;
      send.disabled = false;
      sending = false;
    }
  };
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    void submit();
  });
  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      void submit();
    } else if (event.key === "Escape") {
      event.preventDefault();
      form.remove();
      place(savedPosition());
    }
  });
}
