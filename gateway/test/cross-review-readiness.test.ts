import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { TaskCoordinator } from "../src/coordinator.js";
import { CrossReviewDecisions } from "../src/cross-review-decisions.js";
import { TaskApplicationService } from "../src/task-application-service.js";
import { TaskStore } from "../src/task-store.js";
import { acceptedReviewFixture } from "./support/cross-review-accepted.js";
import { SelectedModelClient } from "./support/selected-model-client.js";

// Exercise alternative coordinator decisions and individual ledger faults without
// editing an existing decision or carrying damage into the following scenario.
function variant<T>(store: TaskStore, run: () => T) {
  return store.atomic(() => {
    store.database.exec("SAVEPOINT alternative");
    try { return run(); }
    finally { store.database.exec("ROLLBACK TO alternative; RELEASE alternative"); }
  });
}

// Reuse the exact patch and repository in an independent new quality-mode tree.
// Even matching bytes must not promote the earlier task's review into this one.
async function acceptAnother(f: Awaited<ReturnType<typeof acceptedReviewFixture>>["f"], candidate: Buffer) {
  const { store, config, queue } = f;
  const taskId = "another-implementation", sessionId = "another-session", workspaceId = "another-tree";
  const { workspace } = store.worktrees.prepare(taskId, f.original, undefined, true);
  const native = new DatabaseSync(path.join(f.root, "workbuddy.db"));
  try { native.prepare("INSERT INTO sessions VALUES(?,?,0,NULL)").run(sessionId, workspace); }
  finally { native.close(); }
  const coordinator = new TaskCoordinator(config, store, new SelectedModelClient(config),
    async () => ({ workspace, sessionId }),
    async (_config, id, model) => ({ sessionId: id, modelId: model, selectedModel: model,
      credits: null, observedAt: new Date().toISOString(), level: "selected" }));
  const service = new TaskApplicationService(coordinator, 3, f.runs);
  service.registerWorkspace(workspaceId, workspace, "Synthetic second implementation");
  const original = store.getContract("task");
  assert.ok(original.state === "found");
  const proposal = { ...original.record.contract, taskId, workspaceId,
    collaboration: { planId: "pending", expectedPlanRevision: "pending" } };
  const { planId, revision } = service.createCollaborationPlan(proposal, { mode: "manual", reason: "Separate synthetic task" });
  service.authorizeCollaborationPlan(planId, revision, "synthetic");
  const contract = { ...proposal, collaboration: { planId, expectedPlanRevision: revision } };
  const sent = await service.send({ operationId: randomUUID(), taskId, sessionId, workspace, objective: contract.objective,
    contract, expectedRevision: null, expectedAttemptId: null });
  assert.ok(sent.ok, JSON.stringify(sent));
  const claim = await queue.claim(sessionId, 0);
  assert.ok(claim.status === "task" && claim.taskId === taskId);
  const file = path.join(workspace, "src", "change.js");
  fs.writeFileSync(file, candidate);
  queue.report({ ...claim, status: "completed", text: "TASK_STATUS: completed\nReproduced the legacy behavior.", artifacts: [] });
  queue.observeNative(claim.attemptId, { state: "idle", workspace });
  assert.equal((await service.sync(taskId)).state, "needs_review");
  const op = () => ({ taskId, operationId: randomUUID(), expectedAttemptId: claim.attemptId, expectedRevision: store.get(taskId)!.revision! });
  const batch = service.reviewChecks(op());
  assert.match(fs.readFileSync(file, "utf8"), /hours > 48/);
  const note = "Independent inspection of the legacy strict comparison only. Cross-review is still required.";
  const check = service.recordInspection({ ...op(), files: [file], note });
  const { reviewId } = service.review({ ...op(), note, machineCheckIds: batch.machineCheckIds,
    semanticChecks: [{ checkId: "behavior", status: "passed", note, evidenceRefs: [check.evidenceId] }] });
  service.acceptReview({ ...op(), reviewId });
  return taskId;
}

