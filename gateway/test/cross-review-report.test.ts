import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { verifyCrossReviewReport } from "../src/cross-review-report.js";
import type { DeepSeekEvent } from "../src/deepseek-client.js";
import { operationDigest } from "../src/operation-admission.js";
import { TASK_CONTRACT_V2_SCHEMA_VERSION, validateSupportedTaskContract } from "../src/task-contract.js";
import { reviewFixture } from "./support/review-fixture.js";

const stale = { code: "CROSS_REVIEW_STALE" };
const waiting = { code: "CROSS_REVIEW_NOT_READY" };

async function sample(t: TestContext, executorId: "dsh" | "workbuddy", loseReceipt = false) {
  // Only the native interfaces are simulated. Persist the real send, stop,
  // independent inspection and acceptance through the local task service.
  const f = await reviewFixture(t, executorId, { semantic: true });
  const { store, service, workspace, runs, queue, dsh } = f;
  await f.finish();
  const prior = f.review();
  service.acceptReview({ ...f.op(), reviewId: prior.reviewId });
  const taskId = "independent-review", operationId = randomUUID(), sessionId = "session";
  const execution = store.collaboration.getTaskAdmission("task")!.execution;
  const proposal = { schemaVersion: TASK_CONTRACT_V2_SCHEMA_VERSION, taskId, execution, workspaceId: "project",
    title: "独立只读审查", objective: "核对材料和证据", timeoutSeconds: 600, maxAttempts: 1,
    scope: { allowedChanges: [], permittedMetadata: [] },
    requiredChecks: [{ id: "findings", kind: "semantic", definition: "独立核对发现" }],
    collaboration: { planId: "pending", expectedPlanRevision: "pending" } };
  const { planId, revision } = service.createCollaborationPlan(proposal, { mode: "manual", reason: "Synthetic choice" });
  service.authorizeCollaborationPlan(planId, revision, "synthetic");
  const contract = { ...proposal, collaboration: { planId, expectedPlanRevision: revision } };
  const parsed = validateSupportedTaskContract(contract);
  assert.ok(parsed.ok);
  const expected = { taskId, operationId, sessionId, workspace, planId, executorId, contractHash: parsed.contractHash };
  const read = () => verifyCrossReviewReport(store, runs, expected);
  assert.throws(read, waiting);
  const dispatch = () => service.send({ operationId, taskId, sessionId, workspace, objective: contract.objective, contract,
    expectedRevision: null, expectedAttemptId: null });
  if (!loseReceipt) {
    const sent = await dispatch();
    assert.ok(sent.ok, JSON.stringify(sent));
  } else if (executorId === "dsh") {
    const prompt = dsh.client.prompt.bind(dsh.client);
    dsh.client.prompt = async input => {
      await prompt(input);
      throw Error("Lost synthetic native acknowledgement");
    };
    assert.equal((await dispatch()).ok, false);
    assert.equal(store.dshBindings.forTask(taskId)!.dispatch, "uncertain");
    assert.equal(service.readOperationRecovery(operationId).available.includes("reconcile"), false);
  } else {
    // Interrupt publication after the request is durable. The queue and the
    // outer send each need their own U5 reconciliation, never a resend.
    store.database.exec(`CREATE TRIGGER skip_queue BEFORE UPDATE ON task_operations
      WHEN NEW.kind='queue' AND NEW.state='succeeded' BEGIN SELECT RAISE(IGNORE); END;
      CREATE TRIGGER interrupt_send BEFORE UPDATE ON task_operations
      WHEN NEW.kind='send' AND NEW.state='succeeded' BEGIN SELECT RAISE(ABORT,'lost acknowledgement'); END;`);
    try { await assert.rejects(dispatch()); }
    finally { store.database.exec("DROP TRIGGER skip_queue; DROP TRIGGER interrupt_send"); }
  }
  const attemptId = store.get(taskId)!.attemptId!;
  assert.throws(read, waiting);
  function reconcile(targetOperationId: string) {
    const before = service.readOperationRecovery(targetOperationId);
    assert.ok(before.available.includes("reconcile"));
    const action = { targetOperationId, operationId: randomUUID(), action: "reconcile" as const,
      expectedOperationToken: before.operationToken, expectedEvidenceToken: before.evidenceToken,
      expectedRevision: before.revision, expectedAttemptId: attemptId, reason: "Verified the same synthetic request" };
    const approval = service.authorizeOperationRecovery(action, "synthetic");
    const decision = service.resolveOperationRecovery(action, approval);
    assert.equal(decision.proof, executorId === "dsh" ? "dsh_receipt" : "queue_receipt");
    assert.deepEqual(store.operations.get(targetOperationId), before.operation);
  }
  const text = "TASK_STATUS: completed\n文件 README.md 第 1 行\n未发现阻断问题。";
  if (executorId === "workbuddy") {
    if (loseReceipt) {
      reconcile("queue:" + attemptId);
      assert.equal(store.operations.pendingForWorktree(taskId), true);
      reconcile(operationId);
    }
    const claim = await queue.claim(sessionId, 0);
    assert.ok(claim.status === "task" && claim.taskId === taskId);
    queue.report({ ...claim, text, status: "completed", artifacts: [] });
    queue.observeNative(attemptId, { state: "idle", workspace });
  } else {
    const { requestId } = store.dshBindings.forTask(taskId)!;
    const events: DeepSeekEvent[] = [];
    const emit = (type: DeepSeekEvent["type"], rawType: string, data?: unknown, text?: string) =>
      events.push({ requestId, type, rawType, data, text, seq: events.length, timestamp: new Date().toISOString(), turnId: "review-turn" });
    emit("started", "turn/start");
    emit("progress", "request/header", { header: { config: { provider: execution.providerId, model: execution.modelId } } });
    dsh.client.events = async ({ requestId, afterSeq }) => {
      const page = events.filter(e => e.requestId === requestId && e.seq > afterSeq);
      return { events: page, cursor: page.at(-1)?.seq ?? afterSeq };
    };
    if (loseReceipt) {
      await service.sync(taskId);
      reconcile(operationId);
    }
    emit("completed", "turn/end", undefined, text);
  }
  assert.equal((await service.sync(taskId)).state, "needs_review");
  assert.throws(read, waiting);
  const op = () => ({ taskId, operationId: randomUUID(), expectedAttemptId: attemptId, expectedRevision: store.get(taskId)!.revision! });
  const checks = service.reviewChecks(op());
  const check = service.recordInspection({ ...op(), files: [path.join(workspace, "README.md")], note: "Inspected the reported line" });
  const { reviewId } = service.review({ ...op(), note: "Independent evidence", machineCheckIds: checks.machineCheckIds,
    semanticChecks: [{ checkId: "findings", status: "passed", note: "Reviewed", evidenceRefs: [check.evidenceId] }] });
  assert.throws(read, waiting);
  service.acceptReview({ ...op(), reviewId });
  return { ...f, expected, read, reviewId, attemptId, text };
}

