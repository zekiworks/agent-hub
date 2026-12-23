#!/usr/bin/env bun
import { runUpdate } from "./update";

// The rest loads only for the rest: `update` goes on with an update that stopped before the packages that needs were there.
const [command, ...args] = process.argv.slice(2);
const code = command === "update" ? await runUpdate(args) : await (await import("./index")).runCli(process.argv.slice(2));
if (code !== 0) {
  process.exit(code);
}
