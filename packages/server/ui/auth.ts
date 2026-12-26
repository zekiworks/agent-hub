// The sign-in page: create a passkey from an invite link (/auth#invite=<token>), ask to join with Sign up and wait to be
// let in, sign in with a passkey or with a name and password, sign a device in from another one's QR code
// (/auth#link=<code>). Signed in, the account page: list, add and remove your passkeys, set your password, list and add
// devices, see and decide the machines whose agents are on the bus, sign out.
import type { AgentTokenInfo, HealthResponse, SignUpState, SignUpTicket } from "@agent-bus/protocol";
import { api, PASSKEY_OFFER_KEY, postJson, PROFILE_KEY, PUSH_OFFER_KEY, RETURN_KEY, SESSION_KEY, WORKSPACE_LAYOUT_KEY, WORKSPACE_STATE_KEY } from "./api";
import { onlyThisComputer } from "../message-link";
import { confirmed } from "./confirm";
import { el } from "./html";
import { addPasskey, askCredential, makeCredential, passkeyHint, passkeysHere, passkeySiteHere, type CreationOptions, type PasskeySite } from "./passkey";
import { qrSvg } from "./qr";

const show = (id: string): void => {
  el(id).hidden = false;
};
const msg = el<HTMLDivElement>("auth-msg");

/** Said where the Hub takes no password (auth-routes.ts, passwordSource). */
const NO_PASSWORD_HERE =
  "Passwords are not taken on this page, because it is not secure: others on the network could read them. Open Agent Hub " +
  "over HTTPS, or at localhost on the Hub's own computer.";

/**
 * The first screen after this device made its passkey offers notifications, once (pushoffer.ts; Ümit #33323, i2: "with
 * notifications switched on in the phone's first screen"). After its first sign-in with a password, a passkey too
 * (passkeyoffer.ts; Can #35625). Not again once answered or skipped there.
 */
function offerNext(...keys: string[]): void {
  for (const key of keys) if (localStorage.getItem(key) !== "done") localStorage.setItem(key, "ask");
}

/** This browser is signed in with a passkey it just made or used. */
function signedIn(session: string): void {
  localStorage.setItem(SESSION_KEY, session);
  localStorage.setItem(PASSKEY_OFFER_KEY, "done");
}

async function enroll(invite: string): Promise<void> {
  const credential = await makeCredential(await postJson<CreationOptions>("/api/auth/register/options", { invite }));
  signedIn((await postJson<{ session: string }>("/api/auth/register/verify", { invite, credential })).session);
  offerNext(PUSH_OFFER_KEY);
  history.replaceState(null, "", "/auth");
}

/** Sign Up (Can #33343): someone new asks to join as `name`, with a passkey on this device. */
async function signUp(name: string): Promise<SignUpTicket> {
  const credential = await makeCredential(await postJson<CreationOptions>("/api/auth/signup/options", { name }));
  return (await postJson<{ waiting: SignUpTicket }>("/api/auth/signup/verify", { credential })).waiting;
}

/** Signs in with a passkey; one of someone nobody let in yet gives their request to wait with instead. */
async function signIn(): Promise<SignUpTicket | undefined> {
  // The profile picked on the conversations page: its passkeys are named in the request (see loginOptions).
  const credential = await askCredential(localStorage.getItem(PROFILE_KEY) ?? undefined);
  const done = await postJson<{ session: string } | { waiting: SignUpTicket }>("/api/auth/login/verify", { credential });
  if ("waiting" in done) return done.waiting;
  signedIn(done.session);
  // An iPhone's Home Screen app keeps its own storage, so its first sign-in is that device's first screen where
  // notifications can be turned on (Safari cannot take them).
  if (window.matchMedia("(display-mode: standalone)").matches || (navigator as Navigator & { standalone?: boolean }).standalone === true) offerNext(PUSH_OFFER_KEY);
  return undefined;
}

/** What this browser waits to join with (SignUpTicket), so that the page can be closed and opened again. */
const WAITING_KEY = "agent-bus.signUp";
const ASK_MS = 3000;

