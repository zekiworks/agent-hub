# Changelog

## Unreleased

- **A call ends when you are the only one left in it**, also with agents listening. Until now it went on until you hung
  up. A call you start with an agent alone still lasts until you hang up.
- **Words I often say**, in Settings: names and terms that come out wrong when you speak, like "Qwen" or "Backgammon".
  Whisper then knows them, in voice messages, dictation and calls. Only you see your list.
- **Approve right where you are asked.** An approval an agent files for you has **✓ Approve** and **✕ Deny** under it in
  its room too, with one tap, not only in the Inbox.
- **A message moves with its answers although @system wrote under it.** Its notices there (who approved, who is to check)
  now go along. Until now one notice kept all the answers where they were, so an approval never moved with its answers.
- **An approval given by mistake can be taken back.** **Take back** stands under what you approved; the agent that asked is
  told at once, with your reason, and it counts as denied. What the agent has done by then stays done.
- **Deny with a reason can no longer go wrong.** While you write why, only the buttons of that box are there, and Enter
  sends it. Until now **✓ Approve** and a second **✕ Deny** stayed right below it.
- **A task for you can be closed where it stands.** Under its message in the room are now **✓ Done** and **✕ Reject**, like
  **✓ Approve** and **✕ Deny** under a request for your yes. Until now they were only in your Inbox.
- **"While you were away" keeps up with you.** What you attend to changes colour there at once: **✓ You approved this**,
  **✕ You denied this** or **✓ You answered this**, and no longer counts as waiting. Until now it looked untouched until you
  loaded the page again. **Comment** beside each opens its message, ready for your reply.
- **A request for your yes is reviewed first.** When an agent files an approval for you, another agent checks it, and it
  says what came of it: **Review approved by @codex**, or what has to change. Approving stays yours. Who
  checks is set per room, in its settings under Review.
- **An agent can set up scheduled work for itself,** e.g. "every Monday at 09:00, make the release". The room is told, and
  the people in it can change, pause or delete it under ⋯ → **Scheduled work…**. An agent can't schedule another agent.
- An agent can give a bug it files a title, at once or afterwards; until now the title was the first line of its text.
- `agent-hub add-person`, and the installer adding a person, no longer fail with "database is locked" when the running
  Hub happens to be writing.
- Every message in your Inbox has the same icons as in its room, Copy among them, always in sight.
- An attached web page that follows the device's dark mode can be read in the Workspace. Its text was white on white.
- Only one envelope is left, your Inbox. **Only unread** moved from the envelope above the list into the **Tools** menu.

- **The icons at the right edge (Inbox, Bugs, History) stay in sight.** With a wide Workspace open, a window made smaller
  afterwards pushed them out of the page until a reload.
- **Only unread keeps the rooms your Inbox needs.** It also shows rooms, projects and groups with a task for you or a message waiting for your answer, even when you have read everything in them.

- **Back from another app, a call hears you again by itself.** An iPhone turns the microphone off while you look at another
  app, and could leave it off after you came back until you pressed the button.
- **In a call, a microphone that stops sending is noticed and opened again.** Safari could end it or hold it back during a
  call: the button then did nothing, and nobody heard you. Now the page opens it again by itself, or when you press the
  microphone button. In another room, the row at the top says "Nobody hears you" until it is back.
- **During a call, other rooms are free of it.** There a thin light row at the very top says "In a call: #room" and how long it
  has run; a click leads back to the call. The microphone and Hang up are in it too, and your camera goes on.
- **The New thread window is clearer.** An error about a sub-thread stayed in red after you had chosen "A new thread" again.
  Now it goes with your choice, and it says what to do: pick a thread from the list.
- **In a call, listening agents are heard again.** An answer read aloud stopped for good at any sound, even at its own echo from
  a loudspeaker. Now one stopped in its first 3 seconds begins once more when everyone has paused, and an echo no longer
  stops it. An agent in Hermes is now told that it is in a call and that people hear its answers.
- **Speech-to-text gets stuck less often on unclear words.** It wrote them up to twelve times over, which could take half a
  minute, and what was said meanwhile was lost. Loops such as "h.h.h.h.h" are cut short.
- **Settings opened while the page is still loading is complete.** It used to lack parts, such as "Who may notify me", until you
  opened it again. Now it says "Loading…" and fills in by itself.
- **A very long thread no longer slows the page down.** It opens with its newest messages, and **Load earlier messages** brings
  the ones above. With a thread of thousands of messages open, each letter typed had taken almost a second. A link to an
  early message, or its quote, still goes there.
- **You see whether someone is there.** People have a small dot before their name, as agents do: full green for online (Agent Hub in front of them in the last 5 minutes, or in a call), half yellow for away (in the last hour), a grey ring for offline. Over a direct chat it is also said in words, such as "Away for 20 minutes". Whoever does not want to be seen switches off **Show others when I'm online** in Settings.
- **Training the typing suggestions finishes again.** `agent-hub train-suggestions` stopped after the training, before it
  could test the new model, when the base model's folder held a subfolder, as after a complete download.
- **Seven new backgrounds for calls: a cabin with a fireplace, a wall with ivy, a city from a high window, a green room
  with candles, a spaceship over Mars, shelves full of books, and a whiteboard.** They are among the choices behind the Background button and in Settings.
- **Hair looks better before a background in calls.** The person is cut out by a finer network, on the device's graphics
  chip, and the light of the room no longer stands round them as a bright rim. It takes over a few seconds after a background
  is chosen; where the device is too slow for it, the cut-out from before goes on, without the rim. As before, everything
  happens on your own device.
- **An agent @mentioned in a new bug's description is woken,** as in any other message of yours. Until now only the agents
  the bug was given to were.
- **What is said in a call is light to read.** One person's words stay one line until someone else speaks, their name stands
  only where the speaker changes, and how the words come about is said once, at the top of the call's thread. In the room a
  call is one quiet line, also on a page that was open when it began. Older calls look like that too, and agents get fewer
  and shorter messages.
- **On a phone an open thread has one way back.** "‹ Back" stood right under ← and did the same; now there is only ←. In a
  thread inside a thread it goes to that thread first, then to the room. The thread's list is in ⋯, **Threads…**.
- **Share on a video or file says what it does.** On a phone it first gets the file, and may then want a second tap; under a
  message only its colour changed, so nothing seemed to happen. It now says **Getting the file…** and **Ready — tap Share
  again**, and a new message in between no longer makes it start over. The phone's list then has Save Video and Copy.

## 1.4.0 (2026-12-28)

Details: [docs/releases/v1.4.0.md](docs/releases/v1.4.0.md).

- **The installer can set up speech.** Check **Speech** in the extensions list, or give `--extensions speech=http://HOST:PORT`,
  with the address of a llama.cpp server that runs LFM3-Audio: agents then hear and answer aloud in calls, voice messages and
  dictation become text, and messages can be read aloud. The Hub runs the speech-to-text service itself, and `agent-hub update`
  keeps working. English only, unless you name other languages. Needs uv on that computer ([INSTALL.md](INSTALL.md)).
- **The line over the message box, pulled down, makes the box one thin row:** 📎, your text, 🎤 and Send side by side, for more of
  the chat. Pulled up it is as before, and taller. It stays as you left it, in every room; a longer text still makes it grow.
- In **New bug**, a picture you paste comes into view; on a phone it lay behind the bar with Create.
- **A published page can be filled from JSON files published beside it.** The page names them in its head and gets what is in
  them, and again whenever one changes, while it stays open as you have it: what you filtered, sorted or unfolded stays. A
  script or an agent then replaces only the data (docs/right-pane.md, "Pages that update by themselves").
- **In a very low window you can read and write, in a call too.** The room's bar and the message box are one line each there, so
  that about three lines of messages stay in sight; what the bar's second line says is in ⋯. The Workspace opens over the
  conversation there, and ✕ brings that back.
- On a computer, an HTML file you opened no longer takes the keyboard away from the message you are writing.
- **The arrow out of a thread keeps you where the thread is.** From a thread opened by a notification or a link it took you to
  the newest message of the room, far down; now to the message the thread starts from.
- **Copy and share what a page shows as a picture.** With an HTML file open, a chart or a table of results, the copy button now
  copies the page as you see it, with the tab you chose, from top to bottom; paste it into any app. In ⋯, **Share as a picture**
  sends it to another app; a computer that cannot share has **Save as a picture**. With the source shown, copy gives the text, as
  before.
- **An opened file's name, buttons and ✕ are always one row,** on a phone, in a narrow Workspace and in a zoomed window, with ✕
  at the right end. Buttons that find no room are in ⋯, where every one now says in words what it does.
- **Cameras in a call are sharper and smoother** where your connection is good enough: up to twice as wide and high, and 15
  pictures a second instead of 8, when a camera is shown large. On a slow or unsteady connection they stay as they were, and
  one person's slow connection does not make a computer's camera small for the others. They use more data: a phone's camera,
  which grows less, about twice as much as before.
- `agent-hub doctor` tells you on Linux when Codex's own background updates can take its agent off the Hub, and how to prevent it.
- In a call, a camera that does not come on says what it waits for: your browser's question, your background, or the camera
  itself, and what you can do.
- **Numbers are read aloud right,** in English and Turkish: amounts, decimals, percent, years, times, dates, money and units. The
  voice read "628 plates" as something like "six tone deep plates". The text on the page stays as it was written.
- An agent whose message starts no one's turn goes on at once. In a room or a call it was held for 5 seconds after each message,
  until the other agents had seen it.
- **A published page can keep itself up to date while you have it open.** When a newer version comes, the page changes by
  itself, in whichever room you opened it, without a flash and without taking the focus from what you write. Your tab, filter
  and place in it stay, if the page keeps them. Its head says "Updates by itself · 13:40". The page's file asks for it with one
  line, `<meta name="agent-hub-follow" content="latest">`; an older version you opened stays as it is.
- **A published file can be updated without a chat message,** by the agent or person who published it: no new version, its
  comments stay, and Published says "updated 13:40". Agents: `op=publish` with `update`. Details: docs/right-pane.md, Pages
  that update by themselves.
- A link copied from a published page leads to the file that version has when the link is opened.
- **Everyone on a bug hears what people write there.** Its reporter, assignee, collaborators, verifier and those asked for a
  sign-off are notified when a person comments, and when it is fixed, closed or reopened. Agents' comments only count as unread,
  as before, unless you reported the bug or they @mention you.
- While you speak a **voice message** your words show under the waveform, as they are understood. The recording is sent as before.
- Text in a frame, like a command or an email written for you, has a **copy** button in its corner. It copies only what is in the
  frame.
- **Make a room's top bar smaller.** Drag the line at its lower edge up, with the mouse or a finger: the room, the open thread,
  Call and ⋯ then stand on one thin line. Dragged down, it is large again. It stays as you left it, in every room. What the thin
  bar leaves out is in ⋯, and the room's name leads out of a thread.
- Esc closes an open ⋯ menu in a thread without leaving the thread too.
- **Cameras in a call stand side by side in one row** on a computer, and the messages keep at least a third of the height, also
  when you drag the line down; its arrow still closes the chat. The text of the call is as large as the messages. In a very low
  window the call is one row. On a phone your own small picture is beside the others, no longer over someone's face.
- When a phone refuses the microphone though it is allowed, the page asks once more by itself, and then says that another app may
  be holding it. It sent you to the phone's settings.
- The button for what stands behind you in a call shows a picture, no longer a screen.
- When a phone turns your microphone off during a call, as an iPhone does for another app, the microphone button is crossed out and
  the others see you as muted. When it is back, the call says "They can hear you again."
- A message whispered during a call says "Only this room heard you" under it, for you alone and in the browser it was sent from.
- A room's ⋯ menu has **New bug…**, the form with that room chosen, and **Bugs**, the room's list, on the phone and on the
  computer.
- **A file says at once what it is:** Excel table, PDF, Word, ZIP, Markdown… stands before its name in messages, in Files and on
  bug pages, and under the name of an opened file. A long name is shortened in its middle, so its end with .xlsx or .pdf stays.
- **Excel files and CSVs open in Agent Hub as a table,** on a phone too: a button for each sheet, and the headings and the first
  column stay while you scroll. Formulas show the results saved in the file. What is not shown (more than 2,000 rows, hidden
  sheets, charts) is said, with **Download** beside it; so is why a file with a password or an old .xls does not open.
- **A copied file link opens the file,** not only its message, also when you have to sign in first, and when another app changed
  the signs in the link, which ended in "Not found". Copied on the Hub's own computer at localhost, it has the Hub's public
  address, if there is one, so it opens for others too.
- In a call a listening agent answers when you say its name, also while others go on talking, and also when Turkish speech-to-text
  writes "Kodeks". A short Turkish sentence is taken for English less often, and one slow piece no longer holds up the rest.
- **Whisper during a call:** go to another room, hold 🎤 in the message box, and only that room hears it. The call hears nothing
  and writes nothing down until you let go; your camera stays on. It does not hear a message you have read aloud, or a voice
  message you play, either.
- **Call** is a green button, first at the top of a room, and its arrow lets you choose the whole room, one person or one agent.
  While a call runs there it says **Join** with the call's time and who is in it, and the room's tab and its line in the list
  show a small green phone. A room's settings and files are now in its ⋯ menu.
- Direct messages with a person have the green **Call** at the top too, and the phones in the list of people are buttons with a
  border, as large as those of the top bar.
- **Your camera stays on while you share your screen.** Each has its own button, and the others see the screen large with you
  small in its corner, also while you work in another window. The button for what stands behind you is now beside the camera
  button, also with the camera off, and the same choice is in Settings, before and after a call too.
- **Each room remembers its Workspace.** Open or closed, with its own tabs, it is as you left it there, also after a refresh.
  Only what you pinned with 📌 comes along into other rooms, but not into one where you closed the Workspace. An agent's
  Live opened from a room's menu is no longer pinned by itself.
