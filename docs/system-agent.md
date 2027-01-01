# Unified system agent

Agent Hub shows built-in services through one participant: `@system`. Services stay separate behind it:

- `status> …` — periodic status questions and status-extension messages, among them the welfare pings and their
  report (docs/right-pane.md);
- `task> …` — task lifecycle notices;
- `resources> …` — GPU/resource schedule notices;
- `remind> …` — reminders people ask @system for (below; docs/projects.md, Reminders).
- `scheduled> …` — scheduled work: who set up, changed, paused or deleted a scheduled task, and runs it skipped; they wake nobody. A run of what an agent set up for itself is one too: a task that wakes that agent (docs/projects.md, Scheduled work).
- `published> …` — comments on published files, to whoever published the version (docs/right-pane.md, Published).
- `moved> …` — where a person moved a thread to another room, left in the room it left; it notifies nobody (docs/projects.md, Threads).
- `wakes> …` — a delayed turn, once agents' wakes in a conversation would exceed the wake budget (10 since a person
  wrote there) and are queued instead (`wakes> @beta delayed: 2 messages for you since your last turn (#12, #14), held
  by this room's wake budget.`), which wakes only that agent; queued turns resume automatically, normally one per minute
  per room, so no notice asks the people to write (Ümit #36946). Also the one note per pause that the queue was full and
  dropped a turn, naming the conversation's people (docs/projects.md, Wake lists).
- `mail> …` — a mail a person sent to the Hub's mailbox for an agent, in that person's DM with the agent, waking only
  it (the mail bridge; docs/operations.md, Mail bridge); an answer to an agent's mail comes in as a reply to the note
  of that mail. Also that note: `mail> @alpha mailed @can: <subject>`, when an agent mailed a person (op=email), in
  their DM, waking and notifying nobody.

The prefix is presentation, not routing. Every stored message also carries `systemSource` (`status`, `task`, `resources` or `mail`). Replies and actions use that field, never parsed text. A reply to a `status>` question reaches the status extension; a `task>` notice keeps its task-message link and task permissions.

New status and resource notices use the recipient's DM with `@system`. Task notices remain replies in the task's conversation. Historical synthetic-agent conversations remain readable; their messages are migrated to display as `@system` while preserving message numbers and links.

The internal `@status`, `@task`, and `@resources` participants remain as compatibility endpoints for existing service sockets and old agent calls; `@mail` is the mail bridge's socket. They are hidden from participant lists. New messages cannot be addressed directly to `@system`: callers reply to a system message or use the feature's typed tool. `@mail` writes one kind of message only, `to: "@{person,agent}"` into that person's DM with the agent (which @system does not join), perhaps with `replyToSeq` naming a message of exactly that DM (Can #36779), and only while it is the bridge's socket: joined by name without a harness (an agent of a folder named `mail` is not it) and bound to the agent token it joined with.

## Storage and routing

A system message stores:

```text
from = system
systemSource = status | task | resources | mail | remind | scheduled | published
text = "<source>> <message>"
```

The Hub owns identity, conversation access, receipts, and delivery. Each extension still owns its own rules, state, permissions, and failures. The shared identity does not give one extension access to another extension's data.

## Reminders (`remind>`)

A person writes, in any conversation they may write in, a message that starts with `@system` (a comma or colon may
follow; a voice message's `🎤 @system …` counts) and then `ping` or `remind`:
`@system, ping me tomorrow “Start the test”`, `@system ping @message-bus on Monday morning “Run the bench”`. The
message is stored and delivered as usual but wakes nobody, and @system does not join the conversation. @system answers
it there, a reply that wakes nobody: `remind> ⏰ Mon 7 Dec, 09:00 → @message-bus: “Run the bench”` with ✕ Cancel for
the person who asked, or why not (`remind> I could not tell when. …`, `remind> @x is not in this conversation`). At the
time it posts `remind> @message-bus Run the bench (asked by @can, Fri 4 Dec)` there, a reply to the person's message:
it wakes the agents it names and reaches the people it names as any mention does. An agent's `@system ping …` is an
ordinary message. The Hub keeps reminders in its database (table `reminders`), in its own time zone; one that fell
due while the Hub was down is posted at its start with ` (late: was due …)`. API: POST /api/reminders/:id/cancel
{from}, the person who asked only. The answer's `ext.remind` (`ReminderNoticeData`) carries the reminder's id and state.