/** Waits with `ticket` until someone decides: let in, the conversations page opens; else the sign-in card says why not. */
async function waitToJoin(ticket: SignUpTicket): Promise<void> {
  localStorage.setItem(WAITING_KEY, JSON.stringify(ticket));
  localStorage.setItem(PROFILE_KEY, ticket.name);
  el("auth-signin").hidden = el("auth-signup").hidden = true;
  show("auth-waiting");
  el("auth-waiting-name").textContent = `@${ticket.name}`;
  el("auth-waiting-command").textContent = `agent-hub sign-up allow ${ticket.name}`;
  for (;;) {
    // As kept now: another tab may have opened the request again, or ended the wait.
    const kept = localStorage.getItem(WAITING_KEY);
    if (kept === null) return location.assign(localStorage.getItem(SESSION_KEY) ? "/" : "/auth");
    // No answer (the Hub restarts, the connection dropped): asked again.
    const now = await postJson<SignUpState>("/api/auth/signup/state", { secret: (JSON.parse(kept) as SignUpTicket).secret }).catch(() => undefined);
    if (now?.state === "allowed") {
      signedIn(now.session);
      offerNext(PUSH_OFFER_KEY);
      localStorage.removeItem(WAITING_KEY);
      return location.assign("/");
    }
    if (now?.state === "waiting") el("auth-waiting-host").hidden = now.administrators;
    else if (now && kept === localStorage.getItem(WAITING_KEY)) {
      localStorage.removeItem(WAITING_KEY);
      el("auth-waiting").hidden = true;
      show("auth-signin");
      msg.textContent =
        now.state === "refused"
          ? `An administrator did not let you in as @${now.name}. You can ask again with Sign up.`
          : "This page no longer has your request to join. Sign in with the passkey you made for it to see where it stands.";
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, ASK_MS));
  }
}

async function signInWithPassword(human: string, password: string): Promise<void> {
  const done = await postJson<{ human: string; session: string }>("/api/auth/password", { human, password });
  localStorage.setItem(SESSION_KEY, done.session);
  localStorage.setItem(PROFILE_KEY, done.human);
  offerNext(PASSKEY_OFFER_KEY, PUSH_OFFER_KEY);
}

/** Times on this page, in the viewer's local time: "Nov 13, 2026, 11:20 AM", as one unbreakable string so a wrapped row
 * never leaves "PM" or the time alone on the next line (demo review D4). */
const shortTime = (ms: number): string =>
  new Date(ms).toLocaleString([], { dateStyle: "medium", timeStyle: "short" }).replace(/\s/g, "\u00a0");

async function renderMe(me: string): Promise<void> {
  show("auth-me");
  el("auth-me-name").textContent = me;
  // Signed in, this is the account page: the header said "Sign in" over "Signed in as …" (launch review, 26 Nov).
  const crumb = document.querySelector(".res-crumb");
  if (crumb) crumb.textContent = "Account";
  document.title = "Account · Agent Hub";
  localStorage.setItem(PROFILE_KEY, me);
  await renderPasskeys();
  await renderDevices();
  await renderMachines();
}

/** The person's passkeys, each with Remove, and whether they have a password (Can #35625). */
async function renderPasskeys(): Promise<void> {
  const { credentials, password } = await api<{
    credentials: Array<{ id: string; label: string; createdAt: number; lastUsedAt: number | null }>;
    password: boolean;
  }>("/api/auth/credentials");
  const open = el<HTMLButtonElement>("auth-password-open");
  open.textContent = password ? "Change password" : "Set a password";
  open.hidden = !window.isSecureContext;
  el("auth-password-state").textContent = !window.isSecureContext
    ? NO_PASSWORD_HERE
    : password
      ? "You can sign in with your name and password over HTTPS, or at localhost on the Hub's own computer. Changing the password signs you out on your other devices."
      : "You have no password: you sign in with a passkey. With a password you can also sign in where your passkey does not work. Setting one signs you out on your other devices.";
  const list = el<HTMLUListElement>("auth-credentials");
  if (credentials.length === 0) {
    list.replaceChildren(Object.assign(document.createElement("li"), { textContent: "None yet." }));
    return;
  }
  list.replaceChildren(
    ...credentials.map((c) => {
      const li = document.createElement("li");
      const when = c.lastUsedAt ? `last\u00a0used\u00a0${shortTime(c.lastUsedAt)}` : "not used to sign in yet";
      // A no-break space before each "·": a wrapped line never starts with one (launch review D1); and between a label
      // and its date, so "last used" never ends a line without its date (demo review D6).
      li.textContent = `${c.label}\u00a0· made\u00a0${shortTime(c.createdAt)}\u00a0· ${when} `;
      const remove = document.createElement("button");
      remove.type = "button";
      // Every row's action is the same small button as Revoke on a machine (demo review D3: two looked like links).
      remove.className = "btn auth-row-btn";
      remove.textContent = "Remove";
      remove.addEventListener("click", () => {
        if (!confirm(`Remove the passkey "${c.label}"? You will be signed out everywhere.`)) return;
        confirmed(() => postJson<{ ok: true }>(`/api/auth/credentials/${encodeURIComponent(c.id)}/remove`, {})).then(
          (removed) => {
            if (!removed) return;
            signedOut();
            location.reload();
          },
          (err: Error) => (msg.textContent = err.message)
        );
      });
      li.append(remove);
      return li;
    })
  );
}

