import type { AttemptAdmission, TaskAdmission } from "./collaboration.js";
import { contractExecution, verifyPersistedContract, type ExecutionSelection } from "./task-contract.js";
import type { TaskMetricsInput } from "./task-metrics.js";
import type { ReviewRecord } from "./task-reviews.js";
import type { StoredTaskEvent } from "./task-store.js";

export type ReviewedOutcomeInput = TaskMetricsInput & {
  admission: TaskAdmission | null;
  attemptAdmissions: readonly AttemptAdmission[];
};

export interface ReviewedOutcome {
  selection: ExecutionSelection | null;
  outcome: "first_pass" | "reviewed" | "cancelled" | "blocked" | "checker_error" | "unfinished" | "unknown";
  reworked: boolean;
  durationMs: number | null;
}

function instant(value?: string): number | null {
  if (!value || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(value)) return null;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 19) === value.slice(0, 19) ? time : null;
}

// Use the admission as it stood when the task ran. Today's policy, catalog,
// prices and the live model selector's 30-second window have no bearing here.
function execution(input: ReviewedOutcomeInput): ExecutionSelection | null {
  const { task, contract, admission, attempts, attemptAdmissions } = input;
  if (!contract || !admission || contract.taskId !== task.taskId || admission.contractHash !== contract.contractHash ||
      !task.workspace || admission.workspace.realPath !== task.workspace || !task.sessionId ||
      !attempts.length || attempts.length !== attemptAdmissions.length || attempts.length !== task.attempt ||
      attempts.length > contract.effectiveMaxAttempts || attempts.at(-1)?.attemptId !== task.attemptId) return null;
  const verified = verifyPersistedContract(contract);
  if (!verified.ok) return null;
  const terms = verified.record.contract;
  if (admission.workspace.id !== terms.workspaceId || ("collaboration" in terms &&
      (terms.collaboration.planId !== admission.planId || terms.collaboration.expectedPlanRevision !== admission.planRevision))) return null;
  const selection = contractExecution(terms), declared = admission.execution;
  if (selection.executorId !== declared.executorId || selection.connectionId !== declared.connectionId ||
      selection.providerId !== declared.providerId || selection.modelId !== declared.modelId ||
      selection.reasoningEffort !== declared.reasoningEffort) return null;
  const dsh = selection.executorId === "dsh";
  if (!dsh && (selection.connectionId !== "local-workbuddy" || selection.providerId !== "workbuddy-native" ||
      selection.reasoningEffort !== null)) return null;
  const records = new Map(attemptAdmissions.map(row => [row.attemptId, row]));
  for (const [index, attempt] of attempts.entries()) {
    const row = records.get(attempt.attemptId);
    if (!row || !attempt.attemptId || row.taskId !== task.taskId || attempt.taskId !== task.taskId ||
        attempt.attempt !== index + 1 || attempt.sessionId !== task.sessionId ||
        (attempt.runtimeSource && attempt.runtimeSource !== (dsh ? "dsh" : "desktop_queue"))) return null;
    records.delete(attempt.attemptId);
    const model = row.model;
    if (model.level !== "selected" || model.sessionId !== task.sessionId || instant(model.observedAt) === null ||
        model.modelId !== selection.modelId || model.selectedModel !== selection.modelId ||
        (model.reasoningEffort ?? null) !== selection.reasoningEffort ||
        ((dsh || model.connectionId !== undefined) && model.connectionId !== selection.connectionId) ||
        ((dsh || model.providerId !== undefined) && model.providerId !== selection.providerId)) return null;
  }
  const last = attempts.at(-1)!;
  if (last.state !== task.state || last.runtimeSource !== task.runtimeSource) return null;
  return selection;
}