for (const executor of ["dsh", "workbuddy"] as const) {
  test("U10 " + executor + " reconciles a lost acknowledgement on the same attempt without resending", async t => {
    const { store, expected, read, reviewId, attemptId, runs, prompts, restart } = await sample(t, executor, true);
    const { taskId, operationId } = expected;
    const original = store.operations.get(operationId)!;
    assert.equal(original.state, "outcome_unknown");
    const before = prompts();
    const report = read();
    assert.equal(report.reviewId, reviewId);
    assert.equal(report.attemptId, attemptId);
    assert.deepEqual(read(), report);
    assert.deepEqual(store.operations.get(operationId), original);
    assert.equal(store.operations.forTask(taskId).filter(op => op.kind === "send").length, 1);
    assert.equal(store.listAttempts(taskId).length, 1);
    const reopened = restart();
    const again = () => verifyCrossReviewReport(reopened, runs, expected);
    assert.deepEqual(again(), report);
    assert.equal(prompts(), before);
    const prior = reopened.recoveries.forOperation.bind(reopened.recoveries);
    for (const target of executor === "dsh" ? [operationId] : [operationId, "queue:" + attemptId]) {
      for (const bad of [null, { targetOperationId: "foreign" }, { action: "close" }, { taskId: "other" },
        { attemptId: "different" }, { proof: "native_stopped" }, { evidenceToken: "fake" }]) {
        const altered = t.mock.method(reopened.recoveries, "forOperation", (id: string) =>
          id !== target ? prior(id) : bad === null ? null : { ...prior(id)!, ...bad });
        assert.throws(again, { name: "AdmissionError" });
        altered.mock.restore();
      }
    }
    const receipt = prior(operationId)!;
    reopened.database.prepare("UPDATE recovery_authorizations SET used_by=NULL WHERE used_by=?").run(receipt.operationId);
    assert.throws(again, stale);
  });

  test("U10 " + executor + " report requires the original accepted read-only task and unchanged evidence", async t => {
    const { store, runs, read, expected, reviewId, attemptId, workspace, text, restart } = await sample(t, executor);
    const { taskId, operationId, contractHash, sessionId } = expected;
    const before = store.database.prepare("SELECT total_changes() AS count").get();
    const report = read();
    assert.equal(report.report, text);
    assert.deepEqual(report, { taskId, operationId, attemptId, reviewId, report: text,
      reportDigest: operationDigest({ taskId, attemptId, sessionId, contractHash, report: text }),
      scopeDigest: store.workspaceProtection.latest(taskId, attemptId)!.inventoryDigest });
    for (const change of [{ taskId: "task" }, { operationId: "missing" }, { contractHash: "0".repeat(64) },
      { sessionId: "other" }, { planId: "unknown" }, { workspace: path.dirname(workspace) },
      { executorId: executor === "dsh" ? "workbuddy" as const : "dsh" as const }])
      assert.throws(() => verifyCrossReviewReport(store, runs, { ...expected, ...change }), stale);
    assert.deepEqual(store.database.prepare("SELECT total_changes() AS count").get(), before);
    const operation = store.operations.get.bind(store.operations);
    const damaged = t.mock.method(store.operations, "get", (id: string) => {
      const op = operation(id);
      if (!op) return op;
      if (executor === "workbuddy" && id === "queue:" + attemptId) return { ...op, binding: null };
      if (executor === "dsh" && id === operationId) return { ...op, result: null };
      return op;
    });
    assert.throws(read, stale);
    damaged.mock.restore();
    const dsh = store.dshBindings.forTask.bind(store.dshBindings);
    if (executor === "dsh") {
      const busy = t.mock.method(store.dshBindings, "forTask", (id: string) => ({ ...dsh(id)!, runOpen: true }));
      assert.throws(read, stale);
      busy.mock.restore();
    }
    const checked = path.join(workspace, "README.md");
    const content = fs.readFileSync(checked);
    fs.appendFileSync(checked, "changed after review");
    assert.throws(read, stale);
    fs.writeFileSync(checked, content);
    const extra = path.join(workspace, "undeclared.txt");
    fs.writeFileSync(extra, "unexpected");
    assert.throws(read, stale);
    fs.unlinkSync(extra);
    assert.deepEqual(read(), report);
    const reopened = restart();
    assert.deepEqual(verifyCrossReviewReport(reopened, runs, expected), report);
    const prepare = reopened.database.prepare.bind(reopened.database);
    const missing = t.mock.method(reopened.database, "prepare", (sql: string) =>
      prepare(sql.replace(/FROM task_review_records WHERE/i, "FROM task_review_records WHERE kind <> 'inspection' AND")));
    assert.throws(() => verifyCrossReviewReport(reopened, runs, expected), stale);
    missing.mock.restore();
    reopened.database.prepare("UPDATE collaboration_plans SET consumed_by=NULL WHERE plan_id=?").run(expected.planId);
    assert.throws(() => verifyCrossReviewReport(reopened, runs, expected), stale);
  });
}