/** The browsers this person is signed in on, each with Sign out (this one: "this browser"). */
async function renderDevices(): Promise<string[]> {
  const { sessions } = await api<{ sessions: Array<{ id: string; label: string; createdAt: number; lastSeenAt: number; current: boolean }> }>(
    "/api/auth/sessions"
  );
  el<HTMLUListElement>("auth-devices").replaceChildren(
    ...sessions.map((s) => {
      const li = document.createElement("li");
      li.textContent = `${s.label}${s.current ? " (this browser)" : ""}\u00a0· signed\u00a0in\u00a0${shortTime(s.createdAt)}\u00a0· last\u00a0seen\u00a0${shortTime(s.lastSeenAt)} `;
      if (!s.current) {
        const end = document.createElement("button");
        end.type = "button";
        end.className = "btn auth-row-btn";
        end.textContent = "Sign out";
        end.addEventListener("click", () => {
          if (!confirm(`Sign out ${s.label}?`)) return;
          postJson(`/api/auth/sessions/${encodeURIComponent(s.id)}/end`, {}).then(
            () => void renderDevices(),
            (err: Error) => (msg.textContent = err.message)
          );
        });
        li.append(end);
      }
      return li;
    })
  );
  return sessions.map((s) => s.id);
}

/** What GET /api/auth/state says about where the website is. */
interface Site extends PasskeySite {
  httpsPort: number | null;
  publicUrls: string[];
  /** Where the website is opened for passkeys: http://localhost:PORT, https addresses. */
  origins: string[];
  /** Whether anyone on this Hub has a password. */
  passwords: boolean;
}

/**
 * Addresses the bus answers on that a device could open: its public addresses first (they work from anywhere, with a
 * certificate every phone trusts), then this page's own, then the network addresses (plain http works for a linked
 * device; passkeys need the https host name). Loopback and link-local addresses are useless on another device.
 */
