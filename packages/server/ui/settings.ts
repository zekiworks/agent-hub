// The Settings dialog: a person's own settings. On the bus (POST /api/settings): who writes their English voice
// messages as text. In this browser: whether the routing lines under messages show (#10096), typing suggestions, and what
// stands behind them in calls (Ümit #43624).
import { MAX_SPEECH_WORDS_LENGTH, type AgentSettings, type InstructionsResponse, type NeedsModelsResponse, type SpeechLanguagesResponse, type SpeechWordsResponse } from "@agent-bus/protocol";
import { api, postJson } from "./api";
import { backdropSetting } from "./backdrop";
import { closeWindowButton } from "./dialogs";
import { dom } from "./dom";
import { errorText } from "./format";
import { h } from "./html";
import { signUpSetting } from "./signups";
import { state } from "./state";
import { setSuggestionsOn, suggestionBox, suggestionsOn } from "./suggest";
import { autoSendMs, chosenMicrophone, microphones, setAutoSendMs, setChosenMicrophone, setVoiceIntoBox, voiceIntoBox } from "./voice";
import { NOTIFY_BUTTON_SHOWN_KEY, renderNotifyButton } from "./notify";
import { notifyFromSetting, showNotifyFrom } from "./notifyfrom";
import { pushState, testPush, turnPushOff, turnPushOn, type PushState } from "./push";
import { unblockHint } from "./unblock";
import { setThreadsOn, threadsOn } from "./threads";
import { hooks } from "./hooks";
import { administers, updatesSetting } from "./updates";

type EnglishSpeech = NonNullable<AgentSettings["englishSpeech"]>;

// Model names only; comparisons and their numbers live on GitHub, in docs/models.md (Ümit #22950, #23037).
const CHOICES: Array<[EnglishSpeech, string]> = [
  ["liquid", "Liquid LFM3-Audio-2B (default)"],
  ["whisper", "Whisper large-v3-turbo"],
];

function settingsHead(): HTMLElement {
  const head = h("div", "gpu-head");
  const close = h("button", "link-btn dialog-x", "✕");
  close.type = "button";
  close.title = "Close (Esc)";
  close.addEventListener("click", () => dom.settingsDialog.close());
  head.append(h("h2", "", "Settings"), close);
  return head;
}

function render(): void {
  const me = state.participants.find((p) => p.id === state.me);

  const select = h("select");
  for (const [value, label] of CHOICES) {
    const option = h("option", "", label);
    option.value = value;
    select.append(option);
  }
  select.value = me?.settings.englishSpeech ?? "liquid";
  const note = h("p", "dialog-hint", "");
  select.addEventListener("change", async () => {
    try {
      await postJson("/api/settings", { from: state.me, key: "englishSpeech", value: select.value });
      note.textContent = "Saved.";
    } catch (err) {
      note.textContent = errorText(err);
    }
  });
  const voices = h("div");
  voices.append(
    voiceLanguageSetting(me?.settings.voiceLanguage),
    speechWordsSetting(),
    h("h3", "", "Voice messages in English are written by"),
    select,
    h(
      "p",
      "dialog-hint",
      "LFM3-Audio-2B is the default for English: about four times faster than Whisper on a CPU, with nearly the same " +
        "accuracy. Whisper detects the language first; English goes to the model chosen here when this Hub runs " +
        "LFM3-Audio, and every other language stays with Whisper. Without LFM3-Audio, or if it fails, Whisper writes " +
        "English too. The measurements are in the project's docs (docs/models.md)."
    ),
    note,
  );
  if (state.speechToText) void englishOnly(voices, me?.settings.voiceLanguage);
  dom.settingsDialog.replaceChildren(
    settingsHead(),
    micModeSetting(),
    notificationsSetting(),
    notifyFromSetting(),
    presenceSetting(),
    decisionModelsSetting(me?.settings.needsInbox),
    // Who writes voice messages out, only where the Hub has speech-to-text: without it the models named here never run
    // (1.2.2 new-user pass), and the recording stays audio.
    ...(state.speechToText
      ? [voices]
      : [
          h("h3", "", "Voice messages"),
          h(
            "p",
            "dialog-hint",
            "This Hub has no speech-to-text, so voice messages go out as the recording only, without their text (agents " +
              "get the recording, which few of them can play). Whoever runs the Hub can add it: serve --stt-url (docs/operations.md)."
          ),
        ]),
    voiceRecordingSetting(),
    backdropSetting(),
    routingSetting(),
    suggestionSetting(),
    instructionsSetting(),
    accountSetting(),
    ...(administers() ? [signUpSetting(), updatesSetting()] : []),
    closeWindowButton(dom.settingsDialog, () => true)
  );
}

