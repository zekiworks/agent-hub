// The extensions of this checkout that the Hub runs itself when they were chosen in the installer (Can #35625,
// Ümit #32762). The choice is extensions.json in the Hub's data folder (mode 600), read when the Hub starts:
//
//   {"typing": {"url": "http://127.0.0.1:9962"}, "mail": {}}
//
// Each one runs as a service of the Hub's (service.ts), as its Tasks service does, and is given to the Hub as the
// --ext of its docs would. So the machine has one Agent Hub service: they start, restart, stop, are updated and are
// uninstalled with the Hub, and the service's file stays the same whatever is chosen. Tasks is the one choice that is
// not in the file: it is `serve --tasks`, as before.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import type { BusServerOptions } from "@agent-bus/server";
import type { BoxRole } from "@agent-bus/protocol";
import { agentToken } from "../../client/src/connection";
import { hubEnv, hubHome } from "../../protocol/src/home";
import { startService, type ServiceProcess } from "./service";

export const EXTENSION_IDS = ["tasks", "typing", "titles", "standin", "needs", "review", "mail"] as const;
export type ExtensionId = (typeof EXTENSION_IDS)[number];
export const isExtensionId = (id: string): id is ExtensionId => (EXTENSION_IDS as readonly string[]).includes(id);

/** What the installer saved for one extension; `{}` for one that needs nothing. */
export interface ExtensionSetting {
  /** Its model server (modelUrl). */
  url?: string;
  /** The model's name as its server reported it when it was checked. */
  model?: string;
  /** needs: whom the installer added to attention-people.txt, taken out again when it is turned off. */
  person?: string;
}
/** The chosen extensions besides Tasks. */
export type ExtensionSettings = Partial<Record<Exclude<ExtensionId, "tasks">, ExtensionSetting>>;

export const settingsFile = (dataDir: string): string => path.join(dataDir, "extensions.json");

