// What another agent says of an agent's request for a yes (Ümit #50046), under the request in its room and in the Inbox.
import type { Message } from "@agent-bus/protocol";
import { requestCheck } from "@agent-bus/protocol";
import { h } from "./html";
import { mentionNodes } from "./text";

/**
 * What the agents who check requests say of this one, under it for everyone who reads it (Ümit #50046): "@codex is
 * checking this request", then "Review approved by @codex". A person's own approval is said elsewhere (Codex #50053).
 */
export function checkLines(message: Message): HTMLElement | undefined {
  const check = message.deletedAt ? undefined : requestCheck(message);
  if (!check) return undefined;
  const box = h("div", "msg-check");
  const line = (kind: string, mark: string, what: string, rest = "", seq?: number): void => {
    const p = h("p", `msg-check-line msg-check-${kind}`);
    p.append(h("strong", "", mark ? `${mark} ${what}` : what));
    if (rest) p.append(`: ${rest}`);
    if (seq !== undefined) p.append(" ", ...mentionNodes(`#${seq}`));
    box.append(p);
  };
  for (const r of check.reviews) {
    if (r.verdict === "approved") line("approved", "✓", `Review approved by @${r.by}`, r.text, r.seq);
    else if (r.verdict === "changes") line("changes", "✕", `@${r.by} says: changes needed`, r.text, r.seq);
    else line("said", "", `@${r.by} answered without a verdict`, r.text, r.seq);
  }
  if (check.reviews.length === 0) {
    if (check.asked) line("asked", "⏳", `@${check.asked} is checking this request`);
    else line("changes", "⚠", "Not reviewed", `${check.checkers.filter((id) => id !== message.from).map((id) => `@${id}`).join(" or ") || "another agent"} is not in this conversation`);
  }
  return box;
}
