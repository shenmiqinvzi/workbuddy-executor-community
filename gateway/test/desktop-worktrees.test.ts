import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import type { Config } from "../src/config.js";
import type { ChoiceRequest } from "../src/comparison-decisions.js";
import { TaskStore } from "../src/task-store.js";
import { TaskWorktrees } from "../src/task-worktrees.js";
import { openWorkbenchReadStore } from "../scripts/workbench-read-store.mjs";
import { DesktopWorktreeSession } from "../src/desktop-worktrees.js";
import { operationDigest } from "../src/operation-admission.js";
import { reviewFixture } from "./support/review-fixture.js";
import { acceptedReviewFixture } from "./support/cross-review-accepted.js";
import { CrossReviewDecisions } from "../src/cross-review-decisions.js";

function sessionFor(config: Config) {
  return new DesktopWorktreeSession(config, taskId => {
    const reader = openWorkbenchReadStore(config.dbFile);
    try { return reader.worktrees.panel(taskId); }
    finally { reader.close(); }
  });
}

function enable(t: TestContext) {
  const original = process.env.WORKBUDDY_DESKTOP_DISPATCH_ENABLED;
  process.env.WORKBUDDY_DESKTOP_DISPATCH_ENABLED = "1";
  t.after(() => {
    if (original === undefined) delete process.env.WORKBUDDY_DESKTOP_DISPATCH_ENABLED;
    else process.env.WORKBUDDY_DESKTOP_DISPATCH_ENABLED = original;
  });
}

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["--no-optional-locks", ...args],
  { cwd, stdio: "pipe", windowsHide: true, encoding: "utf8" });

// Bind the entire source checkout, including users' untracked files and the
// adopted file. The worktree registration itself legitimately changes in .git.
function sourceDigest(root: string) {
  const files = fs.readdirSync(root, { recursive: true }).filter(name =>
    name.split(path.sep)[0] !== ".git" && fs.statSync(path.join(root, name)).isFile()).sort();
  return [...files, ".git/index"].map(name => [name, createHash("sha256").update(fs.readFileSync(path.join(root, name))).digest("hex")]);
}

async function accepted(t: TestContext, executor: "workbuddy" | "dsh") {
  enable(t);
  const f = await reviewFixture(t, executor, { isolated: true });
  const name = "src/answer.cjs", output = path.join(f.workspace, name), source = path.join(f.original, name);
  git(f.original, "add", "src/input.js");
  fs.appendFileSync(path.join(f.original, "src", "input.js"), "// unstaged\n");
  await f.finish(true, undefined, () => fs.writeFileSync(output, "module.exports = 42;\n"));
  const review = f.review();
  f.service.acceptReview({ ...f.op(), reviewId: review.reviewId });
  const trees = f.store.worktrees, session = sessionFor(f.config);
  assert.equal(session.available, true);
  const snapshot = () => [git(f.original, "rev-parse", "HEAD"), fs.readFileSync(path.join(f.original, ".git", "index")),
    fs.readFileSync(path.join(f.original, "src", "input.js")), fs.readFileSync(path.join(f.original, "README.md"))];
  const preview = trees.preview("task");
  assert.equal(preview.canAdopt, true);
  return { ...f, session, trees, source, output, name, snapshot, review, preview,
    adopt: { taskId: "task", action: "adopt", previewId: preview.previewId } };
}