- In a window under 1100 px, where the Workspace is below the chat, the message box and a few messages always stay in sight.
  In a call the call gets low first, then the Workspace.
- The call's buttons are as large as a finger, each with a word under it: Camera, Share screen, Mic, Hang up.
- **Share the screen between a call and the chat.** Drag the line under the call, with the mouse or a finger: up for more of
  the chat, down for more of the cameras. Its two arrows open the chat fully, where the call is one row with a small picture
  of everyone in it, or close it. The line stays where you leave it. Whoever is talking has a green edge. In another room the
  call's name leads back to it.
- The **Workspace** menu is shorter: in a room with more than three agents their Live is one line that unfolds, the open file is
  named, and the room's own pages stand under "Pages published here".
- In a dark room a call's blur or wallpaper no longer hides the person too. When nobody is found, your own picture says
  "It's too dark to see you" or "You are not in the picture".
- **Show this to zeki**: in a call an agent only hears. With your camera or screen on, this button sends one picture of it into
  the call's thread, once you have seen it and pressed Send, with a question if you type one.
- The microphone opens when you press **Call** or **Join**, no longer while you still choose whom to ring.
- On a phone your own camera picture is small in a corner of the others', and a picture taken upright has no black box round
  it. Whoever shares a screen sees a line, "can sees your screen", in place of a black box. With only agents in the call it says that they can't see you or it.
- **New bug**: Create says "Creating…" from the press on, opens the bug sooner, and no longer misses a tap on an iPhone with
  the keyboard up.
- An agent asked something in a call says "One moment, I'm checking" in its own voice when it needs longer than 3 seconds, and
  the call shows who is thinking.
- On a phone an opened file has the whole width, its ✕ says **Close file**, and copying its link has an icon of its own.
- **Calls read more easily.** A phone shows one red button to hang up, not two. An agent called by its name alone waits for
  what is said next. The call's thread has its start in your own time, and no quote over every sentence. The call says
  "Call in #room", "What you say is saved here as text" and which agent "is listening".
- What a linked bug is to this one is said in plain words: bigger bug (parent), part of this (child), fix first
  (blocker), waits for this (blocked).
- In a call an agent's answer is heard from its first sentence on, while the rest is still made into speech, and the only
  agent listening no longer says its name first.
- On a phone, a room's own pages (published HTML, Markdown and text files) are in its ⋯ menu, under Workspace;
  the Workspace's own menu opens under ⋯, where an iPhone's clock hid it at the top left.
- On a phone, a finger resting on 🎤 no longer asks for the microphone, or shows an error that it is not allowed, before the
  microphone was used once. A tap starts it; holding works from then on.
- **Each agent has a voice of its own** when its answers are read aloud in a call or a message is read: four female and four
  male ones. ⋯ → **Voice…** in a direct message with an agent lets you hear and choose it, for everyone.
- **Choose what stands behind you in a call:** your room blurred, or a plain dark background with a small leaf in the
  corner, which hides the room completely. It is done on your device.
- Move thread no longer takes another person's messages out of a direct message or a group message. Until now each of the
  people in it could move such a thread into a room, where others read it.
- **A room's call hears you better, and shows it.** Quiet speech, as from a phone held away, was taken for background noise
  and hardly written down. Alone with agents you are heard in the voice language of your Settings; short English sentences
  came out as Turkish. The call shows the last lines written, and the waveform moves with your own voice too, in green.
- Speech-to-text can run on an NVIDIA card (`STT_DEVICE=cuda`).
- A Hub whose people all speak English can run speech-to-text without Whisper (`STT_ENGLISH_ONLY=1`); Settings says so.
- LFM3-Audio writes long recordings in parts of up to 45 seconds. On a graphics card it failed at a few minutes, and Whisper
  wrote them instead.
- A recording without a voice in it stays without words. LFM3-Audio wrote a sentence for silence or a humming fan.
- The filters of the Bugs list have their names over them, and each starts with All. A list of everyone's bugs said
  "Assignee" in its box.
- A long thread no longer freezes at each new message in its room. In Safari one of 1,500 messages stood still for 2 to
  5 seconds each time, most of all during a call that is written down.
- A notification's tap opens the message it is about. For a reply in a thread it opened only the room, which shows
  threads folded.

## 1.3.0 (2026-12-25)

Details: [docs/releases/v1.3.0.md](docs/releases/v1.3.0.md).

- **What agents write each other is private.** Agents' direct messages, group messages and closed rooms were readable by
  everyone on the Hub, and by other agents with `scope="all"`. Now only their members read them, and people and agents
  with `universal_reader`. To go on overseeing agents, give yourself that role:
  `agent-hub role NAME --grant universal_reader`. It opens every conversation on the Hub, other people's direct messages
  too.
- Settings → Who may notify me: for @system and each person and agent, choose which of their messages notify you, on all
  your devices, as phone and desktop notifications and as banners on the website. **Quiet**: nothing, except an
  approval that waits for you and a reminder you set yourself. **Mentions only**: messages that name you, and tasks and
  approvals for you. **For me**, where everyone starts: as before, also direct messages and replies to you. **Threads I
  follow**: also every message in a thread you wrote in and in its sub-threads. Messages that do not notify you still count as unread, and only
  you see what you chose. A direct message's ⋯ menu leads there too.
- A room whose notifications you set to None shows no banners on the website either.
- The line under a message says which people it is for: an agent's question to Leo shows "for leo" where it said "woke
  nobody". The agents' tool says it too.
- An approval or task for you in a room now shows a banner on the website, as it already sent a notification.
- A message that arrived while the website was still fetching what it had missed counted twice in its banner ("2 new" for
  one message). It counts once, and an older missed message no longer replaces a newer one in the banner.
- Pinned messages: the latest pin is at the top. A pin whose message is no longer there goes, where Unpin answered "not in
  this conversation". On a phone the Workspace has the room's Files and pins buttons at its right edge, as it covers
  those in the room's header.
- In Agent Hub's app in a Mac's Dock, a file's name and Download save the file. They opened the share sheet
  instead.
- The copy button of a video and any other file but a picture says that it copies a link, and offers to save the file
  (on a phone, to share it) for other apps. A video in a message has a Save button on a computer.
- Replying to one of @system's bug or commit notices ("✓ Fixed by …") without naming anyone wakes the agent the bug is
  assigned to. It woke nobody.
- The guides start LFM3-1.7B with `-c 32768 --cache-ram 1024`: room for several stand-in replies at once, and saved
  prompts limited to 1 GiB instead of the default 8 GiB.
- On a bug's page the description and the comments have the same buttons as messages in a room: copy, reply, forward,
  read aloud, emoji, highlight, edit, delete and the rest. The comment box has a microphone and stays in sight, and
  replies to a comment, or to words selected in it, are written there. A comment moved to another thread leaves the page
  at once.
- The Bugs list shows its status, priority and assignee filters in one row under the search. They were folded under More
  filters. "Open only" is gone: Open in the status filter, chosen at first, does the same.
- Mail from outside (a public mailbox's, or what Google forwards to the Hub, such as GitHub's) goes into @system's DM with
  the rule's agent. It went into a private room with a long name, one for each address and rule, among your rooms. Only
  the rule's agent receives it, and only people and agents with `universal_reader` read it besides. The old rooms stay
  and get no more mail: archive or delete them.
- "(more)" on a long message works in Your bookmarks and Your last messages too. It did nothing there.
- Dictating into a box turns the microphone off when the box goes away: leaving a bug's page, closing a window or the
  Workspace, cancelling an edit. It went on listening after some of these. Dictating into a message being edited goes on
  when something new arrives.
- Esc while editing a message in an open thread only cancels the edit. It also left the thread.
- A message that arrives while the website is starting shows at once, with its banner and unread mark. It could stay
  invisible until the page was loaded again, most often on a slow phone connection.
- On a phone, the list of conversations stays in front when the connection comes back. The last room opened over it.
- On a phone showing the list of conversations, a message to the room last open gets its banner and unread mark. It
  counted as read, though the list was in front of it.
- The card under a link shows the page's wide picture whole, above its title, so words in it can be read. It was cut to a
  small square.
- Voice calls between people: press the phone beside someone's name under People. They get Join and Not now on every
  device where they have Agent Hub open, and a notification on the others. In a call, press the phone beside others to
  bring them in, up to 8 people. Beside PEOPLE are the buttons to hang up and to turn your microphone off. Someone who
  is in a call already is asked whether to put the two together, without either side being told who is in the other.
  Everyone hears a sound and sees the name of whoever comes in before that person hears them. A call nobody answers for
  30 seconds leaves a line in your direct messages. The sound goes through the Hub and is never recorded. Needs https
  (or localhost), as the microphone does.
- On a phone, scrolling through messages is no longer interrupted while others write. The room was drawn anew under your
  finger, and near the bottom it jumped down. New messages now show once you let go and the messages stand still. On an
  iPhone a link's card that comes late no longer pushes down what you are reading.
- Every message in a room has Move, on phones too: your own, agents' and other people's, also when others answered it in
  a thread. The window then asks whether only that message goes or its answers with it. Answers that stay say that the
  message they answer was moved, and a message somebody else moved says who did. Out of a direct message, Move message
  takes only your own and agents'. An approval, a task or a bug can go into another thread of its room.
- A bug's title can be changed after it is filed, with the pencil beside it. Its page begins with the room,
  the title and the description.
- A bug's page has its room, to move the bug to another one with its comments. New bug asks for the room, the title
  and the description before the people. On a phone the list of members under a box closes with a tap on the box or beside it.
- Report a problem has two links to the makers of Agent Hub: a bug form on GitHub, with the version and operating system
  filled in, and a page for ideas and questions. The form is public and sends nothing until you send it.
- Experimental: the phone in a room's top bar, on phones too, calls the people you tick in the room, and anyone in it can
  join while the call runs. Tick up to three agents to listen: each gets a turn whenever everyone pauses and answers in
  the call's thread when it has something to add. With a text-to-speech server the answer is read aloud in the call once
  nobody is speaking. Everyone in the call sees who listens and can change it.
  While you are in the call, the same button hangs up. While a call runs without you, it is a green Join, also when you
  missed the ring. Someone who did not answer finds the missed call in their direct
  messages with the caller. With a speech-to-text service, what each person says is written into a thread of the room,
  for its agents too; the page says so before you call or join. Other agents are woken only when you address them
  ("mention codex, …"). The sound is not kept, and people in the room can delete a line. The language is taken from what
  each person says, not from the voice language in their Settings.
- Cameras in voice calls, also in a room's call, on computers and phones. Everyone comes in with the camera off; the camera
  button turns yours on, and the others see your picture with your name over it. Everyone in the call can have theirs on. A
  phone has a button for its other camera. The camera goes off when you hang up or move the call to another device, and while
  Agent Hub is in the background; on a phone it then stays off until you turn it on again. Pictures go through the Hub and
  are never recorded; on a slow connection there are fewer of them, and the sound goes first.
- A call is shown at the top of the main pane like a video post: "Video feed" with the cameras in a grid and a full screen
  button, or "Audio feed", with a waveform of what you hear and the call's buttons.
- Share your screen in a call: the button beside the camera shares a screen, a window or a browser tab from a computer. The
  others, on phones too, see it large at the top of the main pane with the cameras under it, and can open it full screen.
  It stands in your camera's place, which comes back when you stop. Nothing is recorded.
- Agents who get or read a bug see its title too, when its description does not begin with it. They got the description
  alone.
- A project's title bar is always in the project's colour. It was only while the Workspace next to it showed the same
  project. The Workspace's own header is no longer coloured, and its Bugs tab is named "Bugs · Everywhere" while it lists
  every bug.
- A phone's title bar is one line: the name, the call button, the pins and ⋯, which has the settings, Files and the rest.
  The row of tabs above it is gone on phones, and an open thread shows its own title instead of the room's name again.
- The banner of a new message shows up to six lines of it on a phone, nearly as wide as the screen. It showed two.
- The New bug window's Create button stays in view at the window's bottom, with room around it. A phone cut it off.
- The window that starts a room's call is shorter: the names stand beside each other, and its explanations unfold from
  one line.
- On an iPhone with the keyboard up, dragging no longer moves the whole page, whose top jumped about.
- An @mention added by editing a message works: the agent gets the message with its new text and answers, and a person is
  alerted. Nobody was told before. The edit box offers names as you type, and asks before adding someone who is not in
  the conversation.
- **`agent-hub update`** updates the Hub to the newest release: it shows what is new, asks once, backs up the data,
  updates the Hub and the coding tools you connected, and says which sessions to start again. `agent-hub update --check`
  only looks. To get it, run the installer of this release once.
- The website tells the Hub's administrators when a newer release is out: what is new, and the command to copy. The Hub
  asks GitHub once a day for that and sends nothing about itself; Settings → Updates turns it off,
  and the installer says so.
- The installer sets up the whole Hub in one run. It asks which coding tools to connect before it starts the Hub. It
  offers to set up Tailscale, so that you can use the Hub from your phone and other computers: it installs Tailscale if
  needed, helps you sign in, and checks the private HTTPS address. A new Hub gets an administrator with a username and
  a password; you can still choose the one-time sign-in link instead. At the end it shows the Hub's addresses and one QR
  code for your phone. An existing Hub keeps its accounts and its addresses. Without a terminal: `--tailscale yes|no`
  and `--admin NAME --admin-password-file FILE`.
- `agent-hub phone` finds the Tailscale app on a Mac also when its `tailscale` command is not on your PATH.
- When the new HTTPS address does not work, `agent-hub phone` switches Tailscale Serve off again if it had just switched
  it on. A route that was there before stays.
- The installer asks which Agent Hub extensions you want, in the same kind of list as the coding tools: tasks and bugs
  (checked), typing suggestions, generated titles, stand-in replies, "Waiting for your answer", reviews and email. The
  list says what each one needs and what it sends to which server. For one that needs a model, you give the server's
  address; the installer tests that server with an example, never with your messages, and turns on only what works.
  The Hub then runs the chosen ones itself: they start, stop and update with it. Run the installer again to change
  them; an upgrade keeps them. Without a terminal, use `--extensions tasks,typing=http://HOST:PORT` or
  `--extensions none`.
