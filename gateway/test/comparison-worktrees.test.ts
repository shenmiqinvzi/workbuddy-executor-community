import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { comparisonMember, findComparison, type ComparisonSpec } from "../src/comparison-groups.js";
import { TaskStore } from "../src/task-store.js";
import { checkDesktopTarget } from "../src/desktop-isolation-checks.js";

function git(root: string, ...args: string[]) {
  return execFileSync("git", ["--no-optional-locks", "-c", "user.name=Synthetic", "-c", "user.email=fixture@example.invalid",
    "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", "-C", root, ...args],
    { encoding: "utf8", windowsHide: true, stdio: "pipe" }).trim();
}

function fixture(t: TestContext) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "comparison-trees-")));
  const source = path.join(dir, "projects", "订单项目");
  const file = path.join(source, "src", "paid.mjs");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  git(source, "init", "-q");
  git(source, "config", "core.autocrlf", "false");
  fs.writeFileSync(file, "export const paid = () => 0;\n");
  git(source, "add", ".");
  git(source, "commit", "-qm", "base");
  const base = git(source, "rev-parse", "HEAD");
  const db = path.join(dir, "state.sqlite");
  const store = new TaskStore(db);
  const second = new TaskStore(db);
  t.after(() => {
    second.close();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  const spec: ComparisonSpec = {
    groupId: randomUUID(), source, taskA: "paid-A", taskB: "paid-B", objective: "仅统计已支付订单",
    strategyA: "使用归约", strategyB: "逐条循环",
    scope: { allowedChanges: ["src/paid.mjs"], permittedMetadata: [] }, timeoutSeconds: 300,
    requiredChecks: [{ id: "syntax", kind: "command", definition: JSON.stringify({
      executable: process.execPath, args: ["--check", file], cwd: source, timeoutSeconds: 10, inputs: [file],
    }) }],
  };
  const trees = () => git(source, "worktree", "list", "--porcelain").split("\n").filter(line => line.startsWith("worktree "));
  const snapshot = () => [git(source, "rev-parse", "HEAD"), git(source, "status", "--porcelain"), fs.readFileSync(file),
    fs.readFileSync(path.join(source, ".git", "index"))];
  return { dir, source, file, base, store, second, spec, trees, snapshot };
}

test("U11.1 A starts at HEAD, B stays reserved across connections, and other writers cannot enter the comparison", t => {
  const { source, base, store, second, spec, trees, snapshot } = fixture(t);
  fs.writeFileSync(path.join(source, "local-only"), "untracked user content");
  const before = snapshot();
  const untracked = structuredClone(spec);
  const cmd = JSON.parse(untracked.requiredChecks[0]!.definition);
  const localOnly = path.join(source, "local-only");
  for (const arg of [localOnly, "--file=" + localOnly]) {
    untracked.requiredChecks[0]!.definition = JSON.stringify({...cmd, args:[arg]});
    assert.throws(() => store.worktrees.beginComparison(untracked), {code:"WORKTREE_INPUT_MISSING"});
    assert.equal(findComparison(store, spec.groupId), undefined);
    assert.equal(trees().length, 1);
  }
  untracked.requiredChecks[0]!.definition = JSON.stringify({...cmd, inputs:["local-only"]});
  assert.throws(() => store.worktrees.beginComparison(untracked), {code:"WORKTREE_INPUT_MISSING"});
  assert.equal(findComparison(store, spec.groupId), undefined);
  assert.equal(trees().length, 1);
  const first = store.worktrees.beginComparison(spec);
  const { groupId, taskA, taskB } = spec;
  assert.equal(first.groupId, groupId);
  assert.match(first.groupDigest, /^[0-9a-f]{64}$/);
  assert.equal(first.version, 1);
  assert.equal(first.source, source);
  assert.equal(first.base, base);
  assert.equal(first.canAdopt, false);
  assert.deepEqual(first.candidates.map(c => [c.slot, c.taskId, c.stage]), [["A", taskA, "open"], ["B", taskB, "reserved"]]);
  const [a, b] = first.candidates;
  assert.ok(a && "workspace" in a && a.workspace && "draft" in a && a.draft);
  const workspace = a.workspace;
  assert.notEqual(workspace, source);
  assert.equal(a.draft.taskId, taskA);
  assert.equal(a.draft.workspace, workspace);
  assert.equal(a.draft.groupDigest, first.groupDigest);
  assert.equal(a.draft.base, base);
  assert.ok(a.draft.terms.objective.includes(spec.strategyA));
  assert.ok(!JSON.stringify(a.draft).includes(spec.strategyB));
  assert.ok(b && !("draft" in b && b.draft) && !("workspace" in b && b.workspace));
  assert.equal(git(workspace, "rev-parse", "HEAD"), base);
  assert.equal(fs.existsSync(path.join(workspace, "local-only")), false);
  assert.equal(comparisonMember(second, taskB)?.slot, "B");
  assert.deepEqual(second.worktrees.comparison(groupId), first);
  assert.deepEqual(second.worktrees.beginComparison(spec), first);

  const other = second.worktrees;
  assert.throws(() => checkDesktopTarget(store.file, source), {code:"WORKTREE_BUSY"});
  fs.writeFileSync(path.join(workspace, "drift"), "unexpected");
  assert.throws(() => other.assertWorkspace(taskA, workspace), {code:"WORKTREE_STALE"});
  fs.unlinkSync(path.join(workspace, "drift"));
  assert.throws(() => other.prepare("third", source), { code: "WORKTREE_BUSY" });
  assert.throws(() => other.prepare(taskA, source), { code: "WORKTREE_BINDING" });
  assert.throws(() => other.prepare(taskB, source), { code: "COMPARISON_RESERVED" });
  assert.throws(() => other.assertWorkspace(taskB, workspace), { code: "COMPARISON_RESERVED" });
  assert.throws(() => other.assertWorkspace(taskA, source), { code: "WORKTREE_BINDING" });
  assert.throws(() => other.assertWorkspace("third", workspace), { code: "WORKTREE_BINDING" });
  for (const root of [source, path.join(source, "src"), path.dirname(source)])
    assert.throws(() => other.assertWorkspace("third", root), { code: "WORKTREE_BUSY" });
  const conflict = { ...spec, groupId: randomUUID(), taskA: "third", taskB: "fourth" };
  assert.throws(() => other.beginComparison(conflict), { code: "WORKTREE_BUSY" });
  assert.equal(findComparison(store, conflict.groupId), undefined);
  assert.equal(comparisonMember(store, conflict.taskB), undefined);
  assert.equal(trees().length, 2);
  assert.deepEqual(snapshot(), before);
});

test("U11.1 unfinished A blocks B and direct adoption, including stale group and baseline requests", t => {
  const { source, file, store, second, spec, trees, snapshot } = fixture(t);
  const { groupId, taskA, taskB } = spec;
  const before = snapshot();
  const manager = store.worktrees;
  const first = manager.beginComparison(spec);
  const other = second.worktrees;
  const { workspace } = manager.status(taskA);
  fs.writeFileSync(path.join(workspace, "src", "paid.mjs"), "export const paid = () => 1;\n");
  const preview = manager.preview(taskA);
  assert.equal(preview.canAdopt, false);
  assert.equal(preview.adoptionBlocker, "WORKTREE_REVIEW_REQUIRED");
  assert.throws(() => other.finish(taskA, "adopt", preview.previewId), { code: "WORKTREE_REVIEW_REQUIRED" });
  assert.throws(() => other.prepareComparisonB(groupId, first.groupDigest), { code: "COMPARISON_WAIT" });
  assert.throws(() => other.prepareComparisonB(groupId, "0".repeat(64)), { code: "COMPARISON_CONFLICT" });
  assert.throws(() => other.beginComparison({ ...spec, strategyA: "另一份策略" }), { code: "COMPARISON_CONFLICT" });
  assert.equal(manager.status(taskA).stage, "open");
  assert.deepEqual(snapshot(), before);

  fs.writeFileSync(file, "export const paid = () => -1;\n");
  git(source, "add", ".");
  git(source, "commit", "-qm", "new base");
  const after = snapshot();
  assert.throws(() => other.assertWorkspace(taskA, workspace), { code: "WORKTREE_STALE" });
  assert.throws(() => other.prepareComparisonB(groupId, first.groupDigest), { code: "COMPARISON_CONFLICT" });
  assert.equal(trees().length, 2);
  assert.equal(git(workspace, "rev-parse", "HEAD"), first.base);
  assert.equal(store.database.prepare("SELECT 1 FROM task_worktrees WHERE task_id=?").get(taskB), undefined);
  assert.deepEqual(store.operations.forTask(taskB), []);
  assert.deepEqual(snapshot(), after);
});
