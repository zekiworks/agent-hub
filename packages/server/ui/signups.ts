// People asking to join with Sign up on the sign-in page, for the Hub's administrators alone (Can #39536): a card each,
// as for a new machine (machines.ts), and their part of Settings: whether people may ask at all, and everyone who waits.
import type { SignUpRequest, SignUpResponse } from "@agent-bus/protocol";
import { api, postJson } from "./api";
import { errorText, relativeTime } from "./format";
import { el, h } from "./html";
import { placeRequests } from "./machines";

const box = el<HTMLDivElement>("sign-up-requests");
/** How many cards at once: the page stays usable however many ask. */
const CARDS = 2;
/** Draws what the Hub said in Settings, once that was opened. */
let drawSetting: ((answer: SignUpResponse) => void) | undefined;
/** What letting someone in gives them (conversations.ts, readable; Ümit #39654). */
const WHAT_THEY_GET =
  "Let in only someone you know. They can then read #all, open rooms and projects, and conversations with only agents in them, and write to everyone.";

function draw(answer: SignUpResponse): void {
  const cards: HTMLElement[] = answer.waiting.slice(0, CARDS).map((request) => {
    const card = h("div", "agent-request");
    card.append(
      h("div", "agent-request-title", `${request.name} wants to join this Hub`),
      h("div", "agent-request-what", `${request.label} · asked ${relativeTime(request.requestedAt)}`),
      h("div", "agent-request-code", WHAT_THEY_GET),
      ...decision(request)
    );
    return card;
  });
  const more = answer.waiting.length - cards.length;
  if (more > 0) cards.push(h("div", "agent-request", `${more} more ${more === 1 ? "person is" : "people are"} waiting: see Settings → Sign up.`));
  box.hidden = cards.length === 0;
  box.replaceChildren(...cards);
  placeRequests();
  drawSetting?.(answer);
}

/** "Let in" and "Refuse" for `request`, and what went wrong. */
function decision(request: SignUpRequest): HTMLElement[] {
  const error = h("div", "agent-request-error");
  const button = (text: string, action: "allow" | "refuse", className: string): HTMLButtonElement => {
    const b = h("button", className, text);
    b.type = "button";
    b.addEventListener("click", () => {
      allow.disabled = refuse.disabled = true;
      postJson<SignUpResponse>(`/api/sign-up/${request.id}/${action}`, {}).then(draw, (err) => {
        allow.disabled = refuse.disabled = false;
        error.textContent = errorText(err);
      });
    });
    return b;
  };
  const allow = button("Let in", "allow", "btn btn-primary");
  const refuse = button("Refuse", "refuse", "btn");
  const actions = h("div", "agent-request-actions");
  actions.append(allow, refuse);
  return [actions, error];
}

/** Shows who waits: at boot, on every `sign-ups` frame, and on a tap on its notification. */
export async function loadSignUps(): Promise<void> {
  try {
    draw(await api<SignUpResponse>("/api/sign-up"));
  } catch {
    // Not an administrator (any more), or no connection: the next frame or reconnect asks again.
  }
}

/** Settings → Sign up. */
export function signUpSetting(): HTMLElement {
  const section = h("div", "sign-up-setting");
  const tick = h("input");
  tick.type = "checkbox";
  tick.disabled = true;
  const label = h("label", "settings-check");
  label.append(tick, " Let people ask to join on the sign-in page");
  const note = h("p", "dialog-hint", "");
  const say = (text: string): void => {
    note.textContent = text;
    note.hidden = text === "";
  };
  const waiting = h("div", "");
  /** The setting as the Hub last said it is. */
  let on = false;
  drawSetting = (answer) => {
    on = tick.checked = answer.on;
    // Started with it, only a start without it turns it off.
    tick.disabled = answer.startOption === true;
    say(answer.startOption ? "On, because this Hub was started with --sign-up. To turn it off, start it without that option." : (answer.error ?? ""));
    waiting.replaceChildren(
      ...answer.waiting.map((request) => {
        const row = h("div", "sign-up-waiting");
        row.append(h("strong", "", request.name), ` · ${request.label} · asked ${relativeTime(request.requestedAt)}`, ...decision(request));
        return row;
      })
    );
  };
  tick.addEventListener("change", () => {
    tick.disabled = true;
    postJson<SignUpResponse>("/api/sign-up", { on: tick.checked }).then(draw, (err) => {
      tick.checked = on;
      tick.disabled = false;
      say(errorText(err));
    });
  });
  section.append(
    h("h3", "", "Sign up"),
    label,
    note,
    h(
      "p",
      "dialog-hint",
      "Someone new opens this Hub's address, presses Sign up and picks a name. They see and can do nothing here until an " +
        `administrator lets them in. ${WHAT_THEY_GET} You are told here when someone asks, and by a notification on ` +
        "devices where you turned those on. Off: nobody can ask, and the sign-in page tells them to ask the person who " +
        "runs this Hub. For every administrator of this Hub."
    ),
    waiting
  );
  void loadSignUps();
  return section;
}
