import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { CrossReviewDecisions } from "../src/cross-review-decisions.js";
import { CrossReviewRepair } from "../src/cross-review-repair.js";
import { operationDigest } from "../src/operation-admission.js";
import type { TaskStore } from "../src/task-store.js";
import { acceptedReviewFixture } from "./support/cross-review-accepted.js";

function ledger(store: TaskStore) {
  const tasks = store.listTasks();
  return {
    changes: store.database.prepare("SELECT total_changes() AS n").get()!.n,
    otherWrites: store.database.prepare("PRAGMA data_version").get()!.data_version,
    tasks,
    sends: tasks.flatMap(task => store.operations.forTask(task.taskId).filter(op => op.kind === "send")),
    trees: store.database.prepare("SELECT task_id, stage, receipt FROM task_worktrees ORDER BY task_id").all(),
    owner: store.operations.occupant(),
  };
}

test("U10 repair draft requires a recorded current decision and keeps only confirmed findings without dispatch or adoption", async t => {
  const { f, dispatch, inputs, ref, evidence, workspace, reopen } = await acceptedReviewFixture(t);
  const { store } = f;
  const { inputId } = ref;
  const decisions = new CrossReviewDecisions(store, inputs, dispatch);
  const repair = new CrossReviewRepair(store, inputs, decisions);
  const b1 = {
    kind: "finding", first: 2, last: 2, decision: "confirmed", severity: "blocking",
    steps: "Evaluate overdue(48)", expected: "true", actual: "false", impact: "Missed reminder",
    reason: "The strict comparison excludes the inclusive threshold.",
    requirement: { first: 3, last: 3 }, target: { file: "files/src/change.js", first: 1, last: 1 },
  };
  const b2 = {
    ...b1, first: 3, last: 3, decision: "dismissed", steps: "Evaluate overdue(47)",
    expected: "false", actual: "false", impact: "No early reminder", reason: "The claimed early reminder does not reproduce.",
  };
  const request = {
    inputId, requestId: randomUUID(), expectedEvidenceDigest: evidence.evidenceDigest,
    findings: { coverage: "reviewed_findings", limits: "Only the 47 and 48 hour boundary cases were verified.", segments: [
      { kind: "context", first: 1, last: 1, reason: "Report header" }, b1, b2,
      { kind: "context", first: 4, last: 4, reason: "Report scope" },
    ] },
  };

  const materials = () => [
    path.join(f.original, "src", "change.js"), path.join(f.original, "src", "input.js"),
    path.join(f.workspace, "src", "change.js"), path.join(workspace, "patch.diff"),
    path.join(workspace, "files", "README.md"), path.join(workspace, "files", "src", "change.js"),
  ].map(file => fs.readFileSync(file));
  const bytes = materials();
  const preview = decisions.preview(request);
  const query = { inputId, expectedDecisionDigest: preview.decisionDigest };
  assert.equal(decisions.get(inputId).status, "absent");
  const pending = ledger(store);
  assert.throws(() => repair.draft(query));
  assert.deepEqual(ledger(store), pending);
  const recorded = decisions.recordFromLocalCoordinator({ ...request, expectedDecisionDigest: preview.decisionDigest });
  assert.deepEqual(recorded.counts, { confirmed: 1, dismissed: 1, unresolved: 0, confirmedBlocking: 1 });
  const confirmed = recorded.findings.segments[1]!;
  assert.ok(confirmed.kind === "finding" && confirmed.decision === "confirmed");
  const implementation = store.getContract(evidence.implementation.taskId);
  assert.ok(implementation.state === "found");
  assert.deepEqual(implementation.record.contract.scope.allowedChanges, ["src/**"]);

  const before = ledger(store);
  assert.equal(before.tasks.length, 2);
  assert.equal(before.sends.length, 2);
  assert.equal(f.prompts(), 1);
  assert.throws(() => repair.draft({ inputId, expectedDecisionDigest: evidence.evidenceDigest }));
  const draft = repair.draft(query);
  assert.equal(draft.version, "review-repair/1");
  assert.equal(draft.inputId, inputId);
  assert.equal(draft.decisionRequestId, recorded.requestId);
  assert.equal(draft.decisionDigest, recorded.decisionDigest);
  assert.deepEqual(draft.evidence, recorded.evidence);
  assert.deepEqual(draft.findings, [confirmed]);
  assert.equal(draft.dismissedCount, 1);
  assert.equal(draft.unresolvedCount, 0);
  assert.deepEqual(draft.scope, { allowedChanges: ["src/change.js"], permittedMetadata: [] });
  assert.deepEqual(draft.changes, [{ file: "src/change.js", kind: "modified" }]);
  assert.deepEqual(draft.checks, [{
    id: "behavior", kind: "semantic",
    definitionDigest: operationDigest(implementation.record.contract.requiredChecks[0]!.definition),
  }]);
  assert.equal(draft.requiresNewWorktree, true);
  assert.equal(draft.requiresFreshReview, true);
  assert.equal(draft.requiresNewAuthorization, true);
  assert.equal(draft.dispatchAuthorized, false);
  assert.equal(draft.adoptionAuthorized, false);
  const { draftDigest, ...body } = draft;
  assert.equal(draftDigest, operationDigest(["review-repair-draft/1", body]));
  assert.deepEqual(ledger(store), before);
  assert.deepEqual(materials(), bytes);

  const peer = reopen();
  peer.store.database.exec("PRAGMA query_only=ON");
  const otherDecisions = new CrossReviewDecisions(peer.store, peer.inputs, peer.dispatch);
  const other = new CrossReviewRepair(peer.store, peer.inputs, otherDecisions);
  const reopened = ledger(peer.store);
  assert.deepEqual(other.draft(query), draft);
  assert.deepEqual(ledger(peer.store), reopened);
  assert.deepEqual(materials(), bytes);
  const { taskId } = evidence.implementation;
  const gate = store.worktrees.preview(taskId);
  assert.equal(gate.canAdopt, false);
  assert.equal(gate.adoptionBlocker, "WORKTREE_CROSS_REVIEW_REQUIRED");
  assert.throws(() => store.worktrees.finish(taskId, "adopt", gate.previewId));
  assert.deepEqual(materials(), bytes);

  // A saved history remains available for audit, but no longer supports a draft.
  fs.appendFileSync(path.join(workspace, "files", "README.md"), "Changed after review\n");
  assert.equal(otherDecisions.get(inputId).status, "history_only");
  const changed = ledger(peer.store);
  assert.throws(() => other.draft(query));
  assert.throws(() => repair.draft(query));
  assert.deepEqual(ledger(peer.store), changed);
  assert.deepEqual(changed.tasks, before.tasks);
  assert.deepEqual(changed.sends, before.sends);
  assert.deepEqual(changed.trees, before.trees);
  assert.ok(store.worktrees.waitingCrossReview(taskId));
  assert.equal(f.prompts(), 1);
});
