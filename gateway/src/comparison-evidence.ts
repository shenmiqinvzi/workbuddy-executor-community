import { findComparison, type ComparisonGroup } from "./comparison-groups.js";
import { compareCandidateChecks } from "./comparison-checks.js";
import { candidateMetrics } from "./comparison-metrics.js";
import { safeMemoryRelative } from "./memory-export.js";
import { operationDigest } from "./operation-admission.js";
import type { StoredTask, TaskStore } from "./task-store.js";
import type { TaskWorktrees } from "./task-worktrees.js";
import { refuse } from "./worktree-git.js";

type Panel = ReturnType<TaskWorktrees["panel"]>;
function conflict(): never {
  return refuse("COMPARISON_CONFLICT", "比较组或证据已变化，请刷新两份候选。");
}

// A reviewed requirement and an observed command are separate facts. In
// particular, a failed command need not have a semantic review at all.
function requirements(store: TaskStore, group: ComparisonGroup, task?: StoredTask) {
  const items = group.spec.requiredChecks.filter(c => c.kind === "semantic");
  const statuses = new Map<string, string>();
  if (task?.attemptId) {
    const saved = store.getContract(task.taskId);
    const review = store.reviews.list(task.taskId).at(-1);
    if (review && review.attemptId === task.attemptId) {
      if (saved.state !== "found" || saved.record.contractHash !== review.agreement.hash ||
          review.taskId !== task.taskId || review.sessionId !== task.sessionId ||
          review.runtimeSource !== task.runtimeSource || review.reviewer.actor !== "independent_reviewer" ||
          (task.state === "accepted" && task.evidence?.[0] !== review.reviewId)) conflict();
      for (const check of review.checks.filter(c => c.kind === "semantic")) {
        if (check.actor !== "independent_reviewer" || check.attemptId !== task.attemptId ||
            statuses.has(check.checkId) || !items.some(c => c.id === check.checkId)) conflict();
        statuses.set(check.checkId, check.status);
      }
    }
  }
  return items.map(({id}) => ({checkId:id, status:statuses.get(id) ?? "unknown"}));
}

// Do not attach either diff, native messages, absolute paths or original
// check output to the other candidate's details.
function fileSummary(panel: Panel) {
  const names: string[] | null = panel.receipt?.files ??
    ("changes" in panel && Array.isArray(panel.changes) ? panel.changes.map(item => item.file) : null);
  if (!names) return null;
  const files: string[] = [];
  for (const name of names.slice(0, 100)) {
    try { files.push(safeMemoryRelative(name)); } catch { /* retain the count only */ }
  }
  return {files, count:names.length, fromReceipt:!!panel.receipt};
}

function candidate(store: TaskStore, group: ComparisonGroup, slot: "A"|"B", current?: Panel) {
  const taskId = slot === "A" ? group.spec.taskA : group.spec.taskB;
  const task = store.get(taskId);
  const present = store.database.prepare("SELECT 1 FROM task_worktrees WHERE task_id=?").get(taskId);
  const tree = present && store.worktrees.status(taskId);
  if ((task && !tree) || (tree && (tree.comparison?.groupDigest !== group.digest ||
      tree.comparison.slot !== slot || tree.comparison.groupId !== group.spec.groupId ||
      (task && task.workspace !== tree.workspace)))) conflict();
  const closed = !!task && store.operations.isClosed(task);
  const metrics = task ? candidateMetrics(store, taskId) :
    {seconds:null, rework:null, cost:null, limitations:["候选尚未派工。"]};
  const limitations = [...metrics.limitations];
  let changes: ReturnType<typeof fileSummary> = null;
  if (tree && (tree.receipt || (tree.stage === "open" && closed))) {
    try {
      const panel = current?.taskId === taskId ? current : store.worktrees.panel(taskId);
      if (panel.comparison?.groupDigest !== group.digest || panel.stage !== tree.stage ||
          panel.taskState !== (task?.state ?? null)) conflict();
      changes = fileSummary(panel);
    } catch { limitations.push("无法核对本次文件差异。"); }
  } else if (task && !closed) limitations.push("任务尚未关闭，文件差异待核对。");
  if (changes && changes.files.length !== changes.count) limitations.push("仅展示前一百项中的安全相对路径。");
  return { slot, taskId, stage:tree?.stage ?? "reserved", state:task?.state ?? null, closed,
    requirements:requirements(store, group, task), changes, ...metrics, limitations };
}

export function comparisonEvidence(store: TaskStore, groupId: string, expectedDigest: string, current?: Panel) {
  const group = findComparison(store, groupId);
  if (!group || group.digest !== expectedDigest) return conflict();
  const {taskA, taskB} = group.spec;
  const stamp = () => operationDigest(store.database.prepare(
    "SELECT w.task_id,w.stage,w.checksum,w.receipt,t.revision,t.state,t.attempt_id FROM task_worktrees w " +
    "LEFT JOIN tasks t ON t.task_id=w.task_id WHERE w.task_id IN (?,?) ORDER BY w.task_id"
  ).all(taskA, taskB).map(row => ({...row})));
  const start = stamp();
  const candidates = [candidate(store, group, "A", current), candidate(store, group, "B", current)] as const;
  const checks = compareCandidateChecks(store, group);
  const [a,b] = candidates;
  const costComparable = !!a.cost && !!b.cost && a.cost.unit === b.cost.unit;
  if (stamp() !== start || findComparison(store, groupId)?.digest !== expectedDigest) return conflict();
  return {groupId,groupDigest:expectedDigest,base:group.repo.base,candidates,checks,costComparable,
    readOnly:true as const,canAdopt:false as const};
}