/** Whether the others see when I am here (Ümit #47189), the same in every browser. */
function presenceSetting(): HTMLElement {
  const box = h("input");
  box.type = "checkbox";
  box.id = "show-presence";
  box.checked = state.presenceShown;
  const note = h("p", "dialog-hint", "");
  note.hidden = true;
  box.addEventListener("change", async () => {
    box.disabled = true;
    try {
      await postJson("/api/settings", { from: state.me, key: "showPresence", value: box.checked });
      note.hidden = true;
    } catch (error) {
      box.checked = state.presenceShown;
      note.textContent = errorText(error);
      note.hidden = false;
    } finally {
      box.disabled = false;
    }
  });
  const label = h("label", "settings-check");
  label.append(box, " Show others when I'm online");
  const section = h("div");
  section.append(
    h("h3", "", "Online, away or offline"),
    label,
    h("p", "dialog-hint", "People see a dot before your name: online while you had Agent Hub in front of you in the last 5 minutes, or are in a call; away in the hour after that; then offline, with when you were last here. Off: they see none of it, but still who has read a message and who is in a room's call. The same on all your devices."),
    note
  );
  return section;
}

/** Where the password, passkeys and devices are: the account page (Can #35625). */
function accountSetting(): HTMLElement {
  const link = h("a", "", "Password, passkeys and devices");
  link.href = "/auth";
  const line = h("p", "");
  line.append(link);
  const section = h("div");
  section.append(h("h3", "", "Signing in"), line, h("p", "dialog-hint", "Set or change your password, add a passkey, or sign in another device."));
  return section;
}

/**
 * Instructions for agents (Can #31593): what agents are told with every message of a kind and every reply in its
 * thread (a bug's), the same for everyone on this Hub. Wherever the Hub runs the task extension, which owns bugs.
 */
function instructionsSetting(): HTMLElement | string {
  if (!state.commands.some((command) => command.extension === "task")) return "";
  const section = h("div", "");
  const names: Record<string, string> = { bug: "bugs" };
  const draw = (answer: InstructionsResponse): void => {
    section.replaceChildren();
    for (const kind of answer.kinds) {
      const area = h("textarea", "bug-edit");
      area.rows = 5;
      area.value = kind.text;
      area.setAttribute("aria-label", `Instructions for agents on ${names[kind.kind] ?? kind.kind}`);
      const note = h("p", "dialog-hint", kind.setBy ? `Set by @${kind.setBy}.` : "The Hub's own text.");
      const save = async (text: string): Promise<void> => {
        try {
          draw(await postJson<InstructionsResponse>("/api/instructions", { from: state.me, kind: kind.kind, text }));
        } catch (error) {
          note.textContent = errorText(error);
        }
      };
      const saveBtn = h("button", "link-btn", "Save instructions");
      saveBtn.type = "button";
      saveBtn.addEventListener("click", () => void save(area.value));
      const reset = h("button", "link-btn", "Back to the Hub's own");
      reset.type = "button";
      reset.hidden = !kind.setBy;
      reset.addEventListener("click", () => void save(""));
      const row = h("div", "conv-row");
      row.append(saveBtn, reset);
      section.append(
        h("h3", "", `Instructions for agents on ${names[kind.kind] ?? kind.kind}`),
        h(
          "p",
          "dialog-hint",
          "Agents get them with every one of these and every reply in its thread; people see them on its page. {n} stands " +
            "for its number. The same for everyone on this Hub."
        ),
        area,
        row,
        note
      );
    }
  };
  api<InstructionsResponse>("/api/instructions").then(draw, (error) => section.replaceChildren(h("p", "dialog-hint", errorText(error))));
  return section;
}

