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

The install commands and links in the docs use the branch `stable`, so they never change. It points at the newest
release: once a release is published, move it there with `git push origin 'vX.Y.Z^{commit}:refs/heads/stable'`. Nothing
else is pushed to it.

`agent-hub update` reads three things of a release, and refuses it or shows no news without them: the GitHub release's
`SHA256SUMS` file (`sha256sum install.sh >SHA256SUMS` at the tag), `install.sh` at the tag, pinned to it, and
`docs/releases/vX.Y.Z.md`, whose list under `## New` starts each entry with a few words in bold.