test("quality adoption requires a fresh native confirmation and rechecks the reviewer before writing", async t => {
  enable(t);
  const { f, inputs, dispatch, ref, evidence } = await acceptedReviewFixture(t);
  const { store, config, original, runs } = f;
  const taskId = "task", source = path.join(original, "src", "change.js");
  const file = fs.readFileSync(source), index = fs.readFileSync(path.join(original, ".git", "index"));
  const candidate = fs.readFileSync(path.join(f.workspace, "src", "change.js"));
  const panel = () => {
    const r = openWorkbenchReadStore(config.dbFile, {runsDir:runs});
    try { return r.worktrees.panel(taskId); } finally { r.close(); }
  };
  const desktop = new DesktopWorktreeSession(config, panel);
  const adopt = { taskId, action: "adopt", previewId: panel().previewId };
  assert.throws(() => desktop.review(adopt), {code:"WORKTREE_CROSS_REVIEW_REQUIRED"});
  const decisions = new CrossReviewDecisions(store, inputs, dispatch);
  const finding = { kind:"finding", first:2, last:2, severity:"general", decision:"confirmed",
    reason:"The discrepancy reproduces.", steps:"Evaluate at 48", expected:"true", actual:"false",
    impact:"Reminder delayed", requirement:{first:3,last:3}, target:{file:"files/src/change.js",first:1,last:1} };
  const request = { inputId:ref.inputId, requestId:randomUUID(), expectedEvidenceDigest:evidence.evidenceDigest,
    findings:{ coverage:"reviewed_findings", limits:"Synthetic dispositions for a temporary checkout", segments:[
      {kind:"context",first:1,last:1,reason:"Header"}, finding,
      {...finding,first:3,last:3,decision:"dismissed",steps:"Evaluate at 47",expected:"false",actual:"false",
        impact:"No early reminder",reason:"The case does not reproduce."},
      {kind:"context",first:4,last:4,reason:"Scope"},
    ] } };
  decisions.recordFromLocalCoordinator({...request, expectedDecisionDigest:decisions.preview(request).decisionDigest});
  const ready = panel();
  assert.equal(ready.reviewStatus?.state,"ready");
  assert.equal(ready.canAdopt,true);
  assert.throws(() => desktop.review(adopt), {code:"WORKTREE_STALE"});
  adopt.previewId = ready.previewId;
  const ticket = () => {
    const {confirmation,text} = desktop.review(adopt);
    assert.ok(text.includes(ready.reviewStatus.proofDigest) && text.includes(ready.diff));
    return {...adopt,confirmationId:confirmation.confirmationId};
  };
  const first = ticket();
  const saved = store.database.prepare("SELECT * FROM cross_review_decisions").get()!;
  store.database.prepare("DELETE FROM cross_review_decisions WHERE input_id=?").run(ref.inputId);
  assert.equal(panel().reviewStatus.state, "stale");
  assert.throws(() => desktop.commit(first), {code:"WORKTREE_STALE"});
  assert.throws(() => desktop.commit(first), {code:"CONFIRMATION_ALREADY_USED"});
  assert.deepEqual(fs.readFileSync(source), file);
  store.database.prepare("INSERT INTO cross_review_decisions VALUES(?,?,?,?)")
    .run(saved.input_id!,saved.request_id!,saved.body!,saved.checksum!);
  const second = ticket();
  assert.deepEqual(desktop.commit(second), {taskId,stage:"closed",decision:"adopt",cleanupPending:false});
  assert.throws(() => desktop.commit(second), {code:"CONFIRMATION_ALREADY_USED"});
  assert.equal(panel().receipt.reviewProofDigest,ready.reviewStatus.proofDigest);
  assert.deepEqual(fs.readFileSync(source),candidate);
  assert.deepEqual(fs.readFileSync(path.join(original,".git","index")),index);
  assert.equal(decisions.get(ref.inputId).status,"history_only");
});

