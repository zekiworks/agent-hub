// GPU booking run by gpudash (docs/gpu-booking-extension.md; Can #19329, #19333): the schedule's rules and store live
// there; the Hub keeps who is asking, the agents' tool and its notices. Same routes as the built-in schedule
// (schedule-routes.ts), so agents, `agent-hub run` and the website see no difference: each is checked here and
// forwarded with the caller, signed with the shared secret (as the task extension's calls are).
import { createHmac, timingSafeEqual } from "node:crypto";
import type { BusContext } from "./context";
import { secretAt } from "./extension-runtime";
import { HttpError, json, readJsonObject } from "./http";
import { postResourcesNotice } from "./messages";

const REQUEST_MS = 15_000;
/** The tables of the built-in schedule (resources.ts), handed over once for the move. */
const SCHEDULE_TABLES = ["resources", "reservations", "gpu_subscriptions", "gpu_idle"] as const;

interface Caller {
  id: string;
  kind: "person" | "agent";
  verified: boolean;
}

export class ScheduleExtension {
  private readonly url: string;
  private readonly secret: string;

  constructor(
    private readonly ctx: BusContext,
    url: string,
    secretFile: string
  ) {
    this.url = url.replace(/\/+$/, "");
    this.secret = secretAt(secretFile);
  }

  /** The signature of `body` (also what the gpudash page's POSTs carry with the viewer). */
  sign(body: string): string {
    return createHmac("sha256", this.secret).update(body).digest("base64url");
  }

  private signed(req: Request, body: string): boolean {
    const given = Buffer.from(req.headers.get("x-bus-signature") ?? "");
    const expected = Buffer.from(this.sign(body));
    return given.length === expected.length && timingSafeEqual(given, expected);
  }

  private callerOf(req: Request, body: Record<string, unknown>): Caller {
    if (typeof body.from !== "string") throw new HttpError(400, "from must be a participant id");
    const writer = this.ctx.hub.knownParticipant(body.from.trim().toLowerCase());
    if (!writer) throw new HttpError(400, `Unknown participant "${body.from}"`);
    const verified = this.ctx.checkWriter(req, writer) === true;
    return { id: writer.id, kind: writer.kind === "human" ? "person" : "agent", verified };
  }

  private async call(method: "GET" | "POST", pathname: string, value?: unknown): Promise<Response> {
    const body = value === undefined ? "" : JSON.stringify(value);
    let res: Response;
    try {
      res = await fetch(`${this.url}${pathname}`, {
        method,
        headers: { "Content-Type": "application/json", "X-Bus-Signature": this.sign(body) },
        ...(method === "POST" ? { body } : {}),
        signal: AbortSignal.timeout(REQUEST_MS),
      });
    } catch (error) {
      throw new HttpError(502, `gpudash is not answering: ${error instanceof Error ? error.message : String(error)}`);
    }
    // gpudash's own reasons (who may release what, what does not fit) reach the asker unchanged.
    if (!res.ok) throw new HttpError(res.status >= 400 && res.status < 500 ? res.status : 502, (await res.text()) || "gpudash failed");
    return json(await res.json());
  }

  /** The schedule routes the agents' tool and the website use; undefined for any other request. */
  async handle(req: Request, url: URL): Promise<Response | undefined> {
    const { pathname } = url;
    const method = req.method;
    if (method === "GET" && pathname === "/api/resources") return this.call("GET", "/api/schedule");
    if (method !== "POST") return undefined;
    const forward = async (op: string, pick: (body: Record<string, unknown>) => Record<string, unknown>): Promise<Response> => {
      const body = await readJsonObject(req);
      return this.call("POST", `/api/schedule/${op}`, { v: 1, caller: this.callerOf(req, body), ...pick(body) });
    };
    if (pathname === "/api/resources") {
      return forward("register", ({ kind, host, name, label, capacity, unit }) => ({ kind, host, name, label, capacity, unit }));
    }
    if (pathname === "/api/reservations") return forward("reserve", ({ from: _from, ...request }) => ({ request }));
    if (pathname === "/api/subscriptions") {
      return forward("subscribe", ({ host, minFreeGb }) => ({ host, ...(typeof minFreeGb === "number" ? { minFreeMib: minFreeGb * 1024 } : {}) }));
    }
    if (pathname === "/api/subscriptions/remove") return forward("unsubscribe", () => ({}));
    const match = /^\/api\/reservations\/([^/]+)\/(release|extend|mode)$/.exec(pathname);
    if (match?.[1] && match[2]) {
      const id = decodeURIComponent(match[1]);
      return forward(match[2], ({ resource, hours, mode }) => ({ id, resource, hours, mode }));
    }
    // gpudash sees what runs itself now; a probe reporting here is pointed there.
    if (pathname === "/api/observations") throw new HttpError(410, "Observations go to gpudash now, not to the Hub");
    return undefined;
  }

  /**
   * gpudash's calls to the Hub, signed with the shared secret instead of a sign-in: post a notice, tell open websites
   * the schedule changed, the agents' folders (to know whose process runs where), and the old tables once for the move.
   */
  async handleCall(req: Request, url: URL): Promise<Response | undefined> {
    const match = /^\/api\/extensions\/gpudash\/(notice|changed|agents|export)$/.exec(url.pathname);
    if (!match) return undefined;
    const body = req.method === "POST" ? await req.text() : "";
    if (!this.signed(req, body)) throw new HttpError(401, "Not signed with the gpudash extension secret");
    const { db, hub } = this.ctx;
    switch (match[1]) {
      case "notice": {
        const value = JSON.parse(body) as { holder?: unknown; text?: unknown };
        if (typeof value.holder !== "string" || typeof value.text !== "string" || !value.text.trim()) {
          throw new HttpError(400, "Give holder and text");
        }
        postResourcesNotice(this.ctx, value.holder, value.text.slice(0, 4000));
        return json({ ok: true });
      }
      case "changed":
        hub.resourcesChanged();
        return json({ ok: true });
      case "agents":
        return json(
          db
            .listAgents()
            .filter((a) => a.host !== null && a.path !== null)
            .map((a) => ({ id: a.id, host: a.host, path: a.path }))
        );
      default: {
        const tables: Record<string, unknown[]> = {};
        for (const table of SCHEDULE_TABLES) {
          const exists = db.db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?1").get(table);
          tables[table] = exists ? db.db.query(`SELECT * FROM ${table}`).all() : [];
        }
        return json({ v: 1, tables });
      }
    }
  }
}
