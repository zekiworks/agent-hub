// Published files (Can #24644): a file shared in a conversation is published there under a name; another file
// published under the same name (any case) is its next version. Everyone who may read the conversation sees the
// published names with their versions and comments; a comment, for a video or audio file optionally at a moment of it,
// is told in the conversation by @system as `published> …`, waking (an agent) or mentioning (a person) the publisher.
import {
  formatClock,
  mentionedIds,
  PUBLISHED_SYSTEM_SOURCE,
  SYSTEM_AGENT_ID,
  type Conversation,
  type DeleteFileCommentResponse,
  type EditFileCommentResponse,
  type FileComment,
  type FileCommentResponse,
  type PublishedFilesResponse,
  type PublishedName,
  type PublishedVersion,
  type PublishFileResponse,
} from "@agent-bus/protocol";
import type { BusContext } from "./context";
import { mayRead, type Reader } from "./conversations";
import type { ParticipantRecord } from "./db";
import { HttpError, readJsonObject } from "./http";
import { recipientsFor } from "./messages";
import { noticeHeld, owe, spendWakes, type Spent } from "./wake-budget";

const MAX_NAME_CHARS = 80;
const MAX_COMMENT_CHARS = 4000;
/** Longest comment text quoted in the notice. */
const NOTICE_TEXT_CHARS = 600;
/** Like the Hub's other notices: an offline publisher still gets it when back within a day. */
const NOTICE_HOLD_MS = 24 * 3600_000;

interface PublishedRow {
  id: number;
  conversation_id: string;
  file_id: string;
  seq: number;
  name: string;
  version: number;
  published_by: string;
  published_at: number;
}

interface CommentRow {
  id: number;
  published_id: number;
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

/** `body.from` as a participant whose request this is (the writer check of every POST; shared files' comments too). */
export function writerOf(ctx: BusContext, req: Request, body: Record<string, unknown>): ParticipantRecord {
  if (typeof body.from !== "string") throw new HttpError(400, "from must be a participant id");
  const writer = ctx.hub.knownParticipant(body.from.trim().toLowerCase());
  if (!writer) throw new HttpError(400, `Unknown participant "${body.from}"`);
  ctx.checkWriter(req, writer);
  return writer;
}

export const readerOf = (p: ParticipantRecord): Reader => ({ id: p.id, kind: p.kind === "human" ? "human" : "agent" });

/** A comment's text and moment from `body`, checked: some text, not too long; a moment only on a video or audio `file`. */
export function commentInput(body: Record<string, unknown>, file: { mimeType: string } | null): { text: string; atMs: number | null } {
  if (typeof body.text !== "string" || !body.text.trim()) throw new HttpError(400, "Write a comment first");
  const text = body.text.trim();
  if (text.length > MAX_COMMENT_CHARS) throw new HttpError(400, `A comment is at most ${MAX_COMMENT_CHARS} characters (this one is ${text.length})`);
  if (body.atMs === undefined || body.atMs === null) return { text, atMs: null };
  if (typeof body.atMs !== "number" || !Number.isSafeInteger(body.atMs) || body.atMs < 0) throw new HttpError(400, "atMs must be a whole number of milliseconds, 0 or more");
  if (!file || !(file.mimeType.startsWith("video/") || file.mimeType.startsWith("audio/"))) throw new HttpError(400, "A moment (atMs) is only for a video or audio file");
  return { text, atMs: body.atMs };
}

/** A comment as its notice quotes it: shortened when long. */
export const noticeText = (text: string): string => (text.length > NOTICE_TEXT_CHARS ? `${text.slice(0, NOTICE_TEXT_CHARS)}…` : text);

/**
 * Who a comment's notice wakes: whoever the file's owner wakes (`owner`, if not the writer), and the agents the comment
 * @mentions (Ümit #27788: "@message-bus" in a comment reached nobody), never the writer. `recipients` are the
 * conversation's agents, so a person is never woken, as with any notice.
 */
export function commentWake(recipients: string[], text: string, writer: string, owner: string | undefined): string[] {
  const named = new Set(mentionedIds(text));
  return recipients.filter((r) => r !== writer && (r === owner || named.has(r)));
}

/** The editor's check for PUT …/comments/:commentId {from, text}: its writer only; the new text as a new comment's. */
export function editInput(comment: { from_id: string }, writer: ParticipantRecord, body: Record<string, unknown>): string {
  if (comment.from_id !== writer.id) throw new HttpError(403, `Only @${comment.from_id} edits their comment`);
  return commentInput({ text: body.text }, null).text;
}

export class PublishedFiles {
  constructor(private readonly ctx: BusContext) {}

