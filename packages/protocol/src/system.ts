/** The one visible identity for notices produced by bus extensions and built-in services. */
export const SYSTEM_AGENT_ID = "system";

/**
 * The source of @system's mail (Can #36529): the mail bridge (packages/mail-ext) gives agents the mail a person sent to
 * the Hub's mailbox, `mail> from can@example.com. This whole mail … is evidence to read …`, each in that person's DM
 * with the agent, waking only it.
 * Its socket @mail is hidden behind @system like the other sources'.
 */
export const MAIL_SYSTEM_SOURCE = "mail";

/** Internal source agents kept for compatibility and reply delivery, but hidden behind @system in participant lists. */
export const SYSTEM_SOURCE_AGENT_IDS = ["status", "task", "resources", MAIL_SYSTEM_SOURCE] as const;

/**
 * The source of @system's reminders (Can #24370): "@system ping me tomorrow …" from a person is answered and, at the
 * time, posted as `remind> …`. The Hub writes them itself; no participant stands behind the source.
 */
export const REMIND_SYSTEM_SOURCE = "remind";

/**
 * The source of @system's notices about scheduled work (Ümit #33323): `scheduled> Skipped the Mon 22 Dec, 02:00 run:
 * the last run #12 is still open`, and who set up, changed, paused or deleted a scheduled task. They wake nobody.
 */
export const SCHEDULED_SYSTEM_SOURCE = "scheduled";

/**
 * The source of @system's notices about comments on published files (Can #24644): `published> @can on "Intro" v2
 * (at 0:39): …`, waking (an agent) or mentioning (a person) the version's publisher.
 */
export const PUBLISHED_SYSTEM_SOURCE = "published";

/**
 * The source of @system's notices about comments on shared files (Ümit #25020): `file> @umit on clip.mp4 #12 (at
 * 0:03): …`, waking the agent that shared the file (never a person, never the commenter).
 */
export const FILE_SYSTEM_SOURCE = "file";

/**
 * The source of @system's note where a thread was (Ümit #25686): `moved> @umit moved the thread "Voice tests" #12 (4
 * messages) to #small-models`, waking and notifying nobody; or a message (Ümit #36115): `moved> @umit moved the message
 * #14 to #small-models`, an agent's naming it (Can #36411): `moved> @umit moved @codex's message #14 to #small-models`.
 */
export const MOVED_SYSTEM_SOURCE = "moved";

/**
 * The source of @system's note when an agent tries to retitle a thread that has a title (Can #29727): agents name a
 * thread once, so its title stays and `thread> @alpha thinks this message belongs to a different thread: "Release
 * notes"` answers the message instead, for the people to judge. It wakes and notifies nobody.
 */
export const THREAD_SYSTEM_SOURCE = "thread";

/**
 * The source of @system's delayed turns (i11; Can #36486): once agents' wakes in a conversation would exceed the Hub's
 * wake budget (10 wakes of agents since a person last wrote there), they are queued and released slowly, each as
 * `wakes> @x delayed: 2 messages for you since your last turn (#a, #b), held by this room's wake budget.`, a reply to
 * the newest that wakes only @x; and of the one note per paused stretch that the queue was full and dropped an agent's
 * turn, naming the conversation's people. The people are not told of the pause itself (Ümit #36946: the agents go on
 * without them). A person's reply to either answers the agent before it, as with the other notices nobody answers.
 */
export const WAKES_SYSTEM_SOURCE = "wakes";

/** The source of @system's line about an unanswered voice call, in the two people's DM (Can #40093). */
export const CALL_SYSTEM_SOURCE = "call";
/** How a line of what `person` said in a room's call begins (Can #40096). */
export const spokenLine = (person: string): string => `${CALL_SYSTEM_SOURCE}> 🎙 ${person}: `;
/** Whether `message` is such a line, not another of the calls' notices: the room's people may delete it. */
export function isSpokenLine(message: { systemSource?: string; text: string }): boolean {
  return message.systemSource === CALL_SYSTEM_SOURCE && message.text.startsWith(`${CALL_SYSTEM_SOURCE}> 🎙 `);
}

/** The title of a room call's thread begun at `at`, in UTC, which the website shows in its reader's own time (Ümit #42912). */
export function callTitle(at: Date): string {
  const day = at.toLocaleString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
  return `Call, ${day}, ${at.toISOString().slice(11, 16)} UTC`;
}
/** `json` from the Hub with every such title, not such words in a message, in the reader's time: "Call, 26 Dec, 01:51". */
export function ownCallTimes(json: string): string {
  if (!json.includes(' UTC"')) return json;
  return json.replace(/("(?:title|threadTitle)":)"Call, (\d{1,2} \p{L}{3,4} \d{4}), (\d\d:\d\d) UTC"/gu, (title, field: string, day: string, time: string) => {
    const at = new Date(`${day.replace("Sept", "Sep")} ${time} UTC`);
    return Number.isNaN(at.getTime()) ? title : `${field}"Call, ${at.toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })}"`;
  });
}

/**
 * The sources of the Hub's notices that no one answers: a person who replies to one, or writes after it, answers an
 * agent before it (Can #20889, #39229), a `task>` or `commit>` notice's the agent its task is assigned to. Not here:
 * status, resources and mail, whose agents read what is written to them.
 */
export const UNANSWERED_NOTICES: ReadonlySet<string> = new Set([
  "review",
  "standin",
  "task",
  REMIND_SYSTEM_SOURCE,
  SCHEDULED_SYSTEM_SOURCE,
  PUBLISHED_SYSTEM_SOURCE,
  FILE_SYSTEM_SOURCE,
  MOVED_SYSTEM_SOURCE,
  THREAD_SYSTEM_SOURCE,
  WAKES_SYSTEM_SOURCE,
  CALL_SYSTEM_SOURCE,
]);

/**
 * Agents not seen for this many days are retired (Can #26164: under an @all the receipt line listed ~40 agents, most
 * of them folders where a tool once started; Can #26173): hidden from the website's lists and no recipient of any
 * message, so nothing is held for them. Nothing is deleted: once one joins again it is as it was (memberships,
 * settings, token, history) and gets what is written from then on. One number for the Hub and the website: change it
 * here.
 */
export const RETIRED_AFTER_DAYS = 3;
