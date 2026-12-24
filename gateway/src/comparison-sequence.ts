import type { ComparisonMember } from "./comparison-groups.js";
import { assertComparisonTerms } from "./comparison-terms.js";
import { operationDigest } from "./operation-admission.js";
import { validateSupportedTaskContract } from "./task-contract.js";
import type { TaskStore } from "./task-store.js";
import { loadTreeBinding } from "./task-worktrees.js";
import { refuse, repository, verifyTree } from "./worktree-git.js";

function ready(condition: unknown): asserts condition {
  if (!condition) refuse("COMPARISON_WAIT", "请核对原任务的派工、停止证据和关闭记录后再继续。");
}

// Read only. A closed owner may still be named until the next capacity claim.
export function assertGroupIdle(store: TaskStore) {
  const owner = store.operations.occupant();
  if (owner) {
    const task = store.get(owner.taskId);
    ready(task && store.operations.isClosed(task));
  }
  ready(!store.operations.listUnfinished().some(op => ["send", "rework", "queue"].includes(op.kind)));
  ready(!store.database.prepare("SELECT 1 FROM dsh_attempt_bindings WHERE run_open=1 LIMIT 1").get());
  for (const row of store.database.prepare("SELECT task_id FROM tasks").iterate()) {
    const task = store.get(String(row.task_id));
    ready(task && store.operations.isClosed(task));
  }
}

export function assertCandidateStopped(store: TaskStore, taskId: string) {
  const task = store.get(taskId);
  ready(task?.attemptId && task.sessionId && store.operations.isClosed(task) &&
    !store.operations.pendingForWorktree(taskId) && !store.dshBindings.forTask(taskId)?.runOpen);
  // A rejected send or manual declaration can close a workflow without
  // proving that the candidate actually ran and stopped.
  const closure = store.recoveries.closure(taskId);
  if (closure) ready(closure.proof === "native_stopped" && closure.attemptId === task.attemptId);
  else {
    let proof;
    try { proof = JSON.parse(task.runEvidenceDigest ?? ""); } catch { ready(false); }
    ready(proof?.stopped === true && proof.attemptId === task.attemptId);
  }
  return task;
}

export function assertCandidateSequence(store: TaskStore, { group, slot }: ComparisonMember) {
  const { taskA, taskB, source } = group.spec;
  if (operationDigest(repository(source)) !== operationDigest(group.repo))
    refuse("WORKTREE_STALE", "比较组的原项目、分支或提交已改变。");
  if (slot === "A") {
    ready(!store.database.prepare("SELECT 1 FROM task_worktrees WHERE task_id=?").get(taskB));
    return;
  }
  const task = assertCandidateStopped(store, taskA);
  const row = store.database.prepare("SELECT * FROM task_worktrees WHERE task_id=?").get(taskA) as
    Parameters<typeof loadTreeBinding>[0] | undefined;
  ready(row?.stage === "open" && row.receipt === null && row.workspace === task.workspace);
  const binding = loadTreeBinding(row);
  ready(binding.comparison?.slot === "A" && binding.comparison.groupId === group.spec.groupId &&
    binding.comparison.groupDigest === group.digest && operationDigest(binding.repo) === operationDigest(group.repo));
  verifyTree(binding);
  const saved = store.getContract(taskA), admission = store.collaboration.getTaskAdmission(taskA);
  ready(saved.state === "found" && admission && admission.contractHash === saved.record.contractHash &&
    admission.workspace.realPath === binding.workspace && task.objective === saved.record.contract.objective);
  assertComparisonTerms({group, slot:"A"}, binding.workspace, saved.record.contract);
  if (task.state === "accepted") {
    ready(task.evidence?.[0] && store.reviews.list(taskA).at(-1)?.reviewId === task.evidence[0]);
    store.workspaceProtection.assertAcceptance(taskA, task.attemptId!);
  }
}

// Direct store clients must not be able to fabricate an admitted candidate.
export function assertCandidateCreation(store: TaskStore, member: ComparisonMember, workspace: string, contract: unknown) {
  assertComparisonTerms(member, workspace, contract);
  const owner = store.operations.occupant();
  const op = owner && store.operations.get(owner.operationId);
  const actual = validateSupportedTaskContract(contract);
  const confirmed = validateSupportedTaskContract((op?.binding as {contract?: unknown} | undefined)?.contract);
  if (!actual.ok || !("execution" in actual.contract) || !confirmed.ok || actual.contractHash !== confirmed.contractHash ||
      !owner || owner.taskId !== actual.contract.taskId || owner.executor !== actual.contract.execution.executorId ||
      !op || op.taskId !== owner.taskId || op.executor !== owner.executor || op.kind !== "send" ||
      !["reserved", "effect_started"].includes(op.state))
    refuse("COMPARISON_ADMISSION", "请先为本候选独立确认计划并预留派工。");
}
