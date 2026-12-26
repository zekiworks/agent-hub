import type { Message } from "@agent-bus/protocol";
import type { View } from "./state";

/**
 * Functions of app.ts that lower modules call back into. applyView and showMessage reach into nearly every module,
 * and those modules navigate or link to messages, so importing them would make import cycles; app.ts binds the real
 * functions at load, before anything can call them.
 */
export const hooks = {
  applyView: (_view: View): void => {},
  showMessage: (_seq: number): Promise<void> => Promise.resolve(),
  /** `message` shows in the call this page carries (calls.ts). */
  shownInCall: (_message: Message): boolean => false,
  /** I am in a call now: the banners of what it shows go (toast.ts). */
  inCall: (): void => {},
  /** A room's call began or ended (calls.ts): its tab and its row in the list say so. */
  roomCalls: (): void => {},
  roomInView: (): void => {},
  /** Seen from the call this page carries, `view` is the call's own room or another one; undefined without a call. */
  callFrom: (_view: View): "here" | "elsewhere" | undefined => undefined,
  /** Messages that came while a call had their place may be in sight now (unread.ts): then they are read. */
  roomSeen: (): void => {},
};
