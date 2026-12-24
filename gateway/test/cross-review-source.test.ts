import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { AdmissionError } from "../src/collaboration.js";
import { reviewSource } from "../src/cross-review-source.js";
import { reviewFixture } from "./support/review-fixture.js";

const stale = { code: "CROSS_REVIEW_STALE" };
const pending = { code: "CROSS_REVIEW_NOT_READY" };
const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["--no-optional-locks", ...args],
  { cwd, windowsHide: true, stdio: "pipe" });

async function accepted(t: TestContext, executor: "dsh" | "workbuddy" = "dsh", crossReview = true) {
  const f = await reviewFixture(t, executor, { isolated: true, crossReview, semantic: true });
  const read = () => reviewSource(f.store, f.runs, "task");
  assert.throws(read, pending);
  await f.finish(true, undefined, () => {
    fs.writeFileSync(path.join(f.workspace, "src", "change.js"), "export const expired = age => age > 48;\n");
    if (executor === "workbuddy") {
      const folder = path.join(f.workspace, "src", "new");
      fs.mkdirSync(folder);
      fs.renameSync(path.join(f.workspace, "src", "remove.js"), path.join(folder, "moved.js"));
    }
  });
  const { reviewId } = f.review();
  assert.throws(read, pending);
  f.service.acceptReview({ ...f.op(), reviewId });
  return { f, read, reviewId };
}

for (const executor of ["workbuddy", "dsh"] as const) {
  test("U10 " + executor + " source verifies the closed implementation without writing or exposing original files", async t => {
    const { f, read, reviewId } = await accepted(t, executor);
    const task = f.current(), before = f.prompts();
    const inventory = () => [f.original, f.workspace].map(root => {
      const index = git(root, "rev-parse", "--git-path", "index").toString().trim();
      return [hash(fs.readFileSync(path.resolve(root, index))), ...fs.readdirSync(root, { recursive: true, encoding: "utf8" })
        .filter(name => name.split(path.sep)[0] !== ".git" && fs.lstatSync(path.join(root, name)).isFile())
        .sort().map(name => [name, hash(fs.readFileSync(path.join(root, name)))])];
    });
    const files = inventory(), directories = fs.readdirSync(path.dirname(f.config.dbFile));
    f.store.database.exec("PRAGMA query_only=ON");
    const result = read();
    const { tree, binding } = result;
    assert.equal(result.source, f.original);
    assert.equal(result.workspace, f.workspace);
    assert.equal(binding.taskId, task.taskId);
    assert.equal(binding.attemptId, task.attemptId);
    assert.equal(binding.executorId, executor);
    assert.equal(binding.reviewId, reviewId);
    assert.equal(binding.base, git(f.original, "rev-parse", "HEAD").toString().trim());
    assert.equal(binding.patchDigest, hash(tree.diff));
    assert.match(binding.sourceDigest, /^[a-f0-9]{64}$/);
    assert.match(binding.workspaceDigest, /^[a-f0-9]{64}$/);
    assert.deepEqual(tree.diffFiles.slice().sort(), executor === "dsh" ? ["src/change.js"] :
      ["src/change.js", "src/new/moved.js", "src/remove.js"]);
    assert(!("previewId" in binding));
    assert.deepEqual(JSON.parse(JSON.stringify(binding)), binding);
    assert(!JSON.stringify(result).includes("existing user change"));
    assert.deepEqual(f.current(), task);
    assert.equal(f.prompts(), before);
    assert.deepEqual(inventory(), files);
    assert.deepEqual(fs.readdirSync(path.dirname(f.config.dbFile)), directories);
    const restarted = f.restart();
    assert.deepEqual(reviewSource(restarted, f.runs, "task").binding, binding);
  });
}