/** Account-wide opt-in for judging Inbox messages and collecting explicit usefulness labels (Ümit #16320). */
function decisionModelsSetting(current: boolean | undefined): HTMLElement | string {
  if (!Object.values(state.boxes).includes("needs")) return "";
  const box = h("input");
  box.type = "checkbox";
  box.checked = current !== false;
  const note = h("p", "dialog-hint", "");
  box.addEventListener("change", async () => {
    box.disabled = true;
    try {
      await postJson("/api/settings", { from: state.me, key: "needsInbox", value: box.checked });
      note.textContent = box.checked
        ? "On: decision models judge relevant agent messages for your Inbox."
        : "Off: messages are not judged for you and decision-model choices leave your Inbox.";
    } catch (error) {
      box.checked = !box.checked;
      note.textContent = errorText(error);
    } finally {
      box.disabled = false;
    }
  });
  const label = h("label", "settings-check");
  label.append(box, " Use decision models for my Inbox");
  const section = h("div");
  section.append(
    h("h3", "", "Decision models"),
    label,
    h("p", "dialog-hint", "They read agents' messages and put the ones that need your answer under \"Waiting for your answer\"."),
    modelChoice(),
    note,
    trainingChoice()
  );
  return section;
}

/**
 * Fine-tuning, a choice apart from using the models (Ümit #20950): on, the Inbox's cards get ✓ / ✕ and those are saved
 * as training examples for a reviewed fine-tuning run; off (the default), no ✓ / ✕ and nothing saved.
 */
function trainingChoice(): HTMLElement {
  const me = state.participants.find((p) => p.id === state.me);
  const box = h("input");
  box.type = "checkbox";
  box.checked = me?.settings.needsTraining === true;
  const note = h("p", "dialog-hint", "");
  box.addEventListener("change", async () => {
    box.disabled = true;
    try {
      await postJson("/api/settings", { from: state.me, key: "needsTraining", value: box.checked });
      if (me) me.settings = { ...me.settings, needsTraining: box.checked };
      note.textContent = box.checked ? "On: your Inbox cards now have ✓ / ✕." : "Off: no ✓ / ✕; nothing more is saved.";
    } catch (error) {
      box.checked = !box.checked;
      note.textContent = errorText(error);
    } finally {
      box.disabled = false;
    }
  });
  const label = h("label", "settings-check");
  label.append(box, " Help fine-tune the decision models with my ✓ / ✕");
  const wrap = h("div");
  wrap.append(
    h("h4", "", "Fine-tuning"),
    label,
    h(
      "p",
      "dialog-hint",
      "Separate from using them. On: your Inbox cards get ✓ (it needed my answer) and ✕ (it did not), saved as " +
        "training examples for a reviewed fine-tuning run; the live models do not change until one is run and tested."
    ),
    note
  );
  return wrap;
}

/**
 * Which decision models judge my Inbox (Ümit #20878, #20898): one tick each for the models the needs extension offers
 * (one that is not answering is shown offline and cannot be ticked); at least one stays ticked. Applies to messages
 * judged from now on.
 */
function modelChoice(): HTMLElement {
  const wrap = h("div", "needs-model-choice");
  const note = h("p", "dialog-hint", "");
  const chosen = new Set(state.participants.find((p) => p.id === state.me)?.settings.needsModels ?? ["d1", "omni"]);
  void api<NeedsModelsResponse>("/api/needs/models")
    .then(({ models }) => {
      if (models.length === 0) return;
      wrap.append(h("p", "dialog-hint", "Which models judge my messages:"));
      for (const m of models) {
        const tick = h("input");
        tick.type = "checkbox";
        tick.checked = chosen.has(m.name);
        tick.disabled = !m.online && !tick.checked;
        tick.addEventListener("change", async () => {
          const next = new Set(chosen);
          if (tick.checked) next.add(m.name);
          else next.delete(m.name);
          if (next.size === 0) {
            tick.checked = true;
            note.textContent = "Keep at least one model, or turn the decision models off above.";
            return;
          }
          try {
            await postJson("/api/settings", { from: state.me, key: "needsModels", value: [...next] });
            chosen.clear();
            for (const n of next) chosen.add(n);
            note.textContent = "Saved: messages judged from now on use these.";
          } catch (error) {
            tick.checked = !tick.checked;
            note.textContent = errorText(error);
          }
        });
        const row = h("label", "settings-check");
        row.append(tick, ` ${m.label}${m.online ? "" : " (offline)"}`);
        wrap.append(row);
      }
      wrap.append(note);
    })
    .catch(() => undefined);
  return wrap;
}


