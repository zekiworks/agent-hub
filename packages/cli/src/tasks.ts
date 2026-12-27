// `agent-hub serve --tasks` (Ümit #33323, #34016): the Tasks service (packages/task-ext: bugs, approvals, Inbox tasks)
// started by the Hub itself (service.ts), so one service is a whole Hub: the installer starts nothing else. It keeps
// its database in the Hub's data folder, as when it runs on its own.
import path from "node:path";
import { bunScript, startService } from "./service";

const SERVER = path.join(import.meta.dir, "../../task-ext/src/server.ts");

export interface TasksProcess {
  /** Where the Hub reaches it (BusServerOptions.taskExtension). */
  url: string;
  /** Whether it listens now: false from its end until it listens again (BusServerOptions.taskExtensionReady). */
  ready(): boolean;
  stop(): Promise<void>;
}

/** Starts the Tasks service on `dataDir`; resolves once it listens. */
export async function startTasks(dataDir: string): Promise<TasksProcess> {
  const service = startService({
    label: "tasks",
    what: "the Tasks service",
    command: bunScript(SERVER),
    port: 0,
    // Its secret is the one the Hub reads: <data dir>/task-extension.secret.
    env: (port) => ({ AGENT_HUB_DATA_DIR: dataDir, TASK_EXT_PORT: String(port), TASK_EXT_SECRET_FILE: undefined }),
  });
  try {
    return { url: await service.started, ready: service.ready, stop: service.stop };
  } catch (error) {
    await service.stop();
    throw error;
  }
}
