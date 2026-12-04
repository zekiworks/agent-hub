// Where Agent Hub keeps its files on this machine, and how its environment settings are read (Node only; not part of
// the protocol index, which the website also loads).
//
// Agent Hub's command, folder and settings were called agent-bus until 1.0.1 (Ümit #18182: one name, agent-hub). A
// machine that already has ~/.agent-bus keeps using it, and AGENT_BUS_* settings keep working; a new machine gets
// ~/.agent-hub, and AGENT_HUB_* is the name the docs give.
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** `AGENT_HUB_<name>`, else the older `AGENT_BUS_<name>`; an empty value counts as set, as before. */
export function hubEnv(name: string): string | undefined {
  return process.env[`AGENT_HUB_${name}`] ?? process.env[`AGENT_BUS_${name}`];
}

/**
 * ~/.agent-bus wherever it exists, else ~/.agent-hub. A machine set up before 1.0.1 thus keeps every file where its
 * Hub, agent token, marketplaces and adapters already are, even if a ~/.agent-hub appears beside it (review R4: a
 * rule preferring the new folder split one machine across two folders: another token, another task database, adapters
 * no longer found); only a machine that never had Agent Hub gets ~/.agent-hub.
 */
export function hubHome(): string {
  const home = homedir();
  const bus = join(home, ".agent-bus");
  return existsSync(bus) ? bus : join(home, ".agent-hub");
}
