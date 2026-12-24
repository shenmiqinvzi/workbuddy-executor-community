import type { StoredAttempt, TaskStore } from "./task-store.js";
import { acceptanceSource } from "./task-metrics.js";
import type { AttemptAdmission } from "./collaboration.js";
import { readTaskProjection } from "./task-view-reader.js";
import { stageTaskViewFromProjection, type StageTaskView } from "./task-view-stage.js";
import { settleDispatch, type DispatchLease } from "./dispatch-settlement.js";

export const PANEL_SCHEMA = "workbuddy-executor/panel-1" as const;

/** process.kill(pid,0) probe: true = alive, false = exited (ESRCH), null = the
 * process table could not be inspected. A null never proves anything. */
function processAlive(pid: number): boolean | null {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException)?.code === "ESRCH" ? false : null; }
}

/** Attach R12 dispatch-lease evidence to the view. A read failure or a missing
 * row leaves the fields absent — absence is "not read here", never "healthy". */
function withDispatchLease(view: StageTaskView, taskId: string, leaseReader?: (taskId: string) => DispatchLease | null): StageTaskView {
  if (!leaseReader) return view;
  try {
    const lease = leaseReader(taskId);
    if (!lease) return view;
    const settlement = settleDispatch(lease, { now: Date.now(), alive: processAlive });
    return { ...view, dispatchLease: { ...lease, ...settlement }, runOrphaned: settlement.settlement === "abandoned" };
  } catch { return view; }
}

/** A separate, additive read DTO. Stage-2 retains its existing meaning. */
export interface AttemptModelView {
  attemptId: string; attempt: number; state: string; createdAt: string; deadlineAt: string | null;
  model: {
    sessionId: string; modelId: string; selectedModel: string; credits: string | null; observedAt: string;
    level: "selected"; providerId: string | null; connectionId: string | null; reasoningEffort: string | null;
  } | null;
}

/**
 * One row per attempt, carrying the model observation *that attempt* recorded
 * when it was admitted. A missing admission stays null: the panel never
 * borrows the contract's selection, another attempt's observation, or the
 * newest session in the file. Callers show "unknown" for null, which is not
 * the same statement as "the model was X".
 */
export function projectAttemptModels(
  attempts: readonly StoredAttempt[], admissions: readonly AttemptAdmission[],
): AttemptModelView[] {
  const byAttempt = new Map<string, AttemptAdmission>();
  for (const admission of admissions) if (!byAttempt.has(admission.attemptId)) byAttempt.set(admission.attemptId, admission);
  return [...attempts]
    .sort((left, right) => left.attempt - right.attempt)
    .map((attempt) => {
      const admission = byAttempt.get(attempt.attemptId);
      const model = admission?.model;
      return {
        attemptId: attempt.attemptId, attempt: attempt.attempt, state: attempt.state, createdAt: attempt.createdAt,
        deadlineAt: admission?.deadlineAt ?? null,
        model: model ? {
          sessionId: model.sessionId, modelId: model.modelId, selectedModel: model.selectedModel,
          credits: model.credits ?? null, observedAt: model.observedAt, level: model.level,
          providerId: model.providerId ?? null, connectionId: model.connectionId ?? null,
          reasoningEffort: model.reasoningEffort ?? null,
        } : null,
      };
    });
}

export function readPanelTask(store: TaskStore, runsDir: string, taskId: string, detail = true, leaseReader?: (taskId: string) => DispatchLease | null) {
  if (!taskId || taskId.length > 200) return { ok: false as const, taskId, code: "invalid_task_id", field: "taskId", message: "Use a task identifier from the task list." };
  const projection = readTaskProjection({ store, runsDir }, taskId);
  if (!projection.ok) return projection;
  const task = projection.row, contract = projection.contract?.contract;
  try {
    // These reads verify saved record digests only. They never inspect current
    // source files, run a check, sync a worker, or decide whether accept is safe.
    const saved = detail ? store.reviews.list(taskId) : [];
    let reworkDraft = null;
    let reworkPermission = null;
    if (detail && contract) {
      try { reworkPermission = store.reviews.permission(taskId); }
      catch { /* Keep the record readable, with no controls for corrupt permissions. */ }
    }
    if (detail) {
      try { reworkDraft = store.reviews.reworkDraft(projection, saved); }
      catch { /* Unverifiable evidence cannot supply a correction. Keep historical tasks readable. */ }
    }
    const reviews = saved.slice(-50).map(review => ({
      reviewId: review.reviewId, attemptId: review.attemptId, createdAt: review.createdAt,
      basisRevision: review.basisRevision, committedRevision: review.committedRevision,
      runtimeSource: review.runtimeSource, note: review.note,
      supersedesReviewId: review.supersedesReviewId, correction: review.correction,
      checks: review.checks.map(check => ({
        id: check.id, checkId: check.checkId, kind: check.kind, status: check.status,
        actor: check.actor, checkedAt: check.checkedAt, note: check.note,
        evidenceRefs: check.evidenceRefs, checkedFileCount: Object.keys(check.fileHashes).length,
      })),
    }));
    const current = store.get(taskId);
    if (!current || current.revision !== task.revision || current.attemptId !== task.attemptId) {
      return { ok: false as const, taskId, code: "read_conflict", field: "revision", message: "The task changed while its saved review was being read. Refresh this snapshot." };
    }
    return {
      ok: true as const, taskId, schemaVersion: PANEL_SCHEMA, readOnly: true, snapshotOnly: true,
      view: withDispatchLease(stageTaskViewFromProjection({ task, projection, contract: projection.contract }), taskId, leaseReader),
      presentation: {
        // A verified agreement supplies a title. A worker objective is never
        // silently promoted into the stage title or a fabricated registration.
        title: contract?.title ?? null, objective: task.objective,
        blockingReason: task.blockingReason ?? null,
        ...(detail ? { acceptanceSource: acceptanceSource(task, saved) } : {}),
        ...(projection.stopWait ? { stopWait: projection.stopWait } : {}),
        allowedChanges: contract?.scope.allowedChanges ?? null,
        model: contract && "execution" in contract ? contract.execution.modelId : contract?.model ?? null,
        report: detail && task.report ? { status: task.report.status ?? null, authentication: projection.projection.facts?.report.state ?? "unknown", text: task.report.rawText.slice(0, 64000), truncated: task.report.rawText.length > 64000 } : null,
      },
      reviews: detail ? reviews : null,
      reworkDraft,
      reworkPermission,
      // Independent command evidence stays machine-readable: the exit code and
      // cleanup fact are shown next to the check instead of hiding inside a
      // record file the operator would have to find and parse by hand.
      commandChecks: detail ? (() => { try { return store.reviews.commands(taskId); } catch { return null; } })() : null,
      checkComparisons: detail ? (() => { try { return store.reviews.comparisons(taskId); } catch { return null; } })() : null,
      scenarioEvidence: detail ? (() => { try { return store.reviews.scenarioEvidence(taskId); } catch { return null; } })() : null,
      // Per-attempt model observations, read back from what each attempt
      // recorded. Null means no observation was stored: the panel says unknown
      // rather than repeating the session-level or contract-level model.
      attemptModels: detail ? (() => {
        try { return projectAttemptModels(store.listAttempts(taskId), store.collaboration.listAttemptAdmissions(taskId)); } catch { return null; }
      })() : null,
      reviewsTruncated: detail && saved.length > 50,
      reviewMeaning: "stored_acceptance_snapshot" as const,
    };
  } catch {
    return { ok: false as const, taskId, code: "review_unavailable", field: "reviews", message: "Saved review records could not be verified. They are not reported as an empty review history." };
  }
}