async function busAddresses(site: Site): Promise<string[]> {
  const health = await api<HealthResponse>("/api/health");
  const lan = health.lanUrls.filter((u) => !/^http:\/\/(127\.|169\.254\.|\[)/.test(u));
  const https = site.httpsPort ? lan.map((u) => u.replace(/^http:(.*):\d+$/, `https:$1:${site.httpsPort}`)) : [];
  const named = site.httpsPort ? [`https://${site.rpId}:${site.httpsPort}`] : [];
  return [...new Set([...site.publicUrls, location.origin, ...named, ...https, ...lan])];
}

let linkTimer: ReturnType<typeof setInterval> | undefined;

const REMOTE_DOCS = "https://github.com/zekiworks/agent-hub/blob/main/docs/remote.md";

/**
 * What a phone can't do with `address` (1.2.2 new-user pass: the QR showed http://localhost without a word): this
 * computer's own address opens nothing on another device, and plain http has no passkeys or notifications. Said as
 * `agent-hub phone` says it; the QR stays, since the page can't know what another device reaches.
 */
function addressWarning(address: string, me: string): string {
  const { protocol, hostname } = new URL(address);
  const fix = `give the Hub an HTTPS address first: on the Hub's computer, run agent-hub phone ${me} (${REMOTE_DOCS}).`;
  if (onlyThisComputer(hostname)) {
    return `A phone can't open ${hostname}: it is this computer's own address. Choose another address above, or ${fix}`;
  }
  if (protocol === "http:") {
    return `Plain http: a device on this network can sign in, but a phone needs HTTPS for passkeys and notifications. For a phone, ${fix}`;
  }
  return "";
}

/** "Add a device": a one-time code as a QR code; the list of devices refreshes when it is used. */
async function showLink(site: Site, me: string): Promise<void> {
  clearInterval(linkTimer);
  const before = new Set(await renderDevices());
  const made = await confirmed(() => postJson<{ code: string; expiresAt: number }>("/api/auth/link", {}));
  if (!made) return;
  const { code, expiresAt } = made;
  const select = el<HTMLSelectElement>("auth-link-origin");
  if (select.options.length === 0) {
    for (const address of await busAddresses(site)) select.append(new Option(address, address));
  }
  const status = el("auth-link-status");
  const draw = (): void => {
    const url = `${select.value}/auth#link=${code}`;
    el("auth-link-qr").replaceChildren(qrSvg(url, 240));
    const a = el<HTMLAnchorElement>("auth-link-url");
    a.href = url;
    a.textContent = url;
    const warning = el("auth-link-warning");
    warning.textContent = addressWarning(select.value, me);
    warning.hidden = warning.textContent === "";
  };
  select.onchange = draw;
  draw();
  el("auth-link-copy").onclick = () => {
    const url = el<HTMLAnchorElement>("auth-link-url").href;
    void navigator.clipboard.writeText(url).then(
      () => (msg.textContent = "Copied: paste it into the app's sign-in page."),
      () => (msg.textContent = "Not copied: press and hold the link above, then Copy.")
    );
  };
  el("auth-link").hidden = false;
  linkTimer = setInterval(() => {
    const left = Math.round((expiresAt - Date.now()) / 1000);
    if (left <= 0) {
      clearInterval(linkTimer);
      el("auth-link").hidden = true;
      msg.textContent = "The code expired; choose Add a device for a new one.";
      return;
    }
    status.textContent = `Valid for ${left} s more.`;
    if (left % 3 === 0) {
      void renderDevices().then((ids) => {
        if (!ids.some((id) => !before.has(id))) return;
        clearInterval(linkTimer);
        el("auth-link").hidden = true;
        msg.textContent = "The new device is signed in.";
      });
    }
  }, 1000);
}

/** Signs this device in with a code from another device's "Add a device", then opens the conversations. */
async function redeemLink(code: string): Promise<void> {
  const done = await postJson<{ human: string; session: string }>("/api/auth/link/redeem", { code });
  localStorage.setItem(SESSION_KEY, done.session);
  localStorage.setItem(PROFILE_KEY, done.human);
  history.replaceState(null, "", "/auth");
  location.assign("/");
}

/** The machine accounts' agent tokens, with Allow (waiting, denied) or Revoke (allowed). */
async function renderMachines(): Promise<void> {
  const { tokens } = await api<{ tokens: AgentTokenInfo[] }>("/api/agent-tokens");
  const list = el<HTMLUListElement>("auth-machines");
  if (tokens.length === 0) {
    list.replaceChildren(Object.assign(document.createElement("li"), { textContent: "None yet." }));
    return;
  }
  list.replaceChildren(
    ...tokens.map((t) => {
      const li = document.createElement("li");
      const used = t.lastUsedAt ? `last\u00a0used\u00a0${shortTime(t.lastUsedAt)}` : "not used yet";
      const state = t.state === "approved" ? "allowed" : t.state === "denied" ? "denied" : `waiting, code ${t.code}`;
      // The bus notes the folders (and older entries, agent ids) that asked; one name per folder is enough here.
      const agents = [...new Set(t.agents.map((a) => (a.split("/").filter(Boolean).pop() ?? a).toLowerCase()))];
      li.textContent = `${t.host ?? "?"}${t.addr ? ` (${t.addr})` : ""}\u00a0· ${agents.join(", ") || "no agents yet"}\u00a0· ${state}\u00a0· `;
      // The date stays on one line; Revoke reads as a button, not as more of the line (launch review, 26 Nov).
      li.append(Object.assign(document.createElement("span"), { className: "nowrap", textContent: used }));
      const action = t.state === "approved" ? "deny" : "approve";
      const button = document.createElement("button");
      button.type = "button";
      button.className = "btn auth-row-btn";
      button.textContent = t.state === "approved" ? "Revoke" : "Allow";
      button.addEventListener("click", () => {
        if (action === "deny" && !confirm(`Revoke ${t.host ?? "this machine"}? Its agents leave the Hub until someone allows it again.`)) return;
        postJson(`/api/agent-tokens/${encodeURIComponent(t.id)}/${action}`, {}).then(
          () => void renderMachines(),
          (err: Error) => (msg.textContent = err.message)
        );
      });
      li.append(button);
      return li;
    })
  );
}

/** The account page's buttons that make a passkey and set the password (Can #35625). */
function wireAccount(site: Site, me: string): void {
  const add = el<HTMLButtonElement>("auth-passkey-add");
  const added = el("auth-passkey-msg");
  add.hidden = !passkeysHere(site);
  add.addEventListener("click", () => {
    added.textContent = "";
    confirmed(async () => {
      await addPasskey();
      return true;
    }).then(
      (done) => {
        if (!done) return;
        localStorage.setItem(PASSKEY_OFFER_KEY, "done");
        added.textContent = "This device has a passkey for you now.";
        void renderPasskeys();
      },
      (err: Error) => (added.textContent = passkeyHint(err))
    );
  });

  const form = el<HTMLFormElement>("auth-password-set");
  const [wanted, again] = [el<HTMLInputElement>("auth-password-new"), el<HTMLInputElement>("auth-password-again")];
  const saved = el("auth-password-msg");
  el<HTMLInputElement>("auth-password-for").defaultValue = me;
  el("auth-password-open").addEventListener("click", () => {
    saved.textContent = "";
    form.hidden = !form.hidden;
    if (!form.hidden) wanted.focus();
  });
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    if (wanted.value !== again.value) {
      saved.textContent = "The two passwords are not the same.";
      return;
    }
    saved.textContent = "";
    confirmed(() => postJson<{ ended: number }>("/api/auth/password/set", { password: wanted.value })).then(
      (done) => {
        if (!done) return;
        form.reset();
        form.hidden = true;
        saved.textContent =
          done.ended === 0 ? "Password saved." : `Password saved. You were signed out on your other ${done.ended === 1 ? "device" : `${done.ended} devices`}.`;
        void renderPasskeys();
        void renderDevices();
      },
      (err: Error) => (saved.textContent = err.message)
    );
  });
}