  private get db() {
    return this.ctx.db.db;
  }

  /** The conversation `id` for `reader`; 404 when it does not exist or they may not read it (as its messages). */
  private conversation(id: string, reader: Reader) {
    const conversation = this.ctx.db.getConversation(id);
    if (!conversation || !mayRead(this.ctx, conversation, reader)) throw new HttpError(404, `Unknown conversation "${id}"`);
    return conversation;
  }

  private version(row: PublishedRow, comments: FileComment[]): PublishedVersion {
    const file = this.ctx.db.getFile(row.file_id) ?? { id: row.file_id, name: row.name, size: 0, mimeType: "application/octet-stream", sha256: "" };
    return { id: row.id, version: row.version, file, seq: row.seq, publishedBy: row.published_by, publishedAt: row.published_at, comments };
  }

  /** Every published name of `conversationId`, newest activity (publish or comment) first. */
  private list(conversationId: string): PublishedName[] {
    const rows = this.db
      .query<PublishedRow, [string]>("SELECT * FROM published_files WHERE conversation_id = ?1 ORDER BY version DESC, id DESC")
      .all(conversationId);
    const comments = this.db
      .query<CommentRow, [string]>(
        "SELECT c.* FROM file_comments c JOIN published_files p ON p.id = c.published_id WHERE p.conversation_id = ?1 ORDER BY c.id"
      )
      .all(conversationId);
    const byVersion = new Map<number, FileComment[]>();
    for (const c of comments) {
      const list = byVersion.get(c.published_id);
      if (list) list.push(commentOf(c));
      else byVersion.set(c.published_id, [commentOf(c)]);
    }
    const byName = new Map<string, PublishedRow[]>();
    for (const r of rows) {
      const key = r.name.toLowerCase();
      const list = byName.get(key);
      if (list) list.push(r);
      else byName.set(key, [r]);
    }
    return [...byName.values()]
      .map((versions) => {
        const out = versions.map((r) => this.version(r, byVersion.get(r.id) ?? []));
        const lastActivityAt = Math.max(...out.flatMap((v) => [v.publishedAt, ...v.comments.map((c) => c.createdAt)]));
        return { name: versions[0]!.name, versions: out, lastActivityAt };
      })
      .sort((a, b) => b.lastActivityAt - a.lastActivityAt || b.versions[0]!.id - a.versions[0]!.id);
  }

  /** GET /api/conversations/:id/published. */
  get(conversationId: string, reader: Reader): PublishedFilesResponse {
    return { published: this.list(this.conversation(conversationId, reader).id) };
  }

  /** POST /api/conversations/:id/published {from, fileId, name}. */
  async publish(req: Request, conversationId: string): Promise<PublishFileResponse> {
    const body = await readJsonObject(req);
    const writer = writerOf(this.ctx, req, body);
    const conversation = this.conversation(conversationId, readerOf(writer));
    if (typeof body.fileId !== "string" || !body.fileId) throw new HttpError(400, "fileId must be a file id");
    if (typeof body.name !== "string") throw new HttpError(400, "name must be a string");
    const name = body.name.trim();
    if (!name) throw new HttpError(400, "Give it a name");
    if (/[\r\n]/.test(name)) throw new HttpError(400, "A name is one line");
    if (name.length > MAX_NAME_CHARS) throw new HttpError(400, `A name is at most ${MAX_NAME_CHARS} characters (this one is ${name.length})`);
    const shared = this.ctx.db.sharedFile(conversation.id, body.fileId);
    if (!shared) throw new HttpError(400, `File "${body.fileId}" was not shared in this conversation`);
    // Any case is the same name (in JS, not SQLite's NOCASE: that folds ASCII only, and "Ümit" is "ümit" here too).
    const previous = this.db
      .query<PublishedRow, [string]>("SELECT * FROM published_files WHERE conversation_id = ?1 ORDER BY version DESC")
      .all(conversation.id)
      .filter((r) => r.name.toLowerCase() === name.toLowerCase());
    const again = previous.find((r) => r.file_id === shared.file.id);
    if (again) throw new HttpError(409, `${shared.file.name} is already v${again.version} of "${again.name}"`);
    const row = this.db
      .query<PublishedRow, [string, string, number, string, number, string, number]>(
        `INSERT INTO published_files (conversation_id, file_id, seq, name, version, published_by, published_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7) RETURNING *`
      )
      .get(conversation.id, shared.file.id, shared.seq, name, (previous[0]?.version ?? 0) + 1, writer.id, Date.now())!;
    this.ctx.hub.publishedChanged(conversation);
    const published = this.list(conversation.id).find((p) => p.versions.some((v) => v.id === row.id))!;
    return { published, version: published.versions.find((v) => v.id === row.id)! };
  }

