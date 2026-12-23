// `agent-hub update` from a stand-in for GitHub's releases: bun update-from.ts SITE REPO [update's options]. The shipped
// command takes releases from GitHub alone, so no setting of the computer can lead it elsewhere.
import { runUpdate } from "../../packages/cli/src/update";

const [site, repo, ...args] = process.argv.slice(2) as [string, string, ...string[]];
process.exit(await runUpdate(args, { site, raw: `${site}/raw`, repo }));
