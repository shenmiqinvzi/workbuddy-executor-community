import { sameDshSelection } from "./dsh-client.js";
import type { DeepSeekStore, DeepSeekTask } from "./deepseek-store.js";

type Receipts = Pick<DeepSeekStore, "get" | "list" | "recoveryEvidence" | "hasOpenRun">;
type Action = { action: string; reason: string };

/** Only fields fit for recovery. Never return arbitrary report, event or error text. */
function receipt(task: DeepSeekTask) {
  return {
    taskId: task.taskId, hostId: task.hostId, sessionId: task.sessionId,
    attempt: task.attempt, attemptId: task.attemptId, requestId: task.requestId, turnId: task.turnId ?? null,
    state: task.state, dispatchState: task.dispatchState, runOpen: task.runOpen,
    updatedAt: task.updatedAt, deadlineAt: task.deadlineAt, lastEventSeq: task.lastEventSeq,
    blockingKind: task.blockingKind ?? null, cancelRequested: task.cancelRequested === true,
    syncFailed: !!task.syncError,
  };
}

/** The same persisted facts power local diagnosis and explicit synchronization.
 * Only the latter has a before snapshot. Neither exposes an executor action. */
export function deepSeekRecovery(store: Receipts, task: DeepSeekTask, before?: DeepSeekTask, now = Date.now()) {
  const events = store.recoveryEvidence(task);
  const after = receipt(task);
  const open = task.runOpen;
  const sessionOccupied = open || store.hasOpenRun(task.hostId, task.sessionId);
  const deadlineElapsed = open && (task.blockingKind === "deadline" || Date.parse(task.deadlineAt) <= now);
  const pendingAdmission = open && (task.dispatchState === "reserved" || task.dispatchState === "uncertain");
  const stop = open ? "unconfirmed" : task.dispatchState === "rejected" ? "not_admitted"
    : events.terminalSeq !== null ? "terminal_event" : task.cancelledAt ? "confirmed_cancel" : "closed_receipt";
  const model = !task.expectedSelection ? "legacy_unbound" : task.modelMismatch ? "mismatch"
    : task.modelEvidence?.requestId === task.requestId && task.modelEvidence.sessionId === task.sessionId &&
      sameDshSelection(task.modelEvidence, task.expectedSelection) ? "verified" : "unverified";
  const hasResult = !!task.report?.trim() || !!task.artifacts.length;
  const needsReview = !open && task.state === "needs_review" && task.dispatchState === "accepted";
  const missing: string[] = [];
  const next: Action[] = [];
  const forbidden: Action[] = [{ action: "deepseek_send_task", reason: "已有任务编号，禁止以新编号重发原请求。" }];
  const sameAttempt = !before || before.attemptId === task.attemptId;
  if (!sameAttempt) {
    missing.push("current_attempt_observation");
    next.push({ action: "deepseek_list_tasks", reason: "同步期间轮次已变化，重新核对当前轮次的本地回执。" });
  }
  if (open) {
    missing.push("confirmed_stop");
    if (pendingAdmission) missing.push("dispatch_receipt");
    if (task.syncError || task.blockingKind === "transport") {
      missing.push("bridge_connection");
      next.push({ action: "reconnect_original_host", reason: "恢复原宿主的连接。通信中断期间原生请求可能仍在运行。" });
    }
    if (task.blockingKind === "waiting_input" && !task.cancelRequested)
      next.push({ action: "inspect_harness_input", reason: "在原会话核对待处理输入或权限，按原任务授权处理。" });
    const reason = task.cancelRequested ? "已请求取消，仍需确认原请求停止。"
      : deadlineElapsed ? "监督期限已过，原请求可能仍在运行。"
      : pendingAdmission ? "尚无确定的派工回执，原请求可能已送达。"
      : events.assistantMessageSeq !== null || hasResult ? "已收到消息或报告，缺少本轮结束事件。" : "尚未确认原请求停止。";
    next.push({ action: "deepseek_get_task", reason: reason + "显式同步原任务的持久事件。" });
    for (const action of ["deepseek_accept_task", "deepseek_continue_task", "release_session"])
      forbidden.push({ action, reason: "本轮停止未证实，须保留原会话占用。" });
  } else {
    if (model === "mismatch" || (model === "unverified" && task.dispatchState === "accepted")) missing.push("verified_model");
    if (needsReview && !hasResult) missing.push("result");
    if (needsReview && hasResult && model !== "mismatch" && model !== "unverified" && sameAttempt) {
      missing.push("independent_review");
      next.push({ action: "inspect_outputs", reason: "核对本轮证据、成果和验收命令，确认符合要求后才可记录验收。" });
      next.push({ action: "deepseek_accept_task", reason: "仅在独立验收通过后，提交实际检查证据。" });
    } else {
      forbidden.push({ action: "deepseek_accept_task", reason: !sameAttempt ? "轮次已变化，须按当前轮重新核对。"
        : task.state === "accepted" ? "已记录验收。" : missing.includes("verified_model") ? "缺少相符的模型证据。"
        : needsReview ? "缺少执行结果。" : "没有待验收的成功结果。" });
    }
    if (sessionOccupied || task.state === "cancelled" || task.state === "accepted" || !sameAttempt) {
      forbidden.push({ action: "deepseek_continue_task", reason: sessionOccupied ? "原会话已有其他未结束任务。"
        : !sameAttempt ? "轮次已变化。" : "本轮已验收或取消，无待恢复的返工。" });
    } else {
      next.push({ action: "deepseek_continue_task", reason: model === "legacy_unbound"
        ? "仅在需要返工时，先取得用户确认的模型选择并核对会话空闲。"
        : "仅在确有返工要求时，复核原会话空闲及模型绑定后提交具体反馈。" });
    }
  }
  return {
    ...after,
    recovery: {
      source: before ? "deepseek_get_task" : "local_receipts",
      observation: before ? { before: receipt(before), after, sameAttempt, attempted: before.runOpen } : null,
      facts: {
        stop, sessionOccupied, deadlineElapsed, hasResult, model,
        modelHeaderSeq: task.modelEvidence?.headerSeq ?? null,
        ...events,
      },
      missing, next, forbidden,
    },
  };
}

/** No transport is reachable from the local query, including the taskId path. */
export function listDeepSeekRecovery(store: Receipts, taskId?: string, limit = 20) {
  const task = taskId === undefined ? undefined : store.get(taskId);
  const tasks = taskId === undefined ? store.list(limit) : task ? [task] : [];
  return { ok: true, readOnly: true, tasks: tasks.map(item => deepSeekRecovery(store, item)) };
}
