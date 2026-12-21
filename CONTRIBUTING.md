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

Changes people notice go in [CHANGELOG.md](CHANGELOG.md) under **Unreleased**, in plain words for the people who use
the Hub. Keep one change per pull request.
