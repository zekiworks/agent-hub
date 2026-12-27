// The installer's extensions question (Can #35625, Ümit #32762), run by install.sh in two steps:
//
//   bun packages/cli/src/extension-setup.ts choose --data-dir DIR --tasks yes|no --out FILE [--choice tasks,typing=URL|none]
//   bun packages/cli/src/extension-setup.ts apply --data-dir DIR --from FILE --person NAME
//
// `choose` shows the extensions in the tools menu's check list, today's choice checked (--tasks says whether the Hub
// runs its Tasks service, which is not in the file), asks the address of the model server each checked one needs, and
// checks what that server can do (extension-probe.ts). With --choice it asks nothing. It writes the choice to FILE and
// prints for install.sh: "tasks yes|no", "on ID,ID…", "changed" when the Hub must start differently, and
// "failed ID REASON" for each one of --choice that could not be turned on. What a person reads goes to stderr.
//
// `apply` puts FILE in place as DIR/extensions.json, which the Hub reads when it starts (extensions.ts), once the
// installer is about to start it: until then the running Hub's choice stays as it is.
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { probe, type ModelExtension, type ProbeResult } from "./extension-probe";
import { checkSpeech } from "./speech-check";
import { EXTENSION_IDS, isExtensionId, isLanguage, modelUrl, readSettings, settingsFile, type ExtensionId, type ExtensionSetting, type ExtensionSettings } from "./extensions";
import { openTty, runMenu, SIGNAL_CODE, type MenuItem, type MenuTerminal, type SignalSource } from "./tool-menu";

export const EXTENSIONS_HEADING = "Select Agent Hub extensions you want to include in your installation:";

interface About {
  title: string;
  /** What it does, what it needs, and what leaves the Hub to which server. */
  about: string;
  /** For one that needs a model server: what to ask for, and what that server is sent. */
  model?: { server: string; sends: string };
  /** What is left to do once it is on. */
  next?: string;
}

const ABOUT: Record<ExtensionId, About> = {
  tasks: {
    title: "Tasks and bugs",
    about:
      "Give agents tasks with /task, keep bugs with a status, and find your tasks and agents' requests for approval in your Inbox. Needs nothing else. It runs on this computer with the Hub, and sends nothing to other servers.",
  },
  typing: {
    title: "Typing suggestions",
    about:
      "Shows the next few words in grey while you type. Needs a llama.cpp server with a small text model, for example LFM3-1.7B; you give its address next. LEAVES THE HUB: while you type, the message you have NOT sent yet, up to 12 recent messages of that conversation with their writers' names, and the conversation's name go to that server. Off for each person until they turn it on in Settings.",
    model: { server: "a llama.cpp server with a small text model", sends: "unsent drafts and recent messages" },
    next: 'each person turns it on in the website\'s Settings: "Suggest how to go on while I type"',
  },
  titles: {
    title: "Generated titles",
    about:
      "A button beside a title box writes a short title for a bug or a thread. Needs a chat model server (/v1/chat/completions), for example llama.cpp with LFM3-1.7B; you give its address next. LEAVES THE HUB: when someone presses the button, the bug's description or the thread's messages go to that server.",
    model: { server: "a chat model server", sends: "bug descriptions and thread messages, when someone asks for a title" },
  },
  standin: {
    title: "Stand-in replies",
    about:
      "When you write to an agent that is offline, a small model gives a short first answer from the conversation. The agent still gets your message later. Needs a chat model server (/v1/chat/completions); you give its address next. LEAVES THE HUB: your message to the offline agent and up to 12 messages before it go to that server.",
    model: { server: "a chat model server", sends: "messages to offline agents and the messages before them" },
  },
  needs: {
    title: "Waiting for your answer",
    about:
      "Your Inbox shows first the agents' messages that need an answer from you. Needs a decision model server (/v1/systemone), for example llama.cpp with d1-2B; you give its address next. LEAVES THE HUB: agents' messages in your conversations, each with 4 messages before it, go to that server as they arrive (at the start, those of the last 3 days). The Hub also notes on this computer which agents' messages you saw or answered, never their text. It is turned on for you only; other people can be added later.",
    model: { server: "a decision model server", sends: "agents' messages in your conversations" },
  },
  review: {
    title: "Reviews",
    about:
      "In rooms where you set it up, a model reads each new message and wakes your reviewers when it needs a review. Waking an agent costs a turn of its model. Needs a decision or chat model server at http://HOST:PORT; you give its address next. LEAVES THE HUB: every new message in the rooms where you turn it on goes to that server.",
    model: { server: "a decision or chat model server", sends: "every new message in the rooms where you set it up" },
    next: "choose the reviewers and the model in each room: room settings, Review",
  },
  speech: {
    title: "Speech",
    about:
      "Agents in a call hear what is said and answer aloud, voice messages get their words written under them, you can dictate, and messages can be read aloud. Needs a llama.cpp server with LFM3-Audio, whose address you give next, and uv on this computer. English only, unless you name other languages. LEAVES THE HUB: what is said in room calls, voice messages, dictation and the texts read aloud go to that server. The Hub writes what is said in a room call into that room.",
    model: { server: "a llama.cpp server with LFM3-Audio", sends: "what is said in room calls, voice messages, dictation, and texts to read aloud" },
    next: "call a room and tick the agents who should listen",
  },
  mail: {
    title: "Email",
    about:
      "Forward an email to your agents, and let agents email the people of this Hub. Needs a mailbox of your own (IMAP and SMTP), which an admin of the Hub sets up on the website; nothing is read or sent before that. LEAVES THE HUB: the emails agents write go out through your mail provider.",
    next: "an admin of the Hub sets it up on the website: Tools, Email settings. Allow this machine there too, as for a coding tool",
  },
};

