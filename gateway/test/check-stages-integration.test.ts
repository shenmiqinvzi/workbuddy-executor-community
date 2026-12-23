import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import type { CommandSpec } from "../src/bounded-command.js";
import { runGatewayStage } from "../src/check-stages.js";
import { TaskStore } from "../src/task-store.js";
import { readPanelTask } from "../src/workbench-panel.js";
import { reviewFixture } from "./support/review-fixture.js";
import { openWorkbenchReadStore } from "../scripts/workbench-read-store.mjs";

type Fixture = Awaited<ReturnType<typeof reviewFixture>>;
type Before = NonNullable<NonNullable<Parameters<typeof reviewFixture>[2]>["beforeSend"]>;
const ids = { taskId: "task", checkId: "test" };

function before(expected: "passed" | "failed"): Before {
  return async (store, workspace, spec, runs) => {
    const result = await runGatewayStage(store, runs, {
      ...ids, stage: "before", workspace, spec, operationId: randomUUID(),
    }, "copy");
    assert.equal(result.status, expected, result.reason ?? undefined);
    assert.equal(result.fingerprint?.root, workspace);
    assert.ok(!store.get(ids.taskId));
  };
}

function comparison(f: Fixture) {
  const panel = readPanelTask(f.store, f.runs, ids.taskId);
  if (!panel.ok) assert.fail(JSON.stringify(panel));
  assert.equal(panel.checkComparisons?.length, 1);
  const result = panel.checkComparisons![0]!;
  assert.equal(result.checkId, ids.checkId);
  // The desktop panel uses a separate read-only facade, including when
  // cleanup has already removed the isolated directory.
  const reader = openWorkbenchReadStore(f.store.file);
  try {
    const live = readPanelTask(reader, f.runs, ids.taskId);
    if (!live.ok) assert.fail(JSON.stringify(live));
    assert.deepEqual(live.checkComparisons, panel.checkComparisons);
  } finally { reader.close(); }
  return result;
}

function denyAcceptance(f: Fixture, expected: "failed" | "unknown") {
  const batch = f.checks();
  assert.equal(batch.checks.find(item => item.checkId === ids.checkId)?.status, expected);
  const review = f.review(batch);
  assert.throws(() => f.service.acceptReview({ ...f.op(), reviewId: review.reviewId }), { code: "CHECKS_REQUIRED" });
}

const script = "src/suite.test.cjs", data = "src/outcomes.json";
const suite = [
  "const { test } = require('node:test');",
  "const assert = require('node:assert/strict');",
  "for (const [id, success] of Object.entries(require('./outcomes.json'))) test(id, () => assert.equal(success, true));",
].join("\n");

async function fourCases(t: TestContext) {
  // Launch an independent Node TAP runner, outside this test runner's binary IPC protocol.
  const context = process.env.NODE_TEST_CONTEXT;
  delete process.env.NODE_TEST_CONTEXT;
  t.after(() => { if (context !== undefined) process.env.NODE_TEST_CONTEXT = context; });
  return reviewFixture(t, "workbuddy", {
    commandSpec(workspace) {
      fs.writeFileSync(path.join(workspace, script), suite);
      fs.writeFileSync(path.join(workspace, data), JSON.stringify({ A: true, B: false, C: false, D: true }));
      const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Synthetic Review",
        "-c", "user.email=review@example.invalid", "-c", "commit.gpgsign=false", ...args],
        { cwd: workspace, stdio: "pipe", windowsHide: true });
      git("add", "--", script, data);
      git("commit", "-qm", "Track test and business inputs before dispatch");
      return { executable: process.execPath, args: ["--test", "--test-reporter=tap", script],
        cwd: workspace, timeoutSeconds: 30, inputs: [script, data] };
    },
    beforeSend: before("failed"),
  });
}

test("U6.1 gateway shows a fix and regression even when the TAP total stays at 2/4", async t => {
  const f = await fourCases(t);
  await f.finish(true, undefined, () => {
    fs.writeFileSync(path.join(f.workspace, data), JSON.stringify({ A: true, B: false, C: true, D: false }));
  });
  const result = await f.service.runReviewCommand({ ...f.op(), checkId: ids.checkId });
  assert.equal(result.status, "failed");
  const panel = comparison(f);
  assert.equal(panel.adoption, "not_applicable");
  assert.equal(panel.adopted, null);
  assert.deepEqual([panel.before, panel.after].map(s => [s?.format, s?.passed, s?.total]), [["tap", 2, 4], ["tap", 2, 4]]);
  assert.equal(panel.changes.comparable, true, panel.changes.reason ?? undefined);
  assert.deepEqual(Object.fromEntries(panel.changes.cases.map(c => [c.name, c.change])),
    { A: "passed", B: "persistent_failure", C: "fixed", D: "regression" });
  denyAcceptance(f, "failed");
});

