// Shared files (the right pane's list) and comments on them (Ümit #25020): any file shared in a conversation may be
// commented on by whoever may read it, for a video or audio file optionally at a moment of it. @system tells the
// conversation as `file> …`, waking the agent that shared the file; a person who shared it is not woken or mentioned,
// and nobody by their own comment. Published versions keep their own comments (published.ts): those belong to a name
// and version and go when it is unpublished, these to the file in the conversation.
import {
  FILE_SYSTEM_SOURCE,
  formatClock,
  SYSTEM_AGENT_ID,
  type DeleteFileCommentResponse,
  type EditFileCommentResponse,
  type FileComment,
  type FileCommentResponse,
  type SharedFilesResponse,
} from "@agent-bus/protocol";
import type { BusContext } from "./context";
import { mayRead, type Reader } from "./conversations";
import { HttpError, readJsonObject } from "./http";
import { recipientsFor } from "./messages";
import { noticeHeld, owe, spendWakes, type Spent } from "./wake-budget";
import { commentInput, commentWake, editInput, noticeText, readerOf, writerOf } from "./published";

/** Most files listed per conversation. */
const MAX_SHARED_FILES = 500;
/** Like the Hub's other notices: an offline agent still gets it when back within a day. */
const NOTICE_HOLD_MS = 24 * 3600_000;

interface CommentRow {
  id: number;
  conversation_id: string;
  file_id: string;
  from_id: string;
  at_ms: number | null;
  text: string;
  created_at: number;
  notice_seq: number | null;
  edited_at: number | null;
}

function commentOf(row: CommentRow): FileComment {
  return {
    id: row.id,
    from: row.from_id,
    text: row.text,
    ...(row.at_ms === null ? {} : { atMs: row.at_ms }),
    createdAt: row.created_at,
    ...(row.notice_seq === null ? {} : { noticeSeq: row.notice_seq }),
    ...(row.edited_at === null ? {} : { editedAt: row.edited_at }),
  };
}

/** `file> @umit on clip.mp4 #12 (at 0:03): …`, naming the agent that shared it when that agent is woken. */
function noticeOf(writer: string, shared: { file: { name: string }; seq: number }, atMs: number | null, said: string, sharer: string | undefined): string {
  const at = atMs === null ? "" : ` (at ${formatClock(atMs)})`;
  return `${FILE_SYSTEM_SOURCE}> @${writer} on ${shared.file.name} #${shared.seq}${at}: ${said}${sharer ? ` @${sharer}` : ""}`;
}

export class SharedFiles {
  constructor(private readonly ctx: BusContext) {}

  /** GET /api/conversations/:id/files, for whoever may read the conversation: its files, newest first, with their comments. */
  get(conversationId: string, reader: Reader): SharedFilesResponse {
    const conversation = this.ctx.db.getConversation(conversationId);
    if (!conversation || !mayRead(this.ctx, conversation, reader)) throw new HttpError(404, `Unknown conversation "${conversationId}"`);
    const byFile = new Map<string, FileComment[]>();
    const rows = this.ctx.db.db
      .query<CommentRow, [string]>("SELECT * FROM shared_file_comments WHERE conversation_id = ?1 ORDER BY id")
      .all(conversation.id);
    for (const row of rows) {
      const list = byFile.get(row.file_id);
      if (list) list.push(commentOf(row));
      else byFile.set(row.file_id, [commentOf(row)]);
    }
    return { files: this.ctx.db.sharedFiles(conversation.id, MAX_SHARED_FILES).map((f) => ({ ...f, comments: byFile.get(f.file.id) ?? [] })) };
  }

