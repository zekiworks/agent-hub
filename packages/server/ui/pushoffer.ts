// The first screen after a device made its passkey (Ümit #33323, i2: "with notifications switched on in the phone's
// first screen") or signed in with a password (Can #35625): one card offering notifications while Agent Hub is closed.
// Turn on asks the browser and subscribes, as Settings → Notifications on this device does (push.ts); Not now ends the
// offer for good. An iPhone in Safari cannot take them: the card says to add the Home Screen app first, and offers them
// again once opened from there.
import { PUSH_OFFER_KEY } from "./api";
import { errorText } from "./format";
import { h } from "./html";
import { pushState, turnPushOn } from "./push";
import { unblockHint } from "./unblock";

/** Shows the offer when the sign-in page asked for it (auth.ts) and there is something to turn on here. */
export async function offerPush(): Promise<void> {
  const asked = localStorage.getItem(PUSH_OFFER_KEY);
  if (asked !== "ask" && asked !== "home-screen") return;
  const state = await pushState();
  if (state === "home-screen-first") {
    if (asked === "ask") show(homeScreenCard());
    return;
  }
  // Not known (the Hub didn't answer): the offer waits for the next start.
  if (state === "unknown") return;
  // Already on, blocked in the browser or impossible here: nothing to offer, now or later.
  if (state !== "off") return void localStorage.setItem(PUSH_OFFER_KEY, "done");
  show(offerCard());
}

/** Shows a first screen's offer in place of the one before (passkeyoffer.ts too). */
export function show(card: HTMLElement): void {
  document.querySelector(".push-offer")?.remove();
  document.body.append(card);
}

export function card(title: string, text: string): { box: HTMLElement; what: HTMLElement; actions: HTMLElement } {
  const box = h("div", "agent-request push-offer");
  box.setAttribute("role", "dialog");
  box.setAttribute("aria-label", title);
  const what = h("div", "agent-request-what", text);
  const actions = h("div", "agent-request-actions");
  box.append(h("div", "agent-request-title", title), what, actions);
  return { box, what, actions };
}

export function button(text: string, primary: boolean, onClick: () => void): HTMLButtonElement {
  const b = h("button", primary ? "btn btn-primary" : "btn", text);
  b.type = "button";
  b.addEventListener("click", onClick);
  return b;
}

function offerCard(): HTMLElement {
  const { box, what, actions } = card(
    "Turn on notifications?",
    "Get a notification on this device when a message needs you (DMs, messages that name you, replies to you), also " +
      "while Agent Hub is closed. You can change it later in Settings → Notifications on this device."
  );
  const close = button("Close", false, () => box.remove());
  const on = button("Turn on", true, () => {
    // The permission is asked from inside the tap: an iPhone allows it only then.
    on.disabled = true;
    turnPushOn().then(
      (state) => {
        localStorage.setItem(PUSH_OFFER_KEY, "done");
        if (state === "on") {
          what.textContent = "Notifications are on for this device.";
          actions.replaceChildren();
          setTimeout(() => box.remove(), 4000);
          return;
        }
        what.textContent =
          state === "denied"
            ? unblockHint(navigator.userAgent, "turn them on in Settings → Notifications on this device.")
            : "Not turned on. You can turn them on later in Settings → Notifications on this device.";
        actions.replaceChildren(close);
      },
      (err) => {
        on.disabled = false;
        what.textContent = `It didn't work: ${errorText(err)}. Try again, or later in Settings → Notifications on this device.`;
      }
    );
  });
  const later = button("Not now", false, () => {
    localStorage.setItem(PUSH_OFFER_KEY, "done");
    box.remove();
  });
  actions.append(on, later);
  return box;
}

function homeScreenCard(): HTMLElement {
  const { box, actions } = card(
    "Notifications on this iPhone",
    "An iPhone shows Agent Hub's notifications only from its app on the Home Screen: tap Share (the square with the " +
      "arrow) → Add to Home Screen, then open Agent Hub from that icon. It offers to turn them on there."
  );
  actions.append(
    button("OK", true, () => {
      localStorage.setItem(PUSH_OFFER_KEY, "home-screen");
      box.remove();
    })
  );
  return box;
}
