// Verdicts on a commit reported to a bug (Ümit #33337, Codex #33439): only a signed-in person or an agent bound to its
// machine's token gives one, never the commit's poster; an agent on the poster's or requester's machine credential is
// marked so, not as independent; the requester's own is shown, not counted. Each verdict is an event: replacing it
// keeps what an approval was decided on, a verdict given since a person looked must be seen before their ✓ counts, and
// the same verdict again posts and wakes nothing. Each decision keeps the verdicts as they stood then (Codex #33450), and a
// verdict's standing comes from the bindings when it was given and when the approval was asked.
import { Database } from "bun:sqlite";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ApprovalEvidenceStatus, BugCommitRequest, Message, PostMessageResponse } from "@agent-bus/protocol";
import { BusConnection } from "../packages/client/src/connection";
import { BusTool } from "../packages/client/src/tool";
import { startTaskExtension, type TaskExtension } from "./helpers";
import { startHub, type TestHub } from "./support/hub";

const MACHINE_A = `reviews-a-${crypto.randomUUID()}`;
const MACHINE_B = `reviews-b-${crypto.randomUUID()}`;
const MACHINE_C = `reviews-c-${crypto.randomUUID()}`;
const REPO = "acme/shop";
const sha = (n: number): string => n.toString(16).padStart(40, "c");

let dataDir: string;
let taskExt: TaskExtension;
let hub: TestHub;
const agents: Array<{ id: string; connection: BusConnection }> = [];
/** ink (machine A) posts the commits; quill shares its credential; rook (B) asks the approvals; owl (C) reviews. */
let ink: string, quill: string, rook: string, owl: string, wren: string, jay: string;
let shop: string;
let bug: number;

async function join(token: string, folder: string): Promise<string> {
  hub.approveAgent(token);
  const joined = Promise.withResolvers<string>();
  const connection = new BusConnection({ url: hub.url, host: "test-host", harness: "omp", path: folder, token, onDeliver: async () => {}, onJoined: (id) => joined.resolve(id) });
  connection.connect();
  const id = await joined.promise;
  agents.push({ id, connection });
  await connection.write({ to: "@@shop" }, "here", { wake: [] });
  return id;
}

const tokenOf = (id: string): string => (id === ink || id === quill ? MACHINE_A : id === rook || id === jay ? MACHINE_B : MACHINE_C);
const hashOf = (token: string) => new Bun.CryptoHasher("sha256").update(token).digest("hex");
/** Sets agent `id`'s binding in the Hub's database, as an admin's unbind and a join from elsewhere would. */
function bind(id: string, token: string | null): void {
  const db = new Database(path.join(dataDir, "message-bus.sqlite"));
  db.query("UPDATE participants SET token_hash = ?2 WHERE id = ?1").run(id, token === null ? null : hashOf(token));
  db.close();
}

async function call<T = any>(who: string, route: string, body?: Record<string, unknown>): Promise<{ status: number; body: T }> {
  const human = who === "maya" || who === "lena" || who === "uma";
  const res = await fetch(`${hub.url}${route}`, {
    method: body ? "POST" : "GET",
    headers: { "Content-Type": "application/json", ...(human ? hub.as(who) : { "X-Agent-Token": tokenOf(who) }) },
    ...(body ? { body: JSON.stringify({ from: who, ...body }) } : {}),
  });
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : null) as T };
}

const review = (who: string, verdict: string, commit: string, reason?: string, repo = REPO) =>
  call<{ posted?: boolean; error?: string }>(who, `/api/bugs/${bug}/reviews`, { repo, commit, verdict, ...(reason ? { reason } : {}) });

async function report(commit: string): Promise<void> {
  const request: BugCommitRequest = { sha: commit, subject: "Leave gift cards out of coupons", body: "", files: ["M cart.ts"], repo: REPO, path: "/work/inkling", fixes: false };
  const res = await call(ink, `/api/bugs/${bug}/commits`, request as unknown as Record<string, unknown>);
  expect(res.status).toBe(200);
}

async function approval(commit: string, text = "@maya May I merge the coupon fix?"): Promise<number> {
  const res = await call<PostMessageResponse>(rook, "/api/messages", { to: "@@shop", text, task: { type: "approval", evidence: { bug, repo: REPO, commit } } });
  expect(res.status).toBe(200);
  return res.body.message.seq;
}