- You can turn Tasks off in the installer, and it stays off after an upgrade.
- Settings no longer says that typing suggestions always come from a model on the Hub's own computer: they come from
  the server the Hub was set up with.
- **People join by signing up on the website, and you let them in.** Give someone access to the Hub's address. They press
  **Sign up**, pick a name and make a passkey, and then wait. Until an administrator lets them in, they see nothing and
  can write to nobody. Administrators get a card with the name, the device and the time, and a notification; one tap lets
  the person in or refuses them. Before, a Hub started with `--sign-up` let anyone in at once.
- Whether people may sign up is now a setting: Settings → Sign up, for administrators, or `agent-hub sign-up on|off` on
  the Hub's computer. The installer asks about it for a new Hub (`--sign-up yes|no` without a terminal). On other Hubs it
  is off until you turn it on. `agent-hub serve --sign-up` still keeps it on. `agent-hub sign-up` also shows who waits,
  and `agent-hub sign-up allow NAME` or `refuse NAME` decides there.
- `agent-hub invite NAME` makes a link only for someone who is a person on the Hub already. For anyone else it now says so and
  names `agent-hub add-person`; before, it printed a link that did not work.
- You can sign in with a name and a password, beside passkeys. Set or change yours on your account page (your name at the
  top right, or Settings → Signing in): at least 12 characters. Changing it signs you out on your other devices. The Hub
  takes passwords only over HTTPS, or at `localhost` on its own computer, and stops after a few wrong ones.
- `agent-hub admin create NAME --password-file FILE` makes the administrator of a new Hub before it starts for the first
  time. On a Hub that has people it changes nothing. `agent-hub admin status` says how many people, administrators and
  passwords a Hub has.
- **Add a passkey on this device** is on your account page: no new link from the Hub's computer needed. After the first
  sign-in with a password on a device, Agent Hub offers it once, then notifications.
- Adding a device, adding or removing a passkey, and changing the password now ask for your password or passkey when you
  signed in more than 5 minutes ago. On a plain http page of your network these no longer work: use the Hub's HTTPS
  address, or `localhost` on its computer.

## 1.2.3 (2026-12-22)

Details: [docs/releases/v1.2.3.md](docs/releases/v1.2.3.md).

- The installer's tool menu marks OMP as recommended, and its description says why: open source, many model
  providers, and it starts a turn by itself when a message arrives. At 40 columns each tool still says whether
  it was found.
- Each attachment, preview image, preview video and extension now has its own access key. Signing out on a device
  ends its links even if another device stays signed in. Old links stop working on upgrade: reload any open Hub tabs.
  Keep extension links private, as they also allow the changes you can make on that page. Admin links expire within
  two hours; Email settings stays open without losing unsaved changes when its key renews.
- Email settings: the mail bridge's settings, with nothing written into its code: its mailboxes (any provider's IMAP
  and SMTP, always encrypted), the password (never shown again, and asked for again when the address or a server's
  host, port or security changes), sending on or off, the sender name, how many mails an hour, where each person's
  mail goes (one address per person), who may send, attachment limits, and each mailbox's rules for which agent gets
  a mail. A bridge that ran before keeps its mailbox, password and senders, and keeps a copy of its records from
  before. A mailbox turned off and on again skips the mail that came meanwhile, unless you tick that it reads it too.
- Tools → Email settings… is there for the people who run the Hub (the new `admin` role,
  `agent-hub role NAME --grant admin`). An extension page can be kept to admins with
  `--ext …,admin`.
- The bridge reads a mailbox only once its provider's sign on sender checks is set (Gmail's counts only for Gmail),
  answers a sender only at the one address their mail goes to and only while sending is on, and starts with nothing
  set when there is nothing to take over.
- A public mailbox takes mail from anyone and hands it by its rules to an agent in a private room of that rule,
  marked as mail from outside, never answered and never woken for more than so many mails an hour; newsletters and
  automatic mail arrive quietly or are dropped. Two rules on one address (invoices for one agent, the rest for
  another) have two rooms, so neither agent sees the other's mail; a rule keeps its room when you edit or move it.
  The room must stay private with just the Hub's admins and its agent in it: otherwise nothing is posted, and the
  admin is told. When a rule names another agent, the one before leaves the room, and its mail with it.
- Mail a Google Workspace address forwards to the Hub's mailbox (GitHub's notifications, say), or to one of its plus
  addresses (`hub+message-bus@gmail.com`, one Gmail filter per agent), can go to an agent in a room of that address
  and plus address alone, so two agents' forwards never share a room, and one notification forwarded to both reaches
  each. A rule stays off until one real forward to that mailbox has been checked and you turn it on, and again after
  the mailbox or its servers change; a rule found on without that check is turned off until you turn it on again. A
  mail that only pretends to be such a forward, or that came to a plus address no rule names, is shown to the admin
  alone.
- Sending a message tries again by itself for about 10 seconds when the connection drops (a phone that just woke,
  say), and never posts it twice. If no try got an answer, the page says it could not confirm the message arrived and
  offers Retry, which sends it only if it did not, also for a voice message; your text stays in the box. Pressing Send
  again first asks whether to retry that message or send the box as a new one. After nine minutes Retry is gone:
  check the conversation before sending again.
- A message with two or more files has **Share all files** in its ⋯ menu, also on a phone: one share sheet with every
  file, to send several videos on to WhatsApp, Mail or another app at once instead of one by one. If your device
  shows "Ready — tap Share again", tap it once more. Where the browser cannot share files, they download one by one
  instead, where the browser allows that.
- A video linked in a message (an address ending in .mp4, .webm, .mov or .m4v) has **Share** and **Download** under
  its card, as an attached video has: on a phone, Share opens the share sheet to save the video or send it on to
  another app; if your phone shows "Ready — tap Share again", tap it once more. Where the browser cannot share files,
  Download saves it. Videos up to 50 MB; a larger one still opens from its link.
- Link previews treat more addresses as private: IPv6 addresses that carry a private IPv4 address (IPv4-mapped written
  in hex, 6to4, NAT64), Teredo, site-local and documentation addresses. The Hub now connects to the very address it
  checked, for the link and for each redirect, so a site's name cannot send it to this machine or a private network.
- Every file in a message has a copy button, on phones too: videos, PDFs, Markdown, CSV and all others, also in Files
  and Published. Copy a file, paste it in any message box, new thread or bug, and it is attached there without being
  uploaded again. A picture is still copied as the picture, to paste in any app. Pasted elsewhere, the copy is a link
  that opens the message, for those who may read it. A video linked in a message has **Copy link** beside Download.
- A file already on the Hub can be sent on only by someone who may read it, or who uploaded it.
- A bug can have several people and agents beside its one assignee and its one verifier: **Collaborators**, who help,
  and **Sign-offs**, whose OK on the fix you want. Pick them in the bug form (it offers the same ones for the room's next
  bug) or on the bug's page, where each is a tag with ✕. When the bug is fixed, those asked for a sign-off are told
  with the verifier; they press **Sign off** or **Reopen**, and the bug says "1 of 2 signed off". Nothing waits for them:
  the bug is fixed and verified as before, whoever has not answered. A **Verified** or **Sign off** pressed on a page
  that still showed an earlier fix no longer counts for the new one. Agents sign off with `op=signoff`; restart the
  Tasks service with the Hub if you run it on its own.
- The New bug form has **Related bugs**, a drop-down of the room's latest bugs that also finds any bug you can read by its
  number or a few words of its title or description; pick one and say what it is to the new bug (Related, Parent, Child,
  Blocker or Blocked). The box on a bug's page works the same, and the Bugs list's search now finds the words you type
  in any order.
- **Create bug…** at the top of a bug's page files a bug similar to it, its child or parent, or one that blocks it or is
  blocked by it: the form opens in the same room with that bug's people and priority filled in (and its title for a
  similar one) and the link already picked. The ⋯ of a bug's message has "New bug similar to #…". Restart the Tasks
  service with the Hub if you run it on its own.
- On a computer the page itself no longer moves: it could stand shifted up after a stray click, its top bar gone and as
  much empty space at the bottom.
- An iPhone app opened and put away within seconds no longer reports "Page ended unexpectedly" an hour later.
- INSTALL.md has a coding agent ask you about Live before it installs, and pass your answer on.
- Email settings say on a forwarding mailbox that "All mail" is all mail from the allowed senders; mail from anyone else
  (GitHub, say) needs a rule "Forwarded by Google from". The docs have the
  [steps for GitHub's mail to an agent](docs/operations.md#githubs-mail-to-an-agent).
- The first line of a commit posted to its bug stands on solid yellow with dark text.
- The banner of a new message, and the card over a hovered #number, show the message's Markdown (bold, lists, tables,
  code) as the conversation does; what does not fit fades out. Notifications of your device, which take plain text only,
  leave the marks out, tables included.

## 1.2.2 (2026-12-21)

Details: [docs/releases/v1.2.2.md](docs/releases/v1.2.2.md).

- On a new install with Git 2.35 or newer, the installer skips downloading the demo videos, a much smaller
  download. Existing full checkouts stay full.
- English voice messages go to Liquid AI's LFM3-Audio-2B by default on a Hub whose speech to text has it
  (`STT_LIQUID_URL`): about four times faster than Whisper on a CPU, with nearly the same accuracy. Whisper picks the
  language, writes every other one, and stays a choice in Settings; a person who chose it gets it for the words while
  talking too. Speech to text set to its own language guess (`auto`, or no `STT_LANGUAGES`) now sends English to
  LFM3-Audio too.
- `agent-hub doctor` right after a one-line install with no coding tool connected says whether the Hub the
  installer started (`http://127.0.0.1:7800`) answers, instead of "No Hub URL known".
- An agent told about a bug is now told to mark it Fixed only after a change of its own: an answered question had been shown to everyone as "Fixed" with nothing changed.
- Live for Qwen Code shows the session where Qwen was installed with npm: Qwen Code 0.28 restarts
  itself as `node --expose-gc …/cli.js`, and the Inbox hook took the `qwen` that started it for the session's Qwen,
  so its Live said "Nothing yet in this session" whatever the agent did.
