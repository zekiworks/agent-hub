// Human authentication routes, /api/auth/* (open without a session: the sign-in page needs them). The passkey
// ceremonies, passwords and sessions are in auth.ts.
import { isIP } from "node:net";
import type { HumanAuth } from "./auth";
import { HttpError, json, jsonNoStore, readJsonObject } from "./http";
import { THIS_COMPUTER } from "./passwords";

/** A short label for a session or passkey: the browser's user agent, as the human sees it in the list. */
function deviceLabel(req: Request): string {
  const ua = req.headers.get("user-agent") ?? "";
  const os = /iPhone|iPad|Mac OS X|Android|Windows|Linux/.exec(ua)?.[0]?.replace("Mac OS X", "Mac") ?? "device";
  const browser = /Edg|Firefox|Chrome|Safari/.exec(ua)?.[0]?.replace("Edg", "Edge") ?? "browser";
  return `${browser} on ${os}`;
}

/** How a request came in: its socket's address, and whether on the Hub's own TLS port (server.ts). */
export interface Caller {
  address: string;
  tls: boolean;
}

const LOOPBACK = /^(?:127\.|::1$|::ffff:127\.)/;
const LOCALHOST = /^(?:localhost|127(?:\.\d+){3}|\[::1\])(?::\d+)?$/i;
/** What proxies add to a request they pass on: one with any of these is not from this computer, whatever else it says. */
const FORWARDED = ["x-forwarded-for", "x-forwarded-host", "x-forwarded-proto", "x-real-ip", "forwarded"];

/**
 * Where the password in `req` comes from, as the limits count it; refused (403) where it could be read on its way
 * (Can #35625). It may come:
 * - on the Hub's own TLS port;
 * - from this computer: a loopback socket, a localhost Host and the Origin of a page there, without a forwarding header.
 *   A proxy here may send all but the Origin for anyone (nginx's plain proxy_pass sets Host to 127.0.0.1:7800);
 * - through a proxy on this computer (Tailscale Serve): a loopback socket, and the page's Origin, which the browser
 *   sets, is an https address the Hub was started with, as passkeys are taken. The client's address is the last one in
 *   X-Forwarded-For, the one that proxy added.
 * A forwarding header never makes a request trusted. A page of another site is refused too: it could try passwords from
 * the visitor's own computer.
 */
function passwordSource(auth: HumanAuth, req: Request, caller: Caller): string {
  const host = req.headers.get("host") ?? "";
  const origin = req.headers.get("origin");
  if (caller.tls && (origin === null || origin === `https://${host}`)) return oneWay(caller.address) ?? caller.address;
  const loopback = LOOPBACK.test(caller.address);
  if (!caller.tls && loopback && LOCALHOST.test(host) && origin === `http://${host}` && !FORWARDED.some((name) => req.headers.has(name))) return THIS_COMPUTER;
  if (loopback && origin !== null && auth.httpsOrigins().includes(origin)) return forwardedFor(req);
  throw new HttpError(403, "The Hub takes passwords only over HTTPS, or at localhost on its own computer. Open Agent Hub at one of those addresses.");
}

/** An IP address written one way, whatever way it came: an IPv4 one inside IPv6 (::ffff:…) too. Undefined for anything else. */
function oneWay(address: string): string | undefined {
  const version = isIP(address);
  if (version !== 6) return version === 4 ? address : undefined;
  // Without a zone (fe80::1%eth0), which no URL takes.
  const v6 = URL.parse(`http://[${address.split("%")[0]}]`)?.hostname.slice(1, -1);
  const mapped = v6 && /^::ffff:([0-9a-f]+):([0-9a-f]+)$/.exec(v6);
  if (!mapped) return v6;
  const [high, low] = [parseInt(mapped[1]!, 16), parseInt(mapped[2]!, 16)];
  return [high >> 8, high & 255, low >> 8, low & 255].join(".");
}

/**
 * The client's address as the proxy on this computer gave it, the last one in X-Forwarded-For. All whose proxy gave
 * none, or something else there, count as one: "proxy".
 */
function forwardedFor(req: Request): string {
  return oneWay(req.headers.get("x-forwarded-for")?.split(",").at(-1)?.trim() ?? "") ?? "proxy";
}

/**
 * Where a request to join comes from, as its limit counts it (sign-up.ts): the socket's address, or the client's behind
 * a proxy on this computer. From elsewhere a forwarding header is anyone's to write, so it is not read: all behind a
 * proxy on another computer count as one.
 */
function signupSource(req: Request, caller: Caller): string {
  if (!LOOPBACK.test(caller.address)) return oneWay(caller.address) ?? caller.address;
  return FORWARDED.some((name) => req.headers.has(name)) ? forwardedFor(req) : THIS_COMPUTER;
}

