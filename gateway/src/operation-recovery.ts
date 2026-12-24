import type { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { AdmissionError } from "./collaboration.js";
import { operationDigest, type OperationRecord } from "./operation-admission.js";
import { runEvidenceDigestOf } from "./run-evidence.js";
import type { StoredTask, TaskStore } from "./task-store.js";
import { hasNativeStopEvidence, type RunSnapshot } from "./run-journal.js";

export interface RecoveryInput {
  operationId: string; targetOperationId: string; action: "reconcile" | "close"; reason: string;
  expectedOperationToken: string; expectedEvidenceToken: string;
  expectedRevision: string | null; expectedAttemptId: string | null;
}
export interface RecoveryDecision {
  operationId: string; targetOperationId: string; taskId: string; attemptId: string | null;
  action: "reconcile" | "close"; proof: "queue_receipt" | "dsh_receipt" | "native_stopped" | "declared_stop" | "not_dispatched" | "preparation_failed";
  actor: string; reason: string; confirmedAt: string; decidedAt: string; termsDigest: string; evidenceToken: string;
  /** Present only for `declared_stop`: the human assertion this closure rests on. */
  declarationId?: string;
  /** Older decisions predate the transition record. Never infer their before state. */
  transition?: { before: RecoveryState; after: RecoveryState };
}
export interface RecoveryState {
  taskState: StoredTask["state"] | null;
  revision: string | null;
  attemptId: string | null;
  holdsCapacity: boolean;
}
function recoveryState(task: StoredTask | undefined, holdsCapacity: boolean): RecoveryState {
  return { taskState: task?.state ?? null, revision: task?.revision ?? null, attemptId: task?.attemptId ?? null, holdsCapacity };
}
type Proof = { reconcile: "queue_receipt" | "dsh_receipt" | null; close: "native_stopped" | "declared_stop" | "not_dispatched" | "preparation_failed" | null; token: string; runEvidenceDigest?: string };
const unknownStates = ["reserved", "effect_started", "outcome_unknown"];
const fail = (code: string, message: string): never => { throw new AdmissionError(code, message); };

/** Advice only. Local decisions still re-check the operation, evidence and authorization. */
function guidance(operation: OperationRecord, task: StoredTask | undefined, proof: Proof, matches: boolean,
    closed: boolean, canReconcile: boolean) {
  const report = !!task?.report;
  const observed = operation.preparationObservation;
  const preparing = !!operation.preparationEnteredAt && !operation.preparationCompletedAt && !operation.dispatchEnteredAt;
  const canObserve = matches && !closed && (!!task?.attemptId || (preparing && !!operation.preparationSessionId));
  const state = (code: string, missing: string[], next: string, restriction: string) =>
    ({ code, canObserve, missing, next, restriction });
  if (!matches) return state("stale_attempt", ["original_binding"], "按当前轮次查找对应的原操作。", "原操作与当前轮次或会话不符，禁止跨轮同步、对账或关闭。");
  if (closed) return state("closed", [], "查看原关闭回执。", "恢复关闭不等于成果已验收，不可重发。");
  if (task?.state === "accepted") return state("accepted", [], "查看验收回执。隔离任务另查工作树决定。", "验收记录不能证明修改已写回。");
  if (proof.close === "not_dispatched" || proof.close === "preparation_failed")
    return state("not_dispatched", [], "核对未派出证据，如要结束请使用本机恢复确认。", "不能把未派出记作执行成功。");
  if (preparing && !task?.attemptId) return state("preparation_unknown", ["preparation_result"],
    !canObserve ? "保留原操作，核对准备阶段的本机记录。" : observed?.state === "unverifiable"
      ? "原生历史不可读，恢复访问后再观察原预留会话。" : "显式观察原预留会话的注册状态。", "不得重新准备模型或创建替代会话。");
  if (proof.close === "declared_stop") return state("declared_stop", ["native_stop"],
    "只可核对人工声明及原生停止记录。", "人工声明不能用于证明原生停止或通过验收。");
  if (proof.close === "native_stopped")
    return state("native_stopped", [], canReconcile ? "先在本机对账原回执，再核对任务详情。" : "核对本轮报告和独立检查，以任务详情的可用操作为准。", "原生停止本身不授予验收、返工或写回权限。");
  if (!proof.reconcile) return state("dispatch_unknown", ["dispatch_receipt", "native_stop"],
    canObserve ? "按原操作显式同步执行器记录。" : "保留现场，核对原操作与执行器记录。", "缺少可核实的原回执，不可重发或释放占用。");
  return state(report ? "report_without_stop" : "awaiting_stop", ["native_stop"],
    canReconcile ? "在本机核对原派工回执，再同步原轮次。" : "同步原轮次，等待可验证的原生停止记录。",
    "队列回执、执行报告和超时均不能代替停止证据，暂不可验收、返工或释放占用。");
}

/** Immutable decisions and local authorizations. Never inferred from caller-provided evidence. */
export class RecoveryStore {
  constructor(private readonly db: DatabaseSync, private readonly store: TaskStore) {
    db.exec(`CREATE TABLE IF NOT EXISTS operation_recoveries (
      operation_id TEXT PRIMARY KEY, target_operation_id TEXT NOT NULL, task_id TEXT NOT NULL, action TEXT NOT NULL, body_json TEXT NOT NULL,
      UNIQUE(target_operation_id,action));
      CREATE UNIQUE INDEX IF NOT EXISTS recovery_one_closure ON operation_recoveries(task_id) WHERE action='close';
      CREATE TABLE IF NOT EXISTS recovery_authorizations (
      authorization_id TEXT PRIMARY KEY, terms_digest TEXT NOT NULL, actor TEXT NOT NULL, confirmed_at TEXT NOT NULL, used_by TEXT);`);
  }
  private decode(row: Record<string, unknown> | undefined): RecoveryDecision | null {
    if (!row) return null;
    try {
      const value = JSON.parse(String(row.body_json)) as RecoveryDecision;
      if (value.operationId !== row.operation_id || value.targetOperationId !== row.target_operation_id || value.taskId !== row.task_id || value.action !== row.action || !["close", "reconcile"].includes(value.action) || !["queue_receipt", "dsh_receipt", "native_stopped", "declared_stop", "not_dispatched", "preparation_failed"].includes(value.proof)) throw Error();
      return value;
    } catch { return fail("CONTRACT_INTEGRITY", "Invalid recovery audit record; retain the original workflow."); }
  }
  get(operationId: string) { return this.decode(this.db.prepare("SELECT * FROM operation_recoveries WHERE operation_id=?").get(operationId)); }
  forOperation(target: string) { return this.decode(this.db.prepare("SELECT * FROM operation_recoveries WHERE target_operation_id=? ORDER BY rowid DESC LIMIT 1").get(target)); }
  closure(taskId: string) { return this.decode(this.db.prepare("SELECT * FROM operation_recoveries WHERE task_id=? AND action='close'").get(taskId)); }
  history(taskId: string) { return this.db.prepare("SELECT * FROM operation_recoveries WHERE task_id=? ORDER BY rowid").all(taskId).map(row => this.decode(row)!); }
  assertOpen(taskId: string) { if (this.closure(taskId)) fail("WORKFLOW_CLOSED", "Recovery permanently closed this original workflow."); }

  private proof(operation: OperationRecord, runsDir: string): Proof {
    const task = this.store.get(operation.taskId), attemptId = task?.attemptId;
    const operations = this.store.operations.forTask(operation.taskId).filter(op => ["send", "rework", "queue"].includes(op.kind));
    let snapshot: RunSnapshot | undefined, request: Record<string, unknown> | undefined;
    const files: Record<string, string | null> = {};
    if (attemptId) {
      if (!/^run-[a-f0-9-]{36}$/.test(attemptId)) return { reconcile: null, close: null, token: operationDigest({ invalidAttempt: attemptId }) };
      for (const name of ["state.json", "request.json", "claim.json", "wake.json", "model-ready.json", "cancel.json"]) {
        try { files[name] = fs.readFileSync(path.join(runsDir, attemptId, name), "utf8"); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; files[name] = null; }
      }
      try { snapshot = files["state.json"] ? JSON.parse(files["state.json"]) : undefined; request = files["request.json"] ? JSON.parse(files["request.json"]) : undefined; } catch { /* Partial evidence never authorizes recovery. */ }
    }
    const identity = !!snapshot && snapshot.taskId === task?.taskId && snapshot.attemptId === attemptId && !!task?.sessionId && snapshot.sessionId === task.sessionId;
    let reconcile: Proof["reconcile"] = null, close: Proof["close"] = null;
    const dsh = this.store.dshBindings.forTask(operation.taskId);
    if (identity && operation.executor === "workbuddy" && snapshot!.driver === "desktop-queue" && request) {
      const receipt = this.store.operations.get(`queue:${attemptId}`);
      const binding = receipt?.binding as Record<string, unknown> | undefined;
      // Compare the full original request, including prompt and immutable deadline.
      if (receipt?.taskId === task!.taskId && receipt.attemptId === attemptId && binding && typeof binding.model === "string" && binding.model.trim() && request.sessionId === task!.sessionId &&
          operationDigest({ ...binding, sessionId: request.sessionId }) === operationDigest(request) &&
          typeof snapshot!.deadline === "string" && (binding.deadline === undefined || binding.deadline === snapshot!.deadline)) reconcile = "queue_receipt";
      if (reconcile && hasNativeStopEvidence(snapshot) && !["queued", "working"].includes(snapshot!.status)) close = "native_stopped";
    }
    if (identity && operation.executor === "dsh" && snapshot!.driver === "dsh" && dsh?.attemptId === attemptId && dsh.sessionId === task!.sessionId && snapshot!.dsh?.hostId === dsh.hostId && snapshot!.dsh.requestId === dsh.requestId) {
      if (dsh.dispatch === "accepted" || this.store.listTaskEvents(task!.taskId, { limit: 1000 }).events.some(event => event.attemptId === attemptId && event.type === "native_request_observed" && event.actor === "dsh" && event.payload.requestId === dsh.requestId)) reconcile = "dsh_receipt";
      if (!dsh.runOpen && (dsh.terminalSeq !== undefined || (dsh.dispatch === "rejected" && snapshot!.dsh?.admissionRejected === true)) && hasNativeStopEvidence(snapshot)) close = snapshot!.nativeStopSource === "not_dispatched" ? "not_dispatched" : "native_stopped";
    }
    // A new phase-aware operation can be fenced before dispatch. Missing historical fields prove nothing.
    // A preparation whose reserved identity is verifiably registered in the native
    // desktop history settles like a returned one: the observation names one
    // session that existed without any prompt being dispatched to it.
    const settled = (op: OperationRecord) => !op.effectStartedAt || !!op.preparationCompletedAt || op.preparationObservation?.state === "registered";
    if (!attemptId && operations.length && operations.every(op => op.phaseVersion === 1 && !op.dispatchEnteredAt && settled(op)) && (!dsh || dsh.dispatch === "preparing")) close = "not_dispatched";
    // The identity was reserved locally and the native history says that exact
    // session does not exist, so no prompt can have been dispatched through it.
    // This is the only closure an interrupted preparation can rest on besides a
    // registered observation; an unreadable history proves nothing.
    const abandonedPreparation = operations.some(op => !!op.preparationEnteredAt && !op.preparationCompletedAt && !!op.preparationSessionId &&
      op.preparationObservation?.state === "absent" && op.preparationObservation.sessionId === op.preparationSessionId);
    if (!close && !attemptId && abandonedPreparation && operations.every(op => !op.dispatchEnteredAt) && (!dsh || dsh.dispatch === "preparing")) close = "preparation_failed";
    // A human declaration is a weaker fact than native evidence: it is consulted
    // only when the run record itself has nothing, and it keeps its own proof
    // name so a decision resting on it never looks like a native stop.
    if (!close && identity && attemptId && snapshot && !hasNativeStopEvidence(snapshot) && !["queued", "working"].includes(String(snapshot.status))
        && this.store.stopDeclarations.get(operation.taskId, attemptId)) close = "declared_stop";
    let runEvidenceDigest: string | undefined;
    try {
      const cancellation = files["cancel.json"] ? JSON.parse(files["cancel.json"]) : undefined;
      if (cancellation !== undefined && (!cancellation || typeof cancellation !== "object" || Array.isArray(cancellation) || [cancellation.requestedAt, cancellation.reason].some(value => value != null && typeof value !== "string"))) throw Error();
      if (snapshot && close && close !== "declared_stop") runEvidenceDigest = runEvidenceDigestOf(snapshot, cancellation);
    } catch { close = null; }
    return { reconcile, close, runEvidenceDigest, token: operationDigest({ files, dsh, operations: operations.map(op => ({ id: op.operationId, token: operationDigest(op) })) }) };
  }
  // DSH binds a native request id to its send before it creates task attempt 1.
  // Only a durable local refusal of that exact reservation can account for
  // this mismatch. A historical gap or an interrupted model change cannot.
  private refusedDshPreparation(operation: OperationRecord, task?: StoredTask): boolean {
    const id = operation.attemptId, result = operation.result as { ok?: boolean; refusedBeforeAttempt?: string } | undefined;
    if (!task || task.attemptId || !id || operation.executor !== "dsh" || operation.kind !== "send" ||
        operation.phaseVersion !== 1 || operation.dispatchEnteredAt !== undefined || !operation.preparationCompletedAt ||
        !operation.effectStartedAt || operation.expectedAttemptId !== null || operation.expectedRevision !== null ||
        result?.ok !== false || result.refusedBeforeAttempt !== id || this.store.collaboration.getAttempt(id)) return false;
    const binding = this.store.dshBindings.forTask(task.taskId);
    if (binding?.attemptId !== id || binding.requestId !== id || binding.sessionId !== task.sessionId ||
        binding.cursor !== -1 || binding.turnId !== undefined || binding.terminalSeq !== undefined || binding.cancelRequested) return false;
    if (this.closure(task.taskId)?.targetOperationId === operation.operationId) return true;
    const owner = this.store.operations.occupant();
    return task.state === "blocked" && binding.dispatch === "preparing" && binding.runOpen &&
      owner?.operationId === operation.operationId && owner.taskId === task.taskId && owner.executor === "dsh";
  }
  inspect(targetOperationId: string, runsDir: string) {
    return this.store.atomic(() => {
      const operation = this.store.operations.get(targetOperationId);
      if (!operation || !["send", "rework", "queue"].includes(operation.kind)) return fail("OPERATION_NOT_FOUND", "The original execution operation was not found.");
      const task = this.store.get(operation.taskId);
      // Proof files are indexed by the current attempt. Never lend a later
      // attempt's stop or receipt to an earlier send or rework operation.
      const matches = (operation.attemptId === (task?.attemptId ?? null) || this.refusedDshPreparation(operation, task)) &&
        (!operation.resolvedBinding?.sessionId || operation.resolvedBinding.sessionId === task?.sessionId);
      const proof: Proof = matches ? this.proof(operation, runsDir)
        : { reconcile: null, close: null, token: operationDigest({ stale: operation.operationId, current: task?.attemptId }) };
      const history = this.history(operation.taskId);
      const attemptId = task?.attemptId ?? null;
      const declaration = matches && attemptId ? this.store.stopDeclarations.get(operation.taskId, attemptId) : null;
      const closed = !!this.closure(operation.taskId);
      const canReconcile = !!proof.reconcile && unknownStates.includes(operation.state) && !this.forOperation(targetOperationId);
      const capacity = this.store.operations.occupant();
      return { schemaVersion: "operation-recovery-1" as const, operation, operationToken: operationDigest(operation),
        current: recoveryState(task, capacity?.taskId === operation.taskId),
        guidance: guidance(operation, task, proof, matches, closed, canReconcile),
        revision: task?.revision ?? null, attemptId: task?.attemptId ?? null, evidenceToken: operationDigest({ proof: proof.token, history }),
        preparation: {
          phaseRecorded: operation.phaseVersion === 1,
          enteredAt: operation.preparationEnteredAt ?? null,
          completedAt: operation.preparationCompletedAt ?? null,
          dispatchEnteredAt: operation.dispatchEnteredAt ?? null,
          reservedSessionId: operation.preparationSessionId ?? null,
          observation: operation.preparationObservation ?? null,
          incomplete: !!operation.preparationEnteredAt && !operation.preparationCompletedAt,
          note: "Recorded gateway phases plus, when an operator asked, one read-only observation of the reserved native session. Missing markers, an absent session or an unreadable history do not prove that a dispatched request stopped or had no effects."
        },
        runEvidenceDigest: proof.runEvidenceDigest ?? null,
        available: closed ? [] : [ ...(canReconcile ? ["reconcile"] : []), ...(proof.close && task?.state !== "accepted" ? ["close"] : []) ],
        proof: { reconcile: proof.reconcile, close: proof.close }, capacity, history,
        declaration: declaration ? { declarationId: declaration.declarationId, actor: declaration.actor, declaredAt: declaration.declaredAt, statement: declaration.statement, source: "human_declaration" as const } : null,
        note: "Stored evidence only. An absent receipt, idle session or timeout never proves that native execution stopped; a human declaration is recorded as a declaration, never as native evidence." };
    });
  }
  private validate(input: RecoveryInput, runsDir: string) {
    if (!input.operationId?.trim() || input.operationId.length > 512 || !input.reason?.trim() || input.reason.length > 4000 || !["reconcile", "close"].includes(input.action)) fail("INVALID_RECOVERY", "Provide a stable recovery operationId, action and concrete bounded reason.");
    const view = this.inspect(input.targetOperationId, runsDir);
    if (view.operationToken !== input.expectedOperationToken) fail("STALE_OPERATION", "The original operation changed; inspect it again.");
    if (view.attemptId !== input.expectedAttemptId) fail("STALE_ATTEMPT", "The original attempt changed.");
    if (view.revision !== input.expectedRevision) fail("STALE_REVISION", "The original task changed.");
    if (view.evidenceToken !== input.expectedEvidenceToken) fail("EVIDENCE_STALE", "Original recovery evidence changed; inspect it again.");
    if (!view.available.includes(input.action)) fail("RECOVERY_UNPROVEN", "The original durable facts do not prove this recovery is safe.");
    return view;
  }
  /** Trusted application seam, called only after an actual local human confirmation; never exposed as an HTTP/MCP tool. */
  authorize(input: RecoveryInput, runsDir: string, actor: string) {
    return this.store.atomic(() => {
      this.validate(input, runsDir);
      if (!actor.trim() || actor.length > 200) fail("AUTHORIZATION_REQUIRED", "A local human actor is required.");
      const id = randomUUID();
      this.db.prepare("INSERT INTO recovery_authorizations VALUES (?,?,?,?,NULL)").run(id, operationDigest(input), actor, new Date().toISOString());
      return id;
    });
  }
  resolve(input: RecoveryInput, runsDir: string, authorizationId: string): RecoveryDecision {
    return this.store.atomic(() => {
      const prior = this.get(input.operationId);
      if (prior) { if (prior.termsDigest !== operationDigest(input)) fail("OPERATION_CONFLICT", "This recovery operationId has different original parameters."); return prior; }
      if (this.store.operations.get(input.operationId)) fail("OPERATION_CONFLICT", "This operationId already belongs to another action.");
      const authorization = this.db.prepare("SELECT * FROM recovery_authorizations WHERE authorization_id=?").get(authorizationId);
      const age = Date.now() - Date.parse(String(authorization?.confirmed_at));
      if (!authorization || authorization.terms_digest !== operationDigest(input) || authorization.used_by || !Number.isFinite(age) || age < 0 || age > 300000) return fail("AUTHORIZATION_REQUIRED", "A recent actual local confirmation must bind this exact recovery operation.");
      const view = this.validate(input, runsDir), original = view.operation;
      const proof = view.proof[input.action];
      const declaration = proof === "declared_stop" && view.attemptId ? this.store.stopDeclarations.get(original.taskId, view.attemptId) : null;
      const decision: RecoveryDecision = { operationId: input.operationId, targetOperationId: original.operationId, taskId: original.taskId, attemptId: view.attemptId,
        action: input.action, proof: proof!, actor: String(authorization.actor), confirmedAt: String(authorization.confirmed_at), decidedAt: new Date().toISOString(), reason: input.reason,
        termsDigest: operationDigest(input), evidenceToken: view.evidenceToken, ...(declaration ? { declarationId: declaration.declarationId } : {}) };
      if (input.action === "close") {
        const binding = this.store.dshBindings.forTask(original.taskId);
        if (binding?.runOpen) {
          if (proof !== "not_dispatched" || binding.dispatch !== "preparing") fail("STOP_UNCONFIRMED", "The original DSH request remains open.");
          this.store.dshBindings.update({ ...binding, runOpen: false, dispatch: "rejected" });
        }
        if (this.store.get(original.taskId)) {
          this.store.update(original.taskId, { state: "cancelled", ...(view.runEvidenceDigest ? { runEvidenceDigest: view.runEvidenceDigest } : {}), cancelNote: input.reason, blockingReason: "Closed by an independently authorized recovery decision; delivery was not accepted." });
          // A preparation that never reached an attempt has no attempt identity to
          // carry the closure. It uses the same attempt-less marker the preparation
          // itself writes, so a later close cannot disagree with this one.
          const sourceRef = proof === "preparation_failed" && !view.attemptId ? `preparation_failed:${original.taskId}` : `recovery:${input.operationId}`;
          this.store.appendTaskEvent({ taskId: original.taskId, attemptId: view.attemptId, type: "task_closed", occurredAt: decision.decidedAt, observedAt: decision.decidedAt,
            actor: "recovery", payload: { recoveryOperationId: input.operationId, proof, accepted: false, ...(proof === "preparation_failed" ? { closedAs: "preparation_failed" } : {}) }, sourceRef });
        }
      }
      if (input.action === "close") this.db.prepare("DELETE FROM workflow_capacity WHERE task_id=?").run(original.taskId);
      decision.transition = { before: view.current, after: recoveryState(this.store.get(original.taskId),
        this.store.operations.occupant()?.taskId === original.taskId) };
      this.db.prepare("INSERT INTO operation_recoveries VALUES (?,?,?,?,?)").run(input.operationId, original.operationId, original.taskId, input.action, JSON.stringify(decision));
      this.db.prepare("UPDATE recovery_authorizations SET used_by=? WHERE authorization_id=?").run(input.operationId, authorizationId);
      return decision;
    });
  }
}
