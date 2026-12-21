// The sign-in page: create a passkey from an invite link (/auth#invite=<token>) or with Sign up, sign in with one, sign a device in
// from another one's QR code (/auth#link=<code>), list and remove your passkeys and devices, see and decide the
// machines whose agents are on the bus, sign out.
import type { AgentTokenInfo, HealthResponse } from "@agent-bus/protocol";
import { api, postJson, PROFILE_KEY, PUSH_OFFER_KEY, SESSION_KEY, WORKSPACE_LAYOUT_KEY, WORKSPACE_STATE_KEY } from "./api";
import { el } from "./html";
import { qrSvg } from "./qr";

const show = (id: string): void => {
  el(id).hidden = false;
};
const msg = el<HTMLDivElement>("auth-msg");

const toB64url = (buf: ArrayBuffer): string =>
  btoa(String.fromCharCode(...new Uint8Array(buf)))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
const fromB64url = (text: string): ArrayBuffer => {
  const bin = atob(text.replaceAll("-", "+").replaceAll("_", "/"));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0)).buffer;
};

interface CreationOptions {
  challenge: string;
  rp: { id: string; name: string };
  user: { id: string; name: string; displayName: string };
  pubKeyCredParams: Array<{ type: "public-key"; alg: number }>;
  authenticatorSelection: AuthenticatorSelectionCriteria;
  attestation: AttestationConveyancePreference;
  excludeCredentials: Array<{ type: "public-key"; id: string }>;
  timeout: number;
}

/**
 * The first screen after this device made its passkey offers notifications, once (pushoffer.ts; Ümit #33323, i2: "with
 * notifications switched on in the phone's first screen"). Not again once answered or skipped there.
 */
function offerPushNext(): void {
  if (localStorage.getItem(PUSH_OFFER_KEY) !== "done") localStorage.setItem(PUSH_OFFER_KEY, "ask");
}

/** Makes a passkey from creation options `o` and has the Hub verify it at `verify` (with `extra`); signs this browser in. */
async function makePasskey(o: CreationOptions, verify: string, extra: Record<string, unknown>): Promise<void> {
  const credential = (await navigator.credentials.create({
    publicKey: {
      ...o,
      challenge: fromB64url(o.challenge),
      user: { ...o.user, id: fromB64url(o.user.id) },
      excludeCredentials: o.excludeCredentials.map((c) => ({ type: c.type, id: fromB64url(c.id) })),
    },
  })) as PublicKeyCredential | null;
  if (!credential) throw new Error("No passkey was made");
  const response = credential.response as AuthenticatorAttestationResponse;
  const done = await postJson<{ session: string }>(verify, {
    ...extra,
    credential: { id: credential.id, type: credential.type, response: { clientDataJSON: toB64url(response.clientDataJSON), attestationObject: toB64url(response.attestationObject) } },
  });
  localStorage.setItem(SESSION_KEY, done.session);
  offerPushNext();
}

async function enroll(invite: string): Promise<void> {
  await makePasskey(await postJson<CreationOptions>("/api/auth/register/options", { invite }), "/api/auth/register/verify", { invite });
  history.replaceState(null, "", "/auth");
}

/** Sign Up (Can #33343): a new person named `name`, with a passkey on this device. */
async function signUp(name: string): Promise<void> {
  await makePasskey(await postJson<CreationOptions>("/api/auth/signup/options", { name }), "/api/auth/signup/verify", {});
}