test("desktop WorkBuddy adoption is confirmed once, preserves the index and retries only cleanup", async t => {
  const f = await accepted(t, "workbuddy");
  const before = f.snapshot(), originalTask = f.current();
  const dataVersion = () => f.store.database.prepare("PRAGMA data_version").get();
  const version = dataVersion();
  const { confirmation, text } = f.session.review(f.adopt);
  assert.equal(confirmation.action, "worktree");
  assert.equal(confirmation.subject, "adopt:task");
  assert.equal(confirmation.revision, f.adopt.previewId);
  for (const part of [f.original, f.workspace, f.preview.base!, f.name, f.preview.diff]) assert.ok(text.includes(part));
  assert.deepEqual(dataVersion(), version);
  assert.deepEqual(f.snapshot(), before);
  const command = { ...f.adopt, confirmationId: confirmation.confirmationId };
  assert.throws(() => f.session.commit({ ...command, action: "discard" }), { code: "CONFIRMATION_REQUIRED" });
  assert.throws(() => sessionFor(f.config).commit(command), { code: "CONFIRMATION_REQUIRED" });
  git(f.original, "worktree", "lock", f.workspace);
  const pending = f.session.commit(command);
  assert.deepEqual(pending, { taskId: "task", stage: "cleanup", decision: "adopt", cleanupPending: true });
  const receipt = f.trees.status("task").receipt!;
  assert.deepEqual(receipt.files, [f.name]);
  const locked = f.trees.panel("task");
  assert.equal(locked.stage, "cleanup");
  assert.equal(locked.receipt?.decision, "adopt");
  assert.equal(locked.receipt?.cleanupPending, true);
  assert.ok(locked.receipt?.cleanupCode);
  assert.equal("previewId" in locked, false);
  assert.deepEqual(f.snapshot(), before);
  assert.equal(git(f.original, "ls-files", "--others", "--exclude-standard").trim(), f.name);
  execFileSync(process.execPath, ["-e", "require('node:assert/strict').equal(require('./src/answer.cjs'), 42)"],
    { cwd: f.original, windowsHide: true });
  git(f.original, "worktree", "unlock", f.workspace);
  assert.throws(() => f.session.commit(command), { code: "CONFIRMATION_ALREADY_USED" });
  assert.throws(() => f.session.review(f.adopt), { code: "WORKTREE_STALE" });
  assert.ok(fs.existsSync(f.workspace));
  fs.writeFileSync(f.source, "user edit after adoption\n");
  const beforeRetry = sourceDigest(f.original);
  const retry = { ...f.adopt, action: "cleanup" };
  const next = sessionFor(f.config);
  assert.throws(() => next.review({ ...retry, previewId: "f".repeat(64) }), { code: "WORKTREE_STALE" });
  const cleanup = next.review(retry);
  assert.match(cleanup.text, /已采纳/);
  assert.ok(!cleanup.text.includes(f.preview.diff));
  assert.deepEqual(next.commit({ ...retry, confirmationId: cleanup.confirmation.confirmationId }),
    { taskId: "task", stage: "closed", decision: "adopt", cleanupPending: false });
  assert.equal(f.trees.status("task").receipt?.resolvedAt, receipt.resolvedAt);
  assert.deepEqual(sourceDigest(f.original), beforeRetry);
  assert.equal(fs.existsSync(f.workspace), false);
  assert.equal(fs.readFileSync(f.source, "utf8"), "user edit after adoption\n");
  assert.deepEqual(f.current(), originalTask);
  assert.deepEqual(f.snapshot(), before);
});

test("U5.3 a lost adoption receipt leaves an unresolved transfer, never a cleanup or a second write", async t => {
  const f = await accepted(t, "workbuddy");
  const originalTask = f.current(), before = f.snapshot();
  const ticket = f.session.review(f.adopt).confirmation;
  // Interrupt the real path after Git applied the patch, before its first
  // durable receipt. The prior claim remains visible to a restarted reader.
  f.store.database.exec(`CREATE TRIGGER interrupt_receipt BEFORE UPDATE OF receipt ON task_worktrees
    WHEN OLD.stage='resolving' AND NEW.stage='cleanup'
    BEGIN SELECT RAISE(ABORT, 'synthetic lost adoption receipt'); END`);
  try {
    assert.throws(() => f.session.commit({ ...f.adopt, confirmationId: ticket.confirmationId }), /synthetic lost adoption receipt/);
  } finally { f.store.database.exec("DROP TRIGGER interrupt_receipt"); }
  // Git may convert checkout line endings. Compare content here, then
  // require byte-identical source files and index across recovery below.
  assert.equal(fs.readFileSync(f.source, "utf8").replace(/\r\n/g, "\n"), fs.readFileSync(f.output, "utf8"));
  assert.deepEqual(f.snapshot(), before);
  const reader = openWorkbenchReadStore(f.config.dbFile);
  try {
    const unknown = reader.worktrees.panel("task");
    assert.equal(unknown.stage, "resolving");
    assert.equal(unknown.receipt, null);
    assert.equal(unknown.taskState, "accepted");
    assert.equal("previewId" in unknown, false);
    assert.equal("canAdopt" in unknown, false);
  } finally { reader.close(); }
  fs.writeFileSync(f.source, "manual edit during recovery\n");
  const after = sourceDigest(f.original), restarted = sessionFor(f.config);
  for (const action of ["adopt", "discard", "cleanup"])
    assert.throws(() => restarted.review({ ...f.adopt, action }), { code: "WORKTREE_STALE" });
  assert.throws(() => f.trees.finish("task", "adopt", f.adopt.previewId), { code: "WORKTREE_NOT_OPEN" });
  assert.throws(() => f.trees.retryCleanup("task", "adopt", f.adopt.previewId), { code: "WORKTREE_STALE" });
  assert.deepEqual(sourceDigest(f.original), after);
  assert.deepEqual(f.current(), originalTask);
  assert.ok(fs.existsSync(f.output));
  assert.equal(f.trees.status("task").stage, "resolving");
});

