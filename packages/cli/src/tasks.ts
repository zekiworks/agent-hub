// `agent-hub serve --tasks` (Ümit #33323, #34016): the Tasks service (packages/task-ext: bugs, approvals, Inbox tasks)
// started by the Hub itself, so one service is a whole Hub: the installer starts nothing else. It listens on a free
// port of 127.0.0.1 and keeps its database in the Hub's data folder, as when it runs on its own; it is started again
// if it ends, on that same port (the Hub keeps the address it was given; while the port is taken it is tried again,
// less and less often), stops with the Hub, and ends by itself when the Hub is gone (task-ext watches its parent), so
// a Hub killed outright leaves nothing running on its data.
import path from "node:path";

const SERVER = path.join(import.meta.dir, "../../task-ext/src/server.ts");
const STARTED = /^task-ext on (http:\/\/127\.0\.0\.1:(\d+))\/?$/;
const START_TIMEOUT_MS = 30_000;
/** After it ends: started again after 2 s, then twice as long each time it ends within a minute, up to a minute. */
const RESTART_MS = 2_000;
const RESTART_MAX_MS = 60_000;

export interface TasksProcess {
  /** Where the Hub reaches it (BusServerOptions.taskExtension). */
  url: string;
  /** Whether it listens now: false from its end until it listens again (BusServerOptions.taskExtensionReady). */
  ready(): boolean;
  stop(): Promise<void>;
}

/** Starts the Tasks service on `dataDir`; resolves once it listens. */
export async function startTasks(dataDir: string, log: (line: string) => void = (line) => console.log(line)): Promise<TasksProcess> {
  let port = 0;
  let stopping = false;
  let child: ReturnType<typeof Bun.spawn> | undefined;
  let restart: ReturnType<typeof setTimeout> | undefined;
  let wait = RESTART_MS;
  let startedAt = 0;
  let listening = false;

  const spawn = (): Promise<string> => {
    const env: Record<string, string | undefined> = {
      ...process.env,
      AGENT_HUB_DATA_DIR: dataDir,
      TASK_EXT_PORT: String(port),
      AGENT_HUB_PARENT_PID: String(process.pid),
    };
    // Its secret is the one the Hub reads: <data dir>/task-extension.secret.
    delete env.TASK_EXT_SECRET_FILE;
    const proc = Bun.spawn([process.execPath, "run", SERVER], { env, stdin: "ignore", stdout: "pipe", stderr: "inherit" });
    child = proc;
    startedAt = Date.now();
    const { promise, resolve, reject } = Promise.withResolvers<string>();
    // One that never listens is stopped, so its end starts it again (Codex #34391).
    const timer = setTimeout(() => {
      reject(new Error(`the Tasks service did not start within ${START_TIMEOUT_MS / 1000} s`));
      proc.kill();
    }, START_TIMEOUT_MS);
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
          log(`[tasks] ${line}`);
        }
      }
    })();
    void proc.exited.then((code) => {
      clearTimeout(timer);
      if (child === proc) listening = false;
      reject(new Error(`the Tasks service ended (exit code ${code}) before it listened`));
      if (stopping || child !== proc) return;
      // A crash loop (or its port taken meanwhile) is tried less and less often; a run of a minute starts over.
      const delay = Date.now() - startedAt >= 60_000 ? RESTART_MS : wait;
      wait = Math.min(delay * 2, RESTART_MAX_MS);
      log(`[tasks] ended (exit code ${code}); starting it again on port ${port} in ${delay / 1000} s`);
      restart = setTimeout(() => {
        restart = undefined;
        if (!stopping) spawn().catch((error: unknown) => log(`[tasks] ${error instanceof Error ? error.message : String(error)}`));
      }, delay);
    });
    return promise;
  };

  let url: string;
  try {
    url = await spawn();
  } catch (error) {
    stopping = true;
    if (restart) clearTimeout(restart);
    child?.kill();
    throw error;
  }
  return {
    url,
    ready: () => listening,
    async stop() {
      stopping = true;
      if (restart) clearTimeout(restart);
      if (!child) return;
      child.kill();
      await child.exited;
    },
  };
}
