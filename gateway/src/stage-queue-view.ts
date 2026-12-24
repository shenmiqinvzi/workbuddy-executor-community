import { AdmissionError } from "./collaboration.js";
import { stageHandoffs, type StageHandoffs } from "./stage-handoffs.js";
import { StagePlans, type StagePlan } from "./stage-plans.js";
import { StageQueueStore, type StageIntent } from "./stage-queue-store.js";
import { StageQueueControl } from "./stage-queue-control.js";
import type { TaskStore } from "./task-store.js";

const messages = {
  waiting_dependency:"前置阶段还没有足够的交接证据。",
  waiting_confirmation:"按计划顺序核对本阶段的目录、范围、执行选择与费用。",
  paused:"队列已暂停，恢复后仍需核对本阶段的确认。",
  running:"原任务仍占用执行名额，请查看该任务。",
  needs_review:"执行报告待独立核对。",
  waiting_handoff:"请核对原任务并记录交接。",
  waiting_cross_review:"实现已验收，隔离修改等待另一执行器独立审查。审查完成前不计入交付。",
  waiting_adoption:"后继阶段需要原项目中的已采纳成果。",
  completed:"已核对交接和独立验收依据。",
  blocked:"请核对原任务、停止证据或交接记录。",
  cancelled:"原任务已取消，未计入完成。",
  reconcile:"请先按原任务与操作编号对账，勿重新派工。",
};
export type QueueStatus = keyof typeof messages;
type Previous = {revision:number;stageId:string;taskId:string;operationId:string;status:"blocked"|"cancelled"};
type QueueRow = {stageId:string;draftId:string;status:QueueStatus;reason:string;taskId:string|null;operationId:string|null;
  previous?:Previous;blockedBy?:string[]};

function original(store:TaskStore,intent:StageIntent) {
  const {taskId,operationId} = intent;
  const op = store.operations.get(operationId);
  const task = store.get(taskId);
  if (!op || op.kind !== "send" || op.taskId !== taskId)
    throw new AdmissionError("STAGE_QUEUE_CORRUPT","阶段与原始操作不匹配，请保留记录并核对。");
  if (!task) {
    // Explicit U5 closure before native task creation can legitimately leave
    // no task row. Uncertainty, unlike that closure, must still hold the slot.
    const closed = store.recoveries.closure(taskId);
    const settled = op.state === "rejected" || (closed?.targetOperationId === operationId &&
      closed.attemptId === null && (closed.proof === "not_dispatched" || closed.proof === "preparation_failed"));
    return {status:settled ? "blocked" : "reconcile",open:!settled} as const;
  }
  const open = !store.operations.isClosed(task) || store.dshBindings.forTask(taskId)?.runOpen === true;
  let status:QueueStatus;
  if (open && (op.state === "outcome_unknown" || op.state === "reserved" || op.state === "effect_started"))
    status = "reconcile";
  else if (task.state === "cancelled") status = "cancelled";
  else if (task.state === "failed" || task.state === "blocked") status = "blocked";
  else if (task.state === "needs_review") status = "needs_review";
  else if (task.state === "accepted") status = open ? "reconcile" : "waiting_handoff";
  else status = "running";
  return {status,open};
}

// Plan order is a tie-breaker for dispatch, not a topological sort. Only
// propagate actual blockers, including every distinct root of a diamond.
function markDependents(plan:StagePlan,rows:QueueRow[]) {
  const byId = new Map(rows.map(row => [row.stageId,row]));
  const parents = new Map(plan.stages.map(stage => [stage.id,stage.dependencies]));
  const causes = new Map<string,string[]>();
  const visit = (id:string):string[] => {
    const cached = causes.get(id);
    if (cached) return cached;
    const row = byId.get(id)!;
    const roots = [...new Set(parents.get(id)!.flatMap(edge => visit(edge.stageId)))];
    // Never hide a separate cancellation or an in-progress task behind a
    // changed ancestor. The original operation may still need reconciliation.
    if (roots.length && row.status !== "cancelled" && row.status !== "reconcile" &&
        row.status !== "running" && row.status !== "needs_review") {
      row.status = "blocked";
      row.reason = "前置阶段受阻，请先核对原任务并修正交接。";
      row.blockedBy = roots;
    }
    const result = roots.length ? roots :
      (row.status === "blocked" || row.status === "cancelled" || row.status === "reconcile") ? [id] : [];
    causes.set(id,result);
    return result;
  };
  for (const row of rows) visit(row.stageId);
}

