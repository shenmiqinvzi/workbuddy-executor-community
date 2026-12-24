import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { openWorkbenchReadStore } from "../scripts/workbench-read-store.mjs";
import type { Config } from "../src/config.js";
import { DesktopWorktreeSession } from "../src/desktop-worktrees.js";
import type { TaskWorktrees } from "../src/task-worktrees.js";
import { digest } from "../src/worktree-git.js";
import { reviewFixture } from "./support/review-fixture.js";

const taskId = "task";
const required = { code: "WORKTREE_CROSS_REVIEW_REQUIRED" };
const wrongMode = { code: "WORKTREE_BINDING" };
const damaged = { code: "WORKTREE_IDENTITY" };

function enableDesktop(t: TestContext) {
  const original = process.env.WORKBUDDY_DESKTOP_DISPATCH_ENABLED;
  process.env.WORKBUDDY_DESKTOP_DISPATCH_ENABLED = "1";
  t.after(() => {
    if (original === undefined) delete process.env.WORKBUDDY_DESKTOP_DISPATCH_ENABLED;
    else process.env.WORKBUDDY_DESKTOP_DISPATCH_ENABLED = original;
  });
}

// Use the desktop's real read-only adapter, with a new SQLite handle each time.
function panel(config: Config): ReturnType<TaskWorktrees["panel"]> {
  const reader = openWorkbenchReadStore(config.dbFile);
  try {
    const trees: Pick<TaskWorktrees, "panel" | "summaries"> = Reflect.get(reader, "worktrees");
    const detail = trees.panel(taskId);
    if (detail.stage === "open" && detail.crossReview) {
      assert.equal(trees.summaries().find(row => row.taskId === taskId)?.crossReview, true);
    }
    return detail;
  }
  finally { reader.close(); }
}

function contents(root: string) {
  const files = fs.readdirSync(root, { recursive: true, encoding: "utf8" })
    .filter(name => name.split(path.sep)[0] !== ".git" && fs.statSync(path.join(root, name)).isFile());
  if (fs.statSync(path.join(root, ".git")).isDirectory()) files.push(".git/index");
  return files.sort().map(file => [file, createHash("sha256").update(fs.readFileSync(path.join(root, file))).digest("hex")]);
}

async function accepted(t: TestContext, executor: "workbuddy" | "dsh", crossReview?: boolean) {
  const f = await reviewFixture(t, executor, { isolated: true, semantic: true, crossReview });
  const file = path.join(f.workspace, "src", "change.js");
  const original = contents(f.original);
  // Preserve this checkout's line ending so the ordinary adoption control
  // can compare exact bytes on Git installations with core.autocrlf enabled.
  const ending = fs.readFileSync(file, "utf8").endsWith("\r\n") ? "\r\n" : "\n";
  await f.finish(true, undefined, () => fs.writeFileSync(file, "export const expired = (now, due) => now > due;" + ending));
  const before = f.store.worktrees.preview(taskId);
  assert.equal(before.canAdopt, false);
  assert.equal(before.canDiscard, false);
  assert.equal(before.adoptionBlocker, "WORKTREE_ACTIVE");
  const batch = f.checks();
  const evidence = f.service.recordInspection({ ...f.op(), files: [file], note: "Inspected the delivered source" });
  const review = f.service.review({ ...f.op(), machineCheckIds: batch.machineCheckIds, note: "Independent implementation review",
    semanticChecks: [{ checkId: "behavior", status: "passed", note: "Verified the requested behavior",
      evidenceRefs: [evidence.evidenceId] }] });
  f.service.acceptReview({ ...f.op(), reviewId: review.reviewId });
  const task = f.current();
  assert.equal(task.state, "accepted");
  assert.equal(f.store.operations.isClosed(task), true);
  assert.deepEqual(contents(f.original), original);
  return { f, original, task, before };
}

