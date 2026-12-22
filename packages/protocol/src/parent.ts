// A service the Hub starts itself (packages/cli/src/service.ts: `serve --tasks`, the extensions chosen in the
// installer) ends when that Hub is gone, even one killed without the chance to stop it: the service is then given
// another parent. Started by hand it has no such Hub and keeps running. (Node only, not part of the protocol index.)

/** Call once the service listens. */
export function endWithHub(): void {
  const hub = Number(process.env.AGENT_HUB_PARENT_PID);
  if (!(hub > 0)) return;
  setInterval(() => {
    if (process.ppid !== hub) process.exit(0);
  }, 1000).unref();
}