test("desktop DSH refuses a post-confirmation source collision and discards only the reviewed tree", async t => {
  const f = await accepted(t, "dsh");
  const before = f.snapshot(), ticket = f.session.review(f.adopt).confirmation;
  fs.writeFileSync(f.source, "my local file\n");
  assert.throws(() => f.session.commit({ ...f.adopt, confirmationId: ticket.confirmationId }), { code: "WORKTREE_STALE" });
  const conflict = f.trees.preview("task");
  assert.equal(conflict.stage, "open");
  assert.equal(conflict.receipt, null);
  assert.deepEqual(conflict.conflictFiles, [f.name]);
  assert.equal(conflict.adoptionBlocker, "WORKTREE_CONFLICT");
  assert.equal(conflict.canAdopt, false);
  const request = { ...f.adopt, previewId: conflict.previewId };
  assert.throws(() => f.session.review(request), { code: "WORKTREE_CONFLICT" });
  const discard = { ...request, action: "discard" };
  const review = f.session.review(discard);
  assert.match(review.text, /临时文件和忽略文件/);
  fs.writeFileSync(path.join(f.workspace, "extra.tmp"), "created after confirmation");
  assert.throws(() => f.session.commit({ ...discard, confirmationId: review.confirmation.confirmationId }), { code: "WORKTREE_STALE" });
  assert.ok(fs.existsSync(f.output));
  const refreshed = { ...discard, previewId: f.trees.preview("task").previewId };
  const { confirmation } = f.session.review(refreshed);
  assert.deepEqual(f.session.commit({ ...refreshed, confirmationId: confirmation.confirmationId }),
    { taskId: "task", stage: "closed", decision: "discard", cleanupPending: false });
  assert.equal(fs.readFileSync(f.source, "utf8"), "my local file\n");
  assert.deepEqual(f.snapshot(), before);
  assert.equal(fs.existsSync(f.workspace), false);
});

test("new review, expired confirmation and another client's decision cannot be replayed", async t => {
  const f = await accepted(t, "dsh");
  const expired = f.session.review(f.adopt).confirmation;
  const clock = t.mock.method(Date, "now", () => Date.parse(expired.issuedAt) + 300_000);
  try { assert.throws(() => f.session.commit({ ...f.adopt, confirmationId: expired.confirmationId }), { code: "DRAFT_EXPIRED" }); }
  finally { clock.mock.restore(); }
  const ticket = f.session.review(f.adopt).confirmation;
  const newer = { ...f.review.review, reviewId: "review-newer", supersedesReviewId: f.review.reviewId };
  f.store.database.prepare("INSERT INTO task_review_records VALUES(?,?,?,?,?)")
    .run(newer.reviewId, "task", "review", operationDigest(newer), JSON.stringify(newer));
  assert.throws(() => f.session.commit({ ...f.adopt, confirmationId: ticket.confirmationId }), { code: "WORKTREE_STALE" });
  assert.equal(fs.existsSync(f.source), false);
  const stale = f.trees.preview("task");
  assert.equal(stale.adoptionBlocker, "WORKTREE_REVIEW_STALE");
  const discard = { ...f.adopt, action: "discard", previewId: stale.previewId };
  const pending = f.session.review(discard).confirmation;
  git(f.original, "worktree", "lock", f.workspace);
  const decision = f.trees.finish("task", "discard", stale.previewId);
  assert.equal(decision.cleanupPending, true);
  git(f.original, "worktree", "unlock", f.workspace);
  assert.throws(() => f.session.commit({ ...discard, confirmationId: pending.confirmationId }), { code: "WORKTREE_STALE" });
  assert.ok(fs.existsSync(f.workspace), "stale discard must not silently retry cleanup");
  assert.deepEqual(f.trees.status("task").receipt, decision);
});

