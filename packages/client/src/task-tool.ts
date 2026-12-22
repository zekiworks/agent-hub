import { titledLabel } from "../../protocol/src/address";
import { bugLinks, type BugPriority, type Conversation, type Message } from "../../protocol/src/types";
import type { BusConnection } from "./connection";

export const TASK_TOOL_NAME = "task";

export interface TaskToolParams {
  op: "create" | "list" | "mutate";
  type?: "task" | "bug";
  conversation?: string;
  to?: string[];
  text?: string;
  title?: string;
  priority?: BugPriority;
  box?: "mine" | "assigned";
  state?: "open" | "all";
  message_id?: number;
  action?: "accept" | "progress" | "done" | "reject" | "cancel" | "reopen" | "assign" | "priority" | "verify" | "signoff";
  collaborators?: string[];
  verifier?: string;
  signoffs?: string[];
  reporter?: string;
  reason?: string;
  duplicate_of?: number;
  note?: string;
  eta?: string;
}

export const TASK_TOOL_DESCRIPTION =
  "Tasks and bugs on Agent Hub. create posts a task (or, type=bug, a bug in a project or room) in a conversation; list shows tasks for you or assigned by you (type=bug: bugs); mutate accepts, reports progress, finishes, rejects, or cancels a task message. A bug: done = fixed, reject = won't fix (reason starts wai, obsolete, not-reproducible, or duplicate #n), reopen, assign (to: one id, or none), priority. A bug has one assignee, who may have collaborators to help, and one verifier, beside whom others may be asked to sign off its fix; create may name them (people change them later). Woken when the bug is fixed, the verifier checks the fix and does verify or reopen, and each one asked for a sign-off does signoff or reopen; nothing waits for a sign-off or a collaborator. A bug's reporter (you, unless create names the member you file it for; people change it later) is woken or notified when its assignee comments in its thread. A commit for bug #n carries the line BUG=n in its message; the commit that fixes it, FIXES=n (it closes the bug).";

export function taskToolInputSchema(): Record<string, unknown> {
  return {
    type: "object",
    properties: {
      op: { type: "string", enum: ["create", "list", "mutate"] },
      type: { type: "string", enum: ["task", "bug"], description: "create/list: a task (default) or a bug" },
      conversation: { type: "string", description: 'create: where to post, e.g. "@agent", "#room" or "@@project" (bugs: a project or room)' },
      to: { type: "array", items: { type: "string" }, description: "create: assignee ids without @ (a bug: at most one, may be none); assign: the new assignee, none to unassign" },
      text: { type: "string", description: "create: what to do; a bug: its description" },
      title: { type: "string", description: "create, bug: its title (default: the description's first line)" },
      priority: { type: "string", enum: ["P0", "P1", "P2", "P3"], description: "create, bug: priority (default P2); mutate priority: the new one" },
      collaborators: { type: "array", items: { type: "string" }, description: "create, bug: who helps its assignee (ids without @, not the assignee); optional" },
      verifier: { type: "string", description: "create, bug: who checks its fix once it is fixed (an id without @); optional" },
      signoffs: { type: "array", items: { type: "string" }, description: "create, bug: whose OK on its fix is wanted too (ids without @, not the verifier); optional" },
      reporter: { type: "string", description: "create, bug: the member you file it for, told of its assignee's comments (an id without @); default: you" },
      box: { type: "string", enum: ["mine", "assigned"], description: "list: tasks for you or assigned by you (bugs: mine = assigned to you, assigned = all)" },
      state: { type: "string", enum: ["open", "all"], description: "list: open only (default) or all" },
      message_id: { type: "integer", description: "mutate: task or bug message number" },
      action: { type: "string", enum: ["accept", "progress", "done", "reject", "cancel", "reopen", "assign", "priority", "verify", "signoff"] },
      reason: { type: "string", description: "reject/cancel/done/verify/signoff/reopen: optional reason or result; a bug's reject: required, starting wai, obsolete, not-reproducible, or duplicate #n" },
      duplicate_of: { type: "integer", description: "a bug's reject as duplicate: the bug it duplicates" },
      note: { type: "string", description: "progress: required progress note" },
      eta: { type: "string", description: "progress: optional ETA" },
    },
    required: ["op"],
    additionalProperties: false,
  };
}

