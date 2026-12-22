// A stand-in for the terminal the installer's menus talk to (tool-menu.ts, extension-setup.ts).
import type { MenuTerminal } from "../../packages/cli/src/tool-menu";

/** A terminal that types `input` (then ends, or with `hang`, waits for ever) and records what happens to it. */
export function terminal(input: string, opts: { columns?: number; hang?: boolean; fail?: Error } = {}) {
  const bytes = [...Buffer.from(input, "latin1")];
  const log: string[] = [];
  let screen = "";
  let reads = 0;
  const { promise: waiting, resolve: nowWaiting } = Promise.withResolvers<void>();
  const term: MenuTerminal & { close(): void } = {
    readByte() {
      reads++;
      if (bytes.length > 0) return Promise.resolve(bytes.shift()!);
      if (opts.fail) return Promise.reject(opts.fail);
      if (!opts.hang) return Promise.resolve(null);
      nowWaiting();
      return new Promise<never>(() => {});
    },
    write: (text) => void (screen += text),
    columns: () => opts.columns ?? 100,
    raw: () => void log.push("raw"),
    restore: () => void log.push("restore"),
    close: () => void log.push("close"),
  };
  return { term, log, screen: () => screen, reads: () => reads, left: () => bytes.length, waiting };
}
