// Browser notifications for the ●● messages (mentions of me, tasks assigned to me, conversations of two), and the tab
// title and icon that show how many are unread.
import { plainText, type Conversation, type Message } from "@agent-bus/protocol";
import { BRAND, BRAND_ICON } from "./brand";
import { dom } from "./dom";
import { el } from "./html";
import { hooks } from "./hooks";
import { openTask } from "./inbox";
import { navigate } from "./routing";
import { conversationTitle, state } from "./state";
import { pushOnHere, pushState, turnPushOn } from "./push";

type NotifyState = "unsupported" | "insecure" | NotificationPermission;

function notifyState(): NotifyState {
  if (!("Notification" in window)) return "unsupported";
  if (!window.isSecureContext) return "insecure";
  return Notification.permission;
}

/**
 * The person asked for the 🔔 button in the top bar (Settings → Notifications on this device), in this browser. It is
 * off unless asked for (Ümit #19652: "Enable notifications" kept sitting in her desktop app's top bar); Settings is
 * where notifications are turned on.
 */
export const NOTIFY_BUTTON_SHOWN_KEY = "agent-bus.notifyButtonShown";

/**
 * The 🔔 in the top bar only invites turning notifications on. "Blocked" and "unavailable" are not things to click in
 * the top bar (Ümit #19338: it sat beside GPUs); Settings → Notifications on this device says what to do, and the
 * invitation can be dismissed there.
 */
export function renderNotifyButton(): void {
  const s = notifyState();
  const btn = dom.notifyBtn;
  const dismissed = localStorage.getItem(NOTIFY_BUTTON_SHOWN_KEY) !== "1";
  btn.hidden = dismissed || s !== "default";
  if (s === "default") {
    btn.textContent = "🔔 Enable notifications";
    btn.title =
      "Get a notification for DMs, messages that name you and replies to you, also while Agent Hub is closed (Settings → Notifications on this device)";
  }
  // Allowed before notifications while closed existed (Ümit #13975, #13976): one click still turns those on here.
  if (s === "granted" && !dismissed) {
    void pushState().then((state) => {
      btn.hidden = state !== "off";
      btn.textContent = "🔔 Notifications when closed";
      btn.title = "Also get them while Agent Hub is closed: DMs, messages that name you, replies to you";
    });
  }
}

dom.notifyBtn.addEventListener("click", () => {
  // One click: the permission (asked at once, inside the click: Safari allows it only then) and, where the browser can,
  // the bus's notifications while Agent Hub is closed (push.ts).
  void turnPushOn().then(renderNotifyButton, renderNotifyButton);
});

export function notify(message: Message, conv: Conversation): void {
  // Called for a message not on screen (seen.ts; loading.ts decides).
  if (notifyState() !== "granted") return;
  // Muted here: no notification, as the Hub sends no push (Codex #33345: an approval in a muted room still came up).
  if (state.me && conv.notify?.[state.me] === "none") return;
  // This device gets the bus's notifications (push.ts): the same message must not show twice. The Hub holds a push
  // back only for a message a page in front said it showed, so the push is the one alert of a subscribed device.
  if (pushOnHere()) return;
  const files = message.files.length > 0 ? ` [${message.files.map((f) => f.name).join(", ")}]` : "";
  const title = `${message.from} · ${conversationTitle(conv)}`;
  const options = { body: `${plainText(message.text).slice(0, 300)}${files}`.trim(), tag: `${conv.id}-${message.seq}`, data: { url: `/?n=${message.seq}${message.task ? `&task=1&for=${encodeURIComponent(state.me)}` : ""}#/c/${conv.id}` } };
  // Through the service worker where there is one (sw.js opens the conversation on a tap): phones' browsers refuse
  // `new Notification` with a TypeError. Whatever fails, the message on the page is not held up by it.
  void (async () => {
    const reg = await navigator.serviceWorker?.getRegistration();
    if (reg) return reg.showNotification(title, options);
    const n = new Notification(title, options);
    n.addEventListener("click", () => {
      window.focus();
      if (message.task) {
        navigate({ kind: "conversation", id: conv.id });
        void openTask(message.seq, { for: state.me });
      } else void hooks.showMessage(message.seq);
      n.close();
    });
  })().catch(() => undefined);
}

let titleBase = BRAND;

/**
 * The tab icon (Agent Hub's logo, or `--brand-icon`), with a red dot while messages are unread. Safari shows the icon
 * the page came with and drops any it is given later: with messages unread (always, for a busy person) its tab showed
 * a letter instead of the logo (Ümit #13435, #13459). So Safari keeps the page's own icon; the title's "(62)" says
 * what is unread. Other browsers get the dot: Agent Hub's own icon with it is a file (logo-64-unread.png), a brand's
 * icon gets it drawn here.
 */
let iconImage: HTMLImageElement | undefined;
const OWN_ICON = "/logo-64.png?v=2";
const OWN_UNREAD_ICON = "/logo-64-unread.png?v=1";
const SAFARI = /^((?!chrome|chromium|crios|android|edg|firefox|fxios).)*safari/i.test(navigator.userAgent);
function setFavicon(link: HTMLLinkElement, attention: boolean): void {
  if (SAFARI) return;
  const put = (href: string) => {
    link.href = href;
  };
  if (!attention) return put(BRAND_ICON);
  if (BRAND_ICON === OWN_ICON) return put(OWN_UNREAD_ICON);
  const draw = () => {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 64;
    const g = canvas.getContext("2d");
    if (!g || !iconImage) return;
    g.drawImage(iconImage, 0, 0, 64, 64);
    // In the corner below the right leaf, as in logo-64-unread.png (at the top right it covered a leaf, #13425).
    g.beginPath();
    g.arc(53, 53, 10, 0, Math.PI * 2);
    g.fillStyle = "#e5484d";
    g.fill();
    g.lineWidth = 4;
    g.strokeStyle = "#fff";
    g.stroke();
    if (faviconState) put(canvas.toDataURL("image/png"));
  };
  if (iconImage?.complete) return draw();
  iconImage = new Image(64, 64);
  iconImage.addEventListener("load", draw, { once: true });
  iconImage.src = BRAND_ICON;
}

let faviconState: boolean | undefined;

export function applyTitle(): void {
  let n = 0;
  for (const count of state.attention.values()) n += count;
  let urgent = 0;
  for (const count of state.urgent.values()) urgent += count;
  document.title = n > 0 ? `${urgent > 0 ? "●●" : "●"} (${n}) ${titleBase}` : titleBase;
  if (faviconState !== n > 0) {
    faviconState = n > 0;
    setFavicon(el<HTMLLinkElement>("favicon"), faviconState);
  }
}

/** The tab title without the unread marks: the open conversation's. */
export function setTitleBase(text: string): void {
  titleBase = text;
  applyTitle();
}