test("U10 ordinary or discarded implementations and unresolved capacity are unavailable", async t => {
  const ordinary = await accepted(t, "dsh", false);
  assert.throws(ordinary.read, pending);
  const { f, read } = await accepted(t);
  const preview = f.store.worktrees.preview("task");
  f.store.worktrees.finish("task", "discard", preview.previewId);
  assert.throws(read, pending);
  const other = await accepted(t);
  other.f.store.database.prepare("INSERT OR REPLACE INTO workflow_capacity VALUES(1,?,?,?)")
    .run("missing-task", "workbuddy", "pending-send");
  assert.throws(other.read, pending);
});

for (const executor of ["workbuddy", "dsh"] as const)
test(`U10 a U5 reconciled ${executor} send permits cross-review only after independent acceptance`, async t => {
  const f = await reviewFixture(t, executor, {
    isolated: true, crossReview: true, semantic: true,
    beforeSend: async store => {
      // Fail only the outer send receipt after the original queue operation.
      // Let admission persist its own unknown outcome, then let the fixture
      // continue with the existing attempt instead of sending again.
      store.database.exec(`CREATE TEMP TRIGGER lose_send_receipt BEFORE UPDATE ON task_operations
        WHEN NEW.kind='send' AND NEW.state='succeeded'
        BEGIN SELECT RAISE(ABORT,'synthetic receipt loss'); END`);
      const run = store.operations.run.bind(store.operations);
      t.mock.method(store.operations, "run", async (...args: Parameters<typeof run>) => {
        await assert.rejects(run(...args), { message: /synthetic receipt loss/, operationState: "outcome_unknown" });
      }, { times: 1 });
    },
  });
  f.store.database.exec("DROP TRIGGER lose_send_receipt");
  const { store, service } = f, { taskId, attemptId } = f.current();
  const original = store.operations.forTask(taskId).find(op => op.kind === "send");
  assert(original && attemptId && original.attemptId === attemptId);
  assert.equal(original.state, "outcome_unknown");
  const read = () => reviewSource(store, f.runs, taskId);
  assert.throws(read, pending);
  assert.equal(store.operations.pendingForWorktree(taskId), true);
  if (executor === "workbuddy")
    assert.throws(() => store.operations.assertExecution(taskId, attemptId), { code: "OUTCOME_UNKNOWN" });
  const view = service.readOperationRecovery(original.operationId);
  const request = {
    operationId: "recover-original-send", targetOperationId: original.operationId, action: "reconcile" as const,
    reason: "Checked the original dispatch receipt", expectedRevision: view.revision, expectedAttemptId: view.attemptId,
    expectedOperationToken: view.operationToken, expectedEvidenceToken: view.evidenceToken,
  };
  const auth = service.authorizeOperationRecovery(request, "synthetic-human");
  const decision = service.resolveOperationRecovery(request, auth);
  assert.equal(decision.proof, executor === "dsh" ? "dsh_receipt" : "queue_receipt");
  assert.equal(decision.attemptId, attemptId);
  assert.equal(store.operations.pendingForWorktree(taskId), false);
  assert.equal(store.operations.occupant()?.taskId, taskId);
  await f.finish(true, undefined, () => fs.writeFileSync(path.join(f.workspace, "src", "change.js"), "export const limit = 48;\n"));
  const { reviewId } = f.review();
  assert.throws(read, pending);
  service.acceptReview({ ...f.op(), reviewId });
  assert.equal(store.operations.isClosed(f.current()), true);
  assert.deepEqual(store.operations.forTask(taskId).filter(op => op.kind === "send"), [original]);
  // Hold closure and review fixed. Without the reconciliation record, the
  // original unknown send must still block both source and worktree reads.
  assert.throws(() => store.atomic(() => {
    for (const other of [{ ...decision, attemptId: "unrelated" },
      { ...decision, proof: executor === "dsh" ? "queue_receipt" : "dsh_receipt" }]) {
      store.database.prepare("UPDATE operation_recoveries SET body_json=? WHERE operation_id=?")
        .run(JSON.stringify(other), request.operationId);
      assert.throws(read, pending);
      assert.equal(store.operations.pendingForWorktree(taskId), true);
    }
    store.database.prepare("DELETE FROM operation_recoveries WHERE operation_id=?").run(request.operationId);
    assert.throws(read, pending);
    assert.equal(store.worktrees.preview(taskId).adoptionBlocker, "WORKTREE_ACTIVE");
    throw Error("restore receipt");
  }), /restore receipt/);
  const source = read();
  assert.equal(source.binding.attemptId, attemptId);
  assert.equal(source.binding.reviewId, reviewId);
  const preview = store.worktrees.preview(taskId);
  assert.equal(preview.adoptionBlocker, "WORKTREE_CROSS_REVIEW_REQUIRED");
  assert.equal(preview.canAdopt, false);
  assert.equal(preview.canDiscard, true);
  assert.equal(preview.diff, source.tree.diff);
});

