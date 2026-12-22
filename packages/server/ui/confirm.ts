// "Confirm that it is you" (Can #35625): what gives a way into the account (another device, a passkey, the password)
// needs a sign-in in the last 5 minutes. The Hub refuses it otherwise and says what the person has; this asks for that
// one, then goes on with what was asked.
import { api, ApiError, postJson, PROFILE_KEY } from "./api";
import { errorText } from "./format";
import { h } from "./html";
import { askCredential, passkeysHere, type PasskeySite } from "./passkey";

/** What the person can show, as the Hub's refusal says it (auth.ts, requireFresh). */
interface Ways {
  password: boolean;
  passkey: boolean;
}

/** Does `action`; when the Hub first wants to know who is there, asks, and does it again. Undefined when cancelled. */
export async function confirmed<T>(action: () => Promise<T>): Promise<T | undefined> {
  try {
    return await action();
  } catch (error) {
    const ways = error instanceof ApiError ? (error.body.confirm as Ways | undefined) : undefined;
    if (!ways) throw error;
    return (await ask(ways)) ? action() : undefined;
  }
}

async function ask(has: Ways): Promise<boolean> {
  const site = await api<PasskeySite>("/api/auth/state");
  // The Hub takes no password from a page that is not secure, and the browser no passkey made for another address.
  const password = has.password && window.isSecureContext;
  const passkey = has.passkey && passkeysHere(site);
  const me = localStorage.getItem(PROFILE_KEY) ?? "";

  const dialog = h("dialog", "dialog ask-dialog");
  const form = h("form");
  const problem = h("p", "agent-request-error");
  problem.setAttribute("role", "alert");
  problem.hidden = true;
  const cancel = h("button", "btn", "Cancel");
  cancel.type = "button";
  cancel.addEventListener("click", () => dialog.close());
  const actions = h("div", "dialog-actions");
  actions.append(cancel);

  let done = false;
  const buttons: HTMLButtonElement[] = [];
  const show = async (proof: () => Promise<Record<string, unknown>>): Promise<void> => {
    for (const button of buttons) button.disabled = true;
    problem.hidden = true;
    try {
      await postJson("/api/auth/confirm", await proof());
      done = true;
      dialog.close();
    } catch (error) {
      problem.textContent =
        (error as Error).name === "NotAllowedError" ? "Cancelled, or this device has no passkey of yours for this address." : errorText(error);
      problem.hidden = false;
      for (const button of buttons) button.disabled = false;
    }
  };

  const input = h("input");
  const fields: HTMLElement[] = [];
  if (password) {
    // For password managers: whose password it is.
    const name = h("input");
    name.type = "text";
    name.autocomplete = "username";
    name.value = me;
    name.hidden = true;
    input.type = "password";
    input.autocomplete = "current-password";
    input.required = true;
    const label = h("label", "", "Password");
    label.append(input);
    fields.push(name, label);
  }
  if (passkey) {
    const button = h("button", password ? "btn" : "btn btn-primary", "Use a passkey");
    button.type = "button";
    button.addEventListener("click", () => void show(async () => ({ credential: await askCredential(me) })));
    buttons.push(button);
  }
  if (password) {
    const button = h("button", "btn btn-primary", "Continue");
    button.type = "submit";
    buttons.push(button);
  }
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    void show(async () => ({ password: input.value }));
  });
  actions.append(...buttons);
  const text = buttons.length
    ? `This needs a sign-in in the last 5 minutes. Show ${password && passkey ? "your password or passkey" : password ? "your password" : "your passkey"} to go on.`
    : window.isSecureContext
      ? "This needs your passkey, and yours is not for this address. Do it at the address where you made the passkey."
      : "This page is not secure, so the Hub cannot check here who you are. Do it over HTTPS, or at localhost on the Hub's own computer.";
  form.append(h("h2", "", "Confirm that it is you"), h("p", "dialog-hint", text), ...fields, problem, actions);
  dialog.append(form);
  dialog.setAttribute("aria-label", "Confirm that it is you");
  document.body.append(dialog);
  return new Promise((resolve) => {
    dialog.addEventListener("close", () => {
      dialog.remove();
      resolve(done);
    });
    dialog.showModal();
    if (password) input.focus();
  });
}