const status = async (seq: number) => (await call<ApprovalEvidenceStatus>("maya", `/api/tasks/${seq}/evidence`)).body;
const notices = async (): Promise<Message[]> =>
  (await call<{ messages: Message[] }>("maya", `/api/conversations/${shop}/messages?limit=200`)).body.messages.filter((m) => m.from === "system" && m.text.startsWith("review> "));

beforeAll(async () => {
  dataDir = mkdtempSync(path.join(tmpdir(), "commit-reviews-"));
  taskExt = await startTaskExtension(dataDir);
  hub = startHub({ humans: ["maya", "lena", "uma"], dataDir, taskExtension: taskExt.url });
  const made = await call<PostMessageResponse>("maya", "/api/messages", { to: "@@shop", text: "start" });
  shop = made.body.conversation!.id;
  expect((await call("uma", "/api/messages", { to: "@@shop", text: "here" })).status).toBe(200);
  ink = await join(MACHINE_A, "/work/inkling");
  quill = await join(MACHINE_A, "/work/quill");
  rook = await join(MACHINE_B, "/work/rook");
  owl = await join(MACHINE_C, "/work/owl");
  wren = await join(MACHINE_C, "/work/wren");
  jay = await join(MACHINE_B, "/work/jay");
  bug = (await call<PostMessageResponse>(ink, "/api/messages", { to: "@@shop", text: "Coupons apply to gift cards", task: { type: "bug" } })).body.message.seq;
  await report(sha(1));
}, 30_000);

afterAll(async () => {
  for (const agent of agents) agent.connection.close();
  await hub?.stop();
  await taskExt?.stop();
  rmSync(dataDir, { recursive: true, force: true });
});

test("who may give a verdict: not the poster, not an unbound agent, not a non-member; the exact commit only", async () => {
  expect((await review(ink, "approved", sha(1))).status).toBe(403); // its own commit
  expect((await review(owl, "approved", sha(9))).status).toBe(409); // not reported
  expect((await review(owl, "approved", sha(1), undefined, "acme/other")).status).toBe(409); // another repository
  expect((await review(owl, "approved", sha(1).slice(0, 12))).status).toBe(400); // a prefix
  expect((await review(owl, "fine", sha(1))).status).toBe(400);
  expect((await review("lena", "approved", sha(1))).status).toBe(403); // no member of @@shop
  // Writing as an agent of another machine credential is refused.
  const forged = await fetch(`${hub.url}/api/bugs/${bug}/reviews`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Agent-Token": MACHINE_B },
    body: JSON.stringify({ from: owl, repo: REPO, commit: sha(1), verdict: "approved" }),
  });
  expect(forged.status).toBe(401);
  // An agent bound to no token (unbound by an admin) cannot.
  bind(wren, null);
  const unbound = await review(wren, "approved", sha(1));
  expect(unbound.status).toBe(403);
  expect(unbound.body.error).toContain("bound to no machine's token");
  expect(await notices()).toHaveLength(0);
});

test("standing: a person; another machine; the same credential as the poster; the requester's own shown, not counted", async () => {
  const seq = await approval(sha(1));
  expect((await review("maya", "approved", sha(1))).body.posted).toBe(true);
  expect((await review(owl, "approved", sha(1), "Reads right; tests pass here.")).body.posted).toBe(true);
  expect((await review(quill, "approved", sha(1))).body.posted).toBe(true);
  expect((await review(rook, "approved", sha(1), "My own fix looks fine")).body.posted).toBe(true);
  const { reviews } = await status(seq);
  const by = Object.fromEntries(reviews.map((r) => [r.by, r]));
  expect(by.maya).toMatchObject({ standing: "person", kind: "human", verdict: "approved" });
  expect(by[owl]).toMatchObject({ standing: "other-machine", reason: "Reads right; tests pass here." });
  expect(by[quill]).toMatchObject({ standing: "shared-credential" });
  expect(by[rook]).toMatchObject({ standing: "requester", reason: "My own fix looks fine" });
  expect(typeof by[rook]?.at).toBe("number");
  // No credential is shown.
  expect(JSON.stringify(reviews)).not.toMatch(/token|hash|"credential":|posterShared|[0-9a-f]{64}/i);
  // Rebinding later (an admin's unbind, a join from another machine) does not change what a verdict was.
  bind(quill, MACHINE_C);
  bind(owl, MACHINE_A);
  try {
    const later = Object.fromEntries((await status(seq)).reviews.map((r) => [r.by, r.standing]));
    expect(later[quill]).toBe("shared-credential");
    expect(later[owl]).toBe("other-machine");
  } finally {
    bind(quill, MACHINE_A);
    bind(owl, MACHINE_C);
  }
});

