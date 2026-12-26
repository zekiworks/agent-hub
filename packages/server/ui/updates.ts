// A newer Agent Hub release, for the Hub's administrators alone (Can #39267): a card once per release and device, and
// their part of Settings. The website updates nothing itself: it gives the command to run on the Hub's computer.
import type { UpdatesResponse } from "@agent-bus/protocol";
import { api, postJson } from "./api";
import { copyText } from "./copy-text";
import { errorText } from "./format";
import { h } from "./html";
import { button, card, show } from "./pushoffer";
import { state } from "./state";

type Newer = NonNullable<UpdatesResponse["newer"]>;
/** The release whose card was closed on this device. */
const SEEN_KEY = "agent-bus.update-seen";
const BY_HAND = "https://github.com/zekiworks/agent-hub/blob/stable/docs/operations.md#upgrade";
/** How many of its new things the card names. */
const NEWS = 4;

export const administers = (): boolean => state.roles.includes("admin");

function outside(text: string, href: string): HTMLAnchorElement {
  const a = h("a", "", text);
  a.href = href;
  a.target = "_blank";
  a.rel = "noopener noreferrer";
  return a;
}

/** What to do about `newer`: the command with its Copy, or the way by hand for a Hub the installer did not set up. */
function howTo(newer: Newer): HTMLElement {
  const box = h("div", "update-how");
  if (!newer.command) {
    box.append("This Hub was not set up by the installer: ", outside("how to update it by hand", BY_HAND), ".");
    return box;
  }
  const code = h("code", "", newer.command);
  const copy = button("Copy command", true, () => {
    void copyText(newer.command!, box).then((copied) => {
      if (copied) copy.textContent = "Copied";
      else getSelection()?.selectAllChildren(code);
    });
  });
  box.append("Run this on the Hub's computer. It asks once and backs up the data first.", code, copy);
  return box;
}

/** How often an open page asks its Hub (not GitHub) what the Hub knows. */
const ASK_MS = 10 * 60_000;

/** Shows the card when there is one: now, while the page stays open, and on coming back to it. */
export function watchUpdates(): void {
  const look = (): void => {
    if (document.visibilityState === "visible") void offerUpdate().catch(() => undefined);
  };
  look();
  setInterval(look, ASK_MS);
  document.addEventListener("visibilitychange", look);
}

/** Shows the card of a release this device has not closed yet, unless another offer is up. */
async function offerUpdate(): Promise<void> {
  const taken = (): boolean => document.querySelector(".push-offer") !== null;
  if (!administers() || taken()) return;
  const { newer } = await api<UpdatesResponse>("/api/updates");
  if (!newer || localStorage.getItem(SEEN_KEY) === newer.version || taken()) return;
  const { box, what, actions } = card(`Agent Hub ${newer.version} is out`, "");
  if (newer.news.length > 0) {
    const list = h("ul", "update-news");
    list.append(...newer.news.slice(0, NEWS).map((item) => h("li", "", item)));
    what.append(list);
  }
  what.append(howTo(newer));
  const close = button("Close", false, () => {
    localStorage.setItem(SEEN_KEY, newer.version);
    box.remove();
  });
  actions.append(close, outside("What changed", newer.page));
  show(box);
}

/** Settings → Updates. */
export function updatesSetting(): HTMLElement {
  const section = h("div", "updates-setting");
  const now = h("div", "");
  const box = h("input");
  box.type = "checkbox";
  const label = h("label", "settings-check");
  label.append(box, " Look for a new version once a day");
  /** The daily look as the Hub last said it is. */
  let daily = false;
  const draw = (updates: UpdatesResponse): void => {
    daily = updates.daily;
    const looked = updates.checkedAt === undefined ? "Not looked yet." : `Looked ${new Date(updates.checkedAt).toLocaleString()}.`;
    now.replaceChildren(
      h("p", "", updates.newer ? `This Hub runs ${updates.version}. Agent Hub ${updates.newer.version} is out.` : `This Hub runs ${updates.version}.${updates.checkedAt !== undefined && !updates.error ? " It is the newest version." : ""}`),
      ...(updates.newer ? [howTo(updates.newer)] : []),
      h("p", "dialog-hint", updates.error ? `${looked} ${updates.error}` : looked)
    );
  };
  const look = button("Look now", false, () => run(postJson<UpdatesResponse>("/api/updates", { look: true })));
  box.addEventListener("change", () => run(postJson<UpdatesResponse>("/api/updates", { daily: box.checked })));
  /** One question to the Hub at a time; then the box shows what the Hub has, also after one that failed. */
  const run = (work: Promise<UpdatesResponse>): void => {
    box.disabled = look.disabled = true;
    void work
      .then(draw, (err) => now.replaceChildren(h("p", "dialog-hint", errorText(err))))
      .finally(() => {
        box.checked = daily;
        box.disabled = look.disabled = false;
      });
  };
  section.append(
    h("h3", "", "Updates"),
    now,
    look,
    label,
    h("p", "dialog-hint", "The Hub asks GitHub which release is the newest and sends nothing about itself. It never updates by itself. For every administrator of this Hub.")
  );
  run(api<UpdatesResponse>("/api/updates"));
  return section;
}
