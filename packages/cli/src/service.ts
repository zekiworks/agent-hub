// A service `agent-hub serve` runs beside the Hub, as a process of its own: the Tasks service (tasks.ts) and the
// extensions chosen in the installer (extensions.ts). It listens on a port of 127.0.0.1; it is started again if it
// ends, on that same port (the Hub keeps the address it was given; while the port is taken it is tried again, less and
// less often), stops with the Hub, and ends by itself when the Hub is gone (endWithHub in packages/protocol), so a Hub
// killed outright leaves nothing running on its data.

/** What each service prints once it listens: "task-ext on http://127.0.0.1:7834/", "ask extension on http://…, …". */
const STARTED = /^[a-z-]+(?: extension)? on (http:\/\/127\.0\.0\.1:(\d+))(?:[/,]|$)/;
const START_MS = 30_000;
/** After it ends: started again after 2 s, then twice as long each time it ends within a minute, up to a minute. */
const RESTART_MS = 2_000;
const RESTART_MAX_MS = 60_000;
/** EX_CONFIG: the service refuses its settings (mail-ext), so starting it again cannot help. */
const EXIT_CONFIG = 78;

export interface ServiceOptions {
  /** Before each of its lines in the Hub's log: `[tasks] …`. */
  label: string;
  /** Its name in messages: "the Tasks service". */
  what: string;
  /** The program and its arguments; bunScript for a server.ts. */
  command: string[];
  /** The port it listens on, or 0 for a free one of its choice, kept from then on. */
  port: number;
  /** Its settings, given the port; undefined takes a variable of the Hub's own environment away. */
  env: (port: number) => Record<string, string | undefined>;
  log?: (line: string) => void;
  /** It may take this long until it listens (default 30 s). */
  startMs?: number;
}

export const bunScript = (file: string): string[] => [process.execPath, "run", file];

export interface ServiceProcess {
  /** Its address once it first listens; rejects when it ends (it is started again all the same) or takes too long. */
  started: Promise<string>;
  /** Whether it listens now: false from its end until it listens again. */
  ready(): boolean;
  stop(): Promise<void>;
}

export function startService({ label, what, command, env, log = (line) => console.log(line), startMs = START_MS, ...options }: ServiceOptions): ServiceProcess {
  let port = options.port;
  let stopping = false;
  let child: Bun.Subprocess<"ignore", "pipe", "inherit"> | undefined;
  let restart: NodeJS.Timeout | undefined;
  let wait = RESTART_MS;
  let startedAt = 0;
  let listening = false;

  const spawn = (): Promise<string> => {
    const vars: Record<string, string | undefined> = { ...process.env, AGENT_HUB_PARENT_PID: String(process.pid), ...env(port) };
    for (const [name, value] of Object.entries(vars)) if (value === undefined) delete vars[name];
    const proc = Bun.spawn(command, { env: vars, stdin: "ignore", stdout: "pipe", stderr: "inherit" });
    child = proc;
    startedAt = Date.now();
    const { promise, resolve, reject } = Promise.withResolvers<string>();
    // One that never listens is stopped, so its end starts it again (Codex #34391).
    const timer = setTimeout(() => {
      reject(new Error(`${what} did not start within ${startMs / 1000} s`));
      proc.kill();
    }, startMs);
    void (async () => {
      let rest = "";
      const decoder = new TextDecoder();
      const reader = proc.stdout.getReader();
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        rest += decoder.decode(value, { stream: true });
        let nl: number;
        while ((nl = rest.indexOf("\n")) >= 0) {
          const line = rest.slice(0, nl);
          rest = rest.slice(nl + 1);
          const started = STARTED.exec(line);
          // Read after it ended (the last of its output), it is not listening.
          if (started && child === proc && proc.exitCode === null && proc.signalCode === null) {
            listening = true;
            port = Number(started[2]);
            clearTimeout(timer);
            resolve(started[1] ?? "");
          }
          log(`[${label}] ${line}`);
        }
      }
    })();
    void proc.exited.then((code) => {
      clearTimeout(timer);
      if (child === proc) listening = false;
      reject(new Error(`${what} ended (exit code ${code}) before it listened`));
      if (stopping || child !== proc) return;
      if (code === EXIT_CONFIG) {
        log(`[${label}] ended (exit code ${code}): its settings need a change (above); not started again until the Hub is`);
        return;
      }
      // A crash loop (or its port taken meanwhile) is tried less and less often; a run of a minute starts over.
      const delay = Date.now() - startedAt >= 60_000 ? RESTART_MS : wait;
      wait = Math.min(delay * 2, RESTART_MAX_MS);
      log(`[${label}] ended (exit code ${code}); starting it again on port ${port} in ${delay / 1000} s`);
      restart = setTimeout(() => {
        restart = undefined;
        if (!stopping) spawn().catch((error: unknown) => log(`[${label}] ${error instanceof Error ? error.message : String(error)}`));
      }, delay);
    });
    return promise;
  };

  return {
    started: spawn(),
    ready: () => listening,
    async stop() {
      stopping = true;
      clearTimeout(restart);
      if (!child) return;
      child.kill();
      await child.exited;
    },
  };
}