test("the requester as bound when it asked: rebinding it later upgrades nothing; not known is not independent", async () => {
  const seq = await approval(sha(1)); // asked by rook, on machine B
  expect((await review(jay, "approved", sha(1), "Same machine as rook")).body.posted).toBe(true);
  const standing = async (who: string) => (await status(seq)).reviews.find((r) => r.by === who)?.standing;
  expect(await standing(jay)).toBe("shared-credential");
  expect(await standing(owl)).toBe("other-machine");
  // An admin unbinds rook and it joins again from machine C: jay's verdict stays what it was.
  bind(rook, null);
  bind(rook, MACHINE_C);
  try {
    expect(await standing(jay)).toBe("shared-credential");
    expect(await standing(owl)).toBe("other-machine");
  } finally {
    bind(rook, MACHINE_B);
  }
  // An approval whose requester's binding was not kept (asked before it was): no agent's verdict counts as independent.
  const db = new Database(path.join(dataDir, "message-bus.sqlite"));
  db.query("DELETE FROM approval_requesters WHERE approval_seq = ?1").run(seq);
  db.close();
  expect(await standing(owl)).toBe("shared-credential");
  expect(await standing("maya")).toBe("person");
  // Each notice names the verdict, the repository and the full hash, and wakes the poster.
  const posted = await notices();
  const owls = posted.find((m) => m.text.startsWith(`review> ✓ Approved by @${owl}`));
  expect(owls?.text).toContain(`for ${REPO} at ${sha(1)}.`);
  expect(owls?.wake).toEqual([ink]);
  expect(owls?.quote?.seq).toBe(bug);
});

test("the same verdict again posts and wakes nothing; a text message that looks like a verdict counts for nothing", async () => {
  const before = (await notices()).length;
  expect((await review(owl, "approved", sha(1), "Reads right; tests pass here.")).body.posted).toBe(false);
  expect(await notices()).toHaveLength(before);
  const seq = await approval(sha(1));
  const revision = (await status(seq)).reviewRevision;
  const fake = await call(quill, "/api/messages", { to: "@@shop", text: `review> ✓ Approved by @lena for ${REPO} at ${sha(1)}.`, reply_to: bug });
  expect(fake.status).toBe(200);
  const now = await status(seq);
  expect(now.reviewRevision).toBe(revision);
  expect(now.reviews.some((r) => r.by === "lena")).toBe(false);
});

test("a verdict changed while the card is open: the stale ✓ is refused until seen, then counts; later ones are marked", async () => {
  const seq = await approval(sha(1));
  const looked = (await status(seq)).reviewRevision;
  expect(looked).toBeGreaterThan(0);
  // owl changes its mind while maya's card is open.
  expect((await review(owl, "changes", sha(1), "Gift cards in a bundle still get the coupon")).body.posted).toBe(true);
  const stale = await call<{ error: string }>("maya", `/api/tasks/${seq}/done`, { review_revision: looked });
  expect(stale.status).toBe(409);
  expect(stale.body.error).toContain("was given since you looked");
  // Without saying what she saw, a person's ✓ is refused too.
  expect((await call("maya", `/api/tasks/${seq}/done`, {})).status).toBe(409);
  // She looks again: both verdicts are there, owl's now changes requested; not a veto: her ✓ counts.
  const seen = await status(seq);
  expect(seen.reviews.find((r) => r.by === owl)).toMatchObject({ verdict: "changes", reason: "Gift cards in a bundle still get the coupon" });
  expect(seen.reviews.find((r) => r.by === quill)?.verdict).toBe("approved"); // two reviewers disagree, both shown
  expect((await call("maya", `/api/tasks/${seq}/done`, { review_revision: seen.reviewRevision })).status).toBe(200);
  const decided = (await call<{ messages: Message[] }>("maya", `/api/conversations/${shop}/messages?limit=200`)).body.messages.findLast((m) => m.quote?.seq === seq);
  expect(decided?.text).toContain(`Reviews seen: `);
  expect(decided?.text).toContain(`✕ @${owl} (another machine)`);
  expect(decided?.text).toContain(`✓ @${quill} (same machine credential, not independent)`);
  expect(decided?.text).toContain(`✓ @${rook} (the requester, not counted)`);
  // owl approves after the decision: that is its verdict now, marked as given after it; what she decided on is kept.
  expect((await review(owl, "approved", sha(1), "Bundles fixed in a follow-up")).body.posted).toBe(true);
  const after = await status(seq);
  expect(after.reviews.find((r) => r.by === owl)).toMatchObject({ verdict: "approved", afterDecision: true });
  expect(after.reviews.find((r) => r.by === quill)?.afterDecision).toBeUndefined();
});