test("U10 changes to unrelated, ignored and index-only paths invalidate the appropriate digest", async t => {
  const { f, read } = await accepted(t);
  fs.appendFileSync(path.join(f.original, ".git", "info", "exclude"), "\nlocal-note.txt\n");
  const file = path.join(f.original, "local-note.txt");
  fs.writeFileSync(file, "private-unpublished-value");
  const first = read().binding;
  fs.writeFileSync(file, "other-unpublished-value");
  const changed = read().binding;
  assert.notEqual(changed.sourceDigest, first.sourceDigest);
  assert.equal(changed.workspaceDigest, first.workspaceDigest);
  assert.equal(changed.patchDigest, first.patchDigest);
  assert(!JSON.stringify(changed).includes("unpublished"));
  fs.appendFileSync(path.join(f.original, "src", "input.js"), "// unrelated edit\n");
  const dirty = read().binding;
  assert.notEqual(dirty.sourceDigest, changed.sourceDigest);
  git(f.original, "add", "src/input.js");
  const staged = read().binding;
  assert.notEqual(staged.sourceDigest, dirty.sourceDigest);
  git(f.workspace, "update-index", "--assume-unchanged", "README.md");
  const index = read().binding;
  assert.notEqual(index.workspaceDigest, staged.workspaceDigest);
  assert.equal(index.sourceDigest, staged.sourceDigest);
  assert.equal(index.patchDigest, staged.patchDigest);
});

test("U10 replaced files, hard links, corrupt acceptance evidence and missing mode evidence fail closed", async t => {
  const { f, read } = await accepted(t);
  const file = path.join(f.workspace, "README.md");
  const original = fs.readFileSync(file);
  fs.writeFileSync(file, "an unrelated edit");
  assert.throws(read, stale);
  fs.writeFileSync(file, original);
  const link = path.join(f.original, "outside-link");
  fs.linkSync(file, link);
  assert.throws(read, stale);
  fs.unlinkSync(link);
  const request = path.join(f.journal().dir, "request.json");
  const saved = fs.readFileSync(request);
  fs.appendFileSync(request, " ");
  assert.throws(read, error => error instanceof AdmissionError && error.code === stale.code &&
    !error.message.includes(f.root) && !error.message.includes("request.json"));
  fs.writeFileSync(request, saved);
  const check = f.store.workspaceProtection.assertAcceptance.bind(f.store.workspaceProtection);
  t.mock.method(f.store.workspaceProtection, "assertAcceptance", (taskId: string, attemptId: string) => {
    check(taskId, attemptId);
    f.store.database.prepare("UPDATE task_worktrees SET stage='resolving' WHERE task_id=?").run(taskId);
  }, { times: 1 });
  assert.throws(read, stale);
  assert.equal(f.store.worktrees.status("task").stage, "resolving");
  f.store.database.exec("UPDATE task_worktrees SET stage='open' WHERE task_id='task'");
  f.store.database.exec("DELETE FROM task_worktree_quality");
  assert.throws(read, stale);
});
