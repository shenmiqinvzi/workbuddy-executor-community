import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { AdmissionError } from "./collaboration.js";
import { preparedReviewWorker } from "./cross-review-source.js";
import { operationDigest, type OperationRecord } from "./operation-admission.js";
import { RunJournal } from "./run-journal.js";
import { STATISTICS_EVENT_PAGE_CAP, STATISTICS_EVENT_PAGE_LIMIT } from "./statistics-service.js";
import { collaborationTermsHash, validateSupportedTaskContract } from "./task-contract.js";
import { reviewedOutcome } from "./task-outcome.js";
import type { ReviewRecord } from "./task-reviews.js";
import type { StoredTaskEvent, TaskStore } from "./task-store.js";
import { resolveWorkspaceRead } from "./workspace-protection.js";

type Expected = {
  taskId: string; operationId: string; contractHash: string; sessionId: string | null;
  workspace: string; planId: string; executorId: "workbuddy" | "dsh";
};

function ready(value: unknown): asserts value {
  if (!value) throw new AdmissionError("CROSS_REVIEW_NOT_READY", "请等待审查任务停止、独立验收通过并关闭后再核对报告。");
}
function verify(value: unknown): asserts value {
  if (!value) throw new AdmissionError("CROSS_REVIEW_STALE", "审查报告、任务约定或独立验收依据无法核实，请重新核对。");
}

function readEvents(store: TaskStore, taskId: string) {
  const events: StoredTaskEvent[] = [];
  for (let i = 0; i < STATISTICS_EVENT_PAGE_CAP; i++) {
    const page = store.listTaskEvents(taskId, { afterEventId: events.length, limit: STATISTICS_EVENT_PAGE_LIMIT });
    if (!page.events.length) return events;
    for (const event of page.events) {
      verify(event.taskId === taskId && event.eventId === events.length + 1);
      events.push(event);
    }
    verify(page.nextEventId === events.length);
  }
  throw Error("Incomplete review history");
}

// TaskReviews.assertCurrentReview is a pre-acceptance gate. The closed task
// has a different revision, so rejoin its recorded proofs without reopening it.
type ReportCheck = "findings" | "research";
function verifyProofs(store: TaskStore, workspace: string, review: ReviewRecord, checkId: ReportCheck) {
  const select = store.database.prepare("SELECT body,digest FROM task_review_records WHERE task_id=? AND id=? AND kind=?");
  const read = (id: string, kind: "machine" | "inspection") => {
    const row = select.get(review.taskId, id, kind);
    verify(row && typeof row.body === "string");
    const body = JSON.parse(row.body);
    verify(operationDigest(body) === row.digest && body.id === id && body.taskId === review.taskId &&
      body.attemptId === review.attemptId);
    return body;
  };
  const machine = read(review.machineCheckIds[0]!, "machine");
  verify(machine.binding.digest === review.bindingDigest &&
    operationDigest(machine.checks) === operationDigest(review.checks.filter(c => c.kind !== "semantic")));
  const findings = review.checks.find(c => c.checkId === checkId)!;
  const hashes: Record<string, string> = {};
  for (const id of findings.evidenceRefs) {
    const record = read(id, "inspection");
    verify(record.bindingDigest === review.bindingDigest && record.actor === "independent_reviewer" &&
      record.channel === "trusted_local_coordinator");
    Object.assign(hashes, record.files);
  }
  verify(operationDigest(hashes) === operationDigest(findings.fileHashes));
  verify(Object.keys(hashes).length > 0);
  for (const [file, hash] of Object.entries(hashes)) {
    verify(path.isAbsolute(file) && resolveWorkspaceRead(workspace, file) === file);
    const stat = fs.lstatSync(file);
    verify(stat.isFile() && stat.nlink === 1 && stat.size <= 32 * 1024 * 1024 &&
      createHash("sha256").update(fs.readFileSync(file)).digest("hex") === hash);
  }
}

// U5 never rewrites the uncertain operation. Rebuild the exact terms that
// the operator reconciled, including the original operation token. The live
// evidence token changes as the same attempt reports and stops.
function reconciled(store: TaskStore, op: OperationRecord) {
  if (op.state === "succeeded") return false;
  const receipt = store.recoveries.forOperation(op.operationId);
  verify((op.state === "effect_started" || op.state === "outcome_unknown") && op.dispatchEnteredAt &&
    op.attemptId && receipt?.action === "reconcile" && receipt.targetOperationId === op.operationId &&
    receipt.taskId === op.taskId && receipt.attemptId === op.attemptId &&
    receipt.proof === (op.executor === "dsh" ? "dsh_receipt" : "queue_receipt") &&
    receipt.transition?.before.attemptId === op.attemptId &&
    operationDigest(receipt.transition.before) === operationDigest(receipt.transition.after));
  const terms = operationDigest({
    operationId: receipt.operationId, targetOperationId: op.operationId, action: "reconcile", reason: receipt.reason,
    expectedRevision: receipt.transition.before.revision, expectedAttemptId: op.attemptId,
    expectedOperationToken: operationDigest(op), expectedEvidenceToken: receipt.evidenceToken,
  });
  verify(terms === receipt.termsDigest && store.database.prepare(
    "SELECT 1 FROM recovery_authorizations WHERE used_by=? AND terms_digest=? AND actor=? AND confirmed_at=?"
  ).get(receipt.operationId, terms, receipt.actor, receipt.confirmedAt));
  return true;
}