/** The check list: what runs now is checked, and kept when the terminal ends without an answer. */
export function extensionItems(on: readonly ExtensionId[]): MenuItem[] {
  return EXTENSION_IDS.map((id) => {
    const { title, about, model } = ABOUT[id];
    const isOn = on.includes(id);
    return {
      id,
      label: title,
      status: id === "tasks" ? ["needs nothing else", "ready"] : isOn ? ["on now", "on"] : model ? ["needs a model server", "model"] : ["set up on the website", "website"],
      about: isOn && id !== "tasks" ? `${about} On now: unchecked, it is turned off; what it saved on this computer stays.` : about,
      checked: isOn,
      kept: isOn,
    };
  });
}

/** Language codes as typed ("tr en", "tr,en", "tr+en"), the usual one first; an Error names one Whisper does not know. */
function languagesOf(text: string): string[] {
  const codes = [...new Set(text.toLowerCase().split(/[\s,+]+/).filter(Boolean))];
  const unknown = codes.find((code) => !isLanguage(code));
  if (unknown !== undefined) throw new Error(`"${unknown}" is not a language code such as en, tr or de`);
  return codes;
}

type Given = Pick<ExtensionSetting, "url" | "languages">;

/**
 * `tasks,typing=http://HOST:PORT` or `none`: the chosen extensions, with the address given for each. Speech may name
 * its languages after it, the usual one first: `speech=http://HOST:PORT+tr+en`.
 */
export function parseChoice(text: string): Map<ExtensionId, Given> {
  const wanted = new Map<ExtensionId, Given>();
  if (text.trim() === "none") return wanted;
  for (const part of text.trim().split(/[\s,]+/)) {
    const eq = part.indexOf("=");
    const id = eq < 0 ? part : part.slice(0, eq);
    if (!isExtensionId(id)) throw new Error(`"${id}" is not an extension (${EXTENSION_IDS.join(", ")}, or none)`);
    if (wanted.has(id)) throw new Error(`${id} is there twice`);
    if (eq >= 0 && !ABOUT[id].model) throw new Error(`${id} needs no address`);
    const [, address = "", languages = ""] = (id === "speech" ? /^(.*?)((?:\+[a-z]+)*)$/i : /^(.*)$/).exec(part.slice(eq + 1)) ?? [];
    wanted.set(id, eq < 0 ? {} : { url: modelUrl(address), ...(languages ? { languages: languagesOf(languages) } : {}) });
  }
  return wanted;
}

/** A line typed on the terminal, or null when it ended. */
async function readLine(term: Pick<MenuTerminal, "readByte">): Promise<string | null> {
  const bytes: number[] = [];
  for (;;) {
    const byte = await term.readByte();
    if (byte === null) return null;
    if (byte === 0x0a) return Buffer.from(bytes).toString("utf8").trim();
    bytes.push(byte);
  }
}

