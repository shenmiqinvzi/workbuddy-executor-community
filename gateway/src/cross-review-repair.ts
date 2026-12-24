import { AdmissionError } from "./collaboration.js";
import type { CrossReviewDecisions } from "./cross-review-decisions.js";
import type { CrossReviewInputs } from "./cross-review-inputs.js";
import { repairScope } from "./cross-review-repair-scope.js";
import { operationDigest } from "./operation-admission.js";
import type { TaskStore } from "./task-store.js";

type Request = {inputId:string; expectedDecisionDigest:string};
function stale():never {
  throw new AdmissionError("CROSS_REVIEW_REPAIR_STALE","请重新核对当前裁决、实现补丁、材料与验收依据。");
}

/**
 * A proposal only. Keep the original open worktree and its immutable review.
 * Nothing returned here is a contract, a write permission or an execution plan.
 */
export class CrossReviewRepair {
  constructor(private readonly store:TaskStore, private readonly inputs:CrossReviewInputs,
      private readonly decisions:CrossReviewDecisions) {}

  draft(request:Request) {
    if (!request || typeof request!=="object" || Object.keys(request).length!==2 ||
        typeof request.inputId!=="string" || typeof request.expectedDecisionDigest!=="string" ||
        !/^[a-f0-9]{64}$/.test(request.expectedDecisionDigest)) return stale();
    const {inputId,expectedDecisionDigest}=request;
    const current=this.decisions.get(inputId);
    if (current.status!=="current" || current.decision.decisionDigest!==expectedDecisionDigest) return stale();
    const {evidence,findings:review,requestId,decisionDigest,counts}=current.decision;
    const findings=review.segments.flatMap(item=>
      item.kind==="finding" && item.decision==="confirmed" ? [item] : []);
    if (!findings.length)
      throw new AdmissionError("CROSS_REVIEW_REPAIR_EMPTY","没有已采信的问题，不能据此提出修复。");
    if (findings.length!==counts.confirmed || new Set(findings.map(item=>item.findingId)).size!==findings.length)
      return stale();
    const input=this.inputs.get(inputId);
    if (input.snapshotDigest!==evidence.snapshotDigest || input.directoryDigest!==evidence.directoryDigest ||
        input.diff.sha256!==evidence.implementation.patchDigest ||
        operationDigest(input.binding)!==operationDigest(evidence.implementation)) return stale();
    const {scope,changes,checks}=repairScope(this.store,input);
    // Never pass the original worker's command, credentials, workspace, model
    // selection or authority into a repair. Even confirmed text is untrusted.
    const draft={
      version:"review-repair/1" as const,inputId,decisionRequestId:requestId,decisionDigest,
      evidence,findings,unresolvedCount:counts.unresolved,dismissedCount:counts.dismissed,
      scope,changes,checks,requiresNewWorktree:true as const,requiresFreshReview:true as const,
      requiresNewAuthorization:true as const,dispatchAuthorized:false as const,adoptionAuthorized:false as const,
    };
    return {...draft,draftDigest:operationDigest(["review-repair-draft/1",draft])};
  }
}
