import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { openWorkbenchReadStore, workbenchStageReadStore } from "../scripts/workbench-read-store.mjs";
import { operationDigest } from "../src/operation-admission.js";
import { stageHandoffs } from "../src/stage-handoffs.js";
import type { Stage } from "../src/stage-plan-validation.js";
import { StagePlans } from "../src/stage-plans.js";
import { StageQueueStore } from "../src/stage-queue-store.js";
import { StageQueueControl } from "../src/stage-queue-control.js";
import { workbenchStagePlans } from "../src/stage-queue-view.js";
import { validateSupportedTaskContract } from "../src/task-contract.js";
import { TaskStore } from "../src/task-store.js";
import { reviewFixture } from "./support/review-fixture.js";

const survey: Stage = { id: "survey", role: "调查", objective: "检查项目现状", scope: { allowedChanges: [], permittedMetadata: [] },
  requiredChecks: [{ id: "review", kind: "semantic", definition: "核对调查结论" }],
  maxAttempts: 3, timeoutSeconds: 60, dependencies: [], inputRefs: [],
  deliverables: ["调查报告"], deliveryConditions: ["核对调查报告"] };

function plan(file: string, workspace: string, stage = survey) {
  const plans = new StagePlans(file, 3);
  const saved = plans.save({ id: "plan", title: "检查计划", objective: "核对调查结果", expectedRevision: null, workspace,
    stages: [stage, { ...survey, id: "follow", role: "复核", dependencies: [{ stageId: stage.id, requirement: "accepted" }],
      inputRefs: [stage.id] }] });
  assert.ok(saved.ok, JSON.stringify(saved));
  return plans;
}

function desktop(file: string, runs: string) {
  const store = openWorkbenchReadStore(file);
  const reader = workbenchStageReadStore(store);
  assert.equal(reader.file, file);
  assert.equal(reader.database.exec, undefined);
  assert.equal(reader.database.prepare("SELECT 1").run, undefined);
  assert.throws(() => reader.database.prepare("CREATE TABLE forbidden(id)"));
  const trees = Reflect.get(store, "worktrees");
  assert.deepEqual(Object.keys(trees).sort(), ["choiceStatus", "evidence", "panel", "previewChoice", "summaries"]);
  assert.equal(trees.choiceStatus("00000000-0000-4000-8000-000000000001"), undefined);
  assert.throws(() => trees.previewChoice("00000000-0000-4000-8000-000000000001", "0".repeat(64)), {code:"COMPARISON_CONFLICT"});
  assert(Object.isFrozen(trees));
  assert.throws(() => trees.evidence("00000000-0000-4000-8000-000000000001", "0".repeat(64)), {code:"COMPARISON_CONFLICT"});
  const view = workbenchStagePlans(reader, runs, 3);
  assert.deepEqual(Object.keys(view).sort(), ["detail", "get", "list"]);
  return { view, close: store.close, current() {
    const detail = view.detail("plan");
    assert.ok(detail && "queue" in detail && detail.queue);
    return detail.queue;
  } };
}

function local(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "stage-read-only-"));
  const workspace = path.join(root, "project");
  fs.mkdirSync(workspace);
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  return { workspace, file: path.join(root, "tasks.sqlite"), runs: path.join(root, "runs") };
}
const version = (db: DatabaseSync) => db.prepare("PRAGMA data_version").get();

test("U9.1 desktop opens a pre-queue plan without initializing task, queue or evidence tables", t => {
  const { workspace, file, runs } = local(t);
  new DatabaseSync(file).close();
  const plans = plan(file, workspace);
  const db = new DatabaseSync(file, { readOnly: true });
  const before = version(db), tables = () => db.prepare("SELECT name FROM sqlite_schema ORDER BY name").all();
  const original = tables(), panel = desktop(file, runs);
  try {
    assert.deepEqual(panel.view.list(), plans.list());
    assert.deepEqual(panel.view.detail("plan", 1), plans.detail("plan", 1));
    assert.deepEqual(panel.current().stages.map(row => row.status), ["waiting_confirmation", "waiting_dependency"]);
    assert.deepEqual(tables(), original);
    assert.deepEqual(version(db), before);
  } finally { panel.close(); db.close(); }
});

test("U9.2 read-only desktop can stream persisted queue history after pause and resume", t => {
  const { workspace, file, runs } = local(t);
  const store = new TaskStore(file);
  const control = new StageQueueControl(store, plan(file, workspace));
  const panel = desktop(file, runs);
  try {
    const pause = control.set({ id: "plan", revision: 1, expectedVersion: 0, paused: true });
    assert.deepEqual(panel.current().control, pause);
    assert.equal(panel.current().stages[0]!.status, "paused");
    const resume = control.set({ id: "plan", revision: 1, expectedVersion: 1, paused: false });
    assert.deepEqual(panel.current().control, resume);
    assert.equal(panel.current().nextStageId, "survey");
  } finally { panel.close(); store.close(); }
});

test("U9.1 incomplete queue storage keeps the original plan readable without inventing an idle stage", t => {
  const { workspace, file, runs } = local(t);
  const plans = plan(file, workspace);
  const db = new DatabaseSync(file);
  db.exec("CREATE TABLE stage_queue_tickets(id TEXT)");
  const before = version(db), panel = desktop(file, runs);
  try {
    assert.deepEqual(panel.view.detail("plan"), { ...plans.detail("plan"), queueUnavailable: true });
    assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='stage_queue_intents'").get(), undefined);
    assert.deepEqual(version(db), before);
  } finally { panel.close(); db.close(); }
});