/** What people speak, for speech to text: undefined keeps what was chosen before, at first English only. */
async function askLanguages(term: MenuTerminal, saved: string[] | undefined, say: Say): Promise<string[] | undefined> {
  for (;;) {
    term.write("Speech: what do people here speak? Codes, the usual one first, e.g. tr en. Any but English also needs Whisper (a 1.6 GB download and about 2 GB of memory).\n");
    term.write(`Languages, or Enter for ${saved?.length ? saved.join(" ") : "English only"}: `);
    const line = await readLine(term);
    if (!line) return undefined;
    try {
      return languagesOf(line);
    } catch (error) {
      say(error instanceof Error ? error.message : String(error));
    }
  }
}

export interface Chosen {
  tasks: boolean;
  settings: ExtensionSettings;
  failed: { id: ExtensionId; reason: string }[];
}

type Say = (line: string) => void;
type Check = (id: ModelExtension, setting: ExtensionSetting & { url: string }, say: Say) => Promise<ProbeResult>;
const checkServer: Check = (id, setting, say) => (id === "speech" ? checkSpeech(setting, say) : probe(id, setting.url));

/**
 * The server at the address checked for `id`, and the setting to save. An address that was saved before stays on also when
 * its server fails now (switched off for a while, say): an upgrade keeps what was chosen. undefined: not turned on.
 */
async function check(id: ModelExtension, given: Given & { url: string }, before: ExtensionSetting | undefined, ask: Check, say: Say): Promise<{ setting?: ExtensionSetting; reason?: string }> {
  const { url } = given;
  // Languages chosen before stay until others are named.
  const languages = given.languages ?? before?.languages;
  const kept = { url, ...(languages?.length ? { languages } : {}) };
  say(`${ABOUT[id].title}: checking ${url} with an example, none of your messages…`);
  const result = await ask(id, kept, say);
  const person = before?.person === undefined ? {} : { person: before.person };
  if (result.ok) {
    say(`${ABOUT[id].title}: that server can do it.`);
    return { setting: { ...kept, ...(result.model ? { model: result.model } : {}), ...person } };
  }
  if (before?.url === url) {
    say(`${ABOUT[id].title}: stays on as before, but does not work now: ${result.reason}.`);
    return { setting: before };
  }
  return { reason: result.reason };
}

/** What --choice names, without asking: one without a usable server is not turned on, and `failed` says why. */
export async function chooseFrom(choice: string, before: ExtensionSettings, say: Say, ask: Check = checkServer): Promise<Chosen> {
  const chosen: Chosen = { tasks: false, settings: {}, failed: [] };
  for (const [id, given] of parseChoice(choice)) {
    if (id === "tasks") chosen.tasks = true;
    else if (id === "mail") chosen.settings.mail = before.mail ?? {};
    else {
      const url = given.url ?? before[id]?.url;
      const { setting, reason } = url === undefined ? { reason: `it needs the address of ${ABOUT[id].model!.server}: ${id}=http://HOST:PORT` } : await check(id, { ...given, url }, before[id], ask, say);
      if (setting) chosen.settings[id] = setting;
      else chosen.failed.push({ id, reason: reason! });
    }
  }
  return chosen;
}

/** The menu, then the address of each model server; undefined with the signal when the person stopped the install. */
export async function chooseOn(
  term: MenuTerminal,
  before: ExtensionSettings,
  tasks: boolean,
  say: Say,
  ask: Check = checkServer,
  signals: SignalSource = process
): Promise<Chosen | keyof typeof SIGNAL_CODE> {
  const on = EXTENSION_IDS.filter((id) => (id === "tasks" ? tasks : before[id] !== undefined));
  const result = await runMenu(extensionItems(on), term, signals, EXTENSIONS_HEADING);
  if (result.kind === "stopped") return result.signal;
  const chosen: Chosen = { tasks: result.ids.includes("tasks"), settings: {}, failed: [] };
  // Nobody answered: what was on stays, with nothing asked or checked.
  if (result.kind === "eof") return { ...chosen, settings: before };
  const skipped: ExtensionId[] = [];
  for (const id of result.ids.filter(isExtensionId)) {
    if (id === "tasks") continue;
    if (id === "mail") {
      chosen.settings.mail = before.mail ?? {};
      continue;
    }
    const { title, model } = ABOUT[id];
    const saved = before[id];
    for (;;) {
      term.write(`\n${title}: the address of ${model!.server} (http://HOST:PORT). It is sent ${model!.sends}.\n`);
      term.write(saved ? `Address, or Enter to keep ${saved.url}: ` : "Address, or Enter to skip: ");
      const line = await readLine(term);
      if (!line && !saved) {
        skipped.push(id);
        break;
      }
      let url: string;
      try {
        url = line ? modelUrl(line) : saved!.url!;
      } catch (error) {
        say(error instanceof Error ? error.message : String(error));
        continue;
      }
      const languages = id === "speech" ? await askLanguages(term, saved?.languages, say) : undefined;
      const { setting, reason } = await check(id, { url, ...(languages ? { languages } : {}) }, saved, ask, say);
      if (setting) {
        chosen.settings[id] = setting;
        break;
      }
      say(`${title}: not turned on: ${reason}.`);
    }
  }
  const ids = onIds(chosen);
  for (const id of skipped) {
    say(`${ABOUT[id].title}: skipped. To add it later, run this installer again and check it, or with: --extensions ${[...ids, id].join(",")}=http://HOST:PORT`);
  }
  return chosen;
}

