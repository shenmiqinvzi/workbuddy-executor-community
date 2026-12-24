import { compareChecks, type CheckStage } from "./check-comparison.js";
import { baseline, lookupStage } from "./check-ledger.js";
import { desktopProjectId, resolveDesktopProject } from "./desktop-projects.js";
import { operationDigest } from "./operation-admission.js";
import { templateContentHash, type ProjectTemplate } from "./project-template.js";
import type { StagePlan, StagePlans } from "./stage-plans.js";
import { StageQueueStore, type StageIntent } from "./stage-queue-store.js";
import { STATISTICS_EVENT_PAGE_CAP, STATISTICS_EVENT_PAGE_LIMIT } from "./statistics-service.js";
import { validateSupportedTaskContract } from "./task-contract.js";
import { reviewedOutcome } from "./task-outcome.js";
import type { StoredTaskEvent, TaskStore } from "./task-store.js";

// Internal only. CheckStage contains private evidence paths and report text.
export type FeedbackEvidence = {
  taskId:string; createdAt:string; projectId:string; templateId:string; templateVersion:number;
  templateDigest:string; checkId:string; commandHash:string; before:CheckStage; after:CheckStage;
};

// A replay can repeat an event but cannot replace it. Incomplete streams must
// not make an older review (or a previous attempt) the current observation.
function eventStream(store:TaskStore,taskId:string) {
  const events = new Map<number,StoredTaskEvent>();
  let afterEventId = 0;
  for (let page=0;page<STATISTICS_EVENT_PAGE_CAP;page++) {
    const batch = store.listTaskEvents(taskId,{afterEventId,limit:STATISTICS_EVENT_PAGE_LIMIT});
    if (!batch.events.length) return [...events.values()];
    for (const event of batch.events) {
      if (event.taskId!==taskId) return null;
      const old = events.get(event.eventId);
      if (old ? operationDigest(old)!==operationDigest(event) : event.eventId!==events.size+1) return null;
      events.set(event.eventId,event);
    }
    if (batch.nextEventId<=afterEventId || batch.nextEventId!==events.size) return null;
    afterEventId = batch.nextEventId;
  }
  return null;
}