  /** The published version `id` and its conversation, for `reader`; 404 when there is none they may read. */
  private versionFor(id: number, reader: Reader): { row: PublishedRow; conversation: Conversation } {
    const row = this.db.query<PublishedRow, [number]>("SELECT * FROM published_files WHERE id = ?1").get(id);
    const conversation = row ? this.ctx.db.getConversation(row.conversation_id) : null;
    if (!row || !conversation || !mayRead(this.ctx, conversation, reader)) throw new HttpError(404, `No published file ${id}`);
    return { row, conversation };
  }

  /** DELETE /api/conversations/:id/published/:versionId {from}: its publisher or a person; its comments go with it. */
  async unpublish(req: Request, conversationId: string, id: number): Promise<PublishedFilesResponse> {
    const writer = writerOf(this.ctx, req, await readJsonObject(req));
    const { row, conversation } = this.versionFor(id, readerOf(writer));
    if (conversation.id !== this.ctx.db.getConversation(conversationId)?.id) throw new HttpError(404, `No published file ${id} in "${conversationId}"`);
    if (writer.kind !== "human" && writer.id !== row.published_by) {
      throw new HttpError(403, `Only @${row.published_by} (who published it) or a person unpublishes "${row.name}" v${row.version}`);
    }
    this.db.transaction(() => {
      this.db.query("DELETE FROM file_comments WHERE published_id = ?1").run(id);
      this.db.query("DELETE FROM published_files WHERE id = ?1").run(id);
    })();
    this.ctx.hub.publishedChanged(conversation);
    return { published: this.list(conversation.id) };
  }

  /**
   * POST /api/published/:versionId/comments {from, text, atMs?}: the comment, and @system's notice of it in the
   * conversation: `published> @can on "Intro" v2 (at 0:39): …`, waking the publisher if an agent, mentioning a person.
   * The commenter is never woken (or mentioned) by their own comment.
   */
  async comment(req: Request, id: number): Promise<FileCommentResponse> {
    const body = await readJsonObject(req);
    const writer = writerOf(this.ctx, req, body);
    const { row, conversation } = this.versionFor(id, readerOf(writer));
    const { text, atMs } = commentInput(body, this.ctx.db.getFile(row.file_id));
    const said = noticeText(text);
    const now = Date.now();
    const saved = this.db
      .query<CommentRow, [number, string, number | null, string, number]>(
        "INSERT INTO file_comments (published_id, from_id, at_ms, text, created_at) VALUES (?1, ?2, ?3, ?4, ?5) RETURNING *"
      )
      .get(row.id, writer.id, atMs, text, now)!;
    const publisher = row.published_by === writer.id ? undefined : row.published_by;
    const recipients = recipientsFor(this.ctx, conversation, SYSTEM_AGENT_ID).map((p) => p.id);
    const wake = commentWake(recipients, text, writer.id, publisher);
    // An agent's comment wakes out of the conversation's wake budget, as its message would (i11; wake-budget.ts).
    const { notice, spent } = this.db.transaction(() => {
      const spent: Spent = writer.kind === "agent" ? spendWakes(this.ctx, conversation, wake) : { wake };
      const notice = this.ctx.db.insertMessage({
        conversationId: conversation.id,
        from: SYSTEM_AGENT_ID,
        fromKind: "agent",
        text: this.noticeOf(writer.id, row, atMs, said),
        files: [],
        createdAt: now,
        recipients,
        wake: spent.wake,
        ...(spent.wouldWake ? { wouldWake: spent.wouldWake } : {}),
        systemSource: PUBLISHED_SYSTEM_SOURCE,
        expiresAt: now + NOTICE_HOLD_MS,
      });
      return { notice, spent: owe(this.ctx, conversation, spent, notice, writer.id) };
    })();
    this.db.query("UPDATE file_comments SET notice_seq = ?1 WHERE id = ?2").run(notice.seq, saved.id);
    const updated = this.ctx.db.getConversation(conversation.id) ?? conversation;
    this.ctx.hub.publishMessage(notice, updated);
    noticeHeld(this.ctx, updated, spent, notice.seq);
    return { comment: commentOf({ ...saved, notice_seq: notice.seq }), notice };
  }