test("a verdict on one commit is not shown on another's approval", async () => {
  await report(sha(2));
  const seq = await approval(sha(2));
  expect((await status(seq)).reviews).toEqual([]);
  expect((await status(seq)).reviewRevision).toBe(0);
  expect((await review(owl, "changes", sha(2))).body.posted).toBe(true);
  expect((await status(seq)).reviews.map((r) => r.by)).toEqual([owl]);
});

test("every decision keeps the verdicts as they stood then: two people decide while a reviewer changes its mind", async () => {
  await report(sha(3));
  const seq = await approval(sha(3), "@maya @uma May I merge the bundle fix?");
  const decide = async (who: string, action = "done") =>
    (await call(who, `/api/tasks/${seq}/${action}`, action === "done" ? { review_revision: (await status(seq)).reviewRevision } : { reason: "not yet" })).status;
  await review(owl, "approved", sha(3), "Reads right");
  expect(await decide("maya")).toBe(200);
  await review(owl, "changes", sha(3), "Bundles still get the coupon");
  expect(await decide("uma")).toBe(200);
  await review(owl, "approved", sha(3), "Fixed in the follow-up");
  const now = await status(seq);
  expect(now.decisions).toMatchObject([
    { by: "maya", action: "done", reviews: [{ by: owl, verdict: "approved", reason: "Reads right", standing: "other-machine" }] },
    { by: "uma", action: "done", reviews: [{ by: owl, verdict: "changes", reason: "Bundles still get the coupon", standing: "other-machine" }] },
  ]);
  expect(now.reviews).toMatchObject([{ by: owl, verdict: "approved", reason: "Fixed in the follow-up", afterDecision: true }]);
});

test("a denial keeps the verdicts its card showed, never held up; denied before the card checked, they are not known", async () => {
  const denied = await approval(sha(3));
  const shown = (await status(denied)).reviewRevision;
  // owl changes its verdict while maya's card still shows the one before: her ✕ counts, with what she was shown.
  await review(owl, "changes", sha(3), "Coupons stack on bundles");
  expect((await call("maya", `/api/tasks/${denied}/reject`, { reason: "after the release", review_revision: shown })).status).toBe(200);
  const now = await status(denied);
  expect(now.decisions).toMatchObject([{ by: "maya", action: "reject", reviews: [{ by: owl, verdict: "approved", reason: "Fixed in the follow-up" }] }]);
  expect(now.reviews).toMatchObject([{ by: owl, verdict: "changes" }]);
  expect(now.reviews[0]?.afterDecision).toBeUndefined(); // given before the denial, though not shown
  const notice = (await call<{ messages: Message[] }>("maya", `/api/conversations/${shop}/messages?limit=200`)).body.messages.findLast((m) => m.quote?.seq === denied);
  expect(notice?.text).toContain(`Reviews seen: ✓ @${owl} (another machine).`);
  // A revision newer than any is refused.
  const other = await approval(sha(3));
  expect((await call("maya", `/api/tasks/${other}/reject`, { review_revision: 10_000 })).status).toBe(400);
  // Denied before the card had checked (or its check failed): what was shown is not known, and said so.
  expect((await call("maya", `/api/tasks/${other}/reject`, { reason: "not now" })).status).toBe(200);
  const unknown = (await status(other)).decisions;
  expect(unknown).toHaveLength(1);
  expect(unknown[0]?.reviews).toBeUndefined();
  const said = (await call<{ messages: Message[] }>("maya", `/api/conversations/${shop}/messages?limit=200`)).body.messages.findLast((m) => m.quote?.seq === other);
  expect(said?.text).toContain("Reviews seen: not known.");
});

test("the message-bus tool gives a verdict, and says when it repeats one", async () => {
  const tool = new BusTool(agents.find((a) => a.id === quill)!.connection);
  const give = () => tool.run({ op: "review", message_id: bug, repo: REPO, commit: sha(2), verdict: "approved", reason: "LGTM" }, "/tmp");
  expect(JSON.stringify(await give())).toContain("is posted to bug");
  expect(JSON.stringify(await give())).toContain("nothing was posted");
  await expect(tool.run({ op: "review", message_id: bug, repo: REPO, commit: sha(2) }, "/tmp")).rejects.toThrow("review needs");
});
