# Asking a person on Agent Hub before a shell command (prototype)

A prototype, for Codex and Qwen Code only. It ships with Agent Hub since 1.2.1 but does nothing until you set it up
below; "May I…?" questions in chat stay the supported way.

When the tool would ask "may I run this?", its `PermissionRequest` hook asks a person on Agent Hub instead:

- The agent's DM with that person gets an approval saying only that the agent asks to run something. The notification
  says the same: no command, no path.
- Opened in Agent Hub, signed in, the approval shows the exact command (or program and arguments) and the folder it
  runs in, with invisible characters shown as their code. Only the person asked sees it, not other members, not
  someone who reads every conversation, not an agent. The Hub keeps it only until it is decided or expires.
- ✓ Approve counts only from the card that showed the command, and only before the deadline. ✕ Deny always works.
- Anything else is Deny: no answer by the deadline, Agent Hub unreachable or slow, an answer that is not a ✓ by the
  person asked for this very request, a command longer than 8 KB (never cut), a call with options the card does not
  show, a tool other than the shell, a helper agent's request. The hook never leaves the decision to the terminal or
  to Codex's automatic reviewer. A request nobody decided is withdrawn, also when the tool was stopped.
- Only a hook killed outright answers nothing: then the tool's own fallback applies (Codex: its reviewer or the
  terminal; Qwen Code: the terminal), and the Hub withdraws the request at its deadline.

| Tool | Hook timeout | The hook answers by | The person has | Then |
| --- | --- | --- | --- | --- |
| Codex | 300 s | 290 s | about 285 s | Deny |
| Qwen Code | 60 s (its limit) | 44 s | about 39 s | Deny; from a phone, answer within half a minute |

## Setup

`--to` names the person asked and `--url` the Hub; both are required, and only the machine's owner sets them, in the
tool's own settings (not in a repository). The Hub's address is `https://…`, or `http://` to this machine.

Codex (`~/.codex/hooks.json`; trust it in `/hooks`; approvals must be interactive, e.g. `-a on-request`, without an
automatic reviewer):

```json
{ "hooks": { "PermissionRequest": [ { "matcher": "^(Bash|exec_command|shell|local_shell)$",
  "hooks": [ { "type": "command", "command": "agent-hub permission --tool codex --to maya --url https://hub.example.ts.net", "timeout": 300 } ] } ] } }
```

Qwen Code (`~/.qwen/settings.json`; approval mode `default`):

```json
{ "hooks": { "PermissionRequest": [ { "matcher": "run_shell_command",
  "hooks": [ { "type": "command", "command": "agent-hub permission --tool qwen --to maya --url https://hub.example.ts.net" } ] } ] } }
```

## Tested

On 18 Dec 2026, Qwen Code 0.28.4 and codex-cli 0.169.0 on Linux, each in a throwaway home against a throwaway Hub, with
a scripted stand-in model asking to run `sh -c 'echo run >> PROBE'` (Codex: run outside its read-only sandbox):

- Paused: the approval in the DM, the probe file absent, no prompt in the terminal (Codex shows "Running hook").
- ✓ in Agent Hub: the command ran once, after the ✓ (one line in the probe file).
- ✕: nothing ran; the model was told "Denied in Agent Hub by @maya."
- No answer: Deny after 40 s (Qwen) and 16 s (Codex, a 20 s budget for the test); the approval withdrawn; a later ✓
  refused; nothing ran.
- Agent Hub stopped: Deny at once, nothing ran.
- The hook killed: the tool's own prompt in the terminal (both), as said above.

What the tools send: Qwen `run_shell_command` with `command` and `description`; Codex `Bash` with `command` (one
string) and `description` (the model's justification), plus `cwd`, `session_id` and, from Codex, `turn_id`.

## API

The hook uses the machine's agent token:

| Route | Who | What |
| --- | --- | --- |
| `POST /api/permissions` `{path, to, tool, command, cwd, session, harness, waitMs}` | the tool's hook | Posts the approval; `{id, seq, expiresAt}`. `path`: the session's folder, which with the token and `harness` must name exactly one agent; `cwd`: where the command runs |
| `GET /api/permissions/:id/status` | the same machine | `{id, state, by?}`: pending, deciding, allowed, denied, expired, withdrawn. "allowed" says the Hub granted it, not that the hook saw it in time (a lost answer is still Deny there) |
| `POST /api/permissions/:id/withdraw` | the same machine | Gives up; the approval is withdrawn |
| `GET /api/permissions?task=SEQ` | the person asked, signed in | The command and folder, while undecided |

✓ on such an approval (`POST /api/tasks/:seq/done`) needs `permission_id`, the id its card showed.

The Hub relays only with a Tasks service that looks a decision up without making it (`features: ["operation-lookup"]`
in its manifest, `POST /operations/lookup`): when a decision's answers are lost, the Hub asks for that very decision,
and a ✓ that ends after the hook stopped looking is recorded as too late, never as allowed.