/**
 * A Hub whose speech-to-text writes English only (STT_ENGLISH_ONLY) says so in `voices`, which then has nothing to
 * choose but for someone who had set another language: refused, they need the way back.
 */
async function englishOnly(voices: HTMLElement, mine: AgentSettings["voiceLanguage"]): Promise<void> {
  const { languages } = await api<SpeechLanguagesResponse>("/api/speech-languages").catch(() => ({ languages: [] as string[] }));
  if (languages.length !== 1 || languages[0] !== "en") return;
  voices.replaceChildren(h("h3", "", "Voice messages"), h("p", "dialog-hint", "This Hub writes English only, with LFM3-Audio-2B. What is said in another language comes out wrong."));
  if (mine === "tr") voices.append(voiceLanguageSetting(mine));
}

/** The language of my voice messages (codex-ui #10803): only mine change; the bus's rule is the default. */
function voiceLanguageSetting(current: AgentSettings["voiceLanguage"]): HTMLElement {
  const select = h("select");
  for (const [value, label] of [
    ["default", "The Hub's default language (set by whoever runs it)"],
    ["en", "English"],
    ["tr", "Turkish"],
    ["auto", "Detect for each message"],
  ] as const) {
    const option = h("option", "", label);
    option.value = value;
    select.append(option);
  }
  select.value = current ?? "default";
  const note = h("p", "dialog-hint", "Short messages are where automatic detection guesses wrong most; setting your language avoids that.");
  select.addEventListener("change", async () => {
    try {
      await postJson("/api/settings", { from: state.me, key: "voiceLanguage", value: select.value });
      note.textContent = "Saved: your next voice message uses it.";
    } catch (err) {
      note.textContent = errorText(err);
    }
  });
  const section = h("div");
  section.append(h("h3", "", "My voice messages are in"), select, note);
  return section;
}

/** The saves of my words, one after the other, so that the last one made stays, also when Settings was closed meanwhile (Codex #49872). */
let savingWords: Promise<void> = Promise.resolve();

/** Names and terms I often say, for Whisper to expect (Ümit #49791); nobody else sees them. */
function speechWordsSetting(): HTMLElement {
  const input = h("input");
  input.type = "text";
  input.id = "speech-words";
  input.placeholder = "Qwen, Backgammon, deploy";
  input.maxLength = MAX_SPEECH_WORDS_LENGTH;
  input.disabled = true;
  const label = h("label", "", "Words I often say");
  label.htmlFor = input.id;
  const title = h("h3");
  title.append(label);
  const note = h("p", "dialog-hint", "");
  note.setAttribute("role", "status");
  // With spaces after the commas, unless the field would then hold more than it takes: typing in it would lose words.
  const show = ({ speechWords }: SpeechWordsResponse): void => {
    const spaced = speechWords.join(", ");
    input.value = spaced.length <= MAX_SPEECH_WORDS_LENGTH ? spaced : speechWords.join(",");
  };
  savingWords
    .then(() => api<SpeechWordsResponse>("/api/speech-words"))
    .then(
      (mine) => {
        show(mine);
        input.disabled = false;
      },
      (error: unknown) => (note.textContent = errorText(error))
    );
  let saves = 0;
  input.addEventListener("change", () => {
    const written = input.value;
    const save = ++saves;
    note.textContent = "Saving…";
    savingWords = savingWords.then(async () => {
      let said = "Saved: your next voice message uses them.";
      try {
        const mine = await postJson<SpeechWordsResponse>("/api/settings", { from: state.me, key: "speechWords", value: [written] });
        // Tidied, as the Hub keeps them, unless I write on.
        if (input.value === written) show(mine);
      } catch (error) {
        said = errorText(error);
      }
      if (save === saves) note.textContent = said;
    });
  });
  const section = h("div");
  section.append(
    title,
    input,
    h(
      "p",
      "dialog-hint",
      "Names and terms that come out wrong when you speak, with commas between them. Whisper then knows them, in voice " +
        "messages, dictation and calls. Keep it short: with many words it can write one you didn't say. LFM3-Audio doesn't " +
        "use them. Only you see this list."
    ),
    note
  );
  return section;
}

