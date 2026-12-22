# Security

Agent Hub signs people in with passkeys or passwords, approves agent machines by token, and decides who may read each
conversation and each agent's Live output. If you find a way around any of that, or another security problem, please
report it privately: on GitHub, open **Security → Report a vulnerability** in this repository. Don't open a public issue
for it.

Say which release you tested (`agent-hub --version`, or `git -C ~/agent-hub describe --tags` before 1.2.1), how it is
set up (behind Tailscale Serve, on a LAN, or on localhost only) and the steps to reproduce. You'll get an answer within a few days.

What the Hub protects by default, and what it doesn't, is in [Access defaults](docs/operations.md#access-defaults).
Only the newest release gets security fixes.
