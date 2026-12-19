// Asking before a message goes to a room or thread its writer does not send its first line to (Ümit #35075: her "v3
// room" message landed in another room). The Hub knows where she usually sends "v3 room" (POST /api/misplaced, only
// for her own message); the website asks. Every box she writes a message in asks the same: the message box, a banner's
// reply, a bug's comment box, a voice message.
import { placeHeader, type MisplacedCheckResponse } from "@agent-bus/protocol";
import { postJson } from "./api";
import { state } from "./state";

/**
 * Whether to send `text` to conversation `conversationId` or as a reply to `replyToSeq`: true at once when its first
 * line names no place; else, when the Hub says I usually send that line elsewhere, as confirm() answers (OK sends;
 * Cancel keeps it, for the caller to leave as it is). The caller keeps `text` from changing until this answers, and
 * sends exactly it (Codex #35184). Where I usually send it is named only when I may read that room now.
 */
export async function placeConfirmed(text: string, where: { conversationId: string } | { replyToSeq: number }): Promise<boolean> {
  if (!placeHeader(text)) return true;
  const { misplaced } = await postJson<MisplacedCheckResponse>("/api/misplaced", { from: state.me, text, ...where });
  if (!misplaced) return true;
  const usually = misplaced.usual ? `to ${misplaced.usual.path}` : "somewhere else";
  return confirm(`This starts "${misplaced.header}", which you usually send ${usually}. Send here anyway?`);
}