// Link the reported model to the request that actually stopped. A selected
// model in an admission is not proof that a DSH turn used that model.
function delivered(events: readonly StoredTaskEvent[], selection: ExecutionSelection, current: boolean) {
  const actor = selection.executorId;
  const stops = events.filter(e => e.type === "native_stop_confirmed");
  if (!stops.length || stops.some(e => e.actor !== actor) ||
      (current && !events.some(e => e.type === "report_received" && e.actor === actor))) return false;
  if (actor === "workbuddy") return events.some(e => e.actor === actor &&
    (e.type === "native_claimed" || e.type === "report_received"));
  const request = stops[0]!.payload.requestId;
  const headers = events.filter(e => e.type === "native_request_observed");
  return typeof request === "string" && !!request && stops.every(e => e.payload.requestId === request) &&
    headers.length > 0 && headers.every(e => {
      const model = e.payload.effectiveModel as Record<string, unknown> | undefined;
      return e.actor === actor && e.payload.requestId === request && model?.requestId === request &&
        model.modelId === selection.modelId && model.providerId === selection.providerId &&
        (model.reasoningEffort ?? null) === selection.reasoningEffort;
    });
}

function authenticatedReport({task}: ReviewedOutcomeInput) {
  if (!task.runEvidenceDigest || !task.report) return false;
  const proof = JSON.parse(task.runEvidenceDigest);
  return proof.stopped === true && proof.taskId === task.taskId && proof.attemptId === task.attemptId &&
    proof.sessionId === task.sessionId && proof.runtimeSource === task.runtimeSource &&
    !!proof.reportDigest && proof.reportDigest === proof.contentDigest &&
    proof.auth?.reportDigest === proof.reportDigest && proof.auth.taskId === task.taskId &&
    proof.auth.attemptId === task.attemptId && proof.auth.sessionId === task.sessionId &&
    proof.auth.runtimeSource === task.runtimeSource;
}

function currentReview(input: ReviewedOutcomeInput, events: readonly StoredTaskEvent[]): ReviewRecord | null {
  const { reviews, task, contract } = input;
  const review = reviews.filter(row => row.attemptId === task.attemptId).at(-1);
  if (!contract || !task.runtimeSource || !review || !review.reviewId || review.taskId !== task.taskId ||
      review.sessionId !== task.sessionId || review.runtimeSource !== task.runtimeSource ||
      review.agreement.hash !== contract.contractHash || review.agreement.version !== contract.agreementVersion ||
      review.reviewer.actor !== "independent_reviewer" || review.reviewer.channel !== "trusted_local_coordinator" ||
      !review.bindingDigest || review.machineCheckIds.length !== 1 || !review.machineCheckIds[0] ||
      !events.some(e => e.type === "program_checks_recorded" && e.actor === "program" &&
        Array.isArray(e.payload.machineCheckIds) && e.payload.machineCheckIds.length === 1 &&
        e.payload.machineCheckIds[0] === review.machineCheckIds[0]) ||
      !events.some(e => e.type === "independent_review_recorded" && e.actor === "independent_reviewer" &&
        e.payload.reviewId === review.reviewId)) return null;
  const inspections = new Set(events.filter(e => e.type === "independent_inspection_recorded" &&
    e.actor === "independent_reviewer").map(e => e.payload.evidenceId));
  if (review.checks.some(c => c.kind === "semantic" &&
      (!c.evidenceRefs.length || c.evidenceRefs.some(ref => !ref || !inspections.has(ref))))) return null;
  // Accepting changes the task revision. Only the atomic acceptance event
  // and stored evidence can identify the review actually used in that case.
  if (task.state === "accepted") {
    const closed = events.filter(e => e.type === "task_closed");
    if (!task.evidence?.includes(review.reviewId) || !input.attempts.at(-1)?.evidence.includes(review.reviewId) ||
        !closed.length || !closed.every(e => e.actor === "independent_reviewer" &&
          e.payload.closedAs === "accepted" && e.payload.reviewId === review.reviewId)) return null;
  } else if (!task.revision || review.committedRevision !== task.revision) return null;
  return review;
}