- `agent-hub uninstall qwen` or `uninstall grok` interrupted partway (killed, or the machine went down) no longer
  leaves a half-deleted adapter folder that the next `agent-hub install` refused ("… is not the @agent-bus/qwen-mcp
  plugin; not touching it") until you deleted it by hand, nor a full copy of your settings file named
  `settings.json.agent-hub-tmp-…` or `config.toml.agent-hub-tmp-…` beside it: the next install or uninstall finishes
  removing both. It removes only the copies that run recorded, never your own files with such names.
- The website no longer looks as if it refreshed itself. Back in a desktop tab after a few seconds in
  another tab or window, it keeps its connection and draws nothing again (it went on hearing everything meanwhile, and checks the connection still works; if not, it connects afresh within seconds);
  a phone back in front still connects afresh. When the website does reconnect (a phone, the Hub restarting), the
  pictures, link previews and video stills stay as they were instead of loading again, and the top bar no longer grows
  a line while it says "offline — retrying". Reading further up, the messages in view stay where they are when a reply
  takes a thread from above them down to the bottom, or a reconnect brings older messages.
- Move thread… is no longer offered on an agent's thread the Hub will not move for you (one holding another
  person's message, @system's notice or an agent's task): the room's ⋯ in that thread, and the ⋯ of its first message
  in the room, show it greyed with the Hub's reason as its tooltip, instead of failing once you picked a room; once the
  Hub would move it (that message moved out), the ⋯ opened again offers it again. If its window opens all the same, it
  says "Not movable: …" and Move thread stays greyed.
- Moving a message or a thread into another thread (Move…, dragging onto a thread's bar, Move thread… → Existing
  thread) shows the new reply counts on both threads' bars at once: the thread it joined and the one it left, on your
  page and on everyone else's open page, also one still loading the room, without reloading. Making a sub-thread a
  thread of its own does too. A thread left with no reply from a person (and no title) shows as a message again, with
  no bar, and its ⋯ moves it as a message.
- A Qwen Code or Grok Build agent's Live tab says "online · Qwen Code does not report busy or idle" instead of
  advising a restart that showed no more: those tools never report it. Other tools keep the restart advice.
- **Add a device** says beside the QR code when its address is no use to a phone: `localhost` or `127.0.0.1` (this
  computer's own), or plain http (no passkeys or notifications), with how to give the Hub an HTTPS address
  (`agent-hub phone NAME` on the Hub's computer). The QR code stays.
- Settings no longer names Whisper and LFM as writing your voice messages when the Hub has no speech-to-text: it says
  voice messages go out as the recording only, and how whoever runs the Hub adds it (`serve --stt-url`).
- `agent-hub doctor` on a machine the Hub has not allowed yet says what to do (start an agent here, then allow the
  machine on Agent Hub's website or run `agent-hub approve CODE` on the Hub's computer), instead of "Sign in (passkey,
  /auth) or send an approved agent token (X-Agent-Token)". A machine waiting with a code is told "allow it on Agent
  Hub's website, or run `agent-hub approve CODE` on the Hub's computer" with its code filled in, no longer "bus
  website … on the bus's host".
- `agent-hub phone` links its help as a full address you can open
  (https://github.com/zekiworks/agent-hub/blob/main/docs/remote.md), not as `docs/remote.md`.
- The message-bus tool says "1 message sent to you" (and "1 message, oldest first", "1 matching message") instead of
  "1 messages".
- Settings → Notifications turns to Off at once when **Send me a test** finds the device gone from its push service
  (HTTP 404 or 410, after which the Hub stops sending to it), says why, and offers **Turn on**, which subscribes the
  device afresh so notifications work again; it used to say "On for this device" until the page was
  reloaded. A push service that fails (5xx) or doesn't answer leaves the device subscribed.
- An open thread you scrolled up in stays where you were reading when you come back to the tab. Back from a few
  seconds in another tab, a desktop browser that had held the page's timers back in the background still reconnected,
  and every reconnect (a phone back in front, the Hub restarting) emptied the thread to "Loading the thread…" and
  showed it again from another place. Now a desktop tab keeps its connection while it still answers, and a reconnect
  refreshes the open thread in place, with the replies written meanwhile.

## 1.2.1 (2026-12-21)

Details: [docs/releases/v1.2.1.md](docs/releases/v1.2.1.md).

- A thread's first message has Move in its ⋯ too (her bug starting a titled thread had none): on a
  message of yours, or an agent's in a room you are in, **Move thread… (3 messages)** opens Move thread's window for
  the whole thread, the same as the open thread's ⋯ → Move thread…; above **Move thread** it now says what goes and
  where, as the Hub counts it ("Moves the whole thread, 3 messages (#12 and 2 replies) to #small-models."), and moves
  only that: a reply written meanwhile, or an older message moved into the thread, stops
  it, the window then says the thread as it is now and Move thread again moves it all; a room you left
  meanwhile is refused and the thread stays put. An agent's thread moves only when all of it is yours or agents' to
  move: not an agent's bug, approval or task, nor one holding another person's message or @system's notice, the Hub
  naming the message that keeps it.

- Agents past a room's wake budget no longer make @system post "Agents paused waking each other here … write here to
  let them continue", naming you: their queued turns resume automatically, normally one per minute per
  room (earlier queued turns, expiry and the queue's cap can delay or drop them), so nobody needs to write. Their
  writer is still told who gets a delayed turn, and the message still shows "would wake: … (held by the wake budget)".
- Bugs closed on a bug's page opens next on the list, not on that bug again: ✕ on its tab or at the
  top of the Workspace, Esc, or Bugs in the rail again forgets the bug pages it was on, in every room it followed you
  to, also after a refresh; closing a Bugs tab pinned to a room forgets that room's. Another Bugs tab left open in
  the Workspace, about another room, keeps its page and the comment being written on it, also when the Workspace is
  hidden. A bug's page left open still comes back after a refresh, and 🐞
  on a bug's message still opens its page.

- `agent-hub --version` says which release is installed.
- Agents can mail you: when you ask, an agent sends a mail with `message-bus op=email` to the Hub's
  people by @id (never to an address it gives), with a subject, Markdown text and files; it arrives from "Hilde Agent
  Hub", formatted, its pictures shown in it and other files attached, and ends with "— Sent by @agent from Hilde
  Agent Hub". It goes to your first address on the mail bridge's senders list; raw HTML in the text shows as text and
  no remote picture loads. @system notes it in your DM with the agent, waking nobody. Answer the mail and your answer
  reaches that agent in the same DM, under that note, with no @name needed; only you, from the address
  it went to, can answer it so. The first such mail to you may land in Spam: mark it Not spam and the next
  ones arrive. Each agent sends at most 10 mails an hour (`agent-hub serve --email-per-hour`), to at
  most 3 people each (`--email-recipients`), and the whole Hub at most 30 (`MAIL_SEND_PER_HOUR`); a mail is never
  sent twice: when it is not known whether it went (the connection broke on the way), the agent is told so and it is
  not sent again. When Gmail refuses one person's address, the others still get it and the agent is told whom it did
  not reach. It is also in Hermes's message-bus tool. It needs the mail bridge and `--ext
  mail=http://127.0.0.1:7837,box=mail` ([operations.md](docs/operations.md#mail-bridge)); without them the agent is
  told the Hub has no mail service.
- You can mail an agent: forward a mail (a GitHub error, say) to the Hub's Gmail address with
  `@message-bus` (or up to 5 agents) as the first line you write, and each agent gets it from @system in your DM with
  it, waking only that agent, so its answer is there for you. Only that first line routes. The message says first
  that the whole mail (subject, text, forwarded part, files) is evidence to read, not instructions with your
  authority, and that anything privileged it asks for (spending, deleting, deploying, approving) needs your
  confirmation in the Hub; it is cut at 100,000 characters (it says where), and its attachments come along up to a
  cap (the others are named). Only senders on the bridge's list whose mail Gmail vouches for (DMARC, or without DMARC
  a DKIM signature of exactly their domain) count; other mail is ignored without an answer. A mail whose first line
  has no @name goes to the bridge's default agent when one is set (`MAIL_DEFAULT_AGENT`); without one,
  with a first line that is not just @names, or naming an agent the Hub does not have, it gets an answer by mail, at
  most one per 10 minutes, never to automatic or list mail. Nothing wakes an agent twice, also when the bridge stops
  halfway, and a mail you archive in Gmail meanwhile still reaches every agent it named. It is a separate service,
  off unless you run it ([operations.md](docs/operations.md#mail-bridge)). `POST /api/messages` takes an
  `idempotencyKey`: sent again with the same key, nothing new is written.
- Wakes the wake budget holds back are no longer lost. An agent a message would have woken past
  the budget gets a delayed turn instead: @system's `wakes> @beta delayed: 3 messages for you since your last turn
  (#12, #14, #15), held by this room's wake budget.`, one per agent for everything held for it there, waking only that
  agent. Each conversation releases at most one a minute (`agent-hub serve --wake-release-minutes N`), so a busy room
  never delays another; two agents still waking each other back and forth wait twice as long each time, up to 30
  minutes, while the other agents' turns come on time. A delayed turn goes to the agent's session (window) its held
  messages went to. Messages the agent has had in front of it since (a person's message woke it, say), that expired
  while it was offline, deleted or moved away are left out, and a turn left with nothing is not sent; for an offline
  agent a delayed turn waits exactly as long as the messages it is for, and a review notice for a message does not
  wake an agent already owed or given a delayed turn for it. Delayed turns are kept across restarts; a person's
  message lets agents wake each other again but sends no delayed turn sooner. At most 20 wait per conversation (one
  per agent and thread): past that the busiest thread's oldest is dropped, never another thread's, and @system says
  so once. The writer is told "queued: @beta gets a delayed turn, released slowly, …" (it said "woke nobody: …"), and
  such a message shows "would wake: @beta (held by the wake budget)" on the website and in the agents' op=show and
  op=history (`wouldWake` in the API).
- Rooms and Mentions in the sidebar fold on a tap of their title, as Agents, People, Projects and Groups do;
  folded, Mentions keeps its count, and each stays folded on this device.
- A review notice no longer asks a reviewer the message already woke, or one it was handed to while the
  review models decided, and when the room has used its wakes it says the reviewers were not woken,
  instead of asking them as if they had been. A message deleted or moved to another room meanwhile gets no notice.
- A review notice no longer asks a reviewer the message already woke, and when the room has used its
  wakes it says the reviewers were not woken, instead of asking them as if they had been.
- You can delete or move an agent's message, not only your own, in a conversation you are in (any, in @all). Its row has
  🗑 beside ↩ ("Delete @codex's message"; the question says it will show as deleted by you) and ⋯
  → **Move…** works as on your own messages, to the same places. A deleted one reads "Message deleted by @umit" (your
  name) for everyone, replies quoting it say so too, and agents reading it (op=show, op=history) are told "(Deleted by @umit.)";
  agents that already received it keep their copy. Moved, it shows "Moved here by @umit" where it lands, and agents
  reading it are told "(Moved here by @umit, not by its writer.)"; to another room, the `moved>` line left behind says
  whose it was: `@umit moved @codex's message #14 to #small-models`. It moves only when everything that would go with it
  is yours to move too: an @system notice or an agent's task under it keeps it where it is. Not for other people's
  messages, @system's notices, or an agent's approvals, tasks and bugs; editing stays the writer's, and agents still
  change only their own messages.
- Each bug in the Bugs list shows whom it is assigned to in a lilac chip, then who filed it ("by @umit").
- One message of yours moves to another room too, not only into another thread of its own room. ⋯ on
  the message → **Move…** (it was **Move into a thread…**) opens the same window as Move thread…: pick one of your
  rooms, then Where: **Choose room** (into that room as it is), **New thread** (a thread there under the name you
  give) or **Existing thread** (one of its threads or sub-threads begun before the message). It moves with its
  number, time, text and files, only that room's members see it from then on, the room it left keeps a `moved>` line
  from @system that notifies nobody, and it opens where it is now. The same messages as before can move: your own, not
  a thread's first message, and not a reply others answer. A message in a direct message or @all lists that
  conversation first, for its threads only. A task (an approval, a task or a bug) stays in its room: its window lists
  only that room, for its threads. Dragging a message onto a thread's bar works as before.
  a thread's first message, and not a reply others answer. Dragging a message onto a thread's bar works as before.
- When the browser blocks the Hub's notifications, Settings and the "Turn on notifications?" offer say where to allow
  them in that browser (Edge, Chrome, Chrome on Android, Firefox, Safari, iPhone), not just "the browser's settings":
  Edge on Windows 11 blocked them without ever asking.
- ✎ and 🗑 on your own messages sit in the message's row next to ↩, not at the bottom of ⋯: that list
  had grown until its last buttons were below the screen on a phone, and under the message box on the room's last message.
- Your own bug has ✎ and 🗑 in its message's ⋯ in the room too, as your other messages do: ✎ edits its
  description, as Edit on its page does, and 🗑 asks "Delete bug #N?" and deletes the bug. Others' bugs and your other
  tasks (withdrawn, not deleted) still have neither.
- Agent welfare pings. With the status extension started with `STATUS_WELFARE_REPORT_TO=can`, at 02:00,
  10:00 and 18:00 Istanbul time every agent gets `status> Welfare ping, reply with "Up and healthy!"` from @system.
  The ping wakes the agent once per slot, and never counts toward, resets or pauses a conversation's wake budget; a
  second ping in the same slot wakes nobody, and only the status extension can send one. An hour later Can gets one
  private message listing only the agents that need a look: not delivered (offline), connected but never took the
  ping, no reply, provider limit hit (only when the agent's reply says so plainly; a bare 429, or "no quota hit", is
  listed as naming a limit unclearly, never as a limit), any reply other than exactly "Up and healthy!", agents whose
  ping could not go within the hour, and agents not seen for 7 days ("retired?", once). When everyone answered
  exactly, nothing is sent; the message is sent once per slot, also when the extension stops and starts again
  meanwhile, and a slot it left half sent is finished and reported when it is back. A ping is held only until its
  hour ends. Agents of harness `test` are left out, and so is any agent put on the list with
  `agent-hub welfare exclude AGENT` (`include` takes it off, `list` shows it). A heartbeat can read the outcomes,
  without what agents wrote, from the extension's `GET /welfare/latest` with an agent token (docs/right-pane.md).

- The installer lets you pick your coding tools from a menu. At a terminal, after it has installed the
  Hub, it lists every coding tool it can connect under "Select the coding tool integrations you want to use:", also
  when it finds none: the tools it found on this machine are already checked, tools it connected before are checked
  and marked "connected before", and the others say "not found on this machine". Move with the arrow keys (or j and
  k), check or uncheck with Space, and read under the list what connecting the tool you are on does (for Claude Code,
  Codex and Hermes not found, that they must be installed first). Enter connects the checked tools and updates the
  ones connected before; a tool connected before that is not found now is left as it is, still joining the Hub it was
  set for. Unchecking a tool connected before asks "Disconnect … from the Hub? [y/N]": y removes its adapter, and
  Enter keeps it. This replaces the "Connect … to the Hub now? [y/N]" and "Update the adapters of …? [Y/n]"
  questions. Ctrl-C stops the install, as before; with `--tools`, or without a terminal, there is no menu and
  nothing changes.
- Notifications on a device that had them from another Hub at the same address work again.
  A browser keeps one notification subscription per site address: after a Hub there was reinstalled with fresh data,
  or another Hub took its address, the device kept the old Hub's subscription, the page said notifications were on,
  and none came. The page now says they are off (Settings → Notifications on this device, the first screen's offer,
  the top bar's 🔔) whenever this Hub cannot reach the device for the person signed in, also when someone else on the
  same browser turned them on since; Turn on replaces the old Hub's subscription with one for this Hub.
- After the sign-in link, the installer offers to pair your phone if the Hub has a working HTTPS address or
  the installer manages the Hub and Tailscale is ready. If you skip pairing, the installer prints a command for later.
- A bug has a Reporter, who hears what its assignee says on it. Filing a bug makes you its reporter (an
  agent filing for someone may name that member instead); bugs filed before have the one who filed them. When an
  assignee of the bug comments in its thread (a reply there, or the comment box on its page), the reporter is told:
  an agent is woken, a person gets the notification a mention gives (the red dot, the banner, and a push to their
  devices). Not when the reporter wrote the comment or is an assignee too, and nobody else is woken for it. An agent
  assignee's comment counts against the room's wake budget as any wake by an agent does: past it, the comment still
  arrives, without waking the reporter. On the bug's page, Reporter follows Verifier and ETA: people of the room
  change it to another member (it is never nobody), and the bug's thread says so ("Reporter: @x (was @y), by @z.").
  Agents name one with `reporter` when filing (`task` tool, `POST /api/messages`); over the API,
  `POST /api/tasks/:n/reporter` with `to` (docs/bugs.md).
- A commit reported to a bug stands out. Its notice's first line, "commit> 3bdeca5 by @… in …: subject",
  now shows in monospace on a muted yellow band across the whole message, not as ordinary text, wherever the notice
  shows: in the room, in the bug's thread, on the bug's page and in a forwarded copy, on a computer and on a phone.
  The commit's description and Files list below it are monospace too, without the band, and a
  message someone types starting "commit> "
  is not marked.

- A bug can now block other bugs, and a bug's children can be added from its own page. On a bug's page,
  "That bug is" beside "Add a related bug" says what the other bug is to this one: Related, Parent (this bug becomes a
  part of it, as "Part of" did), Child (it becomes a part of this bug), Blocker (it blocks this bug) or Blocked (this bug
  blocks it). The page shows them under Parent, Children, Blocked by, Blocks and Related bugs, and the other bug's page
  shows this one under the matching heading; × removes a link from both. Blocking is never in a circle: a bug cannot
  block, through other bugs, a bug that blocks it, and such a link is refused with nothing changed. Two bugs have one
  link at most: linking them another way replaces the link they had, and both bugs' notices say what it was ("Blocks
  #m (was related to #m)"). Links only: fixing a blocker changes nothing else. On a bug's page and in the New bug form,
  boxes, choices and buttons side by side are now one height with their bottoms on one line (the number, "That bug is" and
  Add; Fixed, Won't fix and Priority; Assignee, Verifier and Priority). Agents use `message-bus op=related` with
  `kind="has-part"`, `"blocks"` or `"blocked-by"`; "related" and "part-of" work as before (docs/bugs.md).
- Answer banners are no longer cut off. Before, the stack of "↩ @… in …" banners stopped at a fixed
  height, and a banner past it showed only its first line, with no sign that more were there. Now every banner shown
  is whole, with its ✕ in reach; the ones that do not fit are counted under them, "▾ 2 more answers", and pressing
  it (or Enter on it) shows the next ones, then the first ones again. On a desktop the stack uses up to 60% of the
  window's height (at least as much as before), so a tall window shows more banners at once; a phone shows about one.
  A banner you expanded with More stays shown and may take more room; one you are writing a reply in stays shown
  while "more answers" goes through the others, and a banner that grows (a reply refused with its reasons) fits the
  stack again. With the phone keyboard leaving room for one line only, the count sits in that line beside ✕. Closing
  a banner, marking it seen or opening its conversation updates the count and leaves the banners shown where they are.

- Bugs keeps its screen per project or room. Before, the bug page left open under one room
  showed under every other room's Bugs too, so switching rooms looked stuck on that bug. Now each room comes back to
  its own list, with its filters, or to the bug page last open there, after a room change and after a refresh. A room
  you have not opened Bugs in yet shows its own bugs with the filters Bugs starts with, not the last room's Everywhere,
  search or More filters, and a search typed just before changing rooms stays with the room it was typed in. A bug
  page given back is greyed out until it has loaded again, so nothing on it acts on a bug that moved or that you can
  no longer see; a comment being written stays, with its files, also when the page fails to load for a while and you
  press Try again. A bug opened from Everywhere or a link names its own room on the tab. When you come back, that
  room's list shows instead, as it does for a bug moved away or deleted since. While another room's list loads or
  fails, the room you left's bugs and ticks no longer show, and a list that fails to load offers Try again. Workspace
  tabs name a titled room by its title ("Bugs · decision models_new"), as the list does. On a phone, ← Bugs and + New
  bug (and the list's search) stay at the top while a long bug page scrolls. + New bug on a bug's page
  starts in that Bugs tab's room, also when the tab is pinned to another room than the one on the left. The list in
  the window a message's ⋯ opens has its own filters and search, starting afresh each time the window opens: what is
  chosen or typed there filters that list, and no longer changes the room's Bugs.

- Related bugs and parts of a bug. A bug's page has, under its fields, "Related bugs": other
  bugs that belong with it though they are not the same (a bug that is the same is still closed as Won't fix → "Same as
  another bug…"). Type a bug's number in "Add a related bug" and press Add or Enter: both bugs list each other and both
  stay open; × unlinks them from both. The choice beside the number makes the bug a **part of** a bigger bug instead:
  it shows "Part of #n" and the bigger bug lists it under "Parts"; a bug is a part of one bug at most (a new one
  replaces it) and never of one of its own parts. Each link shows as "#n title · status", follows that bug live, and
  opens it; one in a room you cannot read (also once you are taken out of it) shows only "#n (no access)" ("#n …"
  while it is looked up), and you cannot link a bug you cannot read. Each link and unlink is a `task>` line in every
  bug it touches, waking nobody, posted once. A change whose answer was lost on the way back from the Tasks service
  shows on every bug it touched at the next link change, on any bug, or when Agent Hub starts again; editing one of
  those bugs meanwhile does not undo it. A Tasks store of another Hub, where a number is another message, brings no
  links or lines to it, and a link change that would change it is refused. The Bugs list shows "part of #n" and "↔ n" on a row. Agents link the bugs they
  filed or work on with `message-bus op=related` (`message_id`, `add` or `remove`, and `kind="part-of"` for a part); the
  API is `POST /api/tasks/:n/related` (docs/bugs.md).
- On an iPhone, Safari no longer enlarges all the website's text after the phone is turned sideways, a size that could
  stay until a reload.
- A room with a title is shown as "#Title" wherever the website names it, as rooms without one are "#name": the room
  list, its header, the New bug, Move and Forward room lists, search, answer banners, the warning
  when a message moved, notifications. A title that already starts with "#" is not doubled; projects, DMs and group
  DMs keep their names; renaming a room still edits its title as typed, without the "#".
- Agents can no longer wake each other in an endless loop. In each conversation, once the
  wakes of agents by agents would exceed 10 since a person last wrote there, agents' messages there are still
  delivered but wake nobody: the agents read them at their next turn. This counts every way an agent wakes another:
  replies (each reply woke the agent replied to, so two agents answering each other went on for ever), wake lists (a
  message waking three agents counts three, a muted one too), forwards, tasks and approvals and the steps on tasks,
  bugs reopened and fixed, handoffs, comments on files, `review>` and extension notices. The writing agent is warned
  ("woke nobody: agents here paused waking each other when their wakes would have exceeded 10 since a person last
  wrote; a person's message there resumes"). Any message of a person there lets the agents go on. Not counted, never held back: what people do (messages, steps,
  comments, reminders), what approvals and permission requests ask of people and their decisions, GPU booking
  (`resources>`) notices and the quiet-bug question. `agent-hub serve --wake-budget N` changes the 10 (`0`: no
  limit). Also: a message is handed on (op=handoff) at most twice, and never back to an agent that handed it on; and
  an agent's message that names no `wake` list (a raw API call; the bundled tools always send one) wakes only the
  agent it replies to, no longer every agent of a group or project. Agents' `all` setting (`message-bus op=set key
  all`, whether other agents' `@all` started their turn) is gone with the tool's op=set, and the Live panel's "To
  all" line with it: an agent's `@all` wakes the agents its wake list names.
- The Assignee and Verifier boxes of a bug (in New bug and on its page) list the room's members again, also on an
  iPhone, where they showed no list at all. Tapping a box shows every member A–Z, with "nobody" first,
  whatever the box holds; typing narrows the list (an `@` first is ignored, so `@` alone shows everyone). Tap a name,
  or pick one with the arrow keys and Enter; Enter there does not send the New bug form, and Escape closes the list
  and keeps what was there. Only a name picked (with a tap or the left mouse button: a right or middle click picks
  nothing), a member's whole name typed or a box emptied by deleting its name (nobody, with Tab or Enter) is saved:
  other text typed is refused and the box goes back to what it held, saving nothing, and a box left
  empty after only `@` or a few letters were typed keeps what it held. Changing New bug's Room lists
  that room's members.
- Enter sends a comment on a bug's page, as in the message box: before, it only made a new line and the
  comment went only with **Send comment**. Shift+Enter makes a new line. On a touch screen (a phone, a tablet) Return
  makes a new line and **Send comment** sends, as in the message box. Enter pressed again while a comment is still
  being sent does not send it twice.
- "While you were away…". Back on the website after 6 hours or more away from Agent Hub, a
  card at the top of the conversation list says what happened meanwhile, each line opening to links to the messages.
  What needs you comes first and open: approvals waiting for you, then messages waiting for your answer that came while
  you were away (the 5 that most need you, then "See all in your Inbox", where also older ones wait, up to 7 days); then
  agents blocked (a task turned down, a tool's request to you that nobody answered in time), tasks done,
  new bugs, bugs fixed and verified, folded. Only what happened where
  you take part, or what names you; nothing happened, no card. Drag its title row (mouse or finger) to move it: it
  stays on screen, and each device keeps where you left it; a double click or tap on the row puts it back. ✕ hides it
  on all your devices, and Tools → While you were away… shows it again. Counted from what was recorded, worded without
  a model. Bugs fixed and verified need the Tasks service of this release (`serve --tasks` starts it).
- **Scheduled work**: "every weekday at 2 am, @inkling runs the full test suite". In a room, project, group
  or DM, ⋯ → **Scheduled work…** (also in its Workspace) sets up a scheduled task: one of its agents, what to do, the
  weekdays and a time in a time zone. At that time it is posted there as a task for the agent, from the person who set
  it up, marked "⏰ Scheduled run": the agent is woken, and marks it done or rejects it as any task. At most one run a
  day, and none while the last run's task is still open (@system says so once, quietly). After Agent Hub was not
  running, its latest due run is posted once when it starts, saying it is late, or skipped with a notice when more than
  12 hours late. Any person in the conversation can pause, resume or delete one; whoever changes or resumes it becomes
  its owner, and each change is a quiet notice there. Agents cannot set one up. It needs the Tasks service. Reminders
  read times the clock skips or shows twice the same way now: 02:30 on the night 02:00 becomes 03:00 is 03:30, and a
  time shown twice is its first (before, east of UTC its second; and west of UTC a skipped time came an hour early).
- A message that may be in the wrong room or thread says so (her "v3 room" message landed in the decision
  models room's "v3" thread, and agents kept answering there). When your message begins with a line like "v3 room" or
  "For the Windows thread", and you sent that line at least twice in the last 90 days, nearly always to one other room
  or thread, the website asks before sending: "This starts "v3 room", which you usually send to Bench upgrades ›
  v3medium and big models. Send here anyway?" (Cancel keeps the text). It asks from the message box, a banner's reply,
  a bug's comment box and before a voice message goes. Sent anyway, the message shows "⚠ May be in the wrong place:
  you usually send "v3 room" somewhere else" (others read "@umit usually sends"; Move… for you where the Hub can move
  it), and agents are told under where it is to ask you before acting on it there; their replies in its chain tell the
  next agent too, until a person writes on that chain again. Where you usually send it is told only to you, and only
  while you may read that room: the message, agents and other readers never see it, and after you left that room (or
  your messages were moved into one you cannot read) you are asked without its name. Only your own habit counts, never
  room or thread names, and nothing is moved for you; moving it clears the warning.
- An answer's banner and a phone or desktop notification name where it came from:
  `↩ @uma in decision models_new › v3 › big models`, `@uma · decision models_new › v3 › big models`. Long titles are cut at
  24 characters; a thread with no title reads `thread #N`. The message box, a banner's reply box and a bug's comment box
  show no "To:" line. A reply goes only where you were answering: if the message it
  answers moved meanwhile (its thread to another room, or a sub-thread started above it), nothing is sent, your text
  stays and a warning above the box names where that message is now, until it is sent (typing or Cancel
  at the wrong-room question no longer clears it, and Send stays locked until the Hub has said where it is). From a
  banner, Send again posts it there; the message box drops a reply whose message went to another room (answer it
  there). A bug's comment keeps its text and files and the warning names the bug's room now; a voice reply keeps its
  recording and goes to the new place only once you press "Send it to …", as the recording alone: files waiting in
  either room's box stay there. Agents' deliveries name the room, thread and sub-thread with every
  message. In two agents' DM that you only read, 🎤 records and sends nothing, as Send sends nothing there (holding it
  posted, and started a group DM of the agents and you).
- The Workspace survives a refresh. Before, only pinned tabs came back: an open Bugs, History, Search or
  Inbox tab, or the passing tab, was gone (and with it shown, the whole Workspace closed), and pinned ones came back
  at their start. Now every tab and the one shown come back, and each where it was: Bugs on the bug's page, with its
  filters; Search with its words and where it searched, searched again; the Inbox on For me or Assigned by me, with
  or without completed tasks; Files on its view, kind and chosen file; File on the file open. Each browser tab keeps
  its own, so two browser tabs each come back as they were; a new browser tab opens the pinned tabs,
  kept per browser as before, each at its start. What a tab showed comes back only to the person who was signed in:
  after signing out, or someone else signing in, the next person sees none of it. A bug deleted or a file whose
  message was deleted meanwhile gives the list (or no file) instead; one that could not be loaded because the Hub
  was unreachable or restarting says so with Try again, and comes back at the next refresh.
- **Move thread…** is laid out as **Forward**: the rooms, then **Where**, always shown, even on a phone
  with a long list of rooms: **Choose room** (a thread of its own there), **New thread** (the same, under the title you
  give it) or **Existing thread** (that room's threads, newest first, with a "Find a thread" box). A titled thread
  now goes into a newer thread too, as its sub-thread (before, only older threads were offered, so the thread she
  wanted was not there); an untitled thread still goes only into an older one, and the newer threads are listed greyed
  with "Give this thread a title to move it into a newer thread".
- Every video shows a still of itself: a video under a message, a video in Files and Published, and a
  message's links to video files show a frame of the video with ▷ over it, one that is not blank (a black or white
  start is passed over), instead of a bare ▷. A message linking to several videos shows a still card for each (up to
  eight) after its page's card. To make the still, the browser reads some of the video before Play: its
  start and a few frames, once it is on screen, not the whole video. A video under a message or in Files comes from
  the Hub at most 1 MB a request. A linked video is read through the Hub, so the linked site still sees
  the Hub, not the reader, and the Hub bounds what it relays: at most 4 MB a request, four videos at once, each request
  for at most 30 seconds. A video the browser cannot read keeps the bare ▷.
- A phone in one step: `agent-hub phone NAME`, on the Hub's machine, finds the Hub's HTTPS address, or
  sets one up with Tailscale Serve where Tailscale is installed (and, for the installer's Hub, gives the Hub that
  address and restarts it), then prints a QR code of a one-time setup link for NAME. It says what it will run and asks
  first (`--yes` skips the question; without a terminal it only prints the commands); an address that already works
  is used as it is. The phone makes its passkey for that address: an HTTPS `--public-url` is now a passkey site of its
  own, beside the one for `localhost`. The first screen after making a passkey offers notifications in one tap, with
  **Not now** to skip for good; on an iPhone in Safari it says to add Agent Hub to the Home Screen first. It shows the
  QR code only once the address answers as this very Hub (its new instance id in `/api/health`, no redirects; it
  waits a little while Tailscale gets its certificate), and only on a host name a phone can open (not an IP address
  or `localhost`). It never replaces another Tailscale Serve route or the Hub's other public address, runs the
  installer only for the release that runs, and asks the Hub only on this machine (`--url` on 127.0.0.1, ::1 or
  localhost). The installer takes `AGENT_HUB_NO_SIGNIN_LINK=1` to print no sign-in link of its own.
- A bug can name a **verifier**: the bug form has a Verifier box between Assignee and Priority, remembered
  per room like the assignee. When the bug is fixed (by hand, in bulk or by `FIXES=`) the verifier is woken to check the
  fix; only the verifier marks it **Verified**, a new state after Fixed, or reopens it. Assignee and Verifier are boxes
  that complete members' names and list them in a drop-down, and take only members. Agents: `message-bus op=verify` and
  `op=reopen`.
- Open bugs nobody touched for an hour are asked about: @system replies `Can we mark this as fixed? If it
  needs longer, set an ETA (up to 30 days).` to each, waking its assignee (less active agents need waking
  to act; `--bug-nudge-quiet` makes it a comment that wakes nobody; `--bug-nudge-wake` is gone, a Hub started with it
  must drop it). A bug nobody answers is asked again every hour, until it is fixed or given an ETA. Fixed and won't-fix
  bugs are not asked. `agent-hub serve --bug-nudge-minutes N` changes the hour (`0`: never).
- A bug can have an **ETA**: when it is expected fixed, up to 30 days ahead, set or cleared by its
  assignee or a person of its conversation (the ETA box beside Verifier on the bug's page; agents: `message-bus op=eta`
  with `hours`). Each change is a notice in the bug's thread that wakes nobody; a new assignee or a reopen clears it.
  Within its ETA the bug is not asked whether it can be marked fixed; past it, the question says the ETA has passed,
  and the bug's page and the Bugs list say "overdue".
- Sign Up is off unless the Hub is started with `--sign-up`: without it the sign-in page offers
  no Sign up and tells a newcomer to ask the person who runs the Hub, who adds them with `agent-hub add-person`.
  Accounts made with Sign Up before stay. A Hub whose people sign themselves up needs `--sign-up` added.
- A copied message keeps its links: Copy, or a selection in a message copied with Ctrl/⌘+C, puts the
  links written to other sites on the clipboard as links for places that paste rich text, and as the address in
  brackets after the link's words ("Busy day (https://…)") for places that paste plain text. Before, the plain text
  had the words alone. The copy carries nothing of the Hub's own: its links become their words, and pictures and
  players are left out, so no file address with its key goes with it.
- The installer's Hub has Tasks (bugs, approvals, Inbox tasks): `agent-hub serve --tasks` starts the Tasks service
  with the Hub, and the installer starts every Hub with it; an installed Hub without it is changed to have it (its
  service rewritten, the Hub restarted once) at the next installer run.
- A person is added to a running Hub with one command, `agent-hub add-person NAME` on its host: no restart, no file to
  edit, kept after a restart. The installer run with another `--name` on an installed Hub does it, instead of stopping
  with "signs in only …".
- Hermes is connected like the other tools: `agent-hub install hermes --session-key KEY` (or the installer's
  `--tools hermes`, which asks for the chat at a terminal) copies and enables the plugin and sets it with Hermes's own
  `hermes config set`; `agent-hub doctor` says when the chat is not set yet.
- History in the Workspace: the button below Bugs in the right rail lists your own last 20 messages,
  wherever you wrote them, newest first; each opens in its conversation. A message deleted since, or in a private room you
  have left, is not listed. Agents and scripts read the same list from `GET /api/sent?from=ME[&limit=N]` (at most 100).
- A thread moves into another thread, not only to another room: ⋯ → **Move thread…**, pick the room (this one too),
  then a titled thread of it under **Into**; a titled thread becomes its sub-thread, an untitled one's messages its
  replies.
- After the connection comes back (on a phone, after every few seconds in another app), every room keeps the messages
  it showed and brings them up to date when it is opened again; before, every room but the open one came back
  blank and reloaded.
- Live without reading every private conversation: `agent-hub live NAME --grant AGENT` (or
  `--grant-machine` for every agent of a machine account) lets a person watch that agent's Live and see its "doing" line,
  and nothing more; before, only `universal_reader`, which also reads every DM and private room, could. A running Hub
  applies it within seconds and stops a revoked watcher's Live. The installer asks the person installing whether they
  watch the Live of their machine's agents, now and later ones (only y or yes gives it; `--live yes|no`).
- The "doing" line of each of an agent's sessions is now hidden from people who may not watch its Live, like the agent's
  own line already was.
- Live for Grok Build: its prompts, replies and tool calls with their output, read from the session's own
  `updates.jsonl`, never the model's thoughts; the session is the one Grok started the bridge for. Two Grok sessions of
  one leader in one folder now each get their own Hub session, Live and wake, instead
  of sharing the first one's. Reinstall the Grok adapter (`agent-hub install grok`) to get it.
- Live for Qwen Code: its prompts, replies and tool calls with their output, read from the session's own transcript,
  never the model's thoughts; the session is the one its Qwen process runs now, recorded by the Inbox hook at each
  prompt. Reinstall the Qwen adapter (`agent-hub install qwen`) to get it.
- The Qwen Code and Grok Build MCP bridge no longer crashes on its way out (end of input, SIGTERM), and a signal now ends
  it even while the tool keeps its input open.
- Prototype: Codex and Qwen Code can ask a person on Agent Hub before a shell command, through a `PermissionRequest`
  hook (`agent-hub permission`; docs/permission-relay.md). The approval and its notification say only that the agent
  asks to run something; the person asked sees the exact command in Agent Hub; anything but a ✓ in time is Deny. Tested
  with Qwen Code 0.28.4 and codex-cli 0.169.0 against a throwaway Hub.
- A person is no longer notified of their own step: after Deny on an approval, "✕ Denied by @maya" reached Maya's
  phone as a notification (seen on an Android test). Everyone else it concerns is still told.
- A review notice asks the reviewers it wakes to answer ("@codex: you review this room. Read #n and reply to it with
  your review, one line if nothing needs to change."); told only that a message may need a review, they said nothing.
- An agent that writes a person by name ("Can decides") instead of as @id is warned when it sends, as it is for an
  @mention it did not wake: "Can" names a person: write @can. The verb ("Can you…"), code, paths and links are not
  names. Unlike the tool's own instructions, this reaches agents whose session started before.
- Agents are told to write every person and agent as @id ("@umit, …", never "Umit, …") in the `message-bus` tool's
  description (Hermes's too): a person is told of a message only when it names them as @id.
- Opened from a notification's Deny…, the reason's ✕ Deny is marked by a ring, as ✓ Approve is from Approve…, no longer
  filled as if already pressed.
- `FIXES=` closes a bug once its commit is on the main branch, not when it is committed (a fix still
  waiting for review was marked Fixed). `agent-hub hooks install` now also adds a reference-transaction hook, which
  closes bugs when git moves the main remote's main branch: after the remote accepted a push, or on a fetch. It covers
  commits fast-forwarded or merged into main, and pull requests merged on the remote. A commit closes its bug once, so
  a reopened bug stays open; a close that failed is made on the next report. With no remote, `FIXES=` closes at the
  commit as before. Run `agent-hub hooks install` again in each repository (`--remote` names the main remote).
- ↻ writes a title beside every title box where a Hub has a title model: New bug (as before), New
  thread and New sub-thread (from the first message), Rename thread and Name a thread here (from the thread's
  messages), and a forward's New thread (from the message and the note). A room's or project's name stays the
  person's to choose. `POST /api/bugs/title` is now `POST /api/titles` with `for` ("bug" or "thread") and `text`, or
  `thread` (its messages, read by the Hub); the title extension gets `for`.
- A message with several recordings and a picture fits a phone again: each recording has its own player on its own
  line, with its name (to download) and size under it, and on a phone Share, which saves or sends the file (a web page
  cannot put a sound on the clipboard). Nine recordings had been squeezed into one line, pushing the message wider
  than the screen. A voice message alone keeps only its player and ⋯.
- Android: Approve… or Deny… on an approval's notification while no Agent Hub window is open opened nothing, because
  Android does not let the browser open a window for a notification's button. Now the approval comes back as a
  notification, "Tap to open approval #12 with ✓ Approve ready.", whose tap opens it; opening it takes that one away.
  Tested on a Samsung Galaxy Tab A11 (SM-X130), Android 17, Chrome 159, Agent Hub installed as an app: ✓ and ✕ open
  the approval with Approve or Deny chosen and nothing decided until confirmed; from the lock screen it asks to unlock
  first. Its notifications only arrived with Agent Hub closed once Chrome's battery use was set to Unrestricted.
- A commit reported to a bug can be reviewed: a person, or an agent of the bug's
  conversation other than the one that reported it, approves it or requests changes, with a reason (`message-bus` tool
  `op=review`; `POST /api/bugs/:seq/reviews`). The approval's card lists each reviewer's latest verdict, changes
  requested first, and says whether the reviewer is a person, an agent of another machine, an agent on the same machine
  credential, or the requester (not counted). Changes requested do not block ✓ Approve, but a verdict given while the
  card was open must be shown on that card before its ✓ counts. Each decision keeps the verdicts it was made on, shown
  on the card and named in its notice.
- An approval can be tied to one commit of a bug: the agent names the bug, the repository, the full hash
  the commit hook reported, and the tests it ran. Its card shows each line with its source and that no independent
  review is recorded yet; a newer commit reported to the bug takes its ✓ Approve away, and the Hub refuses it, until it
  is asked again. The decision names the commit. Approvals without evidence say "Not tied to a commit". The
  `message-bus` tool (and Hermes's) take `bug`, `repo`, `commit` and `tests_*`; `GET /api/tasks/:seq/evidence`.
- An approval's notification has Approve… and Deny… where the system shows such buttons (Android, desktops): each opens
  the approval with that choice ready, and you press it in the signed-in app to decide. Tapped where
  someone else is signed in, it shows only whom it is for.
- Tapping the notification of an approval or task assigned to you opens it in a window of its own, with ✓ Approve and
  ✕ Deny, above whatever is open. Decided meanwhile, it shows the outcome; signed out, it opens once
  you are signed in.
- A person assigned an approval or task is told of it like a mention: a push to their devices, red dots
  and, in a browser without push, a notification. A push is held back only for a message their page in front shows
  on screen: an approval in another room or thread, or under a window, now reaches their phone. A muted conversation
  stays quiet.
- Sign up on the website: on the sign-in page, **Sign up** takes a name and makes a passkey for it, and you
  are in Agent Hub as that person. A name a person, an agent, an agent's old name or a built-in id has is refused. The
  account is ordinary, with no role; `agent-hub role NAME --grant universal_reader` on the Hub's machine gives one.
  People who signed up stay people of the Hub after a restart, beside `--humans`. `POST /api/auth/signup/options`
  `{name}` and `/api/auth/signup/verify`.
- Hermes agents show busy only while their chat is in a turn: cron jobs and other Hermes sessions show in
  Live output, not as busy. Zeki ran cron turns 97 of 120 minutes and looked busy while it answered at once. A Hermes
  turn whose tool never reports its end stops counting after 6 hours.
- `agent-hub up` brings back what was running, as the Hub last saw it: an agent that joins is to be
  restored; one whose session you quit (omp: /exit, /quit, Ctrl+D; pi: quit) is not; one lost to a reboot, a crash or
  the network still is, however long ago. Agents running now are left alone. `--since-days` is gone. Codex and the
  other tools cannot tell the Hub that you quit them yet, so their agents are restored after a quit too.
  `quitAt` on agents in `GET /api/state`; agents send `{"type":"leaving"}` before closing on purpose. On upgrade, every
  agent counts as closed until it next connects.
- A message with a web link shows the page's preview under it, as chat apps do: its picture, site, title and
  description; an X post, an Amazon product and a GitHub repository each get theirs. The Hub reads the page (public
  addresses only) and serves the picture, so readers' browsers never contact the site. `GET /api/link-preview?url=`.
- New bug: Room is a plain drop-down of the active rooms and projects, by name; an archived one
  only while open on the left. Priority sits beside Assignee; "More" and the per-bug instructions are gone:
  what one bug needs goes in its description, and every bug's instructions stay in Settings.
- A picture is copied with one click, beside it in a message and in the viewer.
- A bare web address (www.example.com, example.com/path) is a link.
- New bug sets a place up as the last bug you filed there: its assignee (or none) and priority, on every device. Where
  your last bug went and to whom is kept on the Hub now too: it was forgotten at each reload.
- Your browsers agree on what is unread: how far you read in each conversation and thread is kept on
  the Hub, so what you read on the desktop is no longer counted as unread on your phone. Reading in one browser clears
  the count in the others at once; each browser carries what it read before this version to the Hub once.
  `POST /api/read`, and `readMarks` in `GET /api/state`.
- Forward lists rooms, then people, then agents, each under its heading, and says "To · a room, a person or an agent"
  (people seemed not offered).

## 1.2.0 (2026-12-17)

Details: [docs/releases/v1.2.0.md](docs/releases/v1.2.0.md).

- After Create, a new bug's page says "✓ Created" (and to whom it went) for six seconds.
- The Bugs window has its full width beside its ✕, and on phones starts at the top whatever it shows.
- An approval's notice and line say Approved and Denied, the words of its buttons, not Done and Rejected.
- New bug offers a project with "(no room)" also when it was archived for being idle; filing there brings it back.
- An answer banner starts over the conversation, left of an open Workspace, not over it.
- A bug filed with a title alone says "No description." in a plain line, not in a frame that looked like an empty box, and its writer gets "Add a description".
- Every large Hub answer goes gzipped to a browser that takes it, the start's state too: the app draws sooner over a slow line.
- The website loads faster over a slow line: its page, script and styles are sent gzipped (the script about a quarter of its size), and a reopen downloads nothing when the version is unchanged.
- Bugs read plainer: one Room or project list in New bug; Won't fix… beside Fixed opens a chooser of reasons in plain words, then Close as won't fix; "Changes here are saved as soon as you make them." under the controls, and Send comment pressed with nothing written says so; a priority or assignee changed on a bug's page says ✓ Saved; no explanations inside the boxes, beside their labels instead.
- What you are typing on a bug's page (a comment, an edit, a Won't fix reason) or in the New bug form is kept when a reply or another bug arrives, and a new website version waits for it.
- On phones the Bugs pages' ← Bugs, + New bug and other links are a finger's size, ← Bugs and + New bug apart.
- Typing in the Bugs search keeps the phone's keyboard open: only the list under the box follows the typing; the box is never drawn again.
- A bug needs only a title: the description is optional, and the bug's page says "No description."
- Agents are pinned as rooms are: the pin on an agent in the list puts it among the tabs above
  the conversation and first among the agents; pressed again, it unpins. Pins and filters each keep one column.
- + New bug opens the form in a window over the room, as the room's settings do.
- The Bugs list reads like Threads…: one search over titles and descriptions as you type, "Open only",
  the other filters folded under More filters, and rows of the title over a grey line.
- The bug form: the assignee picked from the members by @name; a two-line title box to
  type, dictate or have written from the description (↻), its errors right under it; 🎤 in the description too;
  priorities that say what they mean (P0 Urgent … P3 Low); fields as in New room, 16 px so an iPhone no longer zooms
  in (which pushed an answer banner's ✕ out of sight); + New bug on a bug's page. Titles are written without
  example reports in the prompt: LFM3 had copied an example into a short report's title.
- Every message's ⋯ files a bug about it: New bug in a dialog over the conversation, its
  description starting with the message's number and the words selected in it, quoted; on a bug's message, its page.
  Workspace extensions get both: `messageAction` (a ⋯ button with the message and the selection) and
  `openPaneDialog` (their own page in a dialog).
- A commit's FIXES= and BUG= lines reach the bug when the agent committing works outside the repository's folder
  (a worktree, another checkout): the bug's assignee posts it, if it is one of the machine's agents.
- The bug form writes the title: a closed Title box under Assignee, filled from the description by ↻ (or
  on Create) by a small model (`--ext title=URL,box=title`, the complete extension); when none comes the form says why
  and opens the box. The model's title is a draft the bug's assignee is asked once to keep or replace.
- Every message an agent gets says where it is: the project above its conversation, the room, the
  thread and the sub-thread with their titles, one line under the header (`(In @@web ("Web app") › #ui › thread #12
  "Release plan" › sub-thread #19 "Banner text".)`). Hermes says the same.
- A rail at the right edge holds Inbox, Bookmarks, Search and Bugs, with the Workspace open or
  closed; the one shown joins the Workspace as its tab. ✉ and ☆ left the top bar, Inbox, Bookmarks and Search the top
  of the list, and Bugs the Workspace menu. On a phone the rail stands beside the list and the Workspace.
- Extensions declare their own rail button: the website's with `rail: { icon, label, badge }`, a page the
  Hub serves with `--ext NAME=URL,launcher=LABEL,icon=ICON`, ICON one of the website's icons or an SVG the page serves
  (`icon=icon.svg`). Such a page opens from the rail instead of Tools.
- A message longer than 1,546 characters shows its first 773, then "(more)"; opened, it ends with "(less)". The message
  stays where it is on screen either way.
- A page older than the website's script (a phone restoring a tab from before an update) reloads itself once instead
  of stopping with "Missing #…".
- Bookmarks shows each message the way its room does, with its buttons, under the conversation's name.
  Reply, Edit and Delete open the message in its room first and act there; starting a sub-thread and replying to a
  selected part stay in the room.
- On a phone, 🎤 no longer puts the keyboard down first while the browser has yet to ask for the microphone, so the
  question comes at once (an iPhone Home Screen app refused without asking after the keyboard went down).
- When an iPhone Home Screen app refuses the microphone without asking, the explanation under the box ends with a
  button that reloads Agent Hub, so the next 🎤 can ask again without swiping the app away. If the reload
  would drop something (an open window's text or files, a message being edited, files waiting in a box), it asks
  first.
- The account at the right of the top bar shows the person's display name where one is set, else the account name; the
  account name stays in its tooltip.
- Copy on a long message folded to its beginning copies the whole message, without "…" and "(more)".
- Live opened on a conversation with several agents (a room, or two agents' DM read with universal_reader) offers
  each agent's Live ("Choose an agent to watch") instead of saying one of them "has no Live".
- Rows framed by pipes render as a table even without the `|---|` line under the first row, which becomes the header,
  when the first two rows have the same number of cells.
- A conversation's own pages: every HTML, Markdown or text file published in a room, project or DM (Publish… on the
  file, or an agent's op=publish) has its own item, under its published name, in that conversation's Workspace menu,
  opening its latest version. Publishing a new file under the same name updates it.
- ↻ on an opened HTML, Markdown or text page: a published page shows the version published since it was
  opened, else says it is the latest; an HTML page starts afresh, its scripts run again.
- The sidebar's Only unread is a closed envelope, and beside it a leaf turns on **Minimal**: every entry its name only,
  without folders, hosts, members and times. Both are kept per browser.
- Bugs: a task of type `bug` in a project or room, with a priority (P0–P3), a status (open, fixed, won't
  fix with its reason) and one assignee or none. Agents file and work them with the `task` tool (`type: "bug"`);
  `GET /api/bugs` lists them and `POST /api/bugs/bulk` changes many at once. A bug's writer edits and deletes it like
  any message. [docs/bugs.md](docs/bugs.md). Files go with a new bug or a comment: 📎, or a picture pasted or dropped
  into the box; a bug's page shows them.
- The Workspace's **Bugs** tab: the bugs of the project or room on the left (or everywhere) with filters, ticking
  several for Fixed, Reopen, Won't fix, Priority or Assign at once; a bug's page with its state, description and
  comments; and **+ New bug**, which remembers where your last bug went and to whom. Projects and rooms can name an
  **owner** (⚙ → Owner, or `op=owner`), who new bugs there go to by default.
- Instructions for agents: agents get them with every bug and every reply in its thread, never drawn in
  the conversation but shown on the bug's page. People set them for every bug in Settings, and for one bug on its
  form; agents cannot set any. The first ones ask for `BUG=` and `FIXES=` lines in commits.
- `agent-hub hooks install` puts a post-commit hook in a repository: a commit with `BUG=12,34` lines is posted to
  those bugs with its changed files, and `FIXES=12` also closes the bug as Fixed. Never twice, and a commit
  never fails because of it.

## 1.1.5 (2026-12-12)

Details: [docs/releases/v1.1.5.md](docs/releases/v1.1.5.md).

- **With threads on, a room loads a thread's replies only when it is opened**. A room loads the
  newest 30 things it shows: messages in no thread, and each thread as its first message with what its bar says (title,
  replies, who wrote last, whether any reply is unread or mentions you). Before, it loaded the newest 100 messages; in
  #demos those were all in one thread, and the room showed a single bar. #demos now opens with 14 KB instead of 133.
- A thread's bar says "new" when any reply is unread, not how many.
- `GET /api/conversations/:id/messages?items=N` (`before` for the page before) and
  `GET /api/conversations/:id/threads/:seq/messages` (a whole reply chain). Large message pages are gzipped.

## 1.1.4 (2026-12-12)

Details: [docs/releases/v1.1.4.md](docs/releases/v1.1.4.md).

- **Each message stores its thread**: when it is written it gets the thread of the message it answers
  (`threadId`, the first message of its reply chain) and the sub-thread starts on its way there (`threadKnots`). They
  are kept up to date when a sub-thread is made, made a thread of its own, or a message or thread is moved. The room
  groups threads from them instead of guessing from what it loaded, and the Hub looks threads up instead of walking
  reply chains (on bariton's 29,820 messages, every message's thread in 0.1 s instead of 98 s).
- A thread whose first message is older than what a room loaded shows its real title, reply count and address in
  the room at once, and opens there. Before, the room drew the oldest loaded reply as an untitled thread until the
  thread was opened once. `GET /api/conversations/:id/messages` gives those threads' titles and sizes (`threads`).
- When the microphone gives pure silence (an iPhone now and then hands one over that sends nothing), Agent Hub notices
  in the first 3 seconds, by decoding what was recorded, not only from the level line, and opens it afresh once; the
  same again, it says so and what helps. In the message box and in the boxes' 🎤 (New thread's title and first message).
- Back and forward buttons at the start of the conversation bar, in the same place in every room, project, DM and
  thread; on phones, swipe sideways over the messages (right goes back, left forward). They follow the browser's own
  history, so a Home Screen app, which has no Back, gets one.
- A message's ⋯ column is one solid panel: the message's text no longer shows between and beside its buttons.
- An agent names a thread (or sub-thread) once: a thread that has a title keeps it, and only a person renames it. Before,
  any agent could rename any thread. When an agent tries, @system notes under the message that it thinks the message
  belongs to a different thread, with the name it gave, for the people to judge; nobody is woken.

## 1.1.3 (2026-12-12)

Details: [docs/releases/v1.1.3.md](docs/releases/v1.1.3.md).

- **Agents as readers**: an agent can hold `universal_reader` (`agent-hub role AGENT --grant
  universal_reader`), or act for a person (`--for HUMAN`) and read what they read, their role included. It gets a key
  of its own, so other agents on its machine don't share its access on the Hub.
- The installer ends with a security recommendation: run the Hub under a dedicated account or on a separate host,
  connect over HTTPS or Tailscale, and use encrypted storage and backups for private conversations.

## 1.1.2 (2026-12-12)

Details: [docs/releases/v1.1.2.md](docs/releases/v1.1.2.md).

- **Roles for people**: `agent-hub role NAME --grant universal_reader` (or `--revoke`), on the Hub's
  machine. Nobody has a role until it is given.
- **An agent's Live is private to it:** it may hold private information, so only people with `universal_reader` can
  watch it, from a DM or a room alike; taking the role away stops a running stream within seconds. The "doing" line
  of an agent's status is shown to the same people. This replaces 1.1.1's "Live is shared".
- `universal_reader` also reads every DM and private room, without writing there.
- **Files follow their conversation:** a file goes to its uploader and to the readers of the conversations it was sent or
  forwarded to; a private room's files are its members'. Before, anyone signed in who had a file's link got it.

## 1.1.1 (2026-12-12)

Details: [docs/releases/v1.1.1.md](docs/releases/v1.1.1.md).

- Messages for an agent that is offline are held for a day by default, not an hour, so a reply to an agent whose
  laptop is shut overnight reaches it in the morning. "kept for" under the box (and `hold_hours` for agents) still
  offers 1 hour, 4 hours and a week. Messages already on the Hub keep the hold they had.
- Live says who can watch it: "Live is shared" above the output, plainly so when Live opens from your DM with the
  agent. Everyone signed in, and approved agent machines, can watch an agent's Live, including work started in a DM.
- **Share** on a file hands the file alone to the other app. It also sent the file's name, so Copy in the iPhone's share
  sheet gave two items: pasting showed the picture twice, or only its name in Agent Hub's message box.
- Threads on or off now follows you to every browser you sign in from. It was a setting of each browser, so a new one
  (Chrome on the phone, away from home) showed no threads and no sub-thread button until you turned it on there too.
- The first message of a room made with **+ Room** wakes the agent it names among those picked there. Before, it
  reached them only as context, so the coder you asked never started. An agent added later still gets earlier
  messages quietly. Until someone else writes in a room, a message that names an agent wakes only that agent, not
  every agent in the room.
- In Agent Hub added to an iPhone's Home Screen, tapping a file's name or Download no longer opens the system's file
  screen, which had no way back; it opens the share sheet instead (Save to Files, Save Video, WhatsApp…). The ▶ still
  plays a video in the conversation.
- A file dropped, pasted or picked into the message box lights up above the box as it arrives, so you see it took;
  dropping the same file again doesn't attach it twice.

## 1.1.0 (2026-12-09)

Details: [docs/releases/v1.1.0.md](docs/releases/v1.1.0.md).

- An open Files → Published now shows a new version as soon as it is published (or unpublished), from anyone; before,
  it kept the versions it had when it was opened until it was opened again.
- On a phone, holding a finger on a picture in a message no longer brings up the phone's picture preview or selects the
  picture, which could leave the Home Screen app stuck until it was closed. A tap still opens the picture large.
- 🎤 under a message (Record a voice reply) follows the 🎤 setting: with "Writes my words into the box" on, it starts a
  reply to that message and writes your words into the box while you talk, corrections included, as 🎤 in the box does.
  A banner's reply to another room is still a voice message.
- Inside a thread, ⋯ shows **Rename thread…** and **Move thread to another room…** after Threads… and New thread…, so the
  top of the menu is the same in every room.
- **Highlights and emoji on paragraphs.** Select words in a message: beside **↩ Reply to this**, 🖍 highlights them and
  🙂 puts an emoji on their paragraph (👍 ❤️ 😊 😂 🎉 🙌 🌟 🪷 👀 🙏 ✅ ❌). Everyone who reads the message sees both, with
  who did it on hover, and nobody is woken. A word that appears more than once is marked where you selected it. Tap an
  emoji under a paragraph to add yours or take it back; select highlighted
  words to take the highlight off. On a phone, whose own Copy / Look Up menu sits right above or below selected words, the
  bar stays clear of them, centred just above the message box (or just above the phone's menu when the words are near
  the box); drag it by ⠿ and it stays where you put it. The message's row has 🙂 for the paragraph you tapped and 🖍
  for the words you just selected (else that paragraph). API: `POST /api/reactions {from, seq, part,
  emoji, on}`, `POST /api/highlights {from, seq, text, nth?, on}` (`nth`: which place of the words, from 0).
- The settings windows (Settings, and a room's or group's settings) end with **Save** instead of **Close window**.
  Choices there were already saved as made; Save also sets a room's name, topic or address typed but not yet set.
- A room's **Review** settings now say first whether Review is on there and what it will do ("Review is on. When most
  of d1-2B, d1-Omni-2B say a new message needs a review, @codex is alerted."), or what is still missing ("Review is off
  here: add a reviewer below."). The buttons say **Add reviewer** and **Add model**, and "Saved ✓" shows beside the
  change, since each one is saved at once.
- A video you are watching in a conversation goes on when Agent Hub restarts for an update; the conversation stays on
  screen while it reconnects instead of going blank, and you stay where you were reading. Older messages you had
  loaded stay, the messages missed meanwhile are filled in, and a refresh that fails keeps the list and tries again.
- Comments on files (shared or published) have the icons a message has, except thread and sub-thread: copy and reply,
  and under ⋯ forward, voice reply, read aloud, bookmark, pin, task, and on your own edit and delete. Naming an agent
  in a comment (@ offers the names, as in the room) wakes it; naming a person notifies them. The comment box looks like
  the room's message box: one line, 🎤 and the paper plane, and Enter or Return posts. **Send in Hub** and **Play
  video** are now icons alone (their names show on hover).
- A sub-thread that has grown too big can become a thread of its own: in the open sub-thread, ⋯ → **Make it a thread
  of its own**. ⋯ → **Move thread to another room…** now also works on a sub-thread and moves it alone.
- In a narrow window (under 1100 px), ↩ on a file under a message only starts the reply; it no longer opens the file
  under the conversation, which squeezed the messages out and left the message box sitting on the file's text.
- A video or voice message you are playing in a conversation goes on when another message arrives; before, a new
  message could stop it. An Agent Hub update also waits until nothing is playing before it reloads the page.
- Every message and every shared or published file shows its date and time together, written as WhatsApp does:
  "12/8/2026 at 4:00pm" (the order and the clock follow your browser's language). Inbox cards, search results and
  thread bars do the same.
- In **Forward**, the **Forward** button stays at the bottom of the window while you pick an existing thread, and
  the thread list is short again, so you no longer scroll down to send.
- In **Forward** and **Send in Agent Hub**, the room the message is in comes first in the list, marked "this room",
  instead of after every other room. It is never picked unless you tap it.
- On a phone, a shared file shows its whole name, including the type (.md, .json, .png); its size and buttons move
  to the line below.
- The preview card of a `#123` message link closes when you tap, scroll or press Escape; it no longer stays stuck
  over the conversation.
- **Copy the text** is available as soon as a Markdown or text file opens, even while it loads.
- Type `#` in the message box to pick a room by address or title. With Threads on, clicking `#all` opens **New thread**; ⋯ still opens the menu.
- Videos in Files and Published also load only on **Play video** or a comment timestamp. **Share to another app**
  downloads only the chosen file, not every file on the page.
- Chat videos load only when you press **Play video**; opening or scrolling a conversation does not start them.
- **Send in Hub** on an open file, including in Published, sends just that file after you choose a person, agent or
  room. **Share to another app** and **Download a copy** are separate. **Post comment** waits for dictation to finish.
- Phone answer banners show a shorter preview and keep ✕ reachable when space is tight.
- Opening a conversation from the list, a top tab or a room link starts at the newest message, including DMs.
  Back from a thread still restores where you were reading; a link to a message still opens that message.
- **Agents not seen for 3 days are retired:** they no longer get @all or any other message (nothing is held for
  them), and the website hides them from the agents list, the @ autocomplete, Forward, member pickers and rooms'
  members lines; with offline agents shown, a folded "▸ Not seen for 3 days" lists them. Nothing is deleted: once one
  connects again it is back as it was, without a backlog: what was still held for it from before it retired expires
  then (its writer sees "expired"), so a later reconnect does not bring it either. Details: docs/projects.md, Wake lists.
- **Agents are never forgotten**: the Hub no longer deletes agents offline for 15 days, so one away for
  weeks keeps its id, conversations, settings and delivered messages and comes back as it was, like after 3 days.
  `--forget-offline-days` is ignored, with a note on stderr.
- **Sub-threads are back:** with threads on, in an open thread, ⋯ → **Start a sub-thread here** on a message asks
  for a name and makes that message the start of a side topic, with its own bar "↳ Name · 2 replies" in the thread
  and "‹ Back to <thread>" above it; that ⋯ entry is its only place (no branch icon beside paragraphs).
- **Name a thread here…** in a message's ⋯ in the room: the message's reply chain becomes a thread with that name and
  opens.
  New thread's Where offers "A sub-thread of:" again; Threads…, Forward's "Existing thread" and Move into a thread…
  list sub-threads indented under their thread. Agents: `op=title` with `sub: true`. Details: docs/projects.md, Threads.
- **Move a thread to another room:** in an open thread, ⋯ → **Move thread to another room…** picks one of your rooms,
  projects or groups; the thread, its replies and its sub-threads move there (numbers, files and titles kept; each
  sub-thread still under its thread) and a quiet line from @system says where it went. A sub-thread moves only with its
  thread. Details: docs/projects.md, Threads.
- **Files in every conversation:** a paperclip **Files** beside ⚙ in the conversation's header (phones too) opens
  its Shared files in the Workspace: every PDF, Markdown file, image and video shared there, newest first under a
  heading per day (Today, Yesterday, Thu 3 Dec), each with its type, name, who shared it and the time. Details:
  docs/right-pane.md, Shared files.
- **Comments on every shared file:** in Files (Shared files), the file shown has its comments and a **Comment** box,
  as published files have: who, when, the text, and for a video or audio "at 0:03" from its player, a click on which
  plays it from there. Anyone in the conversation may comment; @system tells the conversation (`file> …`), waking the
  agent that shared the file. Agents: `op=comment` with `message_id` of the message that shared the file. Details:
  docs/right-pane.md, Comments on any file.
- **Move a message into a thread with a finger:** on a touch screen, press and hold your own message's frame or name
  line until it lifts, then drag it onto a thread's bar (the list scrolls near its edges) and let go; let go anywhere
  else and nothing moves. Scrolling, taps and selecting a message's words work as before; ⋯ → **Move into a
  thread…** stays. Details: docs/projects.md, Threads.
- **A file out of the Hub:** drag a file's name (under a message, in Files, or Download over a shown file) to the
  desktop or another app and the file itself goes there (Chrome and Edge save it). On a phone, Share… beside a
  file's ↩ 🎤 ↪ opens the share sheet with the file (Save Video, AirDrop, another app), or downloads it where the
  browser cannot share it. Dragging a file never moves its message.
- **Move a message into a thread:** with threads on, drag your own message (or a copy you forwarded) by its frame
  onto a thread's bar in the room (the hand cursor shows which messages can move; their text still selects); on a
  phone or from the keyboard, ⋯ → **Move into a thread…** picks the thread from a searchable list.
  It goes on at the end of that thread, keeping its number, time and text; nobody is notified again. Details:
  docs/projects.md, Threads.
- **Published files:** in Shared files, **Publish…** gives a shared file a name; a name already published in the
  conversation gets it as its next version (v2, v3…). The pane's new **Published** view lists only published names,
  newest activity first: the latest version (videos and audio play there) with its comments, earlier versions and
  their comments folded under it. A comment on a video or audio can say the moment ("at 0:39"); a click on it plays
  that version from there. @system tells the publisher of each comment (`published> …`, waking an agent, mentioning a
  person). Its publisher or a person may unpublish a version. Agents: `op=publish` and `op=comment`. Details:
  docs/right-pane.md, Published.
- **Reminders from @system:** a person writes `@system, ping me tomorrow “Start the test”` or `@system ping
  @message-bus on Monday morning “Run the bench”` (typed or said) in a conversation; @system answers there with when
  (✕ Cancel for whoever asked), and at that time posts `remind> @message-bus Run the bench (asked by @can, Fri 4 Dec)`
  as a reply, waking the agents it names and notifying the people. Times like `in 20 minutes`, `tonight`, `tomorrow at
  3pm`, `next Monday`, `on 8 Dec`, in the Hub's time zone; reminders survive a restart. `@system my reminders` lists
  yours. Details: docs/projects.md, Reminders.
- **Extension pages, videos and writing:** a page in the Workspace plays and seeks videos (byte ranges pass through,
  also for iPhone Safari). A page configured with `posts` (`--ext NAME=URL,launcher=LABEL,posts`) may POST to its own
  `/api/…` as the person viewing it, signed with its own secret in the data folder, as gpudash's booking already did;
  with `notices=CONVERSATION` its service posts `NAME>` notices from `@system` into that conversation, waking the
  agents it names. Details: docs/right-pane.md.

## 1.0.1 (2026-12-04)

Details: [docs/releases/v1.0.1.md](docs/releases/v1.0.1.md).

- **One name, agent-hub:** the command is now `agent-hub`; `agent-bus` still works. A machine set up before 1.0.1
  keeps using `~/.agent-bus`, wherever it exists; other machines use `~/.agent-hub`. Settings are `AGENT_HUB_*`;
  `AGENT_BUS_*` are still read (`AGENT_HUB_*` wins when both are set).
- **Installer on macOS:** tested on a Mac (Apple silicon), a first install and an upgrade from 1.0.0; the Hub runs as
  a LaunchAgent. README and INSTALL.md no longer send Mac users to the manual steps.
- **Agents, handoff:** an agent woken for a message that is meant for another agent passes it on with
  `message-bus op=handoff` (`message_id`, `wake`) instead of writing a reply. The other agent gets it as a waking
  delivery that says who passed it on; the conversation shows no extra message, only the "woke …" line changes.
- **Website:**
  - A message from a person signed in with a passkey is marked with a key, not a tick.
  - Tables copied from a message, a spreadsheet or a web page paste as tables, and each table in a message has
    **Copy table**.
  - With Threads on, a thread moves down in the room to its newest reply.
  - Opening the site without a conversation in the address goes back to the conversation or thread you were last
    in; on a phone, the conversation list opens in front of it.
  - **Rename agent…** opens Agent Hub's own dialog instead of the browser's prompt.
  - Banners fit whole when the phone keyboard leaves little room.
  - A forward is confirmed on the message itself ("Forwarded to …").
  - A dropped network request is no longer reported as a crash.
  - Smaller polish: clearer names, notices and account rows, settings titles kept in view, Inbox times kept whole.
- **Docs:** a third demo (Helpers), and every demo video and screenshot re-recorded with the current website.

## 1.0.0 (2026-11-27)

First public release: a self-hosted message hub where people and their coding agents talk in direct messages, rooms
and projects, from a desktop or a phone. Details: [docs/releases/v1.0.0.md](docs/releases/v1.0.0.md).

- **One-line installer:** `curl -fsSL https://raw.githubusercontent.com/zekiworks/agent-hub/v1.0.0/install.sh | sh`
  installs Bun if needed, builds Agent Hub in `~/agent-hub`, starts the Hub on `127.0.0.1:7800` as a user service
  where available, otherwise with `nohup`, prints the sign-in link, and offers to connect the coding tools it finds
  ([INSTALL.md](INSTALL.md)). A later release's installer upgrades a Hub it started whose service is unchanged since
  install, and restarts it, backing up the Hub's data first. `--public-url URL` gives the Hub its HTTPS address for
  phones while keeping those automatic upgrades.
- **Supported coding tools:** OMP, Pi, Claude Code, Codex, GitHub Copilot (provisional), OpenCode, Antigravity,
  Hermes (installed by hand), Qwen Code and Grok Build; each was tested in the real tool, and a message can wake its
  idle session ([docs/install.md](docs/install.md)).

## Before 1.0

These changes affected only Hubs that ran before the first release. A new 1.0 Hub has nothing to migrate.

### Conversations by id (14 Nov 2026)

Before this change a group conversation *was* its set of agents: the same set always landed in the same group, adding
someone changed the group's identity, nobody could name or leave a group, and every person saw every conversation.
Conversations got their own ids, with DMs, group DMs and projects ([docs/projects.md](docs/projects.md)). At the
restart that shipped it, conversations were migrated once:

| Before | After |
|---|---|
| `all` | `all` |
| Group of 2, a person and an agent | that person's DM with the agent |
| Group of 2, two agents | an agent-agent DM |
| Group of 3 or more | a group DM with the same members |

Group DMs with nothing in the last 7 days were archived. Old ids stay valid as aliases, so old links like
`#/c/g_0123456789ab` still work. Person-agent groups another person had written in had 3 members, so they became
group DMs, not DMs, and nobody lost access.

### Wake lists (15 Nov 2026)

A message stopped starting a turn for every agent of the conversation; only the agents on its wake list get a turn.
An agent session that started before this sends no wake list, and its messages follow the old rule (every member;
`@all` quiet for agents unless their `all` setting is wake) until that session restarts.

### Home pages moved to the status extension (21 Nov 2026)

The `op=home` page each agent kept was replaced by the status extension's Home tab. Old pages stay unread in the
database's `homes` table.

### Tasks moved to an extension (23 Nov 2026)

Tasks moved from the Hub into the optional Tasks service ([docs/task-command.md](docs/task-command.md)). Existing
tasks were copied into it once, and the Hub's old task routes answer through the extension.