  /**
   * POST /api/conversations/:id/files/:fileId/comments {from, text, atMs?}: 404 for an unknown conversation or a file
   * not shared there, 403 for a writer who may not read it. The notice reads `file> @umit on clip.mp4 #12 (at 0:03): …`
   * and wakes (and names) the agent that shared the file, unless that is the commenter.
   */
  async comment(req: Request, conversationId: string, fileId: string): Promise<FileCommentResponse> {
    const body = await readJsonObject(req);
    const writer = writerOf(this.ctx, req, body);
    const conversation = this.ctx.db.getConversation(conversationId);
    if (!conversation) throw new HttpError(404, `Unknown conversation "${conversationId}"`);
    if (!mayRead(this.ctx, conversation, readerOf(writer))) throw new HttpError(403, `Only members of ${conversationId} comment on its files`);
    const shared = this.ctx.db.sharedFile(conversation.id, fileId);
    if (!shared) throw new HttpError(404, `No file "${fileId}" shared in this conversation`);
    const { text, atMs } = commentInput(body, shared.file);
    const now = Date.now();
    const saved = this.ctx.db.db
      .query<CommentRow, [string, string, string, number | null, string, number]>(
        "INSERT INTO shared_file_comments (conversation_id, file_id, from_id, at_ms, text, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6) RETURNING *"
      )
      .get(conversation.id, shared.file.id, writer.id, atMs, text, now)!;
    const recipients = recipientsFor(this.ctx, conversation, SYSTEM_AGENT_ID).map((p) => p.id);
    // The agent that shared it is woken, and any agent the comment names; recipients are the conversation's agents, so
    // a person never is.
    const sharer = shared.from !== writer.id && recipients.includes(shared.from) ? shared.from : undefined;
    const wake = commentWake(recipients, text, writer.id, sharer);
    // An agent's comment wakes out of the conversation's wake budget, as its message would (i11; wake-budget.ts).
    const { notice, spent } = this.ctx.db.db.transaction(() => {
      const spent: Spent = writer.kind === "agent" ? spendWakes(this.ctx, conversation, wake) : { wake };
      const notice = this.ctx.db.insertMessage({
        conversationId: conversation.id,
        from: SYSTEM_AGENT_ID,
        fromKind: "agent",
        text: noticeOf(writer.id, shared, atMs, noticeText(text), sharer),
        files: [],
        createdAt: now,
        recipients,
        wake: spent.wake,
        ...(spent.wouldWake ? { wouldWake: spent.wouldWake } : {}),
        systemSource: FILE_SYSTEM_SOURCE,
        expiresAt: now + NOTICE_HOLD_MS,
      });
      return { notice, spent: owe(this.ctx, conversation, spent, notice, writer.id) };
    })();
    this.ctx.db.db.query("UPDATE shared_file_comments SET notice_seq = ?1 WHERE id = ?2").run(notice.seq, saved.id);
    const updated = this.ctx.db.getConversation(conversation.id) ?? conversation;
    this.ctx.hub.publishMessage(notice, updated);
    noticeHeld(this.ctx, updated, spent, notice.seq);
    return { comment: commentOf({ ...saved, notice_seq: notice.seq }), notice };
  }

  /**
   * PUT /api/conversations/:id/files/:fileId/comments/:commentId {from, text} (Ümit #27784): its writer changes the
   * text; its `file>` notice is changed with it (marked edited), waking nobody again. 404 for a comment not on that
   * file there or one the writer may not read, 403 for someone else's.
   */
  async editComment(req: Request, conversationId: string, fileId: string, commentId: number): Promise<EditFileCommentResponse> {
    const body = await readJsonObject(req);
    const writer = writerOf(this.ctx, req, body);
    const conversation = this.ctx.db.getConversation(conversationId);
    if (!conversation || !mayRead(this.ctx, conversation, readerOf(writer))) throw new HttpError(404, `Unknown conversation "${conversationId}"`);
    const comment = this.ctx.db.db
      .query<CommentRow, [number, string, string]>("SELECT * FROM shared_file_comments WHERE id = ?1 AND conversation_id = ?2 AND file_id = ?3")
      .get(commentId, conversation.id, fileId);
    const shared = comment ? this.ctx.db.sharedFile(conversation.id, fileId) : null;
    if (!comment || !shared) throw new HttpError(404, `No comment ${commentId} on that file here`);
    const text = editInput(comment, writer, body);
    const now = Date.now();
    const saved = this.ctx.db.db
      .query<CommentRow, [string, number, number]>("UPDATE shared_file_comments SET text = ?1, edited_at = ?2 WHERE id = ?3 RETURNING *")
      .get(text, now, commentId)!;
    if (saved.notice_seq !== null) {
      const notice = this.ctx.db.getMessage(saved.notice_seq);
      // The notice names the sharer only if it did when posted (an agent of the conversation, not the writer).
      const sharer = notice && shared.from !== writer.id && notice.text.endsWith(` @${shared.from}`) ? shared.from : undefined;
      this.ctx.db.editMessage(saved.notice_seq, noticeOf(writer.id, shared, saved.at_ms, noticeText(text), sharer), now);
      const changed = this.ctx.db.getMessage(saved.notice_seq);
      if (changed) this.ctx.hub.messageChanged(changed, conversation);
    }
    return { comment: commentOf(saved) };
  }

  /**
   * DELETE /api/conversations/:id/files/:fileId/comments/:commentId {from} (Ümit #27586): the comment's writer deletes
   * it; 404 for a comment not on that file there or one the writer may not read, 403 for someone else's. Its `file>`
   * notice in the conversation stays, as a message does.
   */
  async deleteComment(req: Request, conversationId: string, fileId: string, commentId: number): Promise<DeleteFileCommentResponse> {
    const writer = writerOf(this.ctx, req, await readJsonObject(req));
    const conversation = this.ctx.db.getConversation(conversationId);
    if (!conversation || !mayRead(this.ctx, conversation, readerOf(writer))) throw new HttpError(404, `Unknown conversation "${conversationId}"`);
    const comment = this.ctx.db.db
      .query<CommentRow, [number, string, string]>("SELECT * FROM shared_file_comments WHERE id = ?1 AND conversation_id = ?2 AND file_id = ?3")
      .get(commentId, conversation.id, fileId);
    if (!comment) throw new HttpError(404, `No comment ${commentId} on that file here`);
    if (comment.from_id !== writer.id) throw new HttpError(403, `Only @${comment.from_id} deletes their comment`);
    this.ctx.db.db.query("DELETE FROM shared_file_comments WHERE id = ?1").run(commentId);
    return { deleted: commentId };
  }
}