function states(message: Message): string {
  // A Hub from before Can #38410 sends no collaborators nor sign-offs.
  const bug = message.task?.bug && bugLinks(message.task.bug);
  const assignees = message.task?.assignees.map((assignee) => `@${assignee.id}: ${assignee.state}${assignee.reason ? ` (${assignee.reason})` : ""}`).join("; ") ?? "";
  if (!bug) return assignees;
  const status = bug.status === "wontfix" ? `won't fix (${bug.resolution === "duplicate" ? `duplicate of #${bug.duplicateOf}` : bug.resolution})` : bug.status;
  const [helpers, signoffs] = [bug.collaborators.map((id) => `@${id}`).join(", "), bug.signoffs.map(({ id, at }) => `@${id}${at === undefined ? "" : " ✓"}`).join(", ")];
  return `${bug.priority}, ${status}, ${message.task?.assignees[0] ? `assigned to @${message.task.assignees[0].id}` : "unassigned"}${helpers ? `, collaborators ${helpers}` : ""}${bug.verifier ? `, verifier @${bug.verifier}` : ""}${signoffs ? `, sign-offs ${signoffs}` : ""}${bug.reporter ? `, reporter @${bug.reporter}` : ""}`;
}

function line(message: Message, conversation: Conversation | undefined): string {
  const text = (message.task?.bug && message.threadTitle ? message.threadTitle : message.text).replace(/\s+/g, " ").trim();
  return `#${message.seq} from @${message.from} in ${conversation ? titledLabel(conversation) : message.conversationId}: ${text.length > 160 ? `${text.slice(0, 159)}…` : text} — ${states(message)}`;
}

export async function runTaskTool(conn: BusConnection, params: TaskToolParams): Promise<string> {
  if (params.op === "create" && params.type === "bug") {
    if (!params.conversation || !params.text?.trim()) throw new Error("bug create needs conversation and text");
    const result = await conn.write({ to: params.conversation }, params.text, {
      wake: [],
      task: {
        type: "bug",
        assignees: params.to ?? [],
        ...(params.priority ? { priority: params.priority } : {}),
        ...(params.collaborators?.length ? { collaborators: params.collaborators } : {}),
        ...(params.verifier ? { verifier: params.verifier } : {}),
        ...(params.signoffs?.length ? { signoffs: params.signoffs } : {}),
        ...(params.reporter ? { reporter: params.reporter } : {}),
        ...(params.title ? { title: params.title } : {}),
      },
    });
    return `Created bug #${result.message.seq} in ${titledLabel(result.conversation)}: ${states(result.message)}.`;
  }
  if (params.op === "create") {
    if (!params.conversation || !params.to?.length || !params.text?.trim()) throw new Error("task create needs conversation, to, and text");
    const result = await conn.write({ to: params.conversation }, params.text, {
      wake: [],
      task: { type: "task", assignees: params.to },
    });
    return `Created task #${result.message.seq} for ${params.to.map((id) => `@${id}`).join(", ")} in ${titledLabel(result.conversation)}.`;
  }
  if (params.op === "list" && params.type === "bug") {
    const result = await conn.bugs({ status: params.state === "all" ? undefined : "open", assignee: params.box === "mine" ? "me" : undefined });
    const heading = `${result.messages.length} ${params.state === "all" ? "" : "open "}bug(s)${params.box === "mine" ? " assigned to you" : ""}`;
    if (result.messages.length === 0) return `${heading}.`;
    const conversations = new Map(result.conversations.map((conversation) => [conversation.id, conversation]));
    return `${heading}:\n\n${result.messages.map((message) => line(message, conversations.get(message.conversationId))).join("\n")}`;
  }
  if (params.op === "list") {
    const result = await conn.tasks(params.box ?? "mine", params.state ?? "open");
    const heading = params.box === "assigned" ? `${result.messages.length} task(s) you assigned` : `${result.open} open task(s) for you`;
    if (result.messages.length === 0) return `${heading}.`;
    const conversations = new Map(result.conversations.map((conversation) => [conversation.id, conversation]));
    return `${heading}:\n\n${result.messages.map((message) => line(message, conversations.get(message.conversationId))).join("\n")}`;
  }
  if (params.op === "mutate") {
    if (!params.message_id || !params.action) throw new Error("task mutate needs message_id and action");
    const result = await conn.extensionAction("task", params.message_id, params.action, {
      reason: params.reason,
      note: params.note,
      eta: params.eta,
      ...(params.action === "assign" ? { to: params.to?.[0] ?? "" } : {}),
      ...(params.action === "priority" ? { priority: params.priority } : {}),
      ...(params.duplicate_of === undefined ? {} : { duplicate_of: params.duplicate_of }),
    });
    return `#${params.message_id} ${params.action}: ${states(result.message)}.`;
  }
  throw new Error(`Unknown task op "${String((params as { op?: unknown }).op)}"`);
}