test("inactive desktop, incompatible storage and active worktrees cannot issue a confirmation", async t => {
  enable(t);
  const f = await reviewFixture(t, "workbuddy", { isolated: true });
  const request = { taskId: "task", action: "discard", previewId: f.store.worktrees.preview("task").previewId };
  process.env.WORKBUDDY_DESKTOP_DISPATCH_ENABLED = "0";
  const disabled = sessionFor(f.config);
  assert.equal(disabled.available, false);
  assert.throws(() => disabled.review(request), { code: "DISPATCH_NOT_ENABLED" });
  process.env.WORKBUDDY_DESKTOP_DISPATCH_ENABLED = "1";
  const session = sessionFor(f.config);
  assert.throws(() => session.review(request), { code: "WORKTREE_ACTIVE" });
  assert.throws(() => session.review({ ...request, workspace: f.original }), { code: "INVALID_REQUEST" });
  const dbFile = path.join(f.root, "legacy.sqlite"), legacy = new DatabaseSync(dbFile);
  legacy.exec("CREATE TABLE tasks(task_id TEXT PRIMARY KEY)");
  legacy.close();
  const initial = fs.readFileSync(dbFile), old = sessionFor({ ...f.config, dbFile });
  assert.equal(old.available, false);
  assert.throws(() => old.review(request), { code: "GATEWAY_UPGRADE_REQUIRED" });
  assert.deepEqual(fs.readFileSync(dbFile), initial);
});

function groupSession(t: TestContext) {
  enable(t);
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "desktop-choice-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const config = { dbFile: path.join(root, "state.sqlite") } as Config;
  new TaskStore(config.dbFile).close();
  const source = path.join(root, "source"), base = "f".repeat(40);
  const groupId = randomUUID(), groupDigest = "a".repeat(64), choiceId = "b".repeat(64);
  const preview: ReturnType<TaskWorktrees["previewChoice"]> = {
    groupId, groupDigest, choiceId, source, base, decisionVersion: 0, canDiscardAll: true,
    candidates: (["A","B"] as const).map(slot => ({
      slot, taskId: "task-" + slot, workspace: path.join(root, "tree-" + slot),
      previewId: slot.toLowerCase().repeat(64), canAdopt: true, blocker: null, diffIssue: null,
      changes: [{ kind: "added", file: slot + ".mjs" }], diff: "diff --git " + slot + ".mjs\n+content-" + slot + "\n",
    })),
  };
  const status = (taskId: string) => {
    const c = preview.candidates.find(item => item.taskId === taskId)!;
    return { taskId, workspace: c.workspace, source, base, stage: "open", receipt: null,
      comparison: { groupId, groupDigest, slot: c.slot } };
  };
  const detail = (id: string) => ({ ...status(id), taskState: "accepted" });
  const read = (id: string, digest: string) => {
    assert.equal(id, groupId);
    assert.equal(digest, groupDigest);
    return structuredClone(preview);
  };
  const writes: ChoiceRequest[] = [];
  let pending = false;
  t.mock.method(TaskWorktrees.prototype, "status", status);
  t.mock.method(TaskWorktrees.prototype, "previewChoice", read);
  t.mock.method(TaskWorktrees.prototype, "decideChoice", (request: ChoiceRequest) => {
    writes.push(request);
    const now = new Date().toISOString();
    return { request, decisionVersion: 1, state: pending ? "pending" : "decided", reservedAt: now, decidedAt: pending ? null : now };
  });
  const session = new DesktopWorktreeSession(config, detail, read);
  const request = { taskId: "task-B", action: "chooseA", previewId: choiceId };
  return { config, session, detail, preview, request, writes, interrupt: () => { pending = true; } };
}

