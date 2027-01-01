# Contributing

Bug reports, fixes and new coding tools are welcome. Everyone taking part follows the
[Code of Conduct](CODE_OF_CONDUCT.md).

- **A bug:** open an issue with the Bug report form: what you did, what you expected, what happened, the Agent Hub
  release (`agent-hub --version`, or `git -C ~/agent-hub describe --tags` before 1.2.1), the coding tool and its version, and your OS.
- **A security problem** (sign-in, agent tokens, who can read what): don't open a public issue; see
  [SECURITY.md](SECURITY.md).
- **A new coding tool:** follow [Adding a coding tool](docs/harnesses/adding.md): one adapter, one page, one row in the
  README's table. A tool is listed only after it was tested in the real tool.

## Before a pull request

```sh
bun install --frozen-lockfile
bun run typecheck
bun test tests
```

The website's tests in `tests/browser` run in Playwright's Chromium (`bunx playwright-core install chromium`, or set
`CHROME_PATH` and `CHROME_FULL_PATH`); without it they are skipped, but the pull request's checks run them.

Changes people notice go in [CHANGELOG.md](CHANGELOG.md) under **Unreleased**, in plain words for the people who use
the Hub. Keep one change per pull request.

## Releases

A release goes out every Monday, from `main`, when [CHANGELOG.md](CHANGELOG.md) has something under **Unreleased**. A
change that misses it goes out the Monday after; an urgent fix may go out any day, the same way.

1. **Choose the number.** Something new: the middle number goes up (1.5.0). Only fixes: the last one (1.4.1).
2. **Prepare it** on a branch from `main`: `bun scripts/release.ts prepare X.Y.Z`, then `bun install`. It sets the
   version everywhere, closes the changelog's Unreleased part and drafts `docs/releases/vX.Y.Z.md` from it.
3. **Write the notes:** the draft holds every entry. Keep what matters to the people who use the Hub, and check the
   Upgrade part against what changed: a new option, a service to restart, a proxy path.
4. **Test it on a clean machine,** in Docker: `dash tests/smoke/install-sh.sh nohup`, then
   `dash tests/smoke/install-sh.sh systemd`. They install, upgrade and roll back.
5. **Commit it as `Agent Hub X.Y.Z`,** open the pull request, have it reviewed and merge it with **Rebase and merge**
   once its checks are green. Until it is published nothing else is merged.
6. **Publish it** when the checks are green on `main` too: `GITHUB_TOKEN=… bun scripts/release.ts publish X.Y.Z`. It
   tags the commit, publishes the GitHub release with its checksum, checks it the way `agent-hub update` will, and moves
   `stable` there. If it stops half way, run it again.

When a test or a check fails, the release waits until it is fixed; the day is not a reason to skip one.

The install commands and links in the docs use the branch `stable`, so they never change. It points at the newest
release. Only step 6 pushes to it.

`agent-hub update` reads three things of a release, and refuses it or shows no news without them: the GitHub release's
`SHA256SUMS` file (`sha256sum install.sh >SHA256SUMS` at the tag), `install.sh` at the tag, pinned to it, and
`docs/releases/vX.Y.Z.md`, whose list under `## New` starts each entry with a few words in bold.