test("U9.1 desktop resolves an existing intent, original operation and occupied task without claiming a slot", async t => {
  const { workspace, file, runs } = local(t);
  const store = new TaskStore(file);
  try {
    const plans = plan(file, workspace);
    const draft = stageHandoffs(plans, store, runs).draft({ id: "plan", stageId: "survey", revision: 1 });
    assert.ok(draft.ok, JSON.stringify(draft));
    const taskId = "task", operationId = "send:task", collaborationId = "collaboration";
    const contract = { schemaVersion: "workbuddy-executor/vnext-2", taskId, workspaceId: "project",
      title: survey.role, objective: survey.objective, scope: survey.scope, requiredChecks: survey.requiredChecks,
      timeoutSeconds: survey.timeoutSeconds, maxAttempts: survey.maxAttempts,
      execution: { executorId: "workbuddy", connectionId: "local-workbuddy", providerId: "workbuddy-native",
        modelId: "synthetic", reasoningEffort: null },
      collaboration: { planId: collaborationId, expectedPlanRevision: "first" } };
    const actual = validateSupportedTaskContract(contract);
    assert.ok(actual.ok);
    const ticket = { reference: draft.reference, taskId, operationId, collaborationId, sessionId: null,
      contractHash: actual.contractHash, quoteDigest: operationDigest("quote"), expiresAt: Date.now() + 60000 };
    const queue = new StageQueueStore(store), token = queue.issue(ticket);
    const binding = { sessionId: null, contract };
    await store.operations.run("send", taskId, "workbuddy", binding, { operationId, expectedRevision: null,
      expectedAttemptId: null }, binding, async () => {
      store.createOrGet({ taskId, state: "queued", workspace, messageId: "pending", objective: survey.objective });
      return { ok: true };
    }, () => queue.consume(ticket, token));
    const before = version(store.database);
    const panel = desktop(file, runs);
    try {
      const current = panel.current();
      assert.deepEqual(current.active, { taskId, operationId, stageId: "survey" });
      assert.equal(current.nextStageId, null);
      assert.equal(current.stages[0]?.status, "running");
      assert.deepEqual(version(store.database), before);
    } finally { panel.close(); }
  } finally { store.close(); }
});

for (const executor of ["dsh", "workbuddy"] as const) {
  test("U9.1 desktop verifies " + executor + " review evidence and stops trusting changed command output", async t => {
    const isolated = executor === "workbuddy";
    const f = await reviewFixture(t, executor, { semantic: true, command: true, isolated });
    const saved = f.store.getContract("task");
    assert.ok(saved.state === "found");
    const { title, objective, scope, requiredChecks, maxAttempts, timeoutSeconds } = saved.record.contract;
    const checks = requiredChecks.map(check => check.kind !== "command" ? check : { ...check, definition: JSON.stringify({
      ...JSON.parse(check.definition), cwd: f.original, inputs: ["src/input.js"] }) });
    const plans = plan(f.store.file, f.original, { ...survey, role: title, objective, scope, requiredChecks: checks,
      maxAttempts, timeoutSeconds });
    const flow = stageHandoffs(plans, f.store, f.runs);
    const draft = flow.draft({ id: "plan", revision: 1, stageId: "survey" });
    assert.ok(draft.ok, JSON.stringify(draft));
    const file = isolated ? "src/change.js" : "src/input.js";
    await f.finish(true, undefined, () => {
      if (isolated) fs.writeFileSync(path.join(f.workspace, file), "reviewed\n");
    });
    await f.service.runReviewCommand({ ...f.op(), checkId: "test" });
    const batch = f.checks();
    const inspection = f.service.recordInspection({ ...f.op(), note: "Checked the delivery", files: [path.join(f.workspace, file)] });
    const review = f.service.review({ ...f.op(), machineCheckIds: batch.machineCheckIds, note: "Checked evidence",
      semanticChecks: [{ checkId: "behavior", status: "passed", note: "Inspected file contents", evidenceRefs: [inspection.evidenceId] }] });
    f.service.acceptReview({ ...f.op(), reviewId: review.reviewId });
    if (isolated) {
      const preview = f.store.worktrees.preview("task");
      f.store.worktrees.finish("task", "adopt", preview.previewId);
    }
    const accepted = flow.record({ ...draft.reference, taskId: "task", previousId: null,
      level: isolated ? "adopted" : "accepted", summary: "已核对交付文件", files: [file], unresolved: [] });
    assert.ok(accepted.ok, JSON.stringify(accepted));
    const before = version(f.store.database), panel = desktop(f.store.file, f.runs);
    try {
      assert.deepEqual(panel.current().stages.map(row => row.status), ["completed", "waiting_confirmation"]);
      const [command] = f.store.reviews.commands("task");
      fs.appendFileSync(command!.stdoutRef!, "stale");
      assert.equal(panel.current().stages[0]?.status, "blocked");
      assert.equal(panel.current().stages[1]?.status, "blocked");
      assert.deepEqual(panel.current().stages[1]?.blockedBy, ["survey"]);
      assert.equal(panel.current().counts.blocked, 2);
      assert.deepEqual(version(f.store.database), before);
    } finally { panel.close(); }
  });
}