  /** `published> @can on "Intro" v2 (at 0:39): …`, naming the publisher unless it is the writer. */
  private noticeOf(writer: string, row: PublishedRow, atMs: number | null, said: string): string {
    const publisher = row.published_by === writer ? undefined : row.published_by;
    const at = atMs === null ? "" : ` (at ${formatClock(atMs)})`;
    return `${PUBLISHED_SYSTEM_SOURCE}> @${writer} on "${row.name}" v${row.version}${at}: ${said}${publisher ? ` @${publisher}` : ""}`;
  }

  /**
   * PUT /api/published/:versionId/comments/:commentId {from, text} (Ümit #27784: a comment has a message's ✎): its
   * writer changes the text; its notice in the conversation is changed with it (marked edited), waking nobody again.
   * 404 for a comment not on that version or one the writer may not read, 403 for someone else's.
   */
  async editComment(req: Request, id: number, commentId: number): Promise<EditFileCommentResponse> {
    const body = await readJsonObject(req);
    const writer = writerOf(this.ctx, req, body);
    const { row, conversation } = this.versionFor(id, readerOf(writer));
    const comment = this.db.query<CommentRow, [number, number]>("SELECT * FROM file_comments WHERE id = ?1 AND published_id = ?2").get(commentId, id);
    if (!comment) throw new HttpError(404, `No comment ${commentId} on published file ${id}`);
    const text = editInput(comment, writer, body);
    const now = Date.now();
    const saved = this.db
      .query<CommentRow, [string, number, number]>("UPDATE file_comments SET text = ?1, edited_at = ?2 WHERE id = ?3 RETURNING *")
      .get(text, now, commentId)!;
    if (saved.notice_seq !== null) {
      this.ctx.db.editMessage(saved.notice_seq, this.noticeOf(writer.id, row, saved.at_ms, noticeText(text)), now);
      const notice = this.ctx.db.getMessage(saved.notice_seq);
      if (notice) this.ctx.hub.messageChanged(notice, conversation);
    }
    return { comment: commentOf(saved) };
  }

  /**
   * DELETE /api/published/:versionId/comments/:commentId {from} (Ümit #27586): the comment's writer deletes it; 404 for
   * a comment not on that version or one the writer may not read, 403 for someone else's. Its notice in the
   * conversation stays, as a message does.
   */
  async deleteComment(req: Request, id: number, commentId: number): Promise<DeleteFileCommentResponse> {
    const writer = writerOf(this.ctx, req, await readJsonObject(req));
    this.versionFor(id, readerOf(writer));
    const comment = this.db.query<CommentRow, [number, number]>("SELECT * FROM file_comments WHERE id = ?1 AND published_id = ?2").get(commentId, id);
    if (!comment) throw new HttpError(404, `No comment ${commentId} on published file ${id}`);
    if (comment.from_id !== writer.id) throw new HttpError(403, `Only @${comment.from_id} deletes their comment`);
    this.db.query("DELETE FROM file_comments WHERE id = ?1").run(commentId);
    return { deleted: commentId };
  }
}