for (const change of ["missing case", "replaced script"] as const) {
  test("U6.1 gateway refuses exit 0 after a " + change, async t => {
    const f = await fourCases(t);
    await f.finish(true, undefined, () => {
      if (change === "missing case") fs.writeFileSync(path.join(f.workspace, data), JSON.stringify({ A: true, B: true, C: true }));
      else fs.writeFileSync(path.join(f.workspace, script), suite.replace("assert.equal(success, true)", "assert.ok(true)"));
    });
    const result = await f.service.runReviewCommand({ ...f.op(), checkId: ids.checkId });
    assert.equal(result.exitCode, 0);
    assert.equal(result.status, "unknown");
    const panel = comparison(f);
    assert.equal(panel.changes.comparable, false);
    assert.ok(!panel.changes.cases.some(c => c.change === "fixed"));
    assert.equal(panel.after?.status, "unknown");
    if (change === "missing case") assert.equal(panel.changes.cases.find(c => c.name === "D")?.change, "missing");
    else assert.match(panel.after?.reason ?? "", /脚本/);
    denyAcceptance(f, "unknown");
  });
}

test("U6.2 a missing baseline preserves the actual result, and a new attempt cannot inherit it", async t => {
  const f = await reviewFixture(t, "dsh", { command: true });
  await f.finish();
  await f.service.runReviewCommand({ ...f.op(), checkId: ids.checkId });
  const first = comparison(f);
  assert.equal(first.before, null);
  assert.equal(first.after?.status, "passed");
  assert.equal(first.changes.comparable, false);
  assert.match(first.changes.reason ?? "", /缺少.*基线/);
  const previous = f.review();
  await f.service.continue({ taskId: ids.taskId, feedback: "Revise the implementation and check it again" });
  await f.finish();
  assert.equal(f.current().attempt, 2);
  assert.equal(comparison(f).after, null);
  assert.throws(() => f.service.acceptReview({ ...f.op(), reviewId: previous.reviewId }), { code: "REVIEW_STALE" });
  denyAcceptance(f, "unknown");
});

for (const executor of ["workbuddy", "dsh"] as const) test(
  "U6.4 " + executor + " preserves the adoption receipt when the retest environment changes", async t => {
  let agreed!: CommandSpec;
  const file = "src/change.js";
  const f = await reviewFixture(t, executor, {
    isolated: true,
    commandSpec(workspace) {
      agreed = { executable: process.execPath,
        args: ["-e", "if (!require('node:fs').readFileSync('src/change.js','utf8').trim()) process.exit(1)"],
        cwd: workspace, timeoutSeconds: 30, inputs: [path.join(workspace, file)] };
      return agreed;
    },
    beforeSend: before("passed"),
  });
  await f.finish(true, undefined, () => fs.writeFileSync(path.join(f.workspace, file), "approved\n"));
  const initial = comparison(f);
  assert.equal(initial.before?.status, "passed");
  assert.equal(initial.after, null);
  denyAcceptance(f, "unknown");
  const command = await f.service.runReviewCommand({ ...f.op(), checkId: ids.checkId });
  assert.equal(command.status, "passed");
  const review = f.review();
  f.service.acceptReview({ ...f.op(), reviewId: review.reviewId });
  const preview = f.store.worktrees.preview(ids.taskId);
  assert.equal(preview.canAdopt, true, preview.adoptionBlocker ?? undefined);
  const receipt = f.store.worktrees.finish(ids.taskId, "adopt", preview.previewId);
  assert.equal(receipt.cleanupPending, false);
  assert.ok(!fs.existsSync(f.workspace));
  const task = f.current(), index = path.join(f.original, ".git", "index"), savedIndex = fs.readFileSync(index);
  const adopted = path.join(f.original, file), savedTime = fs.statSync(adopted, { bigint: true }).mtimeNs;
  const savedBytes = fs.readFileSync(adopted);
  assert.match(savedBytes.toString("utf8"), /^approved\r?\n$/);
  const request = {
    ...ids, stage: "adopted" as const, workspace: f.original, spec: agreed, operationId: randomUUID(),
    attemptId: task.attemptId!, previewId: receipt.previewId,
  };
  await assert.rejects(runGatewayStage(f.store, f.runs, { ...request, previewId: "0".repeat(64) }, "copy"),
    { code: "CHECK_STAGE_STALE" });
  assert.equal(comparison(f).adopted, null);
  const timezone = process.env.TZ;
  try {
    process.env.TZ = timezone === "UTC" ? "Asia/Shanghai" : "UTC";
    const result = await runGatewayStage(f.store, f.runs, request, "copy");
    assert.equal(result.status, "passed", result.reason ?? undefined);
    assert.equal(result.fingerprint?.root, f.original);
    assert.deepEqual(await runGatewayStage(f.store, f.runs, request, "copy"), result);
  } finally {
    if (timezone === undefined) delete process.env.TZ;
    else process.env.TZ = timezone;
  }
  const panel = comparison(f);
  assert.equal(panel.adoption, "adopted");
  assert.equal(panel.after?.status, "passed");
  assert.equal(panel.adopted?.status, "passed");
  assert.equal(panel.postChanges?.comparable, false);
  assert.match(panel.postChanges?.reason ?? "", /环境/);
  assert.ok(panel.followUp);
  const reader = openWorkbenchReadStore(f.store.file);
  try {
    const detail = readPanelTask(reader, f.runs, ids.taskId);
    if (!detail.ok) assert.fail(JSON.stringify(detail));
    assert.equal(detail.reworkDraft?.kind, "follow_up");
    assert.equal(detail.reworkDraft?.status, "paused");
    assert.equal(detail.reworkPermission?.state, "off");
  } finally { reader.close(); }
  assert.equal(f.store.listAttempts(ids.taskId).length, 1);
  assert.equal(f.store.operations.forTask(ids.taskId).filter(op => op.kind === "rework").length, 0);
  assert.deepEqual(f.current(), task);
  assert.deepEqual(f.store.worktrees.status(ids.taskId).receipt, receipt);
  assert.deepEqual(fs.readFileSync(adopted), savedBytes);
  assert.equal(fs.statSync(adopted, { bigint: true }).mtimeNs, savedTime);
  assert.deepEqual(fs.readFileSync(index), savedIndex);
});