/**
 * Notifications on this device while Agent Hub is closed (Ümit #13927, #13934): DMs, messages that name me, replies to
 * my messages; a banner on the iPhone once Agent Hub is on the Home Screen.
 */
function notificationsSetting(): HTMLElement {
  const section = h("div");
  const line = h("p", "dialog-hint", "");
  const on = h("button", "link-btn", "Turn on");
  const off = h("button", "link-btn", "Turn off");
  const test = h("button", "link-btn", "Send me a test");
  for (const b of [on, off, test]) b.type = "button";
  const buttons = h("p", "");
  const TEXT: Record<PushState, string> = {
    unsupported: "This browser can't take notifications from Agent Hub here (it needs https and a newer browser).",
    "home-screen-first":
      "On the iPhone: Share (the square with the arrow) → Add to Home Screen, then open Agent Hub from that icon " +
      "and turn them on here. Safari itself can't take them.",
    denied: unblockHint(navigator.userAgent, "press Check again (reload the page if it still says blocked)."),
    off: "Off on this device.",
    on: "On for this device: a banner when a message needs you, even with Agent Hub closed.",
    unknown: "Couldn't check whether this device gets the Hub's notifications.",
  };
  // Blocked by the browser: the page cannot open its settings, so it says where, and checks again after (Ümit #19338:
  // this used to be a "Notifications blocked" button in the top bar). The same when the Hub didn't answer (Codex #36065).
  const again = h("button", "link-btn", "Check again");
  again.type = "button";
  again.addEventListener("click", () =>
    void pushState().then((state) => show(state, state === "denied" ? "Still blocked." : state === "unknown" ? "Still no answer." : ""))
  );
  const show = (state: PushState, note = ""): void => {
    line.textContent = `${TEXT[state]}${note ? ` ${note}` : ""}`;
    buttons.replaceChildren(...(state === "off" ? [on] : state === "on" ? [test, " · ", off] : state === "denied" || state === "unknown" ? [again] : []));
    renderNotifyButton();
  };
  // The "🔔 Enable notifications" button in the top bar: off unless asked for here (Ümit #19652).
  const inviteBox = h("input");
  inviteBox.type = "checkbox";
  inviteBox.checked = localStorage.getItem(NOTIFY_BUTTON_SHOWN_KEY) === "1";
  inviteBox.addEventListener("change", () => {
    if (inviteBox.checked) localStorage.setItem(NOTIFY_BUTTON_SHOWN_KEY, "1");
    else localStorage.removeItem(NOTIFY_BUTTON_SHOWN_KEY);
    renderNotifyButton();
  });
  const invite = h("label", "settings-check");
  invite.append(inviteBox, " Show \u201c🔔 Enable notifications\u201d in the top bar while they are off");
  on.addEventListener("click", () => {
    // The permission is asked from inside the click: an iPhone allows it only then.
    turnPushOn().then(
      (state) => show(state),
      (err) => show("off", `It didn't work: ${errorText(err)}`)
    );
  });
  off.addEventListener("click", () => void turnPushOff().then(() => show("off")));
  test.addEventListener("click", () => {
    testPush().then(
      () => show("on", "Sent: it should show in a moment."),
      // Shown as the Hub has it now: Off at once when the failure made it drop this device (1.2.2 new-user pass).
      (err) =>
        void pushState().then((state) =>
          show(
            state,
            state === "off"
              ? `The test failed (${errorText(err)}), so the Hub stopped sending to this device. Turn on to get them again.`
              : `The test failed: ${errorText(err)}`
          )
        )
    );
  });
  void pushState().then((state) => show(state));
  section.append(
    h("h3", "", "Notifications on this device"),
    line,
    buttons,
    invite,
    h(
      "p",
      "dialog-hint",
      "For DMs, messages that name you, and replies to your messages; a conversation whose 🔔 is set to none stays " +
        "quiet. The text goes encrypted through the phone's or browser's push service (Apple, Google, Mozilla)."
    )
  );
  return section;
}

