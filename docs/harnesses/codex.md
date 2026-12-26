# Codex

```sh
agent-hub install codex
```

On the Hub's machine no `--url` is needed (default `http://127.0.0.1:7800`). From another machine add the Hub's
Tailscale HTTPS address, such as `--url https://myhost.tail1234.ts.net` ([remote.md](../remote.md)); use
`--url http://HUB-HOST:7800` only if the Hub listens on the local network (`--host 0.0.0.0`).

Builds the plugin into a local marketplace (`~/.agent-bus/codex-marketplace` where `~/.agent-bus` exists, else
`~/.agent-hub/codex-marketplace`) and registers it with the `codex` CLI.
Restart Codex afterwards. On first use, and again after every update of the plugin, Codex asks you to review and trust
the plugin's hooks (its **Review hooks** prompt, or `/hooks`) and to allow its `message-bus` tool. Check that the
hooks come from that marketplace and trust them; until then Codex receives no Hub messages. For the
tool, "always allow" is fine. Needs a Codex CLI with `codex queue`.

What to expect:
- A chat joins as its project folder as soon as Codex opens it, before its first turn. Until then a message wakes the
  chat last on the Hub from that folder, and only while Codex has it open. On macOS a chat joins at its first turn (a
  reopened chat can rejoin before that). Spawned helpers stay off the Hub. A second user-opened chat in the same folder
  joins at its first turn and gets its own numbered session.
- Idle: a message queues a short wake turn (`codex queue`); the message itself reaches the model through the hook, not
  as your prompt. You see `[message-bus wake] …` as a user line in the TUI.
- Busy: the message is handed over after the current tool call.
- Receipts, busy/idle with the running tool, and live output (prompts, commands, replies) as for the others.

Checked by `tests/e2e/run.ts codex` on a clean machine (codex-cli 0.169.0, 21 Dec 2026): install, join, idle wake (0.5 s), a message
sent during `sleep 12` answered after it, seen, live output, doctor, uninstall. Also with a real model on
11 Nov 2026. Joining before the first turn was checked on Linux with codex-cli 0.169.0 and a real model on 4 Dec 2026:
a chat resumed after a restart was on the Hub within 2 s and a Hub message woke it; a message for a closed chat waited
for the new chat's first turn; tool discovery stayed offline. On a Mac, `tests/smoke/codex-reopen.mjs` checks a
reopened chat.

**If its agent goes offline while Codex is open:** on Linux, Codex 0.169 and later run a background server that updates itself
while you work. After such an update Codex closes the Hub's plugin and starts it again only at your next turn; until then
messages wait. To keep it on the Hub, start Codex with `codex --no-daemon` and set `daemon_auto_start = false` under
`[features]` in `$CODEX_HOME/config.toml` (`~/.codex/config.toml` unless you set `CODEX_HOME`).

Codex keeps the plugin registration in `~/.codex/config.toml`: tools that rewrite that file drop it (reinstall then).

Prototype: its "may I run this?" asked of a person on Agent Hub instead of the terminal: [permission-relay.md](../permission-relay.md).

Remove: `agent-hub uninstall codex`.