/**
 * Runs a sign-in; on success the conversations page opens (it needs the session this sets), or the page waits with the
 * request to join it gave; else `said` says why not.
 */
const run = (action: () => Promise<SignUpTicket | undefined | void>, said: HTMLElement = msg) => (): void => {
  said.textContent = "";
  action().then(
    (ticket) => (ticket ? waitToJoin(ticket) : location.assign("/")),
    (err: Error) => {
      const instead = err.name === "InvalidStateError" ? " Sign in with it instead: open /auth and choose Sign in with a passkey." : "";
      said.textContent = passkeyHint(err) + instead;
    }
  );
};

async function boot(): Promise<void> {
  // A device link needs no passkey, so it works on a plain-http page too.
  const link = new URLSearchParams(location.hash.slice(1)).get("link");
  if (link) {
    try {
      await redeemLink(link);
    } catch (err) {
      history.replaceState(null, "", "/auth");
      msg.textContent = (err as Error).message;
    }
    return;
  }
  const state = await api<Site & { me: string | null; signUp?: boolean }>("/api/auth/state");
  // On another of the bus's addresses its passkeys don't work: this page says so and offers what does, a device link
  // from a signed-in device, and a password where the Hub has one.
  const passkeyHost = passkeySiteHere(state);
  const secure = passkeysHere(state);
  const invite = new URLSearchParams(location.hash.slice(1)).get("invite");
  if (invite && secure) {
    try {
      const o = await postJson<CreationOptions>("/api/auth/register/options", { invite });
      show("auth-enroll");
      el("auth-enroll-human").textContent = o.user.name;
      el("auth-enroll-btn").addEventListener("click", run(() => enroll(invite)));
    } catch (err) {
      msg.textContent = (err as Error).message;
    }
    return;
  }
  const me = state.me;
  if (me) {
    localStorage.removeItem(WAITING_KEY);
    el("auth-link-btn").addEventListener("click", () => {
      msg.textContent = "";
      showLink(state, me).catch((err: Error) => (msg.textContent = err.message));
    });
    wireAccount(state, me);
    return renderMe(me);
  }
  const passwordForm = el<HTMLFormElement>("auth-password-form");
  passwordForm.hidden = !state.passwords;
  const name = el<HTMLInputElement>("auth-password-name");
  name.value = localStorage.getItem(PROFILE_KEY) ?? "";
  passwordForm.addEventListener("submit", (event) => {
    event.preventDefault();
    run(() => signInWithPassword(name.value, el<HTMLInputElement>("auth-password").value), el("auth-password-problem"))();
  });
  if (!secure && window.isSecureContext && !passkeyHost) {
    show("auth-otherhost");
    el("auth-otherhost-name").textContent = state.rpId;
    if (state.passwords) el("auth-otherhost-how").textContent = "You can also sign in with a code:";
    // One form for both cards: a password works at every secure address of the Hub.
    el("auth-otherhost").querySelector("h2")!.after(passwordForm);
    el("auth-paste").addEventListener("submit", (event) => {
      event.preventDefault();
      const raw = el<HTMLInputElement>("auth-paste-input").value.trim();
      // The whole link (…/auth#link=CODE) or the code alone.
      const code = /[#&]link=([^&\s]+)/.exec(raw)?.[1] ?? raw;
      if (!code) return;
      msg.textContent = "";
      redeemLink(code).catch((err: Error) => (msg.textContent = err.message));
    });
    return;
  }
  if (!secure) {
    show("auth-insecure");
    const link = el<HTMLAnchorElement>("auth-secure-link");
    // Without an https address, only the Hub's own computer has a secure page: localhost.
    const https = [...state.origins, ...state.publicUrls].find((address) => address.startsWith("https://")) ?? (state.rpId === "localhost" ? undefined : `https://${state.rpId}`);
    const base = https ?? state.origins[0];
    // What this tab came for (a message, a file) goes along, as the page there cannot know it (Ümit #44209).
    link.href = location.hash ? `${base}/auth${location.hash}` : `${base}/${sessionStorage.getItem(RETURN_KEY) ?? "auth"}`;
    link.textContent = `${base}/auth`;
    el("auth-secure-local").hidden = https !== undefined;
    const noPassword = el("auth-insecure-password");
    noPassword.textContent = NO_PASSWORD_HERE;
    noPassword.hidden = !state.passwords;
    return;
  }
  show("auth-signin");
  el("auth-passkey-lead").textContent = state.passwords ? "Or sign in with a passkey, if you made one for this Hub." : "Everyone on this Hub signs in, with a passkey made for it.";
  el("auth-signin-btn").classList.toggle("btn-primary", !state.passwords);
  // Sign up only where the Hub offers it (its setting; Can #39536); elsewhere a newcomer is added by its owner.
  el("auth-signup-open").hidden = !state.signUp;
  el("auth-signup-hint").hidden = !state.signUp;
  el("auth-nosignup-hint").hidden = !!state.signUp;
  el("auth-signin-btn").addEventListener("click", run(signIn));
  el("auth-signup-open").addEventListener("click", () => {
    el("auth-signin").hidden = true;
    show("auth-signup");
    el<HTMLInputElement>("auth-signup-name").focus();
  });
  el("auth-signup-back").addEventListener("click", () => {
    el("auth-signup").hidden = true;
    show("auth-signin");
  });
  el("auth-signup-form").addEventListener("submit", (event) => {
    event.preventDefault();
    const name = el<HTMLInputElement>("auth-signup-name").value.trim();
    if (name) run(() => signUp(name))();
  });
  el("auth-waiting-other").addEventListener("click", () => {
    localStorage.removeItem(WAITING_KEY);
    location.reload();
  });
  const waiting = localStorage.getItem(WAITING_KEY);
  if (waiting) void waitToJoin(JSON.parse(waiting) as SignUpTicket);
}

// An invite link pasted into this page's address bar changes only the hash, which does not reload the page.
window.addEventListener("hashchange", () => location.reload());

/**
 * This browser is signed out: its session goes, and with it what the Workspace showed in this browser tab and its tabs (Codex
 * #34757), so whoever signs in next here does not see the searches, filters and file of the one before.
 */
function signedOut(): void {
  localStorage.removeItem(SESSION_KEY);
  sessionStorage.removeItem(WORKSPACE_STATE_KEY);
  sessionStorage.removeItem(WORKSPACE_LAYOUT_KEY);
}

el("auth-signout-btn").addEventListener("click", () => {
  void postJson("/api/auth/logout", {}).finally(() => {
    signedOut();
    location.reload();
  });
});

void boot();