/** Which microphone 🎤 uses (Can #13887) and whether a pause sends the recording (Can #13890, #13892); this browser only. */
function voiceRecordingSetting(): HTMLElement {
  const mic = h("select");
  const micNote = h("p", "dialog-hint", "");
  const fill = async (): Promise<void> => {
    const devices = await microphones().catch(() => [] as MediaDeviceInfo[]);
    const chosen = chosenMicrophone();
    const options = [["", "The browser's default"] as [string, string]];
    devices.forEach((d, i) => {
      if (d.deviceId && d.deviceId !== "default") options.push([d.deviceId, d.label || `Microphone ${i + 1}`]);
    });
    if (chosen && !options.some(([id]) => id === chosen)) options.push([chosen, "The one chosen before (not connected now)"]);
    mic.replaceChildren(
      ...options.map(([id, label]) => {
        const option = h("option", "", label);
        option.value = id;
        return option;
      })
    );
    mic.value = chosen;
    micNote.textContent = devices.some((d) => d.label)
      ? "If the chosen one is not connected, the default records instead, and the recording bar says which one it uses."
      : "Microphone names show once this page has used the microphone (record with 🎤 once, then open Settings again).";
  };
  void fill();
  mic.addEventListener("change", () => setChosenMicrophone(mic.value));

  const pause = h("select");
  for (const [ms, label] of [
    [0, "Off: Send (or 🎤 again) sends it"],
    [500, "After a pause of half a second"],
    [1000, "After a pause of 1 second"],
    [2000, "After a pause of 2 seconds"],
  ] as const) {
    const option = h("option", "", label);
    option.value = String(ms);
    pause.append(option);
  }
  pause.value = String(autoSendMs());
  if (pause.value === "") pause.value = "0";
  pause.addEventListener("change", () => setAutoSendMs(Number(pause.value)));
  const section = h("div");
  section.append(
    h("h3", "", "Microphone"),
    mic,
    micNote,
    h("h3", "", "Send a voice message when I stop talking"),
    pause,
    h(
      "p",
      "dialog-hint",
      "When a delay is chosen, a pause longer than it sends what you said so far. It applies to a recording started " +
        "with a tap on 🎤 (holding 🎤 sends when you let go), and only after you have said something; ⏸ stops it while " +
        "you think. Only this browser."
    )
  );
  return section;
}

/**
 * What 🎤 in the message box does (Ümit #22660, #22665, #22666: "like Claude"). First in Settings, as two
 * plainly worded rows, not a select (Ümit #22792: a phone cut the select's choice off and it sat far down).
 */
function micModeSetting(): HTMLElement {
  const group = h("div");
  group.setAttribute("role", "radiogroup");
  group.setAttribute("aria-label", "What 🎤 in the message box does");
  for (const [into, label] of [
    [true, "Writes my words into the box while I talk, so I can fix them; then ➤ sends them as text"],
    [false, "Sends a voice message (the recording and its text)"],
  ] as const) {
    const radio = h("input");
    radio.type = "radio";
    radio.name = "mic-mode";
    radio.checked = voiceIntoBox() === into;
    radio.addEventListener("change", () => setVoiceIntoBox(into));
    const row = h("label", "settings-check");
    row.append(radio, ` ${label}`);
    group.append(row);
  }
  const section = h("div");
  section.append(
    h("h3", "", "🎤 in the message box"),
    group,
    h(
      "p",
      "dialog-hint",
      // ➤ during the recording sends once the last words are in (57758f6, Ümit #25808); 🎤 only stops.
      "While you talk the box is read-only. ➤ stops and sends the words once they are written out; 🎤 again stops so " +
        "you can fix them first, then ➤. Replies by voice from a notification banner stay voice messages. Only this browser."
    )
  );
  return section;
}

/** Whether "✓ · woke compactor" lines show under every message (on), or only when something is wrong or on hover. */
const ROUTING_KEY = "agent-bus.showRouting";
function applyRouting(): void {
  dom.app.classList.toggle("routing-hidden", localStorage.getItem(ROUTING_KEY) === "0");
}
applyRouting();