test("U10 readiness rechecks independent dispositions and live evidence without granting adoption", async t => {
  const { f, inputs, dispatch, evidence, ref, workspace } = await acceptedReviewFixture(t);
  const { inputId } = ref, { taskId } = evidence.implementation;
  const candidate = fs.readFileSync(path.join(f.workspace, "src", "change.js"));
  const originals = () => ["change.js", "input.js"].map(file => fs.readFileSync(path.join(f.original, "src", file)));
  const before = originals();
  const store = new TaskStore(f.store.file, f.runs);
  try {
    const { database: db, worktrees } = store;
    const decisions = new CrossReviewDecisions(store, inputs, dispatch);
    function decide(severity: "blocking" | "general", decision: "confirmed" | "unresolved") {
      const finding = { kind: "finding", first: 2, last: 2, severity, decision,
        steps: "Evaluate overdue(48)", expected: "true", actual: "false", impact: "Missed reminder",
        reason: "The comparison excludes the exact threshold.",
        requirement: { first: 3, last: 3 }, target: { file: "files/src/change.js", first: 1, last: 1 } };
      const request = { inputId, requestId: randomUUID(), expectedEvidenceDigest: evidence.evidenceDigest,
        findings: { coverage: "reviewed_findings", limits: "Checked only the 47 and 48 hour cases.", segments: [
          { kind: "context", first: 1, last: 1, reason: "Report header" }, finding,
          { ...finding, first: 3, last: 3, decision: "dismissed", severity: "blocking", steps: "Evaluate overdue(47)",
            expected: "false", actual: "false", impact: "No early reminder", reason: "This case does not reproduce." },
          { kind: "context", first: 4, last: 4, reason: "Scope" },
        ] } };
      const { decisionDigest } = decisions.preview(request);
      return decisions.recordFromLocalCoordinator({ ...request, expectedDecisionDigest: decisionDigest });
    }
    const changes = () => db.prepare("SELECT total_changes() AS n").get()!.n;
    function preview(state: string, id = taskId) {
      const prior = changes();
      const view = worktrees.preview(id);
      assert.equal(changes(), prior);
      assert.ok(view.reviewStatus);
      assert.equal(view.reviewStatus.state, state);
      assert.equal(view.reviewStatus.adoptionAuthorized, false);
      assert.equal(view.canAdopt, false);
      if (state !== "ready") assert.equal(view.reviewStatus.proofDigest, undefined);
      return { ...view, status: view.reviewStatus };
    }

    const pending = preview("pending");
    assert.partialDeepStrictEqual(pending.status, { reviews: 1, confirmed: 0, dismissed: 0, unresolved: 0, confirmedBlocking: 0 });
    assert.equal(decisions.get(inputId).status, "absent");
    for (const [state, decision] of [["blocked", "confirmed"], ["unresolved", "unresolved"]] as const) {
      variant(store, () => {
        const record = decide("blocking", decision);
        const result = preview(state);
        assert.partialDeepStrictEqual(result.status, { reviews: 1, ...record.counts });
        assert.equal(result.previewId, pending.previewId);
      });
    }
    const record = decide("general", "confirmed");
    const ready = preview("ready");
    assert.partialDeepStrictEqual(ready.status, { reviews: 1, confirmed: 1, dismissed: 1, unresolved: 0, confirmedBlocking: 0 });
    assert.match(ready.status.proofDigest!, /^[a-f0-9]{64}$/);
    assert.notEqual(ready.previewId, pending.previewId);
    assert.throws(() => worktrees.finish(taskId, "adopt", pending.previewId), { code: "WORKTREE_STALE" });
    assert.equal(ready.adoptionBlocker, "WORKTREE_DESKTOP_CONFIRMATION_REQUIRED");
    assert.throws(() => worktrees.finish(taskId, "adopt", ready.previewId), { code: ready.adoptionBlocker });
    assert.equal(worktrees.status(taskId).stage, "open");
    const reader = new TaskStore(f.store.file, f.runs);
    try {
      reader.database.exec("PRAGMA query_only=ON");
      const view = reader.worktrees.panel(taskId);
      assert.ok("reviewStatus" in view && "previewId" in view && "canAdopt" in view);
      assert.deepEqual(view.reviewStatus, ready.status);
      assert.equal(view.previewId, ready.previewId);
      assert.equal(view.canAdopt, true);
    } finally { reader.close(); }

    function damaged(sql: string, ...args: string[]) {
      variant(store, () => {
        assert.equal(db.prepare(sql).run(...args).changes, 1);
        const stale = preview("stale");
        assert.notEqual(stale.previewId, ready.previewId);
      });
    }
    // Inspection records are immutable. Simulate a missing proof on read without disabling their triggers.
    const prepare = db.prepare.bind(db);
    const missing = t.mock.method(db, "prepare", (sql: string) =>
      prepare(sql.replace(/FROM task_review_records WHERE/i, "FROM task_review_records WHERE kind <> 'inspection' AND")));
    try { preview("stale"); }
    finally { missing.mock.restore(); }
    damaged("DELETE FROM cross_review_sends WHERE input_id=?", inputId);
    damaged("DELETE FROM cross_review_roster WHERE input_id=?", inputId);
    damaged("UPDATE cross_review_decisions SET request_id=? WHERE request_id=?", randomUUID(), record.requestId);
    damaged("UPDATE cross_review_sends SET input_id=? WHERE input_id=?", randomUUID(), inputId);
    damaged("UPDATE cross_review_inputs SET input_id=? WHERE input_id=?", randomUUID(), inputId);
    assert.deepEqual(preview("ready").status, ready.status);

    fs.writeFileSync(path.join(workspace, "outside-declared-scope.txt"), "Unexpected review output");
    const stale = preview("stale");
    assert.throws(() => worktrees.finish(taskId, "adopt", ready.previewId), { code: "WORKTREE_STALE" });
    assert.equal(worktrees.waitingCrossReview(taskId), true);
    assert.equal(store.listTasks().length, 2);
    assert.equal(f.prompts(), 1);
    assert.deepEqual(originals(), before);

    // Only dispose of the isolated test checkout. The source remains untouched.
    const receipt = worktrees.finish(taskId, "discard", stale.previewId);
    assert.equal(receipt.cleanupPending, false);
    const replacement = await acceptAnother(f, candidate);
    const other = preview("missing", replacement);
    assert.equal(other.diff, ready.diff);
    assert.equal(other.status.reviews, 0);
    assert.equal(other.status.confirmed, 0);
    assert.throws(() => worktrees.finish(replacement, "adopt", ready.previewId));
    assert.deepEqual(originals(), before);
  } finally { store.close(); }
});
