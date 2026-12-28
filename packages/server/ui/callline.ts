// A call's lines in its room and its thread, light (Can #46628): no "call>" and no sender over them, a name only where the
// speaker changes, and how the words come about once, at the thread's top.
import { CALL_SYSTEM_SOURCE, type Message } from "@agent-bus/protocol";

export const isCallLine = (message: Pick<Message, "systemSource">): boolean => message.systemSource === CALL_SYSTEM_SOURCE;

const speaker = (message: Message | undefined): string | undefined =>
  message && isCallLine(message) && !message.deletedAt ? /^call> 🎙 ([^:]+): /u.exec(message.text)?.[1] : undefined;

/** What the page shows of call line `message` under `previous`; `opened`: in the call's own thread. */
export function callLine(message: Message, previous: Message | undefined, opened: boolean): { who?: string; spoken: boolean; text: string } {
  const who = speaker(message);
  const text = message.text.slice(message.text.indexOf("> ") + 2);
  if (who !== undefined) return { spoken: true, text: text.slice(text.indexOf(": ") + 2), ...(speaker(previous) === who ? {} : { who }) };
  // Calls from before 1.4.1 also told the agents there what to do; in the room, that a call began is enough.
  const short = text.replace(/, and nobody typed them\. Agents: .*$/su, ".").replace(/: at each pause .*$/su, ".");
  return { spoken: false, text: opened ? short : short.replace(/ What is said is written down here .*$/su, "") };
}