function verdict(input: ReviewedOutcomeInput, review: ReviewRecord): ReviewedOutcome["outcome"] {
  const required = new Map<string, string>([["$provenance", "provenance"], ["$scope", "scope"]]);
  for (const check of input.contract!.contract.requiredChecks) required.set(check.id, check.kind);
  let failed = false, checkerError = false, incomplete = false;
  for (const check of review.checks) {
    if (check.attemptId !== review.attemptId || required.get(check.checkId) !== check.kind ||
        check.actor !== (check.kind === "semantic" ? "independent_reviewer" : "program") ||
        (check.kind === "provenance" && check.status !== "passed")) return "unknown";
    required.delete(check.checkId);
    if (check.status === "failed") failed = true;
    else if (check.status === "checker_error") checkerError = true;
    else if (check.status === "unknown" || check.status === "not_applicable") incomplete = true;
    else if (check.status !== "passed") return "unknown";
  }
  if (required.has("$provenance") || required.has("$scope")) return "unknown";
  if (input.task.state === "accepted") {
    if (required.size || failed || checkerError || incomplete) return "unknown";
    return input.attempts.length === 1 ? "first_pass" : "reviewed";
  }
  if (failed) return "reviewed";
  if (checkerError) return "checker_error";
  return "unfinished";
}

/** One observation per task. All joins use the saved attempt identity. Replayed
 * events never add rounds and a new reservation alone is not a sent retry. */
export function reviewedOutcome(input: ReviewedOutcomeInput): ReviewedOutcome {
  const { task, attempts, events } = input;
  const excluded = task.state === "blocked" || task.state === "cancelled" ? task.state : null;
  const empty = (outcome: ReviewedOutcome["outcome"], selection: ExecutionSelection | null = null): ReviewedOutcome =>
    ({ selection, outcome, reworked: false, durationMs: null });
  try {
    const selection = execution(input);
    if (excluded) return empty(excluded, selection);
    if (task.state === "queued" || task.state === "working" || task.state === "completed") return empty("unfinished", selection);
    if (!selection || input.limitations?.some(v => ["contract_integrity", "event_stream_truncated", "event_stream_unreadable"].includes(v)) ||
        events.some(e => e.taskId !== task.taskId)) return empty("unknown", selection);
    const current = events.filter(e => e.attemptId === task.attemptId);
    if (!current.some(e => e.type === "independent_review_recorded"))
      return empty(task.state === "needs_review" ? "unfinished" : "unknown", selection);
    for (const attempt of attempts) {
      const mine = events.filter(e => e.attemptId === attempt.attemptId);
      const queued = attempt.attempt === 1 ? "attempt_queued" : "rework_requested";
      if (!mine.some(e => e.type === queued && e.actor === "codex" && e.payload.attempt === attempt.attempt &&
            e.payload.attemptId === attempt.attemptId) ||
          !delivered(mine, selection, attempt.attemptId === task.attemptId) ||
          mine.some(e => e.type === "task_closed" && e.payload.closure === "never_dispatched")) return empty("unknown", selection);
    }
    const review = currentReview(input, current);
    if (!review || !authenticatedReport(input)) return empty("unknown", selection);
    const outcome = verdict(input, review);
    if (outcome !== "first_pass" && outcome !== "reviewed") return empty(outcome, selection);
    const start = instant(task.createdAt);
    const end = task.state === "accepted" ? instant(task.reviewedAt) : instant(review.createdAt);
    const sameEnd = task.state !== "accepted" || (task.reviewedAt === attempts.at(-1)?.reviewedAt &&
      current.every(e => e.type !== "task_closed" || e.occurredAt === task.reviewedAt));
    const durationMs = sameEnd && start !== null && end !== null && end >= start ? end - start : null;
    return { selection, outcome, reworked: attempts.length > 1, durationMs };
  } catch {
    // A malformed historical row cannot expose its contents or fail a snapshot.
    return empty(excluded ?? "unknown");
  }
}
