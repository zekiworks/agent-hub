// Human authentication routes, /api/auth/* (open without a session: the sign-in page needs them). The passkey
// ceremonies and sessions are in auth.ts.
import type { HumanAuth } from "./auth";
import { HttpError, json, jsonNoStore, readJsonObject } from "./http";

/** A short label for a session or passkey: the browser's user agent, as the human sees it in the list. */
function deviceLabel(req: Request): string {
  const ua = req.headers.get("user-agent") ?? "";
  const os = /iPhone|iPad|Mac OS X|Android|Windows|Linux/.exec(ua)?.[0]?.replace("Mac OS X", "Mac") ?? "device";
  const browser = /Edg|Firefox|Chrome|Safari/.exec(ua)?.[0]?.replace("Edg", "Edge") ?? "browser";
  return `${browser} on ${os}`;
}

/** Answers a request under /api/auth/; `site` is what the website needs to know to offer passkeys. */
export async function handleAuth(
  auth: HumanAuth,
  site: { rpId: string; httpsPort: number | undefined; publicUrls: string[]; adminPages?: readonly string[] },
  req: Request,
  url: URL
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
      // Whether the sign-in page offers Sign up (`--sign-up`; off unless given, Ümit #34409).
      signUp: !!auth.signups,
      enrolled: auth.enrolled(),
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
  // Sign Up (Can #33343): a new person, named by themselves, with a passkey.
  if (method === "POST" && pathname === "/api/auth/signup/options") {
    const body = await readJsonObject(req);
    return json(auth.signupOptions(body.name, origin));
  }
  if (method === "POST" && pathname === "/api/auth/signup/verify") {
    const result = auth.signupVerify(await readJsonObject(req), deviceLabel(req));
    return json({ human: result.human, session: result.token });
  }
  if (method === "POST" && pathname === "/api/auth/login/options") {
    const body = await readJsonObject(req);
    return json(auth.loginOptions(typeof body.human === "string" ? body.human.trim().toLowerCase() : undefined, origin));
  }
  if (method === "POST" && pathname === "/api/auth/login/verify") {
    const result = auth.loginVerify(await readJsonObject(req), deviceLabel(req));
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
  if (method === "GET" && pathname === "/api/auth/credentials") return json({ human: me, credentials: auth.credentials(me) });
  const remove = /^\/api\/auth\/credentials\/([^/]+)\/remove$/.exec(pathname);
  if (method === "POST" && remove?.[1]) {
    auth.removeCredential(me, decodeURIComponent(remove[1]));
    return json({ ok: true });
  }
  if (method === "POST" && pathname === "/api/auth/link") return json(auth.createLink(me));
  if (method === "GET" && pathname === "/api/auth/sessions") return json({ sessions: auth.sessions(me, req) });
  const end = /^\/api\/auth\/sessions\/([^/]+)\/end$/.exec(pathname);
  if (method === "POST" && end?.[1]) {
    auth.endSession(me, decodeURIComponent(end[1]));
    return json({ ok: true });
  }
  throw new HttpError(404, `No route for ${method} ${pathname}`);
}
