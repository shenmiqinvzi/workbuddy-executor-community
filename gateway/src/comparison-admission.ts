import fs from "node:fs";
import { AdmissionError } from "./collaboration.js";
import { comparisonMember } from "./comparison-groups.js";
import { assertComparisonTerms } from "./comparison-terms.js";
import { collaborationTermsHash, validateSupportedTaskContract } from "./task-contract.js";
import type { TaskStore } from "./task-store.js";

function terms(): never {
  throw new AdmissionError("COMPARISON_TERMS", "请按本候选的完整任务约定、执行选择和隔离目录派工，不得附加其他指令。");
}

function unconfirmed(): never {
  throw new AdmissionError("CONFIRMATION_REQUIRED", "请为本候选单独确认任务、执行器、来源、模型、推理档位和费用。");
}

// A contract can omit the path. Legacy WorkBuddy requests can also omit it
// and route by session, so the resolved baseline must check the lock again.
export function assertComparisonAdmission(store: TaskStore, taskId: string, executor: string, parameters: unknown): void {
  const member = comparisonMember(store, taskId);
  const input = (parameters ?? {}) as Record<string, unknown>;
  if (!member) {
    // Unrelated sends on an old or closed-group database retain the ordinary
    // coordinator's validation order, including its legacy session routing.
    const db = store.database;
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='comparison_members'").get() ||
        !db.prepare("SELECT 1 FROM task_worktrees JOIN comparison_members USING(task_id) WHERE stage<>'closed' LIMIT 1").get()) return;
    if (typeof input.workspace === "string" && input.workspace) store.worktrees.assertWorkspace(taskId, input.workspace);
    if (input.contract === undefined) return;
    const valid = validateSupportedTaskContract(input.contract);
    if (valid.ok) {
      const workspace = store.collaboration.getWorkspace(valid.contract.workspaceId).realPath;
      if (workspace !== input.workspace) store.worktrees.assertWorkspace(taskId, workspace);
    }
    return;
  }

  const valid = validateSupportedTaskContract(input.contract);
  if (!valid.ok || !("execution" in valid.contract)) return terms();
  const { contract } = valid;
  const { execution, collaboration } = contract;
  const workspace = store.collaboration.getWorkspace(contract.workspaceId).realPath;
  store.worktrees.assertWorkspace(taskId, workspace);
  if (input.workspace !== undefined &&
      (typeof input.workspace !== "string" || !fs.existsSync(input.workspace) || fs.realpathSync.native(input.workspace) !== workspace))
    throw new AdmissionError("WORKSPACE_CONFLICT", "请使用本候选登记的隔离工作目录。");
  assertComparisonTerms(member, workspace, contract);

  // WorkBuddy records its fallback timeout in the operation even when the
  // caller omitted it. The coordinator checks explicit overrides separately.
  const allowed = new Set(["taskId", "objective", "contract", "sessionId", "workspace",
    ...(executor === "workbuddy" ? ["sessionMode", "timeoutSeconds", "model"] : ["hostId"])]);
  if (Object.keys(input).some(key => input[key] !== undefined && !allowed.has(key)) ||
      contract.taskId !== taskId || (input.taskId !== undefined && input.taskId !== taskId) ||
      input.objective !== contract.objective || executor !== execution.executorId ||
      (input.model !== undefined && input.model !== execution.modelId) ||
      (input.sessionMode !== undefined && input.sessionMode !== "existing") ||
      (input.hostId !== undefined && input.hostId !== execution.connectionId)) return terms();
  if (executor === "workbuddy" && (execution.connectionId !== "local-workbuddy" ||
      execution.providerId !== "workbuddy-native" || execution.reasoningEffort !== null)) return terms();

  const { sessionId } = input;
  if ((executor === "dsh" || sessionId !== undefined) &&
      (typeof sessionId !== "string" || !sessionId.trim() || sessionId !== sessionId.trim()))
    throw new AdmissionError("COMPARISON_SESSION", "请核对本候选的独立会话。");
  if (member.slot === "B" && sessionId) {
    const first = member.group.spec.taskA;
    if (store.get(first)?.sessionId === sessionId &&
        store.collaboration.getTaskAdmission(first)?.execution.executorId === executor)
      throw new AdmissionError("COMPARISON_SESSION", "两个候选不能复用同一执行器的原会话。");
  }

  // The collaboration terms digest intentionally excludes taskId. Pin the
  // proposal itself before the operation, shared slot or stage ticket exists.
  const plan = store.collaboration.getPlan(collaboration.planId);
  if (plan.mode !== "manual" || plan.automation || !plan.authorizedAt || !plan.authorizationSource?.trim() ||
      plan.consumedBy !== null || plan.proposal.taskId !== taskId ||
      plan.revision !== collaboration.expectedPlanRevision || plan.termsHash !== collaborationTermsHash(contract))
    return unconfirmed();
  const now = Date.now(), authorized = Date.parse(plan.authorizedAt);
  const expiry = Math.min(Date.parse(plan.expiresAt), authorized + 300_000);
  if (!Number.isFinite(expiry) || authorized < Date.parse(plan.createdAt) || authorized > now || expiry <= now)
    return unconfirmed();
}