test("U6.1 both stages use copies without Git metadata so unchanged failures stay failures", async t => {
  const f = await reviewFixture(t, "workbuddy", {
    commandSpec: workspace => ({
      executable: process.execPath, cwd: workspace, timeoutSeconds: 30, inputs: ["src/input.js"],
      args: ["-e", "process.exit(require('node:fs').existsSync('.git') ? 0 : 7)"],
    }),
    beforeSend: before("failed"),
  });
  assert.ok(fs.existsSync(path.join(f.workspace, ".git")));
  await f.finish();
  const result = await f.service.runReviewCommand({ ...f.op(), checkId: ids.checkId });
  assert.equal(result.status, "failed");
  assert.equal(result.exitCode, 7);
  const panel = comparison(f);
  assert.deepEqual([panel.before, panel.after].map(s => [s?.status, s?.exitCode]), [["failed", 7], ["failed", 7]]);
  assert.equal(panel.changes.comparable, true, panel.changes.reason ?? undefined);
  assert.deepEqual(panel.changes.cases.map(c => c.change), ["persistent_failure"]);
});

test("U6.2 a running baseline blocks task creation and releases the task ID on completion", async t => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "u6-pending-")));
  const workspace = path.join(root, "project"), runs = path.join(root, "runs");
  const store = new TaskStore(path.join(root, "tasks.sqlite"));
  t.after(() => { store.close(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }); });
  fs.mkdirSync(workspace);
  fs.writeFileSync(path.join(workspace, "input.txt"), "ready");
  const spec = {
    executable: process.execPath, cwd: workspace, timeoutSeconds: 30, inputs: ["input.txt"],
    args: ["-e", "require('node:assert/strict').equal(require('node:fs').readFileSync('input.txt','utf8'),'ready')"],
  };
  const create = () => store.createOrGet({
    taskId: ids.taskId, messageId: "pending", workspace, objective: "Check baseline admission", state: "queued",
  });
  // No timer or polling. Try creation synchronously before the check can resume.
  const pending = runGatewayStage(store, runs, {
    ...ids, stage: "before", workspace, spec, operationId: randomUUID(),
  }, "copy");
  let stage;
  try {
    assert.throws(create, { code: "CHECK_STAGE_PENDING" });
    assert.ok(!store.get(ids.taskId));
  } finally {
    stage = await pending;
  }
  assert.equal(stage.status, "passed", stage.reason ?? undefined);
  assert.equal(create().created, true);
  assert.equal(create().created, false);
});