// This view never synchronizes a task, creates a worktree or claims capacity.
// Pending operations from superseded plan versions still occupy the same slot.
export function stageQueueView(store:TaskStore,flow:StageHandoffs,plan:StagePlan,plans:StagePlans) {
  const control = new StageQueueControl(store,plans).view(plan.id);
  const intents = new StageQueueStore(store).intents(plan.id);
  const history = intents.map(intent => ({intent,...original(store,intent)}));
  const occupied = history.find(row => row.open)?.intent;
  const newest = [...history].reverse();
  const previous = (stageId:string,draftId:string):Previous|undefined => {
    const origin = newest.find(({intent:{reference:r}}) => r.stageId === stageId && r.draftId !== draftId);
    if (!origin || origin.open || (origin.status !== "blocked" && origin.status !== "cancelled")) return;
    const {reference,taskId,operationId} = origin.intent;
    if (reference.revision >= plan.revision) return;
    const prior = plans.get(plan.id,reference.revision);
    if (!prior || prior.projectId !== plan.projectId ||
        !prior.bindings.some(b => b.stageId === stageId && b.draftId === reference.draftId)) return;
    return {stageId,revision:prior.revision,taskId,operationId,status:origin.status};
  };
  const states = flow.assess(plan);
  const stages = states.map(({stageId,draftId,inputDigest,record,issue}):QueueRow => {
    const current = history.find(({intent}) => intent.reference.draftId === draftId &&
      (intent.reference.inputDigest === inputDigest || (!inputDigest && intent === occupied)));
    const taskId = current?.intent.taskId ?? record?.taskId ?? null;
    const operationId = current?.intent.operationId ?? null;
    let status:QueueStatus;
    if (current && (current.open || current.status === "cancelled" || current.status === "blocked")) status = current.status;
    else if (taskId && store.get(taskId)?.state === "accepted" && store.worktrees.waitingCrossReview(taskId))
      status = "waiting_cross_review";
    else if (issue) status = issue === "STAGE_WAITING" ? "waiting_dependency" : "blocked";
    else if (current && !record) status = current.status;
    else if (!record) status = control.paused ? "paused" : "waiting_confirmation";
    else if (record.taskId !== taskId) status = "blocked";
    else if (record.level === "report") status = "waiting_handoff";
    else if (record.level !== "adopted" && plan.stages.some(s => s.dependencies.some(
      d => d.stageId === stageId && d.requirement === "adopted"))) status = "waiting_adoption";
    else status = "completed";
    const link = previous(stageId,draftId);
    return {stageId,draftId,taskId,operationId,status,reason:messages[status],...(link ? {previous:link} : {})};
  });
  markDependents(plan,stages);
  const nextStageId = occupied ? null : stages.find(s => s.status === "waiting_confirmation")?.stageId ?? null;
  const count = (status:QueueStatus) => stages.filter(s => s.status === status).length;
  return {revision:plan.revision,nextStageId,stages,control,
    currentAttemptId:occupied ? store.get(occupied.taskId)?.attemptId ?? null : null,
    active:occupied ? {taskId:occupied.taskId,operationId:occupied.operationId,stageId:occupied.reference.stageId} : null,
    counts:{total:stages.length,completed:count("completed"),waitingAdoption:count("waiting_adoption"),
      blocked:count("blocked")+count("reconcile"),cancelled:count("cancelled")}};
}

export function workbenchStagePlans(store:TaskStore,runsDir:string,maxAttempts:number) {
  const plans = new StagePlans(store.file,maxAttempts);
  const flow = stageHandoffs(plans,store,runsDir);
  return {
    list:()=>plans.list(),
    get:(id:string,revision?:number)=>plans.get(id,revision),
    detail(id:string,revision?:number) {
      const detail = plans.detail(id,revision);
      if (!detail || revision !== undefined) return detail;
      try { return {...detail,queue:stageQueueView(store,flow,detail.plan,plans)}; }
      catch { return {...detail,queueUnavailable:true}; }
    },
  };
}
