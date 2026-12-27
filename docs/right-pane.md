# The Workspace (right pane): extensions

The Workspace is the right pane of the website. It holds **Live**, **Home**, **Checklist**, **Scheduled work**
([projects.md](projects.md), Scheduled work), **Bugs** ([bugs.md](bugs.md)), **File**, **Shared**, the Inbox and pages
that extensions serve.

## How an extension plugs in

`packages/server/ui/pane.ts`: an extension registers `{ id, order, scope?, title(view), applies(view), render(body, view,
place?), shown?(visible), subject?(view), moved?(from, to), rail?, messageAction? }`. The Workspace ("like a desktop") holds tabs, one per thing opened in it,
named by what and whose: "Live · @webapp", "Checklist · #launch", "Your inbox". The sigil says what kind of thing it is.

- **Entity extensions** (`scope` "entity", the default: Live, Home, Checklist, File, Shared, an agent's own page)
  open from the conversation's Workspace menu (the purple Workspace tab at the right end of its header; on a phone ⋯ → Workspace), which lists only those whose `applies` is true for it, or
  from their own buttons (the 📌 opens Pinned or the Checklist). Choosing one opens only that one.
- **Global extensions** (`scope` "global": your Inbox, Bookmarks, Search, History, GPUs) open from the rail at the right edge
  (✉, ☆, 🔍, Bugs, which follows the conversation on the left (Can #31860), and History below it: your own last 20
  messages, wherever you wrote them, newest first; Can #34322) or from Tools (a page's launcher). Their
  button is lit while their tab is shown, and the rail's lit icon joins the Workspace as its tab; pressed again, it
  gives back the tab shown before. The rail is there with the Workspace open or closed; on a phone it stands beside
  the list of conversations and the Workspace, not beside an open conversation.
- **Rail buttons** (Can #31868): any extension declares its own with `rail: { icon, label(), title?(), badge?() }`.
  `icon` is one of the website's icons by name (`icons.ts`) or the address of an SVG, drawn in the rail's colour;
  `badge` is a small count under it, `open` (yellow) or `unread` (red), as the Inbox's. The rail shows each in `order`
  while its `applies` holds, and redraws with the Workspace; an extension whose count changes calls `renderRail()`.
- **Message actions and the dialog** (Can #32103, #32109): `messageAction: { icon, title(message), applies(message),
  run(message, selected) }` puts a button in every message's ⋯ where it applies. `run` gets the message and the text
  selected in it ("" for none) as its context, and usually calls `openPaneDialog(id, view)`: the extension's own
  `render(body, view, "dialog")` in a dialog over the conversation, drawn again after `refreshPane(id)` like its tab,
  so whatever the tab can do the dialog does too. The tab draws with `place` "pane"; an extension that keeps state
  (what it shows) keeps it per place, so the two can show different things at once. Esc or ✕ closes the dialog.
- **What a tab shows, over a refresh** (Can #34667): an extension keeps its own screen with `saveState(id, value)`
  and reads it back with `savedState(id, valid)` inside `whenStateRestored(() => …)`, which runs once the Hub has
  said who is signed in, before the first draw. Small JSON only (over 4 KB is not kept), in sessionStorage: per
  browser tab, so a refresh (or the website updating itself) comes back to it, while a new browser tab opens its
  tabs each at its start. It is kept for the account signed in (Codex #34757): another account signed in in that
  browser tab (after signing out, a session that ended, or a sign-in in another tab) gets none of it, and signing out
  forgets it. What `valid` rejects is forgotten; an extension that finds what it kept gone or no longer allowed (404,
  403 or 410: a deleted bug, a file whose message was deleted) shows its start instead and forgets it, so it is met
  once. One that could not ask for it for a reason that may pass (no connection, the Hub restarting with a 502 or
  503) keeps it: it says so with Try again, and the next refresh tries again. Kept so: Bugs' list or bug page and its
  filters, per project or room (the last 12; not the New bug window), Search's words and where it searches (searched
  again), the Inbox's list and Show completed tasks, Files' view, kind and chosen file (for the last 10
  conversations), and the file open in File. An extension's `closed(tab)` runs when one of its tabs is closed (its ✕,
  its rail button again, or the Workspace hidden while it shows), told what it was about, whether pinned, and what its
  other open tabs are about; with the Workspace hidden, not one about the same thing, which showed as the closed one
  (Codex #36938, #36939, antigravity #36958): Bugs then forgets the bug pages it was on, not those of its open tabs
  (Ümit #36857, Codex #36897).

**Each conversation has its own Workspace** (Ümit #43759): whether it is open, and its tabs. Coming back to a room gives
both as they were left; a room where it was never opened starts without it. Only pinned tabs come along: from a room
where the Workspace is open they show in the next one too, unless you closed it there, which that room keeps. On a phone, where
the Workspace covers the conversation, another room always opens on its messages.

The tab opened last and not pinned is the passing one (in italics), one for entities and one for global items: the
next thing opened replaces it. It is about its conversation (Checklist · #launch; a titled project or room by its title, as
the list names it, Ümit #35420); where that has none of it any more, the tab says so rather than showing something else. 📌 on
a tab pins it to what it shows: it then stays, through conversation changes, and a second click on it while
shown opens its conversation on the left. An agent's Live opened from a room's menu has a tab of its own in that room, not
pinned. Unpinned, a tab stays in the conversation on the left. Each
conversation's File tab has its own file. Of an item for all rooms (Search, Your inbox, Your last messages) there is one once it is
pinned: it stands for a room's own (Codex #44068). Whether the Workspace is open in each conversation, and on which
tab, is kept per browser and account, for the last 100 conversations; all the tabs (pinned or passing, global ones too) and the
one shown are kept per browser tab, so a refresh brings them back (Can #34667, Codex #34757: in two browser tabs, each comes
back as it was). A new browser tab opens the pinned tabs, kept per browser, and in each conversation the tab last shown there,
at its start; pinning, unpinning and closing a pinned tab change the pinned ones. Opening something already in
a tab shows that tab. ✕ on a tab closes it; ✕ at the top (or Esc) hides the Workspace in this conversation and keeps the pinned
tabs. The tabs are one keyboard stop: ← → move between them, Home and End go to the ends, Delete closes one.

A project's title bar is always in the project's own colour (Can #41199); the Workspace's head never is, its tabs name
what they show (Can #41223).

Every tab has its own part of the body, so switching keeps its scroll position and what was selected in it; `render`
fills it when its subject changes or the extension calls `refreshPane(id)`, never on tab switches; `shown` tells an
extension when it appears or goes (Live streams only then). The width is kept per browser: 420 px by default, the left
edge drags (the conversation keeps at least 420 px), double-click resets. In a window of 1100 px and less it is under the
conversation, 45% of the window high unless its top edge was dragged, and at most what the title bar, a call, the message box
and three lines of messages leave (Ümit #43760). When a call leaves it under 160 px, the call becomes its low row; then the
Workspace shrinks: to its head, to its tabs alone, and in a window too low for those (under about 440 px) it is away until the
window is higher, so nothing ever covers the message box and Send (Codex #44067). Opened there, it is over the conversation
until ✕, or until a message or another room is opened; what comes meanwhile stays unread. In a window up to 450 px high the
room's bar and the message box are one line each. On phones it is full screen, and the tabs scroll sideways.

## One pane, tabs by context

The website's right pane holds extensions. Which tabs show depends on what the main panel shows:

| Main panel | Tabs |
|---|---|
| A conversation | **File** (the viewer for an opened attachment: markdown, plain text, images), **Shared** (every file shared in it), **Checklist** (when the conversation has one); in a room, project or group, **Live · @agent** for each agent in it (more than three under one line, **Live · 10 agents ▸**), in a tab of its own that stays beside the conversation (Ümit #19169, #43453) |
| An agent's page | **Live** (its status, session chips and live output; streamed only while this tab is visible and the browser tab is in front; any signed-in person can open the tab, but the live output and the "doing" line stream only to those allowed to watch it, see Who sees what below), **Home** (with the status extension), plus the panels it switched on (below) |

## Files (shared files)

Every file attached in the conversation, newest first, under a heading per day ("Today", "Yesterday", "Thu 3 Dec"):
each row has its kind (Excel table, PDF, Picture…; below), name, who shared it, the date and time ("12/8/2026 at 4:00pm"), its size and a link to its message. The
conversation's ⋯ menu has it as **Files ▸** (Ümit #25012, #43517). Under **All files**, **All**, **Videos**, **Images**,
**Markdown** and **PDFs** (each with its count; **Other** when a file is none of these) narrow the list to one kind
(Ümit #25325).
Built from the conversation's messages (`GET /api/conversations/:id/files`, read-checked like its messages), so it
shows exactly what the reader may read; no new storage. Voice messages are left out (they are messages, not shared
files). It updates when a file arrives. The selected file shows under the list: a click selects one, and
while the list has the focus ↑ ↓ move to the previous or next file, Home and End to the first and last, and Enter goes
into the file so the arrows scroll it. The open conversation's selection is kept while the pane is redrawn.
For an opened file, ↪ (**Send in Hub**) sends just that file after you pick a person (a DM), agent or room and confirm.
It works in **Published** too. In the file's ⋯, **Share to another app** opens the device's share sheet, while
**Download a copy** saves the file; neither sends a Hub message. Share fetches only the file you choose. If your device
shows **Ready — tap Share again**, tap it once more to open the share sheet.
Share under a file in a message says the same, and keeps the file it got when its message is drawn again (Ümit #46103).
Every file has a copy button (Ümit #38444, #38480), in a message (beside a voice message's player, and under a file shown
in the text by `/inline`), in Files and in Published. A picture is copied as the
picture and pastes in any app. No browser lets a page copy any other file (a video, a PDF, a CSV), so its button says
**Copy link** and copies a link to its message that names it:
pasted alone into a message box, New thread, a new bug or a bug's comment, it attaches that file without uploading it
again; anywhere else it is a link that opens the file at its message for those who may read it (Ümit #44209): in the File
tab, a picture, video or recording as a press on it does; signed out, after signing in. If the message no longer has the
file, it opens the message. The link is `<Hub>/#/m/<message number>?file=<file id>`; it also works when another app wrote
its `#`, `/`, `?` and `=` as `%23`, `%2F`, `%3F` and `%3D` (the Hub answers `/%23/m/…` with a redirect to that message,
and to nothing else). Copied where the page is open at localhost or 127.0.0.1, it has another address of the Hub instead,
its public one first (`--public-url`), when it has one. Copied from a published version, or from a page opened as one, it
names that too (`&published=<version id>`), so it leads to the file that version has when it is opened (see
[Pages that update by themselves](#pages-that-update-by-themselves)). A picture the browser cannot copy
(over plain http, or a kind it cannot draw) is copied as its link too. If you may not read the file, the link stays as
text and the box says so. The notice after it has the file itself for other apps: **Save** on a computer, **Share** on a
phone (Ümit #39400). A video in a message also has Save beside Copy on a computer.
On a text or Markdown file, you can press **Copy the text** while the file is loading. If your browser needs a
second tap, the button changes to **Copy now** when the text is ready.

**An HTML file as a picture** (Ümit #44944). While an HTML file is shown as the page it is, its copy button says **Copy as a
picture**: a PNG of what the page shows now, with the tab chosen in it, the details opened and what was written in its boxes,
from its top to its end, as wide as it is shown and at least twice as sharp. With **Source** shown it is **Copy the text**. In
⋯, **Share as a picture** gives other apps the same PNG, named after the file; a browser that cannot share files has **Save as a
picture**. A long page is less sharp, as an iPhone draws at most 16.7 million pixels at once; of a very long one the picture has
the first part, which is said. Left out are pictures and fonts the page loads from elsewhere, the page's frames and videos, and
what is inside a web component. A page whose looks come in a style sheet from elsewhere cannot be drawn. Then, and whenever a page
gives no picture within five seconds, a notice says so and has the file itself to share or save.

The Hub cannot look into the page's frame, which stays as strict as before (scripts only). So `packages/server/ui/page-picture.ts`
puts a script of its own first into every page, which takes itself out of the document at once and hears one message,
`{type: "agent-hub:picture"}` from the window around it, that the page's own scripts do not get. It draws a copy of the document
with the page's own CSS as an SVG picture, which runs no scripts and loads nothing, and answers on the port that came with the
message. The answer is a stranger's: one per request, in time, at most 48 MB and as many pixels as above, decoded as a picture and
written anew before it goes anywhere.

**The head of an opened file** is one row at every width (Ümit #44944, #45012): its name, its buttons, and ✕ at the right end.
Where there is no room for all, the other buttons go into ⋯, which names each: Copy link first, then ↻, ↪, 🎤, ↩ and ▶. Copy
always stays.

Videos in Files and Published show a still of the video (a frame that is not blank) with ▷ over it. To draw it, your
browser reads some of the video before you press ▷ (its start and a few frames, not the whole file: the Hub sends it at
most 1 MB a request); the video itself loads only when you press ▷ (**Play video**) or jump to a timestamp in a comment.
A file's name (in a message, in this list, or Download over the shown file) can be dragged out of the page to the
desktop, a folder or another app, which gets the file itself (Chrome and Edge save it; others take its address).
On a phone each file under a message has Share… beside ↩ 🎤 ↪ and Copy: the phone's share sheet with the file (Save
Video, AirDrop, another app), or a download where the browser cannot share it (Ümit #25022). It shows on a computer too
where the browser can share files (Safari on a Mac, for one). In Agent Hub's app on a phone's Home Screen a file's name
shares it too, as opening it would replace the app; in the app in a Mac's Dock it downloads, as in Safari.
A message with two or more files has **Share all files (7)** in its ⋯ (Ümit #37402): one share sheet with every file
of the message, to send them on to another app at once. It fetches them first (**Getting the files…**); if your
device then shows **Ready — tap Share again**, tap it once more. Where the browser cannot share files, or refuses that
many (Chrome takes at most 10 files and 50 MB together), the files download one by one instead, where the browser
allows that.
A video linked in a message (not attached) has **Share** and **Download** under its card, which send or save the video
itself through the Hub (see [Link previews](operations.md#link-previews)), and **Copy link**, which copies the video's
own address.

### What a file is, and tables

Every file says in a word what it is (Ümit #44209): Excel table, CSV table, TSV table, PDF, Word, PowerPoint, ZIP,
Markdown, JSON, Web page, Text, Picture, Video, Sound; another one its extension in capitals (DWG), or File without one.
The extension decides, the MIME type only where it says nothing (`fileKind` in `packages/server/ui/file-kind.ts`). The
word stands before the name on a file's card in messages and bug pages and in Files, and with the size under the name of
an opened file. A picture, a video or a recording that shows itself in its message has no such label there, as it would
say what is seen; its link's name for a screen reader has it, as every file's. A small arrow after the name means that a
press downloads the file; without it, the file opens. A long name is shortened in its middle, never at its end.

An Excel file (.xlsx, .xlsm) or a CSV (.csv, .tsv) opens in the File tab as a table, in Files and Published too. A
workbook with several sheets has a button for each. The rows the author froze at the top (up to four, else the first row)
and the first column stay in sight; numbers stand at the right. With the keyboard, Tab goes to the table and the arrows
scroll it. A CSV has its plain text behind **Source** (`</>` under ⋯) and is copied as that text; its separator (comma,
semicolon or tab) is found from its first lines. Where these leave it open ("Doe; Amy,12,Open"), the one that gives more
columns is taken, and **Comma**, **Semicolon** and **Tab** over the table choose another.

- Numbers, percentages, dates and times show as the cell's format says; colours, fonts and column widths do not. Where a
  format asks for something not done here (fractions, conditions), the number shows plainly. A date
  format that follows the reader's computer in Excel shows as 2026-12-26. A formula shows the result saved in the file and
  is never worked out; where the file has none (written by a script), its text shows.
- Merged cells are one cell; areas that lie over each other, and those over 20,000, show apart, which is said.
- Left out, and said over the table: hidden sheets, rows and columns, charts and pictures, and what is over the limits:
  2,000 rows, 100 columns, 40,000 cells, 2,000 letters a cell. The file itself may have 2 MB, as any other opened here.
- A file with a password, a damaged one, an old .xls, an .xlsb, or one over 32 MB a sheet or 64 MB in all once unpacked
  says so in a sentence, with **Download**.
- It is a stranger's file: it is read in the page (`packages/server/ui/sheet.ts`, loaded with the first table opened),
  goes on it as text only, no address in it becomes a link, and nothing it names is fetched.

A PDF, a Word or PowerPoint file and a ZIP are not shown here: a press downloads them.

### Comments on any file

Every shared file can be commented on (Ümit #25020): under the selected file are its comments (who, when, the text)
and a **Comment** box, the same as on a published version, made like the room's message box (Ümit #27785–#27805): one
line that grows, 🎤 dictates (✓ stops to let you edit), and the paper plane or Enter / Return posts (Shift+Enter a new
line on a computer); if you post during dictation, it waits for the final words and posts once. @ and # offer names
as in the room; an agent named in a comment is woken by its notice, and a person named gets a notification. For a
video or audio file the checkbox "at 0:03" (ticked once the player was moved) ties the comment to that moment; a
click on a comment's "at 0:03" plays the file shown above from there. Each comment has a message's icons except thread
and sub-thread (Ümit #27586, #27762, #27784): copy and ↩ (replies quoting it) in view, and under ⋯ ↪ forward, 🎤 voice
reply, read aloud, bookmark, pin and task; those act on its @system notice in the conversation, which quotes the
comment. Your own comments also have ✎ edit (`PUT …/comments/:commentId` `{from, text}`; the notice changes with it and
both say "edited") and delete: a second press on **Delete** removes the comment; its notice stays, as a message does
(`DELETE …/comments/:commentId` `{from}`). Only the writer edits or deletes, on a shared file or a published version.
A row with comments says how many. Anyone who
may read the conversation comments; others get 403. Each comment is told in the conversation by @system as `file>
@umit on clip.mp4 #12 (at 0:03): …`, which wakes the agent that shared the file; a person who shared it is neither
woken nor named, and nobody is told about their own comment. Agents: `op=comment` with `message_id` (the message that
shared the file; `value` = the file's name when it shared several) and `message`, without `name`. API: the files list
carries each file's `comments`; `POST /api/conversations/:id/files/:fileId/comments` `{from, text, atMs?}` (`atMs`
only for video and audio; 404 for a file not shared there). Stored in the table `shared_file_comments`, by
conversation and file.

A published file's comments in Published stay there, apart from these: they belong to one version of a name (a later
version starts without them, unpublishing removes them), while these belong to the file in the conversation, published
or not.

Two buttons over the pane switch between **All files** (above) and **Published**.

### Published

Each file has **Publish…** (on its row, and beside #n over the shown file). It asks for a **Name** (✕ closes; 🎤
dictates; the names already published here are offered); publishing a file under a name already published in the
conversation (any case) makes it that name's next version. A published file's row shows its name and version, e.g.
"Helpers demo v2". The **Published** view lists only the published names, newest activity (publish or comment)
first: each shows its latest version (videos and audio play there) with its comments and a **Comment** box (as above:
one line, the paper plane or Enter posts, 🎤 dictates). For a video or audio file the box has a checkbox "at 0:39", ticked
once the player was moved, which ties the comment to that moment; a click on a comment's "at 0:39" plays that version
from there, an earlier version in its own player. Under the latest version, "N comments on earlier versions" and "N
earlier versions" unfold; earlier versions keep their comments and can be commented on. **Unpublish** takes one version
out (its comments go with it; the file stays shared): its publisher or any person may. A version whose file was replaced
in place says when, "updated 13:40", and shows the new file.

**A conversation's own pages** (Can #31568): every published HTML, Markdown or text file or table also has an item of its own,
under its published name and the heading "Pages published here", in the conversation's Workspace menu; it opens the latest version in the File tab (an HTML
page runs there in the sandboxed frame: scripts only, no session or Hub API). So adding a page to a room, project or
DM is: share the file there, then Publish… it under the name the menu should show (an agent: send the file, then
`op=publish`). Publishing a new file under the same name updates the page; Unpublish takes its item away. A page
that must talk to a service of its own is a Hub extension instead (`--ext`, below). ↻ in an opened page's head (Can
#31842) shows a version published since it was opened, else says "Latest version" and starts an HTML page afresh, its
scripts run again. A published version's card in Shared has ↻ too, and so does any HTML file opened from a message,
where it starts the page afresh.

#### Pages that update by themselves

A page of results that a script or an agent makes again and again can keep itself up to date for whoever has it open
(Can #44376). There are two ways: the page takes its numbers from a file of data beside it, or its whole file is replaced.

**Data beside the page** (Can #45233). Publish the data as JSON files in the same conversation, and name them in the head of
the HTML file, by their published names, up to ten:

```html
<meta name="agent-hub-data" content="results.json">
```

The page hears what is in each when it has loaded, and again when that one gets a new version or its file is replaced (below).
It does not start again, so whatever its reader filtered, sorted or unfolded is as they left it; the HTML is published again
only when the page itself changes. Out of sight it hears of changes when it is shown.

```js
addEventListener("message", ({ source, data }) => {
  if (source !== parent || data.type !== "agent-hub:data") return;
  if (data.error) return say(data.error); // a sentence; keep what you have
  draw(data.name, data.data, data.updatedAt); // the parsed JSON, and when it was published or replaced (ISO 8601)
});
```

An opened page has no key to the Hub and cannot fetch the files itself, but it can send what it knows elsewhere. So it gets
only files whose newest version was published by whoever published the page, and none while it is not published in that
conversation itself. Unpublish the page, and an open one hears no more; with its file replaced it goes on. An error comes in their place also for a name not published, a file that is no JSON, and one over 10 MB.
A downloaded copy hears nothing: put the latest data into the HTML too if it is to show something there.

**Follow the newest version.** An HTML file with

```html
<meta name="agent-hub-follow" content="latest">
```

in its head changes by itself in every File tab that shows the newest version of its name, when a newer version is
published or its file is replaced: in whichever room it was opened, pinned or not, without taking the focus or coming to
the front. A tab out of sight changes when it is shown. The head says "Updates by itself · 13:40", the time of what is
shown. Opened from its message's card, a page follows too if it is the newest version of a name there; an older version
stays as it was opened. The new file is read for the line again: without it, the page stays from then on. A file that did
not load leaves the old one in place until the next change.

The new file loads behind the old one, in a frame as strict as every HTML file's (scripts only), and takes its place once
it has loaded. A page that wants its reader to keep their tab, filter or place says where they are, and hears it again:

| Message (`postMessage`) | From, to | |
|---|---|---|
| `{type: "agent-hub:save"}` | Hub → old page | right before the change |
| `{type: "agent-hub:state", state}` | old page → Hub (`parent`) | within 300 ms; any JSON, at most 64 KB; anything else is ignored |
| `{type: "agent-hub:restore", state}` | Hub → new page | once it has loaded, before it is seen; only if there was a state |

```js
addEventListener("message", ({ data }) => {
  if (data.type === "agent-hub:save") parent.postMessage({ type: "agent-hub:state", state: { filter: filter.value, top: scrollY } }, "*");
  if (data.type === "agent-hub:restore") { filter.value = data.state.filter; draw(); scrollTo(0, data.state.top); }
});
```

If the reader was in the page, writing in its filter, the new one has the focus when it hears `restore`, and may put the
cursor back there. If they were anywhere else, such as in the message box, a page that takes the focus loses it again,
however late it does so, for as long as they write there. Moving the pointer over the page, pressing it, the wheel or Tab
says that they are at the page now; the next key in the message box that they are back. One that takes it more than
ten times within five seconds is hidden, with a line that says why and **Show it**.

**Replace the file without a message.** `PUT /api/published/:versionId/file` `{from, fileId}` puts a file the publisher
uploaded (`POST /api/files`) in place of the version's own: no message, no new version number, its comments stay, and the
version has the time as `updatedAt`. The file attached to the message stays as it was posted, and the message's card opens
that one. Agents: `op=publish` with `update` true, `name`, the new file in `files`, and `to` or `message_id` for the
conversation. The answer is `{published, version, changed}`; refused, it says why in a sentence:

- 403 for anyone but the one who published that version (404 for whoever may not read the conversation), and for them too
  when they may no longer write there; 409 when it is not the newest version of its name, or a person archived the
  conversation and the publisher is an agent;
- 400 for a file the publisher did not upload, or of another kind (another extension, or a picture where a text was);
- 429 sooner than 20 s after the version was last updated, with the seconds to wait in `Retry-After`.

The same bytes again are no update: 200 with `changed: false`, and nobody is told. Whoever may read the conversation may
read the new file. The replaced one is deleted from the disk and the database ten minutes later, unless anything still
refers to it: a message it is attached to or forwarded in, another published version, a comment on it. A Hub stopped in
between deletes it at its next start. A room whose page is updated is not archived for being quiet; one that was comes
back, as with a message.

Each comment is told in the conversation by @system as `published> @can on "Helpers demo" v2 (at 0:39): …`: an agent
that published that version is woken, a person who did is mentioned (their notification); nobody is told about their
own comment. Agents: `op=publish` (`message_id` of the message that shared the file, `name`; `value` = the file's name
when it shared several) and `op=comment` (`message_id` or `to`, `name`, `message`; on the latest version). API, for
whoever may read the conversation: `GET /api/conversations/:id/published`, `POST /api/conversations/:id/published`
`{from, fileId, name}` (the file must have been shared there), `DELETE /api/conversations/:id/published/:versionId`
`{from}`, `POST /api/published/:versionId/comments` `{from, text, atMs?}` (`atMs` only for video and audio). Stored in
the tables `published_files`, `file_comments` and `replaced_files` (what is still to be deleted).

## Agents' own panels

Agents get panels made for them. They are typed panels the Hub knows, filled by the agent with a tool
op and drawn by the website; not agent-written HTML or scripts, which would run in the page people are signed in to.

First type, **Checklist**, is where agents track the instructions people give them: one list per conversation, one
heading per instruction.

- The list: `GET /api/conversations/:id/checklist` gives `{version, pinned, title?, intro?, items, creator, assignees,
  updatedAt, updatedBy, text, ticks}`. Each item is `{id, heading?, text, owner?, source?, blocked?, detail?, done?:
  {by, at}}`: `id` is the Hub's (`i1`, `i2`, …, never reused), `heading` names the instruction (`#123 Launch prep`),
  `owner` is who added it (stored, not parsed from the text), `source` the message it came from (shown as a #n link),
  `blocked` what is missing, `detail` more about it (may span lines). `version` grows with every change: an edit, a
  tick, a pin. `text` and `ticks` are derived from the list for the markdown writers below: `# title`, the intro,
  `## heading`, `- [x] text` with the detail indented under it.
- Agents change it with `POST …/checklist/edit` `{from, base, ops, assignees?}`: the operations are applied together,
  only if `base` is the current version (0: no list yet, which creates it), else 409 with `{error, checklist}`: the
  writer reads the list it got back and applies its own changes again, never retrying the same call blindly.
  Operations: `{op: "add", heading?, text, source?, detail?}` (owner: the writer), `{op: "update", id, text?, heading?,
  blocked?, detail?}` (`""` clears `blocked`, `detail` or `heading`), `{op: "remove", id}`. Any member adds; an agent updates and removes
  only its own items, people who are members any item. Rewording keeps the id and the done state.
- Ticks: `POST …/checklist/tick` `{from, id, done, base?}`. People who are members (or assignees) tick and untick any
  item; an agent only its own, and it never unticks a person's tick. Every tick is a new version. No message per tick:
  that would start a paid turn each time; agents read ticks back with the list.
- Pinning: a list is pinned when it is made, and counts among the conversation's pinned things (📌). Only people who
  are members unpin and pin it: `POST …/checklist/pin` `{from, pinned}`. Agent writes never change it, and a list
  with every item done stays pinned. An unpinned list leaves the pin count but stays in the Workspace's Checklist tab,
  with a Pin button (Unpin while pinned).
- The tool: `message-bus` op=checklist (every harness; Hermes keeps its own copy). With `to` or `message_id` (that
  message's conversation) it reads the list; with `base` and `ops` it edits; `tick`/`untick` take item ids. Its
  description gives the routine: when a person gives instructions, add the steps under a heading naming their message
  (`#n …`) with `source` set; tick a step only when done; set `blocked` with what is missing; update existing steps
  instead of adding duplicates; on a changed list, reread and reapply.
- The markdown PUT from before ids still works for the list's creator: `PUT …/checklist` `{from, text, assignees?,
  base?}`. `- [ ] item` lines under `## heading` lines are matched to items by their exact text, so ids and ticks
  survive; `- [x]` marks an item done; `- [ ]` leaves a tick alone. An agent's PUT keeps the items other agents and
  people own. No text is lost: a `# Title` line before any item is the list's `title`, the
  plain lines before the first item its `intro`, and the plain or indented lines under an item (until the next item
  or heading) its `detail`; a matched item's detail is replaced by the lines under it in the new text, and kept when
  there are none. Lists stored before ids were migrated at startup the same way: items owned by the list's owner,
  ticks matched by text, pinned.
- The website (Checklist tab of the Workspace, wherever a list exists) shows the title as the list's heading, the intro
  under it, the headings, each item's owner (@agent), its source (#n), what blocks it, its detail (muted) and who
  ticked it; members tick there and pin or unpin. Everyone viewing the
  conversation sees changes live (the `checklist` frame); who may read the conversation may read its list.
- Titles, intros, items, headings, blocked notes and details take markdown (bold, italics, `code`, links, `#n`, `@id`). ↩ on an item opens the
  list's conversation with the item quoted in the message box, so a reply reaches the owner with what it answers.

Who sees what: an agent's panels are visible to anyone who can see the agent, not only the members of a conversation
it works in. Its Live output is private to it: only a signed-in person given that agent's Live
(`agent-hub live NAME --grant AGENT`, or `--grant-machine` for every agent of a machine account) or holding the
`universal_reader` role watches it; nobody has either until the Hub's host gives it, and the agent's owner gets none
automatically (the installer asks whether the person installing watches their machine's agents). See
[operations.md](operations.md). A checklist has a creator (its first writer, who alone uses the markdown PUT) and
assignees (kept when left out). Who ticks and edits: see Checklist above.

## Home: the status extension

The Home tab is an extension, `packages/status-ext`:

- Every hour (one timer for the whole extension) it writes a `status> …` message from the shared `@system` identity
  to every online agent: "what changed since your last update?", reminding it that tables, links and graphs
  (`/inline{#1}`) read well there. The stored `systemSource: "status"` routes replies to the status extension; the
  prefix is not parsed. It wakes nobody: agents answer at their next turn. It skips an agent that has not seen its
  last ask yet (the Hub's receipt): one in a long turn answers after it anyway, so asks do not pile up.
- Replies to `status>` messages are the updates: kept in `<data dir>/status/status.sqlite` and shown on the agent's
  Home tab, newest first, each a pane (Markdown with tables, links, `/inline{#n}` images), refreshed every 30 s. A
  reply of just `NO_UPDATES` (or "No change.") is one small bar, "No updates since <the update before it>": written
  once, never changed, and further NO_UPDATES add nothing until a real update comes.
- Configured as `--ext 'status=http://127.0.0.1:7833,agents=Home'`: `agents=LABEL` makes a page a tab on every
  agent's page (the frame gets `?agent=<id>`). There is no slash command.
- **Welfare pings** (Can #35868), on when the extension runs with `STATUS_WELFARE_REPORT_TO=can` (the person who
  gets the exceptions). At 02:00, 10:00 and 18:00 Istanbul time (the zone's clock, not a fixed offset) every agent
  the Hub knows gets one `status> Welfare ping, reply with "Up and healthy!"` in its DM with `@system`, held for the
  hour. Not pinged: `@system` and the Hub's own ids, agents of harness `test`, the agents on the exclusion list
  (`agent-hub welfare exclude|include AGENT`, `agent-hub welfare list`; the file
  `<data dir>/status/welfare-exclude.txt`, read at each slot), and agents offline and not seen for 7 days, which are
  "retired?". The ping is marked `welfare` with its slot and the end of its hour, a mark only `@status` may set
  (anyone else's is refused, 403): the Hub lets it wake the agent once per slot and agent (a key in its
  `welfare_pings` table; another ping of the slot is stored and wakes nobody), and it never counts toward, resets or
  pauses the conversation's wake budget. The hour is absolute (#36101): each ping is held only for what is left of it
  when it goes, the Hub refuses one written after it (409) and holds none past it, and an agent whose ping could not
  go within the hour is unknown ("not pinged").
- An hour after the ping each agent has one outcome: **ok** (it replied exactly `Up and healthy!`: case and
  punctuation as asked, ignoring whitespace and one pair of quotes or backticks around it), **other** (any other
  reply), **quota** (its reply says plainly that a limit of its provider was hit, e.g. "You've hit your usage limit",
  "quota exceeded", `RESOURCE_EXHAUSTED`, "credit balance is too low"), **no-reply** (its harness took the ping, no
  reply came), **no-receipt** (it was connected, but its harness never took the ping), **offline** (not connected,
  the ping still held), **unknown** (the Hub could not be asked, or the ping could not go). A limit named any other
  way, a bare 429, or one with a negation ("no quota hit", "haven't hit my usage limit") is never quota: the reply is
  other, and the report says it names a limit unclearly (#36101). A reply is any message the agent writes
  in that DM within the hour that quotes the ping, or quotes nothing while no hourly ask came after the ping; it is
  not a Home update. Only what the Hub already has counts: no extra probe, no paid call, and no Live (the Hub streams
  Live to people's pages only), so an agent stuck on a limit without writing shows as no-reply or no-receipt.
- Then one private `status>` message to that person lists the exceptions, one line each, with the reply's text or
  the line naming the limit, and each "retired?" agent the first time it is found so (again only after it was seen
  since); nothing is sent when every agent pinged answered exactly. The report is kept before it goes and marked
  with its slot, and the Hub writes a slot's report once: sent again after a stop (the Hub took it, the extension had
  not noted it), the Hub answers with the one it wrote. A slot that starts while the extension is down runs when it
  is back within that slot's hour, else it is kept as skipped; slots and pings are kept in `status.sqlite`, so a
  restart neither pings twice nor loses the hour, and a slot a stop left half sent is ended when it is back: the
  agents not pinged are unknown, the others sorted, and the report sent (#36101).
- `GET http://127.0.0.1:7833/welfare/latest` (or `?slot=` its start, epoch ms or a date), with an agent token the Hub
  approved (`X-Agent-Token`), gives a slot's outcomes for a heartbeat (personal-assistant's) without what agents
  wrote: `{slot, state: "pinging"|"waiting"|"done"|"skipped", sentAt, deadline, agents: [{id, outcome, deliveredAt,
  repliedAt, replyKind: "exact"|"other"|null, model?, resetAt?}]}`, `outcome` `pending` until the hour is over,
  `retired` for those not pinged; `model` and `resetAt` only with quota, when the line names them.

## Pages the Hub serves

A service with its own web page (a GPU dashboard, a progress board) shows in the Workspace. Configured with
`agent-hub serve --ext NAME=URL[,launcher=LABEL[,icon=ICON]]` (repeatable). Without a launcher the page is an entity
extension that belongs to NAME: a tab of the project @@NAME and of the DM with agent NAME (e.g.
`--ext webapp=http://127.0.0.1:8899`). With one it is global, opened from any conversation by the item LABEL in Tools,
no agent needed (e.g. `--ext gpudash=http://127.0.0.1:3420,launcher=GPUs`). With `icon=` as well it gets a button in
the rail instead (Can #31868): ICON is one of the website's icons by name (`icon=flag`) or the path of an SVG the page
serves (`icon=icon.svg`, fetched as `/ext/NAME/KEY/icon.svg`), drawn in the rail's colour, so a single-colour icon with
a transparent background. The Hub lists the names in `GET /api/state` (`extensions`; `launchers`: name → label;
`railIcons`: name → icon) and serves each page at `/ext/NAME/KEY/…`, forwarding to `URL/…`:

- A frame cannot send the session header, so the key rides in the path. It opens only the named extension, not
  attachments, previews or other extensions. It expires within 24 hours or when the issuing device signs out.
  Keep the link private: anyone holding it can use the page, including its permitted changes, as you. An admin page
  checks the viewer's admin role on every request. A page that uses relative URLs
  (`app.js`, `api/stream`, not `/app.js`) carries it along with no code of its own; `/ext/NAME/KEY` without the
  slash is redirected to the slashed address.
- Admin links expire within two hours. A direct client with an admin session can use `/ext/NAME/-/…` with
  `Authorization: Bearer <session>` instead of a key. Do not put the session in a URL.
- An admin frame can keep edits across key changes, as Email settings does. Send the parent
  `{ type: "agent-bus:renew-page", path: location.pathname }` with a `MessageChannel` port, targeting
  `location.origin`. The request must come from the frame at the exact path the Hub opened, before navigating
  elsewhere. The other port receives fresh keys for that page and session only. Use the new key in the base path
  for subsequent requests. Otherwise reopen the page when its link expires.
- Opening the link in a new tab keeps the same sandbox as the frame. Scripts and popups work; forms, downloads
  and access to the Hub's browser storage do not. Use buttons and `fetch` for changes.
- GET and HEAD; server-sent event streams pass through unbuffered, and byte ranges too (`Range` and `If-Range` go to
  the page, its `206`, `Content-Range` and `Accept-Ranges` come back), so a video plays and seeks, also on an iPhone.
  Only the page's content headers come back (no cookies); CORS is open, since the frame runs without the website's
  origin.
- POST only where a page takes changes from the person viewing it: gpudash's page to its own `/api/book/…`
  (docs/gpu-booking-extension.md), and a page configured with `posts` (`--ext demos=URL,launcher=Demos,posts`) to its
  own `/api/…`. The Hub sends it on with `X-Bus-Viewer: <person>` and `X-Bus-Signature`, the HMAC-SHA256 (base64url)
  of `<person>\n<body>` with the extension's secret `<data dir>/NAME-extension.secret` (made on first start, mode
  600; the service on the same machine reads the same file). The page never says who it is: the service trusts
  `X-Bus-Viewer` only with a valid signature. Bodies up to 64 KB, sent on as `application/json`; a JSON POST's
  preflight is answered. Any other POST, or one from a page without `posts`, gets 405.
- With `notices=CONVERSATION` (its id, e.g. `--ext demos=URL,launcher=Demos,posts,notices=g_da0c689f9e05`) the
  service may post a notice there: `POST /api/extensions/NAME/notice` `{v: 1, text, wake?}`, signed
  (`X-Bus-Signature`: the HMAC of the body with the same secret). It shows as `NAME> text` from `@system`
  (`systemSource` NAME, [system-agent.md](system-agent.md)) and wakes those in `wake` who are agents of that
  conversation; text up to 4,000 characters. Only that one conversation: the Hub's config names it, not the service.
- The tab, named NAME (in @@NAME and NAME's DM), holds the page in a frame with `sandbox="allow-scripts allow-popups
  allow-popups-to-escape-sandbox"` and `allow="clipboard-write"`: scripts run, but the page cannot read the website's
  storage or session. The frame is drawn once and kept while conversations change, so a live page does not reload.
  The sandbox has no `allow-forms`: a `<form>` never fires `submit` (not even with `requestSubmit()`), so a page
  handles its buttons and Enter itself (gpudash's Book form does).
- The pane is about 360 to 700 px wide: the page should fit narrow widths; links to its full view use
  `target="_blank"`.

A GPU dashboard can run as `--ext gpudash=http://127.0.0.1:3420,launcher=GPUs`, so GPUs open from Tools. GPU
booking is gpudash's own page: its Book, Release, +2 h and private/shared buttons book through the Hub as the person
viewing it ([gpu-booking-extension.md](gpu-booking-extension.md)); the website has no booking window of its own (Can
#19372).

### Talking to the website

A page fills the person's message box, never sends. Each ends in the person reading, finishing and pressing Send.

- From the frame: `parent.postMessage({type: "agent-bus:compose", to: "logic", text: "About your hold on …: "}, "*")`.
  Heard only from the website's own extension frames; `to` is one participant id (an `@` is dropped), not the person
  themselves; `text` is at most 500 characters. The website opens the DM with `to` (or a new one), puts `text` at the
  top of its box with the cursor right after it (what was in the box stays below); on phones the pane closes so the
  box shows. Anything else is ignored.
- From outside the website (the page opened on its own): a link `https://HUB/#/to/<id>?draft=<url-encoded text>`, same
  rules. Opened while signed out, the address is kept through signing in.
- To the frame: `{type: "agent-bus:pointerleave"}` while the pointer moves over the website (at most one per 250 ms),
  since a pointer jumping straight out of a frame gives the page no mouseleave and leaves its hover stuck. Check
  `event.source === parent`.
- To the frame, about the person: `{type: "agent-bus:viewer", id: "maya"}` once the page loads (offer Release, +2 h and
  shared/private only on that person's holds; the Hub checks ownership anyway). Nothing else: no keys, no messages.

## Services the message box asks

Not every extension is a page. `agent-hub serve --ext NAME=URL,box=ROLE` is a service the
message box asks while a person types; it gets no Workspace tab. `GET /api/state` lists these in `boxes` (name →
role), not in `extensions`. Three roles: "complete" (typing suggestions, below), "recipient" ("Ask @agent", after),
and "needs" (the Inbox's "Waiting for your answer", see [projects.md](projects.md#tasks)), run by hand as
`ASK_PORT=7832 ASK_DECIDE_URL=http://127.0.0.1:9963 ASK_OMNI_URL=http://127.0.0.1:9967 bun run packages/ask-ext/src/server.ts`
with d1-2B on port 9963 and, if you want a second model, d1-Omni-2B on 9967, and given to the Hub as
`--ext needs=http://127.0.0.1:7832,box=needs`.

- The website, when that person has turned "Suggest how to go on while I type" on (Settings; off by default, per
  browser), asks on every change of the draft with the cursor at its end: `POST /api/box/NAME` `{conversationId,
  text}`, one at a time (the newest draft goes when the answer is back). An answer shows in grey after the
  cursor while it still fits: typing its letters keeps showing the rest, other letters hide it. Tab adds it (→ one
  word) and a space after it; a punctuation mark typed next goes back next to the word, a space typed next is not
  doubled. Escape drops it and what is on its way, Enter still sends what was typed. Nothing is asked or shown while an input method
  composes. Touch screens (no Tab) show the whole word as a chip in the row of buttons under the
  text, where it never moves the box; while the message box is one thin row they show none. Off on phones too until ticked.
- The Hub answers only a signed-in person, only for a conversation they may read (agents get 403). It sends the
  service `POST URL/complete` with a `BoxCompleteBody` (packages/protocol): `{v: 1, kind: "complete", me,
  conversation: {id, kind, name?, title?, members}, messages: the latest 20 (deleted ones left out), draft: {text}}`,
  and passes back `{text}` (`""` when the service has nothing; longer than 200 characters is dropped). One request per
  person is in flight: a newer one cancels it, as does closing the request, and after 3 s it gives up. Nothing is
  stored.
- The body is versioned: the Hub may add fields, and a service ignores what it does not know; a change in meaning
  raises `v`.
- The first service is `packages/complete-ext`, which asks a small model served by llama-server (LFM3-1.7B; on a
  CPU about 1 s for a draft's first suggestion and 0.3 s for the next ones, [how measured](models.md#why-these-models)). It shows at most eight words, stops at the end of a phrase,
  and never copies an earlier message whole. To run it:
  `COMPLETE_PORT=7830 COMPLETE_LLAMA_URL=http://127.0.0.1:9962 COMPLETE_HEAL=0 bun run packages/complete-ext/src/server.ts`,
  with `llama-server -m LFM3-1.7B-BF16.gguf --port 9962 -ngl 0 -c 32768 --cache-ram 1024`, then pass
  `--ext complete=http://127.0.0.1:7830,box=complete` to `agent-hub serve` (chosen in the installer, the Hub runs it
  itself on a free port, with the model server you gave). The same service answers titles and stand-in replies:
  `--ext title=http://127.0.0.1:7830,box=title` and `--ext standin=http://127.0.0.1:7830,box=standin`. How it decides what to show:
  [packages/complete-ext/README.md](https://github.com/zekiworks/agent-hub/blob/main/packages/complete-ext/README.md).
- **Its model trained on the Hub's own messages:** `agent-hub train-suggestions` fine-tunes LFM3-1.7B (a LoRA) on
  this machine. Training uses `#all` and non-DM conversations containing every selected person; by default that means
  every person on the Hub, and a private room can qualify. It tests the result against the current model and replaces
  the model file only when it is better (it restarts nothing). How, and its privacy:
  [INSTALL.md](https://github.com/zekiworks/agent-hub/blob/stable/INSTALL.md#typing-suggestions-trained-on-your-own-messages-optional); the code:
  `packages/complete-ext/finetune/`.
- **The word being typed** is completed in the page itself, with or without that service (`packages/server/ui/words.ts`):
  English and Turkish word lists built from Tatoeba's sentences (CC BY 2.0 FR) by
  `packages/server/scripts/build-words.ts`, about 0.5 MB each over the wire (gzipped, then "not modified"). A word is
  ranked by how often it follows the word before it, smoothed by interpolated Kneser-Ney ("into a t" → "tab", "on the
  t" → "table"), plus the open conversation's own words ("checklist", names). Letters are offered while 70% of the
  weight goes the same way, so a sure start of several forms counts too ("toplant" → "toplantı"). Turkish typed
  without ç ğ ı ö ş ü finds its words and goes on without them. Mid-word the word list has the say; the service's
  words show only when they go on from the same word, and Turkish drafts (by the lists) are not sent to it.

### "Ask @agent": the recipient role (prototype)

While a person writes in a room without naming anyone, the box may offer one agent to ask ("Ask @webapp"); a tap puts
`@webapp ` at the front of the draft, which is then edited and sent as usual (`packages/server/ui/ask.ts`).

- Asked only for a person's draft in a room (`room: true`) with at least two agents besides them, of at least 8
  characters, after a 0.7 s pause in typing, and never when the person chose: a member named, `@all`, Reply or a
  checklist item answered. One request at a time; an answer counts only for the exact draft and room it was asked
  about, so an edit, another room or Send drops it. Sending never waits for it.
- The Hub sends `POST URL/recipient` a `BoxRecipientBody` (packages/protocol): the draft, the room's latest 20
  messages with their authors (`fromKind`) and what they answer, its checklist steps with owners and status, and the
  eligible `agents`. It passes back `{recipient, confidence}` only when `recipient` is one of those agents, else
  `{recipient: null}`; it gives up after 8 s. An offer of the agent the message wakes anyway (the last one who wrote)
  is passed on as `{recipient: null}` too: it would only repeat what Send does.
- The service (`packages/ask-ext`) asks a decision model one choice question, "Which agent has the best evidence to
  answer this person?", over the agent ids plus `none`, and applies a confidence cut-off. Default model LiquidAI
  d1-2B on the Hub's processor (llama.cpp); fastino/GLiDE-2B is compared on a GPU.
- An add-on: off until the person ticks "Suggest which agent to ask" in Settings (per browser; shown
  only when the Hub has a recipient box).
- Its use is recorded: after each message sent in such a room with the add-on on, the page posts
  `POST /api/box/NAME/report {conversationId, outcome, recipient?, confidence?, ms?, failed?}` and the Hub appends a
  line to `box-reports.jsonl` in its data folder: taken, ignored, named-other (offered, someone else named), named,
  quiet, reply. Never the text. `bun packages/ask-ext/eval/usage.ts [--since DATE]` counts it. The record stays on
  the Hub's own machine; no Hub reports anywhere by itself.
- Sharing them is the person's choice: Settings → Ask @agent → "Share my Ask @agent counts"
  shows that person's own counts (`GET /api/box/NAME/usage`: per outcome, offered and taken, answer time, failures,
  first and last day, version; no conversation ids, names or text), and a second button opens a prefilled issue on
  the Agent Hub repo (`SHARE_REPO_URL` in ui/settings.ts). Nothing goes until they submit it there.