/** Answers a request under /api/auth/; `site` is what the website needs to know to offer passkeys. */
export async function handleAuth(
  auth: HumanAuth,
  site: { rpId: string; httpsPort: number | undefined; publicUrls: string[]; adminPages?: readonly string[] },
  req: Request,
  url: URL,
  caller: Caller
): Promise<Response> {
  const { pathname } = url;
  const method = req.method;
  if (method === "GET" && pathname === "/api/auth/state") {
    const me = auth.humanOf(req) ?? null;
    return jsonNoStore({
      rpId: site.rpId,
      origins: auth.origins(),
      publicUrls: site.publicUrls,
      // Those of them a page makes and uses passkeys at, on a site of their own (Ümit #33323, i2).
      publicPasskeyOrigins: auth.publicPasskeyOrigins(),
      httpsPort: site.httpsPort ?? null,
      me,
      // Whether the sign-in page offers Sign up: the Hub's setting (sign-up.ts; Can #39536).
      signUp: !!auth.signups?.on(),
      enrolled: auth.enrolled(),
      // Whether the sign-in page asks for a name and password (Can #35625).
      passwords: auth.takesPasswords(),
      ...(me ? { linkSigner: auth.linkSigner(req, site.adminPages?.length && auth.hasRole(me, "admin") ? site.adminPages : undefined) } : {}),
    });
  }
  if (method !== "POST" && method !== "GET") throw new HttpError(405, "Method not allowed");
  // The page's origin picks the passkey site: the Hub's own, or a public address's (auth.ts sites; Ümit #33323, i2).
  // Browsers send Origin with every POST.
  const origin = req.headers.get("origin");
  if (method === "POST" && pathname === "/api/auth/register/options") {
    const body = await readJsonObject(req);
    return json(auth.registerOptions(String(body.invite ?? ""), origin));
  }
  if (method === "POST" && pathname === "/api/auth/register/verify") {
    const result = auth.registerVerify(await readJsonObject(req), deviceLabel(req));
    return json({ human: result.human, session: result.token });
  }
  // Sign Up (Can #33343): someone new, named by themselves, with a passkey; they wait until an administrator lets them
  // in (Can #39536). Their page asks with its secret what became of that.
  if (method === "POST" && pathname === "/api/auth/signup/options") {
    const body = await readJsonObject(req);
    return json(auth.signupOptions(body.name, origin, signupSource(req, caller)));
  }
  if (method === "POST" && pathname === "/api/auth/signup/verify") {
    return json({ waiting: auth.signupVerify(await readJsonObject(req), deviceLabel(req), signupSource(req, caller)) });
  }
  if (method === "POST" && pathname === "/api/auth/signup/state") {
    return jsonNoStore(auth.signupState((await readJsonObject(req)).secret, deviceLabel(req)));
  }
  if (method === "POST" && pathname === "/api/auth/login/options") {
    const body = await readJsonObject(req);
    return json(auth.loginOptions(typeof body.human === "string" ? body.human.trim().toLowerCase() : undefined, origin));
  }
  if (method === "POST" && pathname === "/api/auth/login/verify") {
    const result = auth.loginVerify(await readJsonObject(req), deviceLabel(req));
    return json("waiting" in result ? result : { human: result.human, session: result.token });
  }
  if (method === "POST" && pathname === "/api/auth/password") {
    const source = passwordSource(auth, req, caller);
    const result = await auth.passwordLogin(await readJsonObject(req), source, deviceLabel(req));
    return json({ human: result.human, session: result.token });
  }
  if (method === "POST" && pathname === "/api/auth/logout") {
    auth.logout(req);
    return json({ ok: true });
  }
  if (method === "POST" && pathname === "/api/auth/link/redeem") {
    const body = await readJsonObject(req);
    if (typeof body.code !== "string") throw new HttpError(400, "code must be a string");
    const result = auth.redeemLink(body.code.trim(), deviceLabel(req));
    return json({ human: result.human, session: result.token });
  }
  const me = auth.humanOf(req);
  if (!me) throw new HttpError(401, "Sign in first");
  if (method === "GET" && pathname === "/api/auth/credentials") {
    return json({ human: me, credentials: auth.credentials(me), password: auth.hasPassword(me) });
  }
  // Shows again who is signed in, with their password or passkey, for the routes that need it fresh (Can #35625).
  if (method === "POST" && pathname === "/api/auth/confirm") {
    const body = await readJsonObject(req);
    if (body.password !== undefined) await auth.confirmPassword(me, body.password, req, passwordSource(auth, req, caller));
    else auth.confirmPasskey(me, body, req);
    return json({ ok: true });
  }
  const remove = /^\/api\/auth\/credentials\/([^/]+)\/remove$/.exec(pathname);
  if (method === "POST" && remove?.[1]) {
    auth.requireFresh(me, req);
    auth.removeCredential(me, decodeURIComponent(remove[1]));
    return json({ ok: true });
  }
  if (method === "POST" && pathname === "/api/auth/credentials/options") {
    auth.requireFresh(me, req);
    return json(auth.addOptions(me, origin));
  }
  if (method === "POST" && pathname === "/api/auth/credentials/verify") {
    auth.requireFresh(me, req);
    auth.addVerify(me, await readJsonObject(req), deviceLabel(req));
    return json({ ok: true });
  }
  if (method === "POST" && pathname === "/api/auth/password/set") {
    const source = passwordSource(auth, req, caller);
    auth.requireFresh(me, req);
    return json({ ended: await auth.setPassword(me, (await readJsonObject(req)).password, req, source) });
  }
  if (method === "POST" && pathname === "/api/auth/link") {
    auth.requireFresh(me, req);
    return json(auth.createLink(me));
  }
  if (method === "GET" && pathname === "/api/auth/sessions") return json({ sessions: auth.sessions(me, req) });
  const end = /^\/api\/auth\/sessions\/([^/]+)\/end$/.exec(pathname);
  if (method === "POST" && end?.[1]) {
    auth.endSession(me, decodeURIComponent(end[1]));
    return json({ ok: true });
  }
  throw new HttpError(404, `No route for ${method} ${pathname}`);
}