/** A model server's address, http:// added where it is missing; an Error says what is wrong with it. */
export function modelUrl(text: string): string {
  const given = text.trim();
  let url: URL;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(given) ? given : `http://${given}`);
  } catch {
    throw new Error(`"${given}" is not an address like http://HOST:PORT`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error(`"${given}" is not an http or https address`);
  if (url.username || url.password || url.search || url.hash || /[\s,"]/.test(given)) {
    throw new Error("give only http://HOST:PORT (no user, password, ? or #)");
  }
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

/** The saved choice; {} when there is none, an Error when the file is not what the installer writes. */
export function readSettings(file: string): ExtensionSettings {
  if (!existsSync(file)) return {};
  const value: unknown = JSON.parse(readFileSync(file, "utf8"));
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("not a JSON object");
  const settings: ExtensionSettings = {};
  for (const [id, setting] of Object.entries(value as Record<string, ExtensionSetting | null>)) {
    // One of a later release (this Hub went back to an earlier one) is left alone.
    if (!isExtensionId(id) || id === "tasks") continue;
    if (typeof setting !== "object" || setting === null) throw new Error(`"${id}" is not an object`);
    if (id !== "mail") {
      if (typeof setting.url !== "string") throw new Error(`"${id}" has no url`);
      modelUrl(setting.url);
    }
    settings[id] = setting;
  }
  return settings;
}

/** The host:port the review extension asks (it speaks plain http to it), or an Error for another kind of address. */
export function reviewAddress(url: string): string {
  const { protocol, hostname, port, pathname } = new URL(url);
  if (protocol !== "http:" || pathname !== "/" || hostname.startsWith("[")) {
    throw new Error("reviews ask a model only at http://HOST:PORT (no https, path or IPv6 address)");
  }
  return `${hostname}:${port || 80}`;
}

interface Bundled {
  /** Its --ext name in the docs, which the Hub's own records use too (mail-extension.secret). */
  name: string;
  role: BoxRole;
  /** Its folder in packages/. */
  package: string;
  env: (setting: ExtensionSetting, port: number, hub: { url: string; dataDir: string }) => Record<string, string | undefined>;
}

const complete = (setting: ExtensionSetting, port: number) => ({
  COMPLETE_PORT: String(port),
  COMPLETE_LLAMA_URL: setting.url,
  COMPLETE_HEAL: "0",
  STANDIN_MODEL_NAME: setting.model ?? "",
});

const BUNDLED: Record<Exclude<ExtensionId, "tasks">, Bundled> = {
  typing: { name: "complete", role: "complete", package: "complete-ext", env: complete },
  titles: { name: "title", role: "title", package: "complete-ext", env: complete },
  standin: { name: "standin", role: "standin", package: "complete-ext", env: complete },
  needs: {
    name: "needs",
    role: "needs",
    package: "ask-ext",
    // Only the server the person named: no second model from the Hub's own environment.
    env: ({ url }, port) => ({ ASK_PORT: String(port), ASK_DECIDE_URL: url, ASK_OMNI_URL: undefined, ASK_GLIDE_URL: undefined }),
  },
  review: {
    name: "review",
    role: "review",
    package: "review-ext",
    env: ({ url = "", model }, port, { dataDir }) => {
      const address = reviewAddress(url);
      return {
        REVIEW_PORT: String(port),
        REVIEW_DATA_DIR: path.join(dataDir, "review"),
        // The name rooms choose it by; "," and "=" separate the list's parts.
        REVIEW_MODELS: `${model?.replace(/[,=]/g, " ").trim() || address}=${address}`,
      };
    },
  },
  mail: {
    name: "mail",
    role: "mail",
    package: "mail-ext",
    env: (_, port, { url, dataDir }) => {
      agentToken(); // made on first use: the bridge joins with this machine's token and stops without one
      return {
        MAIL_PORT: String(port),
        BUS_URL: url,
        AGENT_HUB_DATA_DIR: dataDir,
        AGENT_HUB_TOKEN_FILE: hubEnv("TOKEN_FILE") || path.join(hubHome(), "agent-token"),
        MAIL_HUB_SECRET_FILE: path.join(dataDir, "mail-extension.secret"),
      };
    },
  },
};

/** Free ports of 127.0.0.1, all different: held together, then let go. */
function freePorts(count: number): number[] {
  const servers = Array.from({ length: count }, () => Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() }));
  const ports = servers.map((s) => s.port as number);
  for (const s of servers) void s.stop(true);
  return ports;
}

export interface BundledExtensions {
  /** Starts them, once the Hub listens at `hubUrl`. One that fails is started again and never stops the Hub. */
  start(hubUrl: string): void;
  stop(): Promise<void>;
}

/**
 * Adds the chosen extensions to the Hub's options. One whose role an --ext on the command line already has is left out
 * (that service was set up by hand), and so is everything when extensions.json cannot be read; the log says so.
 */
export function addBundledExtensions(options: BusServerOptions, dataDir: string): BundledExtensions {
  const log = (line: string): void => console.log(`[extensions] ${line}`);
  let settings: ExtensionSettings = {};
  try {
    settings = readSettings(settingsFile(dataDir));
  } catch (error) {
    log(`${settingsFile(dataDir)} cannot be used (${error instanceof Error ? error.message : String(error)}); none of its extensions runs`);
  }
  const chosen = (Object.entries(settings) as [Exclude<ExtensionId, "tasks">, ExtensionSetting][]).filter(([id]) => {
    const { name, role } = BUNDLED[id];
    const byHand = options.boxes?.[name] !== undefined || options.extensions?.[name] !== undefined || Object.values(options.boxes ?? {}).some((box) => box.role === role);
    if (byHand) log(`${id}: this Hub has its own --ext for it, which stays; the one chosen in the installer does not run`);
    return !byHand;
  });
  const ports = freePorts(chosen.length);
  const services = new Map<ExtensionId, ServiceProcess>();
  chosen.forEach(([id], i) => {
    const { name, role } = BUNDLED[id];
    const url = `http://127.0.0.1:${ports[i]}`;
    (options.boxes ??= {})[name] = { url, role, ready: () => services.get(id)?.ready() ?? false };
    if (id === "mail") {
      // As `--ext mail=…,box=mail,launcher=Email settings…,posts,admin` (docs/operations.md, Mail bridge).
      (options.extensions ??= {})[name] = url;
      (options.launchers ??= {})[name] = "Email settings…";
      (options.extensionPosts ??= []).push(name);
      (options.extensionAdmins ??= []).push(name);
    }
  });
  return {
    start(hubUrl) {
      chosen.forEach(([id, setting], i) => {
        const bundled = BUNDLED[id];
        const service = startService({
          label: id,
          what: `the ${id} extension`,
          script: path.join(import.meta.dir, "../..", bundled.package, "src/server.ts"),
          port: ports[i]!,
          env: (port) => bundled.env(setting, port, { url: hubUrl, dataDir }),
        });
        service.started.catch((error: unknown) => log(error instanceof Error ? error.message : String(error)));
        services.set(id, service);
      });
    },
    async stop() {
      await Promise.all([...services.values()].map((service) => service.stop()));
    },
  };
}
