import path from "node:path";
import { CrossReviewDecisions } from "./cross-review-decisions.js";
import { CrossReviewReceipts } from "./cross-review-dispatch.js";
import { CrossReviewInputs } from "./cross-review-inputs.js";
import { reviewRoster } from "./cross-review-roster.js";
import { operationDigest } from "./operation-admission.js";
import type { TaskStore } from "./task-store.js";

type State = "missing" | "pending" | "stale" | "unresolved" | "blocked" | "ready";
const empty = { confirmed: 0, dismissed: 0, unresolved: 0, confirmedBlocking: 0 };
export type ReviewStatus = typeof empty & {
  state: State; reviews: number; proofDigest?: string; adoptionAuthorized: false;
};

// A nonblocking issue can still merit a repair before the user chooses.
export function heldForReview(view: { adoptionBlocker:string|null; reviewStatus?:ReviewStatus }) {
  return view.adoptionBlocker === "WORKTREE_CROSS_REVIEW_REQUIRED" ||
    (view.adoptionBlocker === "WORKTREE_DESKTOP_CONFIRMATION_REQUIRED" && view.reviewStatus?.state === "ready");
}

// Read all reviews of the implementation, never a caller-selected input or
// the latest verdict. No catalog lookup, model selection or dispatch service.
export function reviewReadiness(store: TaskStore, runs: string, taskId: string, patchDigest: string): ReviewStatus {
  const held = { ...empty, reviews: 0, adoptionAuthorized: false as const };
  const stale: ReviewStatus = { ...held, state: "stale" };
  try {
    if (!path.isAbsolute(runs)) return stale;
    const roster = reviewRoster(store, taskId);
    if (!roster.length) return { ...held, state: "missing" };
    const inputs = new CrossReviewInputs(store, runs);
    const receipts = new CrossReviewReceipts(store, inputs, runs);
    const decisions = new CrossReviewDecisions(store, inputs, receipts);
    const totals = { ...held, reviews: roster.length };
    const proofs = [];
    let pending = false;
    for (const entry of roster) {
      const { inputId, decisionChecksum } = entry;
      const current = decisions.get(inputId);
      if (current.status === "absent") {
        const receipt = receipts.get(inputId);
        if (decisionChecksum !== null || receipt.implementationTaskId !== taskId) return stale;
        if (!receipt.report) inputs.get(inputId);
        pending = true;
        continue;
      }
      if (current.status !== "current" || !decisionChecksum) return stale;
      const { evidence, counts, decisionDigest } = current.decision;
      if (evidence.implementation.taskId !== taskId || evidence.implementation.patchDigest !== patchDigest)
        return stale;
      const sends = store.operations.forTask(evidence.taskId).filter(op =>
        op.kind === "send" || op.kind === "queue" || op.kind === "rework");
      const queue = evidence.implementation.executorId === "dsh";
      if (sends.length !== (queue ? 2 : 1) ||
          !sends.some(op => op.kind === "send" && op.operationId === evidence.operationId) ||
          (queue && !sends.some(op => op.kind === "queue" && op.operationId === "queue:" + evidence.attemptId)))
        return stale;
      totals.confirmed += counts.confirmed;
      totals.confirmedBlocking += counts.confirmedBlocking;
      totals.dismissed += counts.dismissed;
      totals.unresolved += counts.unresolved;
      proofs.push([entry, evidence.reviewId, evidence.evidenceDigest, decisionDigest]);
    }
    // A concurrent dispatch or correction invalidates even a clean verdict.
    if (operationDigest(roster) !== operationDigest(reviewRoster(store, taskId))) return stale;
    if (totals.confirmedBlocking) return { ...totals, state: "blocked" };
    if (pending) return { ...totals, state: "pending" };
    if (totals.unresolved) return { ...totals, state: "unresolved" };
    return { ...totals, state: "ready",
      proofDigest: operationDigest(["cross-review-ready/1", taskId, patchDigest, proofs]) };
  } catch { return stale; }
}