test("U11.2 desktop confirmation binds both candidates, one full patch and a private one-use request", t => {
  const { session, preview, request, writes } = groupSession(t);
  for (const [action, choice] of [["chooseA","A"],["chooseB","B"],["discardBoth","discard"]] as const) {
    const input = { ...request, action, taskId: choice === "B" ? "task-A" : request.taskId };
    const { text, confirmation } = session.review(input);
    assert.equal(confirmation.subject, action + ":" + input.taskId);
    for (const value of [preview.source, preview.base, preview.groupId, preview.groupDigest, "不可撤销",
      ...preview.candidates.flatMap(c => [c.taskId,c.workspace])]) assert.ok(text.includes(value));
    if (choice === "discard") {
      assert.match(text, /原项目保持不变.*清理两棵隔离目录/s);
      assert.match(text, /A\.mjs.*B\.mjs/s);
      assert.doesNotMatch(text, /content-/);
    } else {
      for (const c of preview.candidates) assert.equal(text.includes(c.diff), c.slot === choice);
      assert.match(text, /另行确认清理/);
    }
    const commit = { ...input, confirmationId: confirmation.confirmationId };
    assert.throws(() => session.commit({ ...commit, action: "discard" }), { code: "CONFIRMATION_REQUIRED" });
    assert.throws(() => session.commit({ ...commit, taskId: input.taskId === "task-A" ? "task-B" : "task-A" }),
      { code: "CONFIRMATION_REQUIRED" });
    assert.deepEqual(session.commit(commit), { taskId: input.taskId, stage: "decided", choice });
    const saved = writes.at(-1)!;
    assert.match(saved.requestId, /^[a-f0-9-]{36}$/);
    assert.deepEqual(saved, { groupId: preview.groupId, groupDigest: preview.groupDigest, choiceId: input.previewId,
      decisionVersion: 0, choice, requestId: saved.requestId });
    assert.throws(() => session.commit(commit), { code: "CONFIRMATION_ALREADY_USED" });
  }
  assert.equal(new Set(writes.map(w => w.requestId)).size, 3);
  assert.equal(writes.length, 3);
});

test("U11.2 desktop refuses untrusted fields, stale peers, blocked choices and incomplete patches", t => {
  const { config, detail, session, preview, request, writes } = groupSession(t);
  const old = new DesktopWorktreeSession(config, detail);
  assert.throws(() => old.review(request), { code: "GATEWAY_UPGRADE_REQUIRED" });
  for (const extra of [{ groupId: preview.groupId }, { requestId: randomUUID() }, { action: "chooseBoth" }, { choice: "B" }])
    assert.throws(() => session.review({ ...request, ...extra }), { code: "INVALID_REQUEST" });
  assert.throws(() => session.review({ ...request, previewId: "c".repeat(64) }), { code: "WORKTREE_STALE" });
  const a = preview.candidates[0]!, b = preview.candidates[1]!;
  const confirm = () => ({ ...request, confirmationId: session.review(request).confirmation.confirmationId });
  const first = confirm();
  b.previewId = "c".repeat(64);
  assert.throws(() => session.commit(first), { code: "WORKTREE_STALE" });
  const second = confirm();
  a.diff += "+late edit\n";
  assert.throws(() => session.commit(second), { code: "WORKTREE_STALE" });
  a.canAdopt = false;
  assert.throws(() => session.review(request), { code: "COMPARISON_INELIGIBLE" });
  a.canAdopt = true;
  a.diffIssue = "limit";
  assert.throws(() => session.review(request), { code: "COMPARISON_INELIGIBLE" });
  a.diffIssue = null;
  a.diff = "x".repeat(980_001);
  assert.throws(() => session.review(request), { code: "WORKTREE_LIMIT" });
  assert.deepEqual(writes, []);
});

test("U11.2 desktop never reports a pending group decision as a final receipt or reuses its confirmation", t => {
  const { session, request, interrupt, writes } = groupSession(t);
  const confirmed = { ...request, confirmationId: session.review(request).confirmation.confirmationId };
  interrupt();
  assert.throws(() => session.commit(confirmed), { code: "COMPARISON_PENDING" });
  assert.throws(() => session.commit(confirmed), { code: "CONFIRMATION_ALREADY_USED" });
  assert.equal(writes.length, 1);
});