function routingSetting(): HTMLElement {
  const box = h("input");
  box.type = "checkbox";
  box.checked = localStorage.getItem(ROUTING_KEY) !== "0";
  box.addEventListener("change", () => {
    localStorage.setItem(ROUTING_KEY, box.checked ? "1" : "0");
    applyRouting();
  });
  const label = h("label", "settings-check");
  label.append(box, " Show routing details under messages (✓ delivered, who it woke)");
  const section = h("div", "");
  section.append(
    h("h3", "", "Messages"),
    label,
    h(
      "p",
      "dialog-hint",
      "Off: those lines appear when you hover or tap a message. Messages still waiting, held or expired always show " +
        "theirs. Only this browser; nothing changes for who gets or is woken by a message."
    ),
    threadsSetting()
  );
  return section;
}

/** Threads (Can #14203): reply chains as child conversations of the room; for this person in every browser (Ümit #28999). */
function threadsSetting(): HTMLElement {
  const box = h("input");
  box.type = "checkbox";
  box.checked = threadsOn();
  box.addEventListener("change", () => {
    setThreadsOn(box.checked);
    // The room as it is shown changes now; an open thread closes when they go off.
    if (!box.checked && state.thread !== undefined && state.view.kind === "conversation") location.hash = `#/c/${encodeURIComponent(state.view.id)}`;
    else hooks.applyView(state.view);
  });
  const label = h("label", "settings-check");
  label.append(box, " Threads: show reply chains as threads of the conversation");
  const wrap = h("div");
  wrap.append(
    label,
    h(
      "p",
      "dialog-hint",
      "A message with replies shows \"↳ 3 replies\" in the conversation; a click opens the chain on its own, under a way " +
        "back to the conversation (or Esc). Writing there answers the chain. Built from the messages the page has loaded. " +
        "The same in every browser you sign in from."
    )
  );
  return wrap;
}

/**
 * Typing suggestions (Can #12841–#12853): the word being typed, from word lists in the page (Can #12953, #12955),
 * and the next words when the bus has a "complete" box extension; off until turned on.
 */
function suggestionSetting(): HTMLElement {
  const box = h("input");
  box.type = "checkbox";
  box.checked = suggestionsOn();
  box.addEventListener("change", () => setSuggestionsOn(box.checked));
  const label = h("label", "settings-check");
  label.append(box, " Suggest how to go on while I type");
  const model = suggestionBox()
    ? " The next words come from a small model on the server this Hub is set up with: your draft and the conversation's " +
      "latest messages go to it while you type, and the Hub keeps none of it (English only)."
    : "";
  const section = h("div", "");
  section.append(
    h("h3", "", "Typing"),
    label,
    h(
      "p",
      "dialog-hint",
      // "The rest of the word" undersold it once the Hub suggests whole phrases (demo review D2).
      "As you type, a suggestion appears in grey after the cursor: Tab adds it, → (or Ctrl+→) one word at a time " +
        "(on a phone, tap it in the row of buttons, or × to dismiss it). Escape drops it, and typing something else " +
        "makes it go. Enter still sends what you typed. The rest of the word being typed comes from English and " +
        "Turkish word lists (Turkish also typed without ç ğ ı ö ş ü) " +
        `and from the conversation itself, inside this page.${model} Only this browser.`
    )
  );
  return section;
}



let started = false;

/** The page knows who I am and what this Hub has: Settings opened before that fills in. */
export function settingsKnown(): void {
  started = true;
  if (!dom.settingsDialog.open) return;
  render();
  // Its ✕ had the focus, as in any opening, and is a new one now (Codex #47408).
  dom.settingsDialog.querySelector<HTMLElement>(".dialog-x")?.focus();
}

/** `sender`: opened at their row of Who may notify me (a DM's ⋯). */
export function openSettings(sender?: string): void {
  if (started) render();
  // The page still loads: who I am here and what this Hub has is not known yet.
  else dom.settingsDialog.replaceChildren(settingsHead(), h("p", "dialog-hint", "Loading…"));
  dom.settingsDialog.showModal();
  if (sender !== undefined) showNotifyFrom(sender);
}

dom.settingsBtn.addEventListener("click", () => openSettings());