function inspect(store: TaskStore, runs: string, expected: Expected, checkId: ReportCheck) {
  const { taskId, operationId, workspace, contractHash, planId, executorId } = expected;
  const task = store.get(taskId);
  ready(task?.state === "accepted" && !task.cancelNote && task.attemptId && task.revision &&
    task.report?.rawText.trim() && store.operations.isClosed(task) &&
    !store.recoveries.closure(taskId) && !store.operations.pendingForWorktree(taskId));
  const { attemptId, sessionId } = task;
  const automatic = expected.sessionId === null;
  verify(sessionId?.trim() && (automatic
    ? executorId === "workbuddy" && checkId === "findings"
    : expected.sessionId === sessionId));
  const report = task.report!.rawText;
  const attempts = store.listAttempts(taskId);
  verify(task.taskId === taskId && task.attempt === 1 && attempts.length === 1 && attempts[0]!.attemptId === attemptId &&
    task.workspace === workspace && fs.realpathSync.native(workspace) === workspace &&
    task.runtimeSource === (executorId === "dsh" ? "dsh" : "desktop_queue"));

  const op = store.operations.get(operationId);
  verify(op?.kind === "send" && op.executor === executorId && op.taskId === taskId && op.operationId === operationId &&
    op.attemptId === attemptId && op.dispatchEnteredAt && op.resolvedBinding?.sessionId === sessionId);
  const recovered = reconciled(store, op);
  const reservation = op.binding as { sessionId?: string | null; contract?: unknown };
  const requested = validateSupportedTaskContract(reservation?.contract);
  const sent = op.result as { ok?: boolean; created?: boolean; operationId?: string; operationState?: string;
    task?: { taskId: string; attemptId: string; sessionId: string; workspace: string } };
  verify(requested.ok && requested.contractHash === contractHash &&
    (reservation.sessionId ?? null) === expected.sessionId);
  // An interrupted writer may have no result at all. A returned but uncertain
  // result must still name this exact attempt and session.
  if (!recovered || sent !== undefined) {
    verify(sent?.operationId === operationId && sent.operationState === op.state &&
      (recovered ? sent.ok === false : sent.ok === true && sent.created === true) &&
      sent.task?.taskId === taskId && sent.task.attemptId === attemptId && sent.task.sessionId === sessionId &&
      sent.task.workspace === workspace);
  }

  const saved = store.getContract(taskId);
  verify(saved.state === "found" && saved.record.contractHash === contractHash);
  const { contract, agreementVersion } = saved.record;
  const admission = store.collaboration.getTaskAdmission(taskId);
  const plan = store.collaboration.getPlan(planId);
  verify("execution" in contract && contract.execution.executorId === executorId && contract.taskId === taskId &&
    contract.objective === task.objective && contract.maxAttempts === 1 && !contract.scope.allowedChanges.length &&
    !contract.scope.permittedMetadata.length && contract.requiredChecks.length === 1 &&
    contract.requiredChecks[0]!.id === checkId && contract.requiredChecks[0]!.kind === "semantic" &&
    admission?.planId === planId && admission.planRevision === plan.revision && admission.workspace.realPath === workspace &&
    plan.mode === "manual" && !plan.automation && plan.authorizationSource?.trim() && plan.authorizedAt &&
    plan.consumedBy === taskId && plan.proposal.taskId === taskId && collaborationTermsHash(contract) === plan.termsHash &&
    plan.policyVersion === admission.policy.version);
  const identity = fs.statSync(workspace, { bigint: true });
  verify(identity.isDirectory() && admission.workspace.device === String(identity.dev) && admission.workspace.inode === String(identity.ino));

  const events = readEvents(store, taskId);
  const reviews = store.reviews.list(taskId);
  // Use the same authenticated native model, attempt, report and independent
  // review joins as U13. A task's final state alone is not evidence.
  const verdict = reviewedOutcome({ task, events, attempts, reviews, contract: saved.record, usage: null,
    admission, attemptAdmissions: store.collaboration.listAttemptAdmissions(taskId) });
  verify(verdict.outcome === "first_pass" && verdict.durationMs !== null);
  const native = store.dshBindings.forTask(taskId);
  if (executorId === "dsh") {
    verify(native?.taskId === taskId && native.attemptId === attemptId && native.sessionId === sessionId &&
      native.hostId === contract.execution.connectionId &&
      (native.dispatch === "accepted" || (recovered && (native.dispatch === "uncertain" || native.dispatch === "reserved"))) &&
      events.some(e => e.attemptId === attemptId && e.type === "native_request_observed" &&
        e.actor === "dsh" && e.payload.requestId === native.requestId) &&
      !native.runOpen && !native.cancelRequested && operationDigest(native.execution) === operationDigest(contract.execution) &&
      events.some(e => e.attemptId === attemptId && e.type === "native_stop_confirmed" &&
        e.payload.requestId === native.requestId && e.payload.nativeEventSeq === native.terminalSeq));
  } else {
    if (automatic) verify(preparedReviewWorker(store, op, task, workspace, contract.execution.modelId, contract.title));
    const queue = store.operations.get("queue:" + attemptId);
    const binding = queue?.binding as { sessionId?: string; workspace?: string; model?: string } | undefined;
    verify(!native && queue?.kind === "queue" && queue.executor === executorId && queue.operationId === "queue:" + attemptId &&
      queue.taskId === taskId && queue.attemptId === attemptId && binding?.workspace === workspace &&
      binding.sessionId === sessionId && binding.model === contract.execution.modelId);
    const queueRecovered = reconciled(store, queue);
    if (automatic || recovered || queueRecovered) {
      const journal = new RunJournal(runs, attemptId), request = journal.request();
      const snapshot = journal.snapshot();
      verify(operationDigest(binding) === operationDigest(request) && request.deadline === snapshot?.deadline);
      if (automatic) verify(queue.dispatchEnteredAt && queue.resolvedBinding?.sessionId === sessionId &&
        request.taskId === taskId && request.attemptId === attemptId && snapshot?.taskId === taskId &&
        snapshot.attemptId === attemptId && snapshot.sessionId === sessionId);
    }
  }

  const reviewId = task.evidence?.[0];
  verify(reviewId && task.evidence?.length === 1 && reviews.at(-1)?.reviewId === reviewId);
  const review = store.reviews.get(taskId, reviewId);
  verify(operationDigest(review) === operationDigest(reviews.at(-1)));
  const evidence = store.reviews.evidenceBinding(task, runs);
  // The compact read view is insufficient to prove a zero-delta inventory.
  const full = store.workspaceProtection.latest(taskId, attemptId);
  const view = store.workspaceProtection.readView(taskId, attemptId);
  verify(full?.status === "passed" && !full.changes.length && full.coverage === "workspace_inventory" &&
    view.mode === "contract" && view.baseline === "present" && view.baselineDigest === full.baselineDigest &&
    view.changeCount === 0 && operationDigest(view.scope) === operationDigest(contract.scope) &&
    full.inventoryDigest && full.inventoryDigest === evidence.scopeDigest &&
    review.bindingDigest === evidence.digest && review.agreement.hash === contractHash && review.agreement.version === agreementVersion &&
    evidence.agreement.hash === contractHash && evidence.agreement.version === agreementVersion);
  const required = new Map([["$scope", "scope"], ["$provenance", "provenance"], [checkId, "semantic"]]);
  for (const check of review.checks) {
    verify(check.status === "passed" && check.attemptId === attemptId && required.get(check.checkId) === check.kind &&
      required.delete(check.checkId) && check.actor === (check.kind === "semantic" ? "independent_reviewer" : "program"));
    if (check.kind === "scope") verify(check.fileHashes.inventory === full.inventoryDigest && check.fileHashes.baseline === full.baselineDigest);
    if (check.kind === "provenance") verify(check.fileHashes.evidence === evidence.evidenceDigest);
  }
  verify(required.size === 0);
  verifyProofs(store, workspace, review, checkId);
  store.workspaceProtection.assertAcceptance(taskId, attemptId);
  verify(store.get(taskId)?.revision === task.revision);
  const reportDigest = operationDigest({ taskId, attemptId, sessionId, contractHash, report });
  return { taskId, operationId, attemptId, reviewId, reportDigest, report, scopeDigest: full.inventoryDigest };
}

// Keep the two contracts disjoint. No caller-supplied check name can make a
// research report count as the opposite executor's verdict on a patch.
export function verifyResearchReport(store: TaskStore, runs: string, expected: Expected) {
  return inspect(store, runs, expected, "research");
}

export function verifyCrossReviewReport(store: TaskStore, runs: string, expected: Expected) {
  try { return inspect(store, runs, expected, "findings"); }
  catch (error) {
    if (error instanceof AdmissionError && error.code === "CROSS_REVIEW_NOT_READY") throw error;
    throw new AdmissionError("CROSS_REVIEW_STALE", "审查报告、任务约定或独立验收依据无法核实，请重新核对。");
  }
}