function inspect(store:TaskStore,plan:StagePlan,intent:StageIntent):FeedbackEvidence[] {
  const {taskId,operationId,contractHash,reference} = intent;
  const {stageId,draftId,inputDigest,targetDigest} = reference;
  const {workspace,projectId} = plan;
  const stage = plan.stages.find(item=>item.id===stageId);
  if (!stage || !plan.bindings.some(b=>b.stageId===stageId && b.draftId===draftId) ||
      (!stage.dependencies.length && inputDigest!==operationDigest([draftId,[]])) ||
      targetDigest!==operationDigest([{workspace,identity:projectId,base:null},stage.requiredChecks])) return [];
  const row = store.database.prepare("SELECT * FROM stage_dispatches WHERE task_id=?").get(taskId);
  if (!row || row.operation_id!==operationId || row.target_digest!==targetDigest ||
      row.digest!==operationDigest([taskId,operationId,contractHash,draftId,inputDigest,targetDigest])) return [];

  const task = store.get(taskId);
  if (!task || task.taskId!==taskId || task.workspace!==workspace || !task.attemptId || !task.revision ||
      (task.state!=="accepted" && task.state!=="needs_review") || task.cancelNote || !task.report?.rawText.trim() ||
      (intent.sessionId!==null && task.sessionId!==intent.sessionId)) return [];
  const op = store.operations.get(operationId);
  // The U5 reader only resolves uncertain sends against an exact receipt.
  // A closed/cancelled preparation or a free-text recovery reason cannot count.
  if (!op || op.kind!=="send" || op.taskId!==taskId || op.operationId!==operationId || op.state==="rejected" ||
      store.recoveries.closure(taskId) || store.operations.pendingForWorktree(taskId) ||
      (task.state==="accepted" && !store.operations.isClosed(task))) return [];
  const reservation = op.binding as {contract?:unknown;sessionId?:unknown} | null;
  const submitted = validateSupportedTaskContract(reservation?.contract);
  if (!submitted.ok || submitted.contractHash!==contractHash || reservation?.sessionId!==intent.sessionId) return [];
  const saved = store.getContract(taskId);
  if (saved.state!=="found" || saved.record.contractHash!==contractHash) return [];
  const {contract} = saved.record;
  if (!("collaboration" in contract) || contract.collaboration.planId!==intent.collaborationId ||
      contract.workspaceId!==projectId || contract.execution.executorId!==op.executor ||
      contract.taskId!==taskId || contract.objective!==task.objective ||
      operationDigest(contract.requiredChecks)!==operationDigest(stage.requiredChecks)) return [];

  const attempts = store.listAttempts(taskId);
  const events = eventStream(store,taskId);
  if (!events || op.attemptId!==attempts[0]?.attemptId) return [];
  const reviews = store.reviews.list(taskId);
  const outcome = reviewedOutcome({task,attempts,events,reviews,contract:saved.record,usage:null,
    admission:store.collaboration.getTaskAdmission(taskId),
    attemptAdmissions:store.collaboration.listAttemptAdmissions(taskId)});
  if ((outcome.outcome!=="first_pass" && outcome.outcome!=="reviewed") || outcome.durationMs===null) return [];
  if (op.executor==="dsh") {
    const binding = store.dshBindings.forTask(taskId);
    if (!binding || binding.runOpen || binding.cancelRequested || binding.attemptId!==task.attemptId ||
        binding.sessionId!==task.sessionId || operationDigest(binding.execution)!==operationDigest(outcome.selection) ||
        !events.some(e=>e.type==="native_stop_confirmed" && e.attemptId===task.attemptId &&
          e.payload.requestId===binding.requestId)) return [];
  }
  const review = reviews.filter(r=>r.attemptId===task.attemptId).at(-1);
  const scope = review?.checks.find(c=>c.checkId==="$scope");
  if (!review || scope?.status!=="passed") return [];
  const actual = store.workspaceProtection.readView(taskId,task.attemptId);
  if (actual.baseline!=="present" || actual.check?.status!=="passed" ||
      scope.fileHashes.baseline!==actual.baselineDigest ||
      scope.fileHashes.inventory!==actual.check.inventoryDigest) return [];
  const result:FeedbackEvidence[] = [];
  const {templateId,templateVersion,templateDigest} = plan.workflowOrigin!.tasks.find(t=>t.stageId===stageId)!;
  for (const check of review.checks) {
    if (check.kind!=="command" || (check.status!=="passed" && check.status!=="failed")) continue;
    const {checkId} = check;
    const before = baseline(store.database,"gateway",taskId,checkId,workspace);
    const after = lookupStage(store.database,"gateway",{taskId,attemptId:task.attemptId,checkId,stage:"after"});
    if (!before?.evidenceRef || !after?.evidenceRef || before.fingerprint?.root!==workspace ||
        after.fingerprint?.root!==workspace || after.status!==check.status ||
        check.evidenceRefs.length!==1 || check.evidenceRefs[0]!==after.evidenceRef ||
        check.fileHashes[after.evidenceRef]!==after.hashes[after.evidenceRef] ||
        !compareChecks(before,after).comparable) continue;
    result.push({taskId,createdAt:task.createdAt,projectId,templateId,templateVersion,templateDigest,
      checkId,commandHash:after.fingerprint.commandHash,before,after});
  }
  return store.get(taskId)?.revision===task.revision ? result : [];
}

/** Rejoin immutable records only. Legacy drafts have no proof of a template
 * version. Neither their names nor today's latest plan may fill that gap. */
export function templateEvidence(store:TaskStore,plans:StagePlans,template:ProjectTemplate):FeedbackEvidence[] {
  const workspace = template.project.workspaceRoot;
  if (template.kind!=="manual" || !template.templateId.startsWith("tmpl-") || !workspace) return [];
  const project = resolveDesktopProject(workspace);
  if (!project.ok || project.linked || project.identity.realPath!==workspace) return [];
  if (!store.database.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='stage_dispatches'").get()) return [];
  const projectId = desktopProjectId(project.identity);
  const templateDigest = templateContentHash(template);
  const queue = new StageQueueStore(store);
  const seen = new Set<string>();
  const rows:FeedbackEvidence[] = [];
  for (const summary of plans.list()) {
    if (summary.projectId!==projectId) continue;
    for (const intent of queue.intents(summary.id)) {
      const {id,revision,stageId,isolationId} = intent.reference;
      if (isolationId || seen.has(intent.taskId)) continue;
      const plan = plans.get(id,revision);
      const origin = plan?.workflowOrigin;
      if (!plan || plan.workspace!==workspace || plan.projectId!==projectId || !origin || origin.edited) continue;
      const pin = origin.tasks.find(t=>t.stageId===stageId);
      if (!pin || pin.taskId!==intent.taskId || pin.templateId!==template.templateId ||
          pin.templateVersion!==template.templateVersion || pin.templateDigest!==templateDigest ||
          pin.taskId!=="task-"+operationDigest([id,stageId]).slice(0,40)) continue;
      const workflow = plans.workflows.detail(origin.id,origin.version);
      if (workflow.digest!==origin.digest || !workflow.definition.stages.some(s=>s.id===stageId &&
          s.templateId===pin.templateId && s.templateVersion===pin.templateVersion)) continue;
      seen.add(pin.taskId);
      rows.push(...inspect(store,plan,intent));
    }
  }
  return rows;
}
