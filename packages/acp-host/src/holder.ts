// A process that has an agent's conversation open outside Agent Hub (`agent-hub acp open`), told apart from a later one
// with the same number by when it began.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

/** One opening of a conversation: what a command says of an earlier one counts for nothing (Codex #50987). */
export interface Opening extends Holder {
  id: string;
}

export interface Holder {
  pid: number;
  began: string;
}

/** When process `pid` began, in the system's own words; undefined when there is none. */
function beganOf(pid: number): string | undefined {
  if (process.platform === "linux") {
    try {
      // After the name, which may hold anything: state, then the fields from the 4th on; the 22nd is the start.
      const fields = readFileSync(`/proc/${pid}/stat`, "utf8").split(") ").at(-1)!.split(" ");
      return fields[0] === "Z" ? undefined : fields[19];
    } catch {
      return undefined;
    }
  }
  return spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8" }).stdout?.trim() || undefined;
}

export function holderOf(pid: number): Holder {
  return { pid, began: beganOf(pid) ?? "" };
}

export const isAlive = (holder: Holder): boolean => holder.began !== "" && beganOf(holder.pid) === holder.began;