async function signIn(): Promise<void> {
  // The profile picked on the conversations page: its passkeys are named in the request (see loginOptions).
  const human = localStorage.getItem(PROFILE_KEY) ?? undefined;
  const o = await postJson<{
    challenge: string;
    rpId: string;
    userVerification: UserVerificationRequirement;
    timeout: number;
    allowCredentials: Array<{ type: "public-key"; id: string; transports: AuthenticatorTransport[] }>;
  }>("/api/auth/login/options", { human });
  const credential = (await navigator.credentials.get({
    publicKey: {
      challenge: fromB64url(o.challenge),
      rpId: o.rpId,
      userVerification: o.userVerification,
      timeout: o.timeout,
      allowCredentials: o.allowCredentials.map((c) => ({ ...c, id: fromB64url(c.id) })),
    },
  })) as PublicKeyCredential | null;
  if (!credential) throw new Error("No passkey was chosen");
  const response = credential.response as AuthenticatorAssertionResponse;
  const done = await postJson<{ session: string }>("/api/auth/login/verify", {
    credential: {
      id: credential.id,
      type: credential.type,
      response: {
        clientDataJSON: toB64url(response.clientDataJSON),
        authenticatorData: toB64url(response.authenticatorData),
        signature: toB64url(response.signature),
        userHandle: response.userHandle ? toB64url(response.userHandle) : "",
      },
    },
  });
  localStorage.setItem(SESSION_KEY, done.session);
  // An iPhone's Home Screen app keeps its own storage, so its first sign-in is that device's first screen where
  // notifications can be turned on (Safari cannot take them).
  if (window.matchMedia("(display-mode: standalone)").matches || (navigator as Navigator & { standalone?: boolean }).standalone === true) offerPushNext();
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
  const { credentials } = await api<{ credentials: Array<{ id: string; label: string; createdAt: number; lastUsedAt: number | null }> }>("/api/auth/credentials");
  const list = el<HTMLUListElement>("auth-credentials");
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
        postJson(`/api/auth/credentials/${encodeURIComponent(c.id)}/remove`, {}).then(
          () => {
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
  await renderDevices();
  await renderMachines();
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
type Site = { rpId: string; publicPasskeyOrigins: string[]; httpsPort: number | null; publicUrls: string[] };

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
  if (hostname === "localhost" || hostname.endsWith(".localhost") || hostname === "[::1]" || /^127\./.test(hostname)) {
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
  const { code, expiresAt } = await postJson<{ code: string; expiresAt: number }>("/api/auth/link", {});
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

/** Runs a passkey ceremony; on success the conversations page opens (it needs the session this sets). */
const run = (action: () => Promise<void>) => (): void => {
  msg.textContent = "";
  action().then(
    () => location.assign("/"),
    (err: Error) => {
      // InvalidStateError at enrollment: this device already holds one of this person's passkeys (often synced from
      // another device through iCloud Keychain or Google Password Manager), so it refuses to make another.
      msg.textContent =
        err.name === "NotAllowedError"
          ? "Cancelled (or this device has no passkey for this Hub)."
          : err.name === "InvalidStateError"
            ? "This device already has a passkey for you on this Hub (perhaps synced from another device). Sign in with it instead: open /auth and choose Sign in with a passkey."
            : err.message;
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
  // Passkeys belong to the bus's name (its rp ID, "bariton"): on another of its addresses (the tailnet's
  // bariton.….ts.net) the browser refuses them with "The origin of the document is not authorized for the provided RP
  // ID" (Can #14870). There this page says so and offers what does work: a device link from a signed-in device. A
  // public address over https is a passkey site of its own (Ümit #33323, i2): there the phone's passkey is that name's.
  const passkeyHost =
    location.hostname === state.rpId || location.hostname.endsWith(`.${state.rpId}`) || state.publicPasskeyOrigins.includes(location.origin);
  const secure = window.isSecureContext && window.PublicKeyCredential !== undefined && passkeyHost;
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
    el("auth-link-btn").addEventListener("click", () => {
      msg.textContent = "";
      showLink(state, me).catch((err: Error) => (msg.textContent = err.message));
    });
    return renderMe(me);
  }
  if (!secure && window.isSecureContext && !passkeyHost) {
    show("auth-otherhost");
    el("auth-otherhost-name").textContent = state.rpId;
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
    const base = state.httpsPort ? `https://${state.rpId}:${state.httpsPort}` : `https://${state.rpId}`;
    link.href = `${base}/auth${location.hash}`;
    link.textContent = `${base}/auth`;
    return;
  }
  show("auth-signin");
  // Sign up only where the Hub offers it (`--sign-up`, Ümit #34409); elsewhere a newcomer is added by its owner.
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