const onIds = (chosen: Chosen): ExtensionId[] => EXTENSION_IDS.filter((id) => (id === "tasks" ? chosen.tasks : chosen.settings[id] !== undefined));

/** One id per line in attention-people.txt (packages/server/src/attention.ts), `person` added or taken out. */
function listPerson(file: string, person: string, listed: boolean): void {
  const people = existsSync(file) ? readFileSync(file, "utf8").split(/\s+/).filter(Boolean) : [];
  if (people.includes(person) === listed) return;
  const next = listed ? [...people, person] : people.filter((p) => p !== person);
  writeFileSync(file, next.map((p) => `${p}\n`).join(""), { mode: 0o600 });
}

/** The choice in `from` as the Hub's (extensions.json, whole or not at all), and `person` listed for "needs". */
export function apply(dataDir: string, from: string, person: string): void {
  const file = settingsFile(dataDir);
  const before = readSettings(file);
  const next = readSettings(from);
  const people = path.join(dataDir, "attention-people.txt");
  if (next.needs && !before.needs) {
    // Only a person this adds is taken out again: one listed by hand stays listed.
    const listed = existsSync(people) && readFileSync(people, "utf8").split(/\s+/).includes(person);
    if (!listed) next.needs = { ...next.needs, person };
    listPerson(people, person, true);
  } else if (!next.needs && before.needs?.person) listPerson(people, before.needs.person, false);
  if (Object.keys(next).length === 0) rmSync(file, { force: true });
  else {
    writeFileSync(`${file}.tmp`, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
    renameSync(`${file}.tmp`, file);
  }
  rmSync(from);
}

const option = (args: string[], flag: string): string | undefined => {
  const at = args.indexOf(flag);
  return at >= 0 ? args[at + 1] : undefined;
};

export async function main(args: string[], open: () => MenuTerminal & { close(): void } = openTty): Promise<number> {
  const need = (flag: string): string => {
    const value = option(args, flag);
    if (!value) throw new Error(`${flag} is missing`);
    return value;
  };
  const dataDir = need("--data-dir");
  if (args[0] === "apply") {
    apply(dataDir, need("--from"), need("--person"));
    return 0;
  }
  if (args[0] !== "choose") throw new Error("choose or apply");
  const before = readSettings(settingsFile(dataDir));
  const tasks = need("--tasks") === "yes";
  const out = need("--out");
  const choice = option(args, "--choice");
  const say: Say = (line) => console.error(`    ${line}`);
  let chosen: Chosen;
  if (choice !== undefined) chosen = await chooseFrom(choice, before, say);
  else {
    const tty = open();
    try {
      const result = await chooseOn(tty, before, tasks, say);
      if (typeof result === "string") return SIGNAL_CODE[result];
      chosen = result;
    } finally {
      tty.close();
    }
  }
  const { settings } = chosen;
  for (const id of onIds(chosen)) {
    const { title, next } = ABOUT[id];
    if (next && id !== "tasks" && before[id] === undefined) say(`${title}: on once the Hub starts. Next: ${next}.`);
  }
  writeFileSync(out, JSON.stringify(settings), { mode: 0o600 });
  console.log(`tasks ${chosen.tasks ? "yes" : "no"}`);
  console.log(`on ${onIds(chosen).join(",") || "none"}`);
  if (chosen.tasks !== tasks || !Bun.deepEquals(settings, before)) console.log("changed");
  for (const { id, reason } of chosen.failed) console.log(`failed ${id} ${reason.replace(/\s+/g, " ")}`);
  return 0;
}

if (import.meta.main) {
  try {
    process.exit(await main(process.argv.slice(2)));
  } catch (error) {
    console.error(`extensions: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