for (const executor of ["workbuddy", "dsh"] as const) {
  test("U10 " + executor + " acceptance closes the attempt while the cross-review gate survives desktop and store restarts", async t => {
    enableDesktop(t);
    const { f, original, task, before } = await accepted(t, executor, true);
    const patch = contents(f.workspace);
    const store = f.restart(), trees = store.worktrees;
    const current = trees.status(taskId);
    assert.equal(current.crossReview, true);
    assert.deepEqual(trees.prepare(taskId, f.original, undefined, true), current);
    assert.throws(() => trees.prepare(taskId, f.original, undefined, false), wrongMode);
    assert.throws(() => trees.prepare(taskId, f.original), wrongMode);
    assert.equal(trees.waitingCrossReview(taskId), true);
    const preview = trees.preview(taskId);
    assert.equal(preview.crossReview, true);
    assert.equal(preview.canAdopt, false);
    assert.equal(preview.adoptionBlocker, required.code);
    assert.equal(preview.canDiscard, true);
    assert.equal(preview.diffIssue, null);
    assert.deepEqual(preview.conflicts, []);
    assert.deepEqual(preview.diffFiles, ["src/change.js"]);
    assert.throws(() => trees.finish(taskId, "adopt", before.previewId), { code: "WORKTREE_STALE" });
    assert.throws(() => trees.finish(taskId, "adopt", preview.previewId), required);

    const version = () => store.database.prepare("PRAGMA data_version").get();
    const prior = version();
    const read = panel(f.config);
    assert.ok("previewId" in read && "canAdopt" in read && "adoptionBlocker" in read);
    assert.equal(read.previewId, preview.previewId);
    assert.equal(read.crossReview, true);
    assert.equal(read.canAdopt, false);
    assert.equal(read.adoptionBlocker, required.code);
    const desktop = new DesktopWorktreeSession(f.config, () => panel(f.config));
    assert.equal(desktop.available, true);
    const adopt = { taskId, action: "adopt", previewId: preview.previewId };
    assert.throws(() => desktop.review(adopt), required);
    assert.deepEqual(version(), prior);
    assert.deepEqual(trees.status(taskId), current);
    assert.deepEqual(f.current(), task);
    assert.deepEqual(contents(f.original), original);
    assert.deepEqual(contents(f.workspace), patch);

    if (executor === "dsh") {
      store.database.exec("ALTER TABLE task_worktree_quality RENAME TO missing_quality");
      assert.throws(() => trees.status(taskId), damaged);
      assert.throws(() => panel(f.config), damaged);
      store.database.exec("ALTER TABLE missing_quality RENAME TO task_worktree_quality");
      // Removing just the opt-in marker must never downgrade to a legacy tree.
      const row = store.database.prepare("SELECT binding,checksum FROM task_worktrees WHERE task_id=?").get(taskId)!;
      assert.notEqual(row.checksum, digest([taskId, row.binding]));
      const binding = JSON.parse(String(row.binding));
      assert.equal(binding.crossReview, true);
      delete binding.crossReview;
      const ordinary = JSON.stringify(binding);
      store.database.prepare("UPDATE task_worktrees SET binding=? WHERE task_id=?").run(ordinary, taskId);
      assert.throws(() => trees.status(taskId), damaged);
      // Even a valid legacy checksum cannot override the original choice.
      store.database.prepare("UPDATE task_worktrees SET checksum=? WHERE task_id=?").run(digest([taskId, ordinary]), taskId);
      assert.throws(() => trees.waitingCrossReview(taskId), damaged);
      assert.throws(() => trees.finish(taskId, "adopt", preview.previewId), damaged);
      assert.throws(() => panel(f.config), damaged);
      assert.deepEqual(contents(f.workspace), patch);
    } else {
      const discard = { ...adopt, action: "discard" };
      const { confirmation } = desktop.review(discard);
      const lock = (action: "lock" | "unlock") => execFileSync("git", ["worktree", action, f.workspace],
        { cwd: f.original, stdio: "pipe", windowsHide: true });
      lock("lock");
      try {
        const result = desktop.commit({ ...discard, confirmationId: confirmation.confirmationId });
        assert.equal(result.stage, "cleanup");
        const pending = panel(f.config);
        assert.equal(pending.crossReview, true);
        assert.equal(pending.receipt?.crossReview, true);
        assert.equal(pending.receipt?.decision, "discard");
        assert.equal(pending.receipt?.cleanupPending, true);
        assert.deepEqual(contents(f.workspace), patch);
      } finally { lock("unlock"); }
      const reopened = f.restart().worktrees;
      const closed = reopened.retryCleanup(taskId, "discard", preview.previewId);
      assert.equal(closed.cleanupPending, false);
      assert.equal(closed.crossReview, true);
      assert.equal(reopened.waitingCrossReview(taskId), false);
      assert.equal(fs.existsSync(f.workspace), false);
      const final = panel(f.config);
      assert.equal(final.stage, "closed");
      assert.equal(final.crossReview, true);
      assert.equal(final.receipt?.crossReview, true);
      assert.equal(final.receipt?.decision, "discard");
      assert.deepEqual(reopened.finish(taskId, "discard", preview.previewId), closed);
    }
    assert.deepEqual(contents(f.original), original);
    assert.deepEqual(f.current(), task);
  });
}

test("U10 ordinary isolated tasks keep their existing adoption path and cannot opt in after dispatch", async t => {
  const { f } = await accepted(t, "dsh");
  const trees = f.restart().worktrees;
  assert.throws(() => trees.prepare(taskId, f.original, undefined, true), wrongMode);
  assert.equal(trees.waitingCrossReview(taskId), false);
  const preview = trees.preview(taskId);
  assert.equal("crossReview" in preview, false);
  assert.equal(preview.adoptionBlocker, null);
  assert.equal(preview.canAdopt, true);
  const expected = fs.readFileSync(path.join(f.workspace, "src", "change.js"));
  const receipt = trees.finish(taskId, "adopt", preview.previewId);
  assert.equal("crossReview" in receipt, false);
  assert.deepEqual(fs.readFileSync(path.join(f.original, "src", "change.js")), expected);
});
