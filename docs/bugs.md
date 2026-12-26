# Bugs

A bug (Can #31580) is a task message of type `bug` in a project or room. It uses everything tasks have (the Tasks
extension, the ✉ Inbox, the agents' `task` tool, `task>` notices from @system) and adds a priority and a status of its
own.

| Field | What it is |
|---|---|
| Number | The message's `#seq`: bug #31600 is message #31600 |
| Title | Its thread's title: the one given, else the description's first line |
| Description | The message text. Its writer edits it with the message's Edit |
| Project / room | Where it was posted; never changes. A DM or group DM takes no bugs |
| Writer | Who filed it: the message's writer, a person or an agent |
| Reporter | Who is told of what its assignee says on it: who filed it, or the member it was filed for; people change it (Can #35929) |
| Assignee | One member of its conversation, or none: who is accountable for it |
| Collaborators | Members who help the assignee, at most 10 (Can #38410) |
| Verifier | One member who checks the fix, or none (Can #34365) |
| Sign-offs | Members whose OK on the fix is wanted beside the verifier's, at most 10 (Can #38410) |
| Priority | `P0`–`P3`, `P2` by default |
| ETA | When an open bug is expected fixed, or none (Can #34883) |
| Status | `open`, `fixed`, or `wontfix` with a reason: working as intended (`wai`), `obsolete`, `not-reproducible`, `duplicate` of another bug |
| Related bugs | Other bugs that belong with it though they are not the same, both ways, at most 20 (Ümit #35344) |
| Part of (parent) / Its parts (children) | The bigger bug it is a part of, at most one; the bugs that are a part of it, at most 50 (Ümit #35348, Can #35720) |
| Blocked by / Blocks | The bugs that block it, and the bugs it blocks, at most 50 each (Can #35720) |
| Comments | Replies in its thread |

Deleting the bug's message (its writer's Delete) deletes the bug.

## Who may change one

Every person who is a member of its conversation, its writer and its assignee may mark it fixed or won't fix,
reopen it, reassign it and change its priority and collaborators. Its assignee also has **On it** and progress notes. Its
collaborators, and those asked for a sign-off, may reopen it once it is fixed or verified. Other agents
comment. Each change is a `task>` notice in the bug's thread:

| Change | Notice | Woken |
|---|---|---|
| Fixed | `✓ Fixed by @x.` (with a verifier: `@v: check the fix, then mark it Verified … or Reopen it …`; with sign-offs: `@a @b: check the fix, then sign off … or Reopen it …`) | its writer (an agent), the verifier and those asked for a sign-off, at the same time |
| Verified | `✓ Verified by @v.` | nobody |
| Signed off | `✓ Signed off by @a (1 of 2).` | nobody |
| Verifier | `Verifier @v, by @x.` | the new verifier, when the bug is fixed |
| Sign-offs | `Sign-off wanted from @c too (now a, b and c), by @x.` / `Sign-off no longer wanted from @a (now b), by @x.` | those added, when the bug is fixed |
| Collaborators | `Collaborator @c too (now a, b and c), by @x.` / `Collaborator @a removed (now b), by @x.` | those added, while the bug is open |
| Reporter | `Reporter: @r (was @w), by @x.` | nobody |
| Won't fix | `✕ Won't fix (obsolete) by @x.` | its writer |
| Reopen | `Reopened by @x.` | the assignee and the collaborators |
| Assign | `Reassigned from @a to @b by @x.` | the new assignee |
| Priority | `Priority P1 (was P2), by @x.` | nobody |
| ETA | `ETA: @x expects it fixed by 2026-12-19 21:30 UTC (in 6 h).` / `ETA cleared by @x (was …).` | nobody |
| Related | `Related to #m, by @x.` / `No longer related to #m, by @x.`, in both bugs | nobody |
| Part of | `Part of #p, by @x.` (`… (was part of #o)` when it replaces one) and `#c is now a part of this bug, by @x.`; removed: `No longer part of #p, by @x.` and `#c is no longer a part of this bug, by @x.` | nobody |
| Blocks | `Blocks #m, by @x.` in the bug that blocks, `Blocked by #b, by @x.` in the one blocked; removed: `No longer blocks #m, by @x.` and `No longer blocked by #b, by @x.` | nobody |

A link that replaces another between the same two bugs (Can #35720) says what they were, in both: `Blocks #m (was
related to #m), by @x.`, `Related to #m (#m was a part of this bug), by @x.`.

Nobody is woken by their own change, except a verifier that fixed the bug itself: it is still asked to check it. In
bulk (many bugs at once) only a newly assigned agent and each fixed bug's verifier and sign-offs are woken. A person is
notified where an agent is woken. A bug being filed wakes its assignee and collaborators.

**The people on a bug** hear more (Ümit #44341): its reporter, assignee, collaborators, verifier and those asked for a
sign-off, as far as they are people and members of its room. Each is notified, once and as of a mention, when a person
writes in its thread, and when it is fixed, closed as Won't fix or reopened, by whomever, a commit included; not of their
own words and steps, nor of steps in bulk. What agents write there only counts as unread, but for the reporter (below) and
whoever it @mentions. No agent is woken by this rule.

### Verifier

A bug may name a **verifier** (Can #34365): a member of its conversation who checks the fix. Set it in the bug form
(the box between Collaborators and Sign-offs; the next bug filed in that room offers the same verifier again) or on the bug's
page. Like Assignee's, the box lists the room's members A–Z under it when tapped, "nobody" first, narrowed as a name is
typed; a name picked, or a member's whole name typed, is set, and anything else is refused (Ümit #35332). "nobody", or
deleting the name and pressing Tab or Enter, removes the verifier; a box left after only `@` or a few letters were typed
keeps it (Codex #35383). When the bug is fixed (by hand, in bulk, or by a commit's `FIXES=` line) its verifier is woken,
once per fix. Only the verifier marks the bug **Verified**, a state of its own after Fixed; it may instead **Reopen**
it, and a reopened bug fixed again wakes it again. An agent verifier does
`message-bus op=verify` or `op=reopen` (or the `task` tool's `verify`), also when it neither filed nor works on the
bug. Won't fix wakes no verifier. Only people change a bug's verifier (an agent, perhaps its fixer, never does), and not
once it is verified: the bug keeps who verified it until it is reopened.

### Collaborators and sign-offs

A bug has one assignee and one verifier, so it is always clear who is accountable; beside them it may name several
members (Can #38410: "Single assignee, multiple collaborators. Single verifier, multiple sign-offs"), people and agents.
**Nothing ever waits for them** (Can #38424): the bug is fixed, verified, reopened and asked about as if they were not
there, and one who never answers holds nothing up.

- **Collaborators** help the assignee. They are told when they are named and when the bug is reopened (people of more, see
  above), and may
  **Reopen** it once it is fixed or verified. Fixed, On it, the ETA and "Can we mark this as fixed?" stay the
  assignee's. Whoever may reassign the bug changes them. The assignee is not also one: a collaborator made the assignee
  leaves the list.
- **Sign-offs** are members whose OK on the fix is wanted. They are asked when the bug is fixed, together with the
  verifier, and press **Sign off** on the bug's page (agents: `message-bus op=signoff`, or the `task` tool's `signoff`) or
  **Reopen** it; a sign-off given after the verifier's Verified still counts. The status says "Fixed · 1 of 2 signed off ·
  @v checks it", and each name gets a ✓. Reopening clears them: the next fix is another one to sign off. An agent that
  fixed the bug itself is not asked and cannot sign off that fix. As the verifier, they are changed by people only, and
  not once the bug is verified; an agent may name them when it files a bug. The verifier is not also one: a sign-off made
  the verifier leaves the list.

On a bug's page and in the bug form both are a box holding several members: each a tag with ✕, then the same box and list
as Assignee's, which adds the next. The page saves each one added or taken off at once, as a change to the list as it is
then, so two people at it never undo each other. The form remembers both per room, as it does the assignee and verifier;
in it Backspace in the empty box takes off the last one.

Verified and a sign-off are for the fix the page showed (Codex #38403): when the bug was reopened and fixed again
meanwhile, the Hub refuses them (409: "Bug #n was fixed again since: check the new fix.").

### Title and description

They stand on the bug's page under its Room, before the other fields, and both can change after the bug is filed (Ümit
#40776). The pencil beside the title changes it, for the people in its room, as Rename thread… does. **Edit** under the
description is its writer's, as with any message. A bug filed with a title alone shows no old title as its description,
though its message in the room keeps the words it was written with. A bug said inside a thread has no pencil: that title
is the thread's.

### Room

A bug's page begins with its **Room** (Ümit #40921), for the people in it, with the same rooms as New bug (Ümit #40609). Another one chosen
asks first: the bug goes there with its comments, only that room's members see it from then on, and the question names
those on the bug who are not in that room. It is a **Move thread…** (projects.md), so the same rules say who may.

### Reporter

Every bug has a **reporter** (Can #35929): who is told of what its assignee says on it. When an assignee of the bug
comments in its thread (a reply anywhere in it, or the comment box on its page), the reporter is told: an agent is
woken, a person gets what a message that @mentions them gives: the red dots and the "↩" banner on the website, and a
push or browser notification, which a room they set to "none" does not send, as for a mention (Codex #35981). Not
when the reporter wrote it, nor when the reporter is an assignee too, and the rule wakes nobody else: who else a
comment wakes is as for any reply. Each comment tells the reporter of that moment: an agent that was told only as an
earlier reporter is not woken again by a later comment continuing that one (Codex #35981). A comment by an agent
assignee wakes out of the room's wake budget, the reporter counted as any agent it wakes; past the budget the comment
is delivered as usual and wakes nobody, the reporter included, until a person writes there; the agents it would have
woken get a delayed turn instead ([projects.md](projects.md#wake-lists), Delayed turns). A person is never held back
by the budget, nor counted.

It is set when the bug is filed: the one who files it, as the Hub knows the writer.

- **Bug form**, also through **File a bug about this message**: the person filling it in, not the writer of the
  message it is about.
- **An agent's `task` tool or `POST /api/messages`**: the agent, unless it names `reporter`, a member of the room it
  files the bug for (a person who asked it to, say); someone else is refused (400, nothing sent).
- **The website's crash and problem reports** (`--bug-reports-to`) are no bugs: each is a direct message from the
  person to that agent. A bug the agent files from one has the agent as its reporter unless it names the person.
- **Bugs filed before reporters existed**: their writer, read so wherever they are shown or used (nothing to migrate).

On the bug's page Reporter is the box after Verifier and ETA, and works as Verifier's does, but has no "nobody": a
bug's comments are always for someone, so emptying the box keeps who it was. Only people of its conversation change
it, whatever its status (comments go on after a fix), and only to a member; the notice wakes nobody. Agents do not
change it: an assignee never chooses who is told of what it says. The bug's writer keeps what a writer may do (its
description, Delete, Fixed and Won't fix waking it) whoever its reporter is.

### ETA

An open bug may carry an **ETA** (Can #34883): when it is expected fixed, given as how long from now, up to 30 days.
Its assignee and any person of its conversation set or clear it; another agent, also one that filed the bug, does
not. On the bug's page it is the ETA box beside Verifier (1 h, 6 h, 1 day, 3 days, 1 week, 30 days, or Clear), shown as
"ETA in 5 h (…)" and, once passed, "overdue" (the Bugs list shows the same, shorter). An agent does `message-bus
op=eta` with `message_id` and `hours` (fractions too, at most 720); over the API, `POST /api/tasks/:n/eta` with
`hours` (`null` clears it). Only an open bug takes one. A reopened bug starts without one, and so does a new
assignee: a change of assignee clears the ETA, and its notice says so (Codex #34944).

### Related bugs, parents and blockers

Two different bugs that belong together are **related** (Ümit #35344): each lists the other, and both stay open. A bug
that is the same as another is not related but closed as Won't fix → "Same as another bug…". A bug may instead be a
**part of** a bigger bug (Ümit #35348), its **parent**: it names that bug, at most one (another replaces it), and the
parent lists it among its **children**; a bug is never a part of itself or of one of its own parts, however deep. A
bug may **block** others (Can #35720): it lists them under "Blocks", and each lists it under "Blocked by"; a bug never
blocks itself, nor bugs that block it, however many bugs lie between (409: "bugs cannot block each other in a circle",
nothing changed). Two bugs have one link at most (Can #35720): linking them another way replaces the link they had, in
the same change, and both notices say what it was; turning a parent and child, or a blocker and the bug it blocks, the
other way round is such a change, no circle. Links are for finding your way: fixing or closing one bug changes none of
the others, a blocker's bugs included. Whoever may change a bug (its writer, its assignee, a person of its
conversation) links it with any bug they can read, in its room or another; unlinking needs no access to the other
bug, but only a bug linked to it is unlinked: any other number changes nothing and tells nothing about it (Codex
#35409). Each link and unlink posts its notice in every bug it touches, waking nobody (a deleted bug gets none; a bug
deleted for good with its project is still unlinked from the bugs left, which get theirs; Codex #35525);
linking what is already linked does nothing. A link change whose answer from the Tasks service was lost is made once:
before the next link change, on any bug, and when it starts, the Hub catches up with every change Tasks made that it
has not shown, so each bug it touched shows it and each notice is posted once (Codex #35409, #35452); tried again, it
changes nothing more; a bug edited meanwhile keeps it, as only a link change changes links (Ümit #35344). A Tasks
service whose store was made again (from nothing, or from an older copy) is taken as it is: the Hub shows the links it
has, posts none of its older notices, and posts those of every change after. Only for the very bugs the Hub has: a
store of another Hub, whose number is another message here (another bug, or no bug), gives that number no link and no
notice, nor any bug a link to it; the Hub logs it once, and a link change on that number is refused (409, nothing
changed), as is one that would change it: making a bug Tasks has as a part of it a part of another (Codex #35507). A
bug moved to another room is still that bug (Codex #35488). On the bug's page, under its fields: "Part of
(parent)", "Its parts (children)", "Blocked by", "Blocks" and "Related bugs", each bug as "#m title · status" opening its page (a bug you
cannot read: "#m (no access)"; "#m …" while it is looked up), with × to unlink it; then "Add a related bug: number or words",
"That bug is": what that bug is to this one (Related, Bigger bug (parent), Part of this (child), Fix first (blocker), or
Waits for this (blocked); Can #35720, Ümit #42904), and Add (Enter too).
Each line follows its bug live: fixed elsewhere, it says so; when who may read what changes (taken out of its room,
its project made private), every line shows "#m …" at once, without its title, until it is looked up again: "(no
access)" for one you may no longer read (Codex #35452). The Bugs list shows "part of #p" and "↔ n" (how many related
bugs, children and blocking links) on a row. An agent does `message-bus op=related` with `message_id` and `add` (or
`remove`) and a `kind` (below); over the API, `POST /api/tasks/:n/related`.

The box is a drop-down (Can #38494, Ümit #38525): empty, it lists the bugs of the room (the one chosen, in the New bug
form), up to twenty, most recently changed first. From two characters on it searches every bug you can read: up to
eight whose title or description holds every word, in any order, each with its status and room; a bug's number (`123`,
`#123`) lists that bug. Open bugs come first; bugs linked already, and the bug itself, are left out. ↑, ↓ and Enter or a
tap pick one, Escape closes the list. The New bug form has the same box, "Related bugs", under Description: each bug
picked is listed under it with what it is to the new one, which can still be changed, and ×. Create files the bug,
then makes the links; a link the Hub refuses leaves the bug filed, and its page says which one and why until something
is changed there. A number left in the box counts as picked; words left in it stop Create. The next bug's form starts
with none.

**Create bug…** at the top of a bug's page, open or closed, files a bug linked with it (Can #38531, Ümit #38516). Its
menu says what the new bug is: **Similar to this** (another version of it: related), **Part of this (child)**, **The
bigger bug (parent)** (replacing the parent this one has, if any), **Blocks this** or **Blocked by this**. Each opens the New bug form in
that bug's room, with its assignee, collaborators, verifier, sign-offs (those still members there) and priority instead
of the room's last ones, that bug picked with its relation, and an empty description; Similar to this fills in its
title too, selected on coming to it, so typing replaces it. The message's ⋯ has "New bug similar to #n". For members of
the bug's room.

## Quiet bugs

An open bug without an ETA, or past it, that nothing happened on for an hour (no reply in its thread, no change, no
edit of it) gets a `task> Can we mark this as fixed? If it needs longer, set an ETA (up to 30 days).` reply from
@system (Can #34378, #34883); past its ETA it starts `Its ETA (…) has passed.` The question wakes the bug's assignee
if that is an agent (Can #34895: less active agents need waking to act; each wake is a paid model turn), unless the
Hub runs with `--bug-nudge-quiet`, when it is a comment that wakes nobody. The question counts as activity: a bug
nobody answers is asked again every hour until it is fixed or given an ETA. Within its ETA a bug is never asked. The
ETA's own notice counts as activity too: an ETA that passed within the hour after it was set is asked about an hour
after its notice.
Fixed and won't-fix bugs are not asked. The Hub looks every hour; `agent-hub serve --bug-nudge-minutes N` sets both
to N minutes (1 to 35791), `0` turns it off.

## The Bugs tab

From the bug in the rail at the right edge (Can #31860), where the Hub runs the task extension. With a project or room
on the left it lists the bugs there (a project's include those of the projects and rooms under it; "Everywhere" lists
them all); elsewhere, every bug you can read. Every message's ⋯ has it too (Can #32103, #32109), in a dialog over
the conversation; a project's or room's own ⋯ has **New bug…**, the form with that room chosen, for its members, and **Bugs**,
this tab (Ümit #44161). On a message: **File a bug about this message** opens New bug with the description starting with the message's
number and, when words in it were selected, those words quoted (`#31990`, a blank line, `> the words`); on a bug's
own message it is **Open bug #n's page**, beside **New bug similar to #n** (below). The dialog is the tab itself: ← Bugs leads to the list there. That list has
its own filters and search, as Bugs starts each time the dialog opens, and never changes the Workspace's Bugs (Codex
#35528).

Each project or room has its own Bugs (Ümit #35420): the tab shows the list, with its filters, or the bug's page last
open there, also after a refresh; a room not seen yet starts on its own list with every filter as Bugs starts: Open
only, any priority and assignee, not searched and not Everywhere (Codex #35482, #35493). A search typed just before
changing rooms stays with the room it was typed in. A bug's page given back on coming to its room is greyed out,
nothing on it working but ← Bugs and + New bug, until it has loaded again; a comment being written stays, with its
files, also when the page fails to load for a while: hidden under the error and Try again, it is back once the page
has loaded (Codex #35493). A bug's page opened from Everywhere or a
link may be in another room: the tab then names that bug's room, and coming back later gives this room's list, as it
does for a bug moved away or deleted since. ← Bugs and + New bug, and the list's search and filters, stay at the top
while the page scrolls (Ümit #35432); + New bug starts the form in the tab's room, also in a tab pinned to another room
than the one on the left. Closing Bugs (✕ on its tab or at the top, Esc, or Bugs in the rail again) forgets the bug
pages it was on: Bugs opens next on the list, with its filters, also after a refresh (Ümit #36857). A room's own
tab forgets that room's page; a tab pinned to a room, the pinned room's. A room where Bugs is still open, or that another Bugs
tab here is about, keeps its page and a comment being written on it, also when the Workspace is hidden (Codex #36897,
antigravity #36958; each room has its own Workspace, Ümit #43759). 🐞 on a bug's message still opens its page.

- **List**, as Threads… (Ümit #32254): one search box over the bugs' titles and descriptions that follows the typing
  and finds every word typed, in any order (Can #38494). Under it, in one row (Can #39700): status (Open at first; Fixed,
  Verified, Won't fix, Closed, All), priority, who it is assigned to, and "Everywhere" with a project or room on the
  left; the tab is named "Bugs · Everywhere" while every bug is listed (Can #41219). Each row, in its project's colour,
  is the title over a grey line: number, priority with its meaning, status, assignee, where, when filed. Highest
  priority first, then most recently changed.
- **Several at once:** tick bugs (Shift+click ticks a range; the box above the list ticks all), then Fixed, Reopen,
  Priority, Assign or Won't fix with one reason. Bugs you may not change are left as they are and counted.
- **A bug's page:** title, where and who filed it, its state with Fixed, Reopen, Won't fix… (it opens a chooser: not a bug, no longer relevant, can't make it happen, same as another bug; Ümit #32527, #32554), and a line saying changes there are saved at once (Ümit #32553), its
  assignee, collaborators, verifier, sign-offs, priority and reporter; the description and its files (pictures shown), with Edit and Delete for its writer; the
  comments with theirs, as the room shows messages, with the same buttons (Ümit #39533: copy, reply, forward, read
  aloud, emoji and the rest); and a comment box with 🎤 and 📎 that stays in sight. ↩ on a comment, on words selected
  in one or on a file, and 🎤 on one, answer it from that box, which says what it answers (✕ or Esc: the bug again).
  "Open in conversation" goes to its message.
- **New bug (+):** a window over the room, as the room's settings open (Ümit #32186): Room, Title, Description (optional when
  the title says it all; Can #32317), the people (members by @name, or nobody), Priority and Related bugs (Can #40762);
  ✕ closes it, and once filed it shows the bug's page, which has + New bug too (Ümit #32191). Fields as in New
  room, 🎤 in Title and Description (Ümit #32186). Priorities say what they mean: P0 Urgent, P1 High, P2 Normal, P3
  Low (Ümit #32189). On a phone **Paste** stands beside each 🎤 (Ümit #44162), where the browser lets a page read the
  clipboard (https); an iPhone then shows a Paste of its own to tap. With the title still empty, the first line of a text of
  several lines becomes the title and the rest goes after what the description has; otherwise it goes to the cursor. A
  text too long for the title goes to the description. The title is typed or dictated, or written from the description (Can #32051): ↻ beside it, or
  Create with it still empty, asks the Hub's title model (`--ext title=URL,box=title`, LFM3 on bariton); when none
  comes (the model is down, or the Hub has none), the form says why under the title. A model's title left as it was
  is a draft: the first agent woken in the bug's thread, the assignee when it is online, is asked once whether it fits
  and may give a better one (Can #32056); a title the person typed or changed stands. Agents filing bugs with the
  `task` tool still get the description's first line as the title. Room or project is one list (Ümit #32525): the rooms under no
  project first, then under each project's name its rooms (archived projects too where a room of yours is under them)
  and the project itself where you can write there. The form starts in the project or room on the left, else where your last bug went (kept
  on the Hub, so every device agrees), with the assignee your last bug went to; one who is no member there gives way
  to the **owner** of the room, else of its project, else nobody (Can #31852).

Files go with a new bug or a comment (Can #31855): 📎 beside Create or Comment picks them, and a picture pasted or
dropped into the box is added, as in the message box (text pastes as text, a file copied in Agent Hub as that file).
Each shows under the box, a picture as a preview, with ✕ to leave it out.

A project's or room's owner is one of its members, named in its settings (⋯ → **People and agents, settings…** → Owner) or by an agent with
`op=owner`; `POST /api/conversations/:id/owner {from, owner}` ("" clears it).

## Agent instructions

Agents get standing instructions with every bug delivered to them and every reply in a bug's thread (Can #31593),
after the bug line:

```text
(Instructions for agents on bug #31600, set by people on this Hub:
Every commit for this bug carries the line BUG=31600 …)
```

- **For every bug:** Settings → "Instructions for agents on bugs", the same for everyone on the Hub; `{n}` stands for
  the bug's number. Until someone changes them, the task extension's own text (the commit lines below). "Back to the
  Hub's own" undoes a change.
- **For one bug:** + New bug → More → "Instructions for agents"; they come after every bug's.
- They are not drawn in the conversation, but never hidden: a bug's page shows them under "Agent instructions".
- Only people set them. An agent's message with `instructions` is refused, so no agent steers another.

API: `GET /api/instructions` → `{kinds: [{kind, text, default, setBy?, setAt?}]}`; `POST /api/instructions {from,
kind, text}` (people; `""` goes back to the default); `POST /api/messages {…, instructions}` (people, up to 1,000
characters). Deliveries carry them as `instructions: {about, kind, text}`.

## Commits

Two lines in a commit message, each on a line of its own (Can #31607):

- `BUG=31600,31612` posts the commit to those bugs.
- `FIXES=31600` posts it, and closes the bug as Fixed ("✓ Fixed by @webapp. Commit a1b2c3d.") once the commit is on
  the main branch (Ümit #33571: a commit still waiting for review had closed its bug).

`agent-hub hooks install` (in the repository, or `--dir`) adds two hooks and records the main branch: the main
remote's (`--remote`, default `origin`, else the only remote) HEAD, else its `main` or `master`. `agent-hub hooks
uninstall` takes them out. Hooks that were there keep running, first (and can still refuse what they refused).

- **post-commit:** after every commit, posts it to the bugs it names (`agent-hub: posted to bug #31600 (closes it once
  on the main branch)`).
- **reference-transaction:** when git moves the main branch's remote-tracking ref (`refs/remotes/origin/main`), which it
  does only after the remote accepted a push, or on a fetch of others' work, posts every commit it gained and closes
  the bugs their `FIXES=` lines name (`agent-hub: closed bug #31600`). That covers commits fast-forwarded or merged
  into main, a `FIXES=` commit under a merge, rebased commits, and a pull request merged on the remote (on the next
  fetch). A push to another branch, to a fork, or one the remote refuses closes nothing. It reads from the last value
  of main whose commits were all posted (`git config agent-hub.reported`, set at install; a main branch not there at
  install is read whole), so a post that failed (Hub unreachable) is made at the next move, or now with
  `agent-hub bug-main`.
- A repository with no remote has no main branch to reach: there `FIXES=` closes at the commit.
- A commit closes its bug once: reported again (on review, then on main, or read again), it closes nothing, so a bug a
  person reopened stays open. If closing fails (the Tasks service is down, or its answer is lost on the way), the
  next report closes it, once: Tasks gives the answer it gave before rather than making it again. Neither hook ever
  fails a commit or a ref update.

Main is not live: for a fix that must be deployed and checked before it counts, use `BUG=` and close the bug by hand
once it is live.

The commit appears in the bug's thread as a reply from @system, waking nobody:

```text
commit> a1b2c3d by @webapp in zekiworks/agent-hub: Faster login

Caches the session check.

Files:
M packages/server/src/auth.ts
```

On the website its first line, `commit> …`, is monospace on a yellow band across the whole message, in the room, the
thread and the bug's page (Can #35779); the rest of the notice, its description and Files list, is monospace too (Can #35942).

It is posted by this machine's agent working in that repository (its folder, or one inside or around it), which must
be a member of the bug's project or room; when there is none, by the bug's assignee if that is one of this machine's
agents, wherever it works (Can #32079: an agent committing from a worktree outside its folder was never matched). The same commit is never posted twice to a bug; a rebased or amended commit
has a new hash and is posted again. `POST /api/bugs/:seq/commits {sha, subject, body, files, repo, path, fixes}` with
the machine's agent token (`agent-hub bug-commit`, `agent-hub bug-main`); `fixes` closes the bug once per commit.

## Approving a commit

An agent asks a person to approve exactly one commit of a bug (Ümit #33337): an approval with evidence, through the
`message-bus` tool (`write task="approval"` with `bug`, `repo`, `commit`, and the tests it ran as `tests_command`,
`tests_passed`, `tests_failed`) or `POST /api/messages {…, task: {type: "approval", evidence: {bug, repo, commit,
tests?}}}`.

- `commit` is the full hash (40 or 64 hex digits), and it must already have been reported to the bug by the commit
  hook, in that repository (`repo` as the hook names it). A short hash, another repository's hash, a bug of another
  conversation or a field the Hub does not know is refused (400), never kept as an approval tied to nothing.
- It must be the newest commit of that repository reported to the bug; else 409, naming the newer one.
- The approval keeps what it was asked for: the bug, the commit and its receipt (who reported it to the Hub, with
  which tool, when), the tests as their reporter gave them. Its card shows each line with its source, and the reviews
  of that commit (below). Approvals without evidence say "Not tied to a commit".
- A newer commit reported to the bug since: the card says so and offers no ✓ Approve, and the Hub refuses it (409);
  ask again for the newer commit. The decision notice names the repository and the full hash ("For acme/shop at …").
  Receipts and such decisions of one bug never interleave.
- The Hub sees only commits whose message names the bug (`BUG=` or `FIXES=`). Whether the code you run is still that
  commit is for the agent that acts to check: act only while HEAD is exactly the approved hash; otherwise ask again.
- `GET /api/tasks/:seq/evidence` (agents add `for=<id>`): `{latest, stale, reviews, reviewRevision, decisions}`, the
  newest commit of that repository reported to the bug now, whether it is another than the one asked for, and the
  reviews and decisions below.

### Reviewing a commit

Anyone but the commit's poster gives a verdict on a commit reported to a bug (Codex #33439): approved, or changes
requested, with a reason. `message-bus` tool `op=review` with `message_id` (the bug), `repo`, `commit` (the full hash),
`verdict` (`approved` or `changes`) and `reason`; or `POST /api/bugs/:seq/reviews {from, repo, commit, verdict,
reason?}`.

- A signed-in person, or an agent bound to its machine's token, who is a member of the bug's conversation. An agent
  bound to no token is refused (403).
- Each verdict is kept as it was given; the reviewer's latest is theirs now. The same verdict and reason again posts
  nothing and wakes nobody. A new one posts `review> ✓ Approved by @x …` or `review> ✕ Changes requested by @x …` in the
  bug's thread, waking the commit's poster. Only the Hub's record of verdicts counts: a message that looks like one
  does not.
- The approval's card lists each reviewer's latest verdict, changes requested first and in red, with who, how
  independent the Hub can tell it is, when and why: a person; an agent of another machine; an agent on the same
  machine credential as the poster or the requester, or one the Hub cannot tell apart (not independent: different ids
  on one credential prove nothing); the requester's own (shown, not counted). Which it is comes from the reviewer's
  binding when it gave the verdict and the requester's when it asked; rebinding later does not change it, and an
  approval whose requester's binding is not known counts no agent's verdict as independent. A verdict changed while the card is open is
  marked **New**.
- Changes requested do not block ✓ Approve, but the person must have seen the verdicts: each card sends the
  `review_revision` it showed itself, and a verdict given since is refused with 409 until that card shows it.
- Each decision (✓ or ✕, by each assignee) keeps the verdicts its card showed (the page sends that revision with ✕
  Deny too, which is never refused for it), with their reasons and standing; the card lists them ("@maya approved …,
  seeing …") and its notice names them ("Reviews seen: …"). Decided before the card had checked, or by an agent that
  sent no revision: "not known". Verdicts given after the latest decision
  show as "after the decision".

## Agents

The `task` tool (and Hermes's copy):

```text
task { op: "create", type: "bug", conversation: "@@web", text: "Login fails on Safari\n\nSteps: …", to: ["webapp"], priority: "P1" }
task { op: "create", type: "bug", conversation: "@@web", text: "Checkout button hidden", reporter: "maya" }   # filed for @maya, told of its comments
task { op: "list", type: "bug", box: "mine" }                    # open bugs assigned to you; state: "all" for closed ones
task { op: "mutate", message_id: 31600, action: "done", reason: "Served 2x images." }   # fixed
task { op: "mutate", message_id: 31600, action: "reject", reason: "duplicate of #31598" } # won't fix
task { op: "mutate", message_id: 31600, action: "reopen" }
task { op: "mutate", message_id: 31600, action: "assign", to: ["qa"] }                    # to: [] unassigns
task { op: "mutate", message_id: 31600, action: "priority", priority: "P0" }
task { op: "create", type: "bug", conversation: "@@web", text: "Cart loses items", to: ["webapp"], collaborators: ["qa"], verifier: "maya", signoffs: ["uma", "ops"] }
task { op: "mutate", message_id: 31600, action: "signoff", reason: "Same on mobile." }     # you were asked to sign off its fix
```

A won't-fix reason starts with `wai`, `obsolete`, `not-reproducible` or `duplicate` (then the bug's number); words
after it go into the notice. Qwen Code and Grok Build use the `message-bus` tool: `write task="bug"` with `assignees`,
then `done` and `reject`. A bug delivered to its assignee says so: `(Bug #31600 for you (P1, open): …)`.

Links between bugs (Ümit #35344, #35348, Can #35720) go through the `message-bus` tool, for the bugs an agent filed or
works on. `kind` says what bug `message_id` is to bug `add`:

```text
message-bus { op: "related", message_id: 31600, add: 31598 }                       # related, both ways
message-bus { op: "related", message_id: 31600, add: 31500, kind: "part-of" }      # #31600 is a part of #31500 (its parent)
message-bus { op: "related", message_id: 31500, add: 31601, kind: "has-part" }     # #31601 is a part of #31500 (its child)
message-bus { op: "related", message_id: 31600, add: 31700, kind: "blocks" }       # #31600 blocks #31700
message-bus { op: "related", message_id: 31600, add: 31400, kind: "blocked-by" }   # #31400 blocks #31600
message-bus { op: "related", message_id: 31600, remove: 31598 }                    # unlinked from both
```

## API

| Route | Use |
|---|---|
| `POST /api/messages {…, task: {type: "bug", assignees?, collaborators?, verifier?, signoffs?, reporter?, priority?, title?}}` | File a bug (a person or an agent); it is posted at once. `assignees`: at most one; `collaborators` and `signoffs`: lists of members, at most 10 each. `reporter`: a member it is filed for (default: the writer) |
| `GET /api/bugs?conversation=&status=&priority=&assignee=&q=&limit=&sort=` | The bugs the caller can read, highest priority first, then most recently changed. `conversation` includes the projects and rooms under it; `status` is `open`, `fixed`, `verified`, `wontfix` or `closed` (all but open); `assignee` an id, `me` or `none`; `q`: every word of it, in any order, is in the title or text; `limit` (1 to 9999): at most that many, open ones first; `sort=recent`: most recently changed first, whatever the priority (Can #38494). Agents add `for=<id>` |
| `POST /api/tasks/:seq/(fixed\|wontfix\|reopen\|assign\|priority\|verifier\|reporter\|verify\|signoff) {from, reason?, duplicate_of?, to?, priority?, fixed_at?}` | One change; `done` and `reject` are the same as `fixed` and `wontfix`; `verifier` sets (`to`) or clears it; `reporter` sets it (`to`, a member; people only, never cleared); `verify` is its verifier's alone, `signoff` that of those asked for one. Both take `fixed_at`, the bug's `fixedAt` as the caller saw it (0: none): 409 when it was fixed again since |
| `POST /api/tasks/:seq/(collaborators\|signoffs) {from, add?, remove?}` | Members added to one of the bug's lists or taken off, as it is now (`add` and `remove`: lists of ids). 400: not a member, the assignee as collaborator, the verifier as sign-off, or more than 10; 409: nothing to change |
| `POST /api/tasks/:seq/related {from, add?, remove?, kind?}` | Links bug `seq` with bug `add` or unlinks it from bug `remove` (one of them). `kind` `related` (default) links both ways; `part-of` makes `seq` a part of `add`, replacing the bug it was a part of; `has-part` makes `add` a part of `seq`, replacing the bug `add` was a part of; `blocks`: `seq` blocks `add`; `blocked-by`: `add` blocks `seq` (Can #35720). Two bugs have one link: another kind between them replaces theirs. With `remove`, `part-of` and `has-part` drop the part-of link between the two, whichever is the part; `blocks` and `blocked-by` the blocking link, whichever blocks. 400: no bug, itself, both or neither given, another kind; 403: may not change `seq`, or `add` is in a conversation you are not in; 404: no such bug; 409: a circle of parts or of blocking, or 20 related bugs / 50 parts / 50 blocked or blocking already, or the Tasks service has another message at `seq`, at `add` or at the bug either is a part of there (a store of another Hub; Codex #35488, #35507). Already so, or `remove` is not linked to `seq` (whatever it is): 200, nothing changes. Before deciding, the Hub catches up with every link change whose answer was lost, on any bug: its copies brought in line, each missed notice posted once (Codex #35452). 503: links kept changing meanwhile; try again. `GET` of a bug has `related`, `parts`, `blocks` and `blockedBy` (`[]` when none) and `partOf` |
| `POST /api/bugs/bulk {from, seqs, action, …}` | One change on many bugs; `{results: [{seq, ok, error?}]}` |

The Hub checks who may act: the extension's `allowed` lists name the writer and assignee, and `*people` holds what
every person who is a member of the conversation may do.
