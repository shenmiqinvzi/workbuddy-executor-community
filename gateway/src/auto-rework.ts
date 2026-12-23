import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { AdmissionError, enforceModelPolicy } from "./collaboration.js";
import { operationDigest } from "./operation-admission.js";
import { contractExecution, type ExecutionSelection } from "./task-contract.js";
import type { TaskApplicationService } from "./task-application-service.js";
import type { TaskStore } from "./task-store.js";

// Kept out of the serialized continuation request. Only the trusted coordinator
// can supply a callback inside the transaction that reserves the next attempt.
export interface ReworkGate {
  recheck(): Promise<void>;
  consume(attemptId: string): void;
}
export interface PermissionInput {
  taskId: string; attemptId: string; revision: string; decision: "grant" | "revoke";
  permissionId: string | null; rounds: number | null; minutes: number | null;
}
export interface PermissionPreview {
  requestId: string; digest: string; createdAt: string; expiresAt: string;
  taskId: string; attemptId: string; revision: string; decision: "grant" | "revoke";
  permissionId: string; previousId: string | null; bindingHash: string;
  title: string; workspace: string; sessionId: string; execution: ExecutionSelection;
  scope: string[]; checks: string[]; rate: string | null; rounds: number; validUntil: string;
}
export interface PermissionView {
  state: "off" | "active" | "expired" | "paused" | "exhausted" | "revoked" | "unavailable";
  permissionId: string | null; remaining: number; maxRounds: number; expiresAt: string | null;
  reason: string | null; rate: string | null; lastOperationId: string | null;
}
interface Entry {
  version: 1; id: string; at: string; terms: PermissionPreview;
  state: "active" | "revoked" | "paused"; remaining: number; attemptId: string;
  lastOperationId: string | null; reason: string | null; reviewId: string | null;
}
interface Outcome {
  state: "off" | "paused" | "submitted" | "unknown" | "noop"; code?: string; operationId?: string;
}
type ReadRate = (taskId: string, execution: ExecutionSelection) => Promise<string | null>;
const fail = (code: string, message: string): never => { throw new AdmissionError(code, message); };
const iso = (ms: number) => new Date(ms).toISOString();

function latest(db: DatabaseSync, taskId: string): Entry | null {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='auto_rework_events'").get()) return null;
  const row = db.prepare("SELECT id,digest,body FROM auto_rework_events WHERE task_id=? ORDER BY seq DESC LIMIT 1").get(taskId);
  if (!row) return null;
  const entry = JSON.parse(String(row.body)) as Entry;
  if (entry.version !== 1 || entry.id !== row.id || entry.terms.taskId !== taskId || operationDigest(entry) !== row.digest)
    return fail("PERMISSION_INTEGRITY", "许可记录无法核验。");
  return entry;
}
function append(db: DatabaseSync, entry: Entry) {
  db.exec(`CREATE TABLE IF NOT EXISTS auto_rework_events (
    seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, task_id TEXT NOT NULL, digest TEXT NOT NULL, body TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS auto_rework_by_task ON auto_rework_events(task_id,seq);
    CREATE TRIGGER IF NOT EXISTS auto_rework_no_update BEFORE UPDATE ON auto_rework_events BEGIN SELECT RAISE(ABORT,'immutable permission'); END;
    CREATE TRIGGER IF NOT EXISTS auto_rework_no_delete BEFORE DELETE ON auto_rework_events BEGIN SELECT RAISE(ABORT,'immutable permission'); END;`);
  db.prepare("INSERT INTO auto_rework_events(id,task_id,digest,body) VALUES(?,?,?,?)")
    .run(entry.id, entry.terms.taskId, operationDigest(entry), JSON.stringify(entry));
}
function view(entry: Entry | null, now: number): PermissionView {
  if (!entry) return { state: "off", permissionId: null, remaining: 0, maxRounds: 0, rate: null,
    reason: null, expiresAt: null, lastOperationId: null };
  const { terms, remaining, lastOperationId } = entry;
  const state = entry.state !== "active" ? entry.state : !remaining ? "exhausted" :
    Date.parse(terms.validUntil) <= now ? "expired" : "active";
  return { state, permissionId: terms.permissionId, remaining, maxRounds: terms.rounds, rate: terms.rate,
    expiresAt: terms.validUntil, lastOperationId, reason: state === "expired" ? "许可已到期。" :
      state === "exhausted" ? "许可轮次已用完。" : entry.reason };
}
export function permissionView(db: DatabaseSync, taskId: string, now = Date.now()) {
  return view(latest(db, taskId), now);
}

export class AutoRework {
  constructor(private readonly store: TaskStore, private readonly service: TaskApplicationService,
    private readonly observe: ReadRate, private readonly clock: () => number = Date.now) {}

  status(taskId: string) { return permissionView(this.store.database, taskId, this.clock()); }

  private task(input: Pick<PermissionInput, "taskId" | "attemptId" | "revision">) {
    const task = this.service.requireTask(input.taskId);
    if (!task.attemptId || task.attemptId !== input.attemptId || !task.revision || task.revision !== input.revision)
      return fail("STALE_ATTEMPT", "任务或审查已变化，请刷新。");
    return task;
  }
  private binding(taskId: string, rounds: number, rate?: string | null) {
    const task = this.service.requireTask(taskId), saved = this.store.getContract(taskId);
    const admission = this.store.collaboration.getTaskAdmission(taskId);
    if (saved.state !== "found" || !task.workspace || !task.sessionId || !admission || !task.attemptId || !task.attempt)
      return fail("CONTRACT_INTEGRITY", "无法核对原任务的会话和约定。");
    const { contract, effectiveMaxAttempts } = saved.record, execution = contractExecution(contract);
    if (!contract.scope.allowedChanges.length || !contract.requiredChecks.length ||
        operationDigest(admission.execution) !== operationDigest(execution) || task.workspace !== admission.workspace.realPath)
      return fail("CONTRACT_INTEGRITY", "原任务的范围、验收项或模型不可核验。");
    const projection = this.service.readProjection(taskId);
    const facts = projection.ok && projection.projection.facts;
    if (task.state !== "needs_review" || task.cancelNote || !facts || facts.stop.proven !== true ||
        facts.stop.attemptId !== task.attemptId || facts.report.state !== "authenticated")
      return fail("STOP_UNCONFIRMED", "需要当前轮次的原生停止证据和已核验报告。");
    for (const policy of [admission.policy, this.store.collaboration.currentPolicy(admission.policy)]) {
      enforceModelPolicy(policy, execution);
      if (rate !== undefined && policy.requireFree && (!rate || !/^x0(?:\.0+)?(?: credits)?$/i.test(rate.trim())))
        return fail("MODEL_UNVERIFIED", "任务政策要求已核实的零费率。");
      if (task.attempt + rounds > Math.min(effectiveMaxAttempts, policy.maxAttempts) || contract.timeoutSeconds > policy.maxTimeoutSeconds)
        return fail("ATTEMPT_LIMIT", "许可超出原任务或当前政策的预算。");
    }
    const bindingHash = operationDigest({ contract, admission, effectiveMaxAttempts,
      sessionId: task.sessionId, workspace: task.workspace, objective: task.objective,
      constraints: task.constraints ?? [], commands: task.acceptanceCommands ?? [] });
    return { bindingHash, title: contract.title, workspace: task.workspace, sessionId: task.sessionId, execution,
      scope: contract.scope.allowedChanges, checks: contract.requiredChecks.map(check => check.id) };
  }

  async preview(input: PermissionInput): Promise<PermissionPreview> {
    const { taskId, attemptId, revision, decision, rounds, minutes } = input;
    this.task(input);
    const prev = latest(this.store.database, taskId), now = this.clock(), status = view(prev, now);
    const common = { taskId, attemptId, revision, decision, requestId: randomUUID(), previousId: prev?.id ?? null,
      createdAt: iso(now), expiresAt: iso(now + 300_000) };
    let data: Omit<PermissionPreview, "digest">;
    if (decision === "revoke") {
      if (!prev || prev.terms.permissionId !== input.permissionId || rounds !== null || minutes !== null ||
          !["active", "paused"].includes(status.state)) return fail("PERMISSION_STALE", "原许可已改变。");
      // Revocation must still work if the model catalog or native host is offline.
      const { digest: _digest, ...terms } = prev.terms;
      data = { ...terms, ...common };
    } else {
      if (decision !== "grant" || input.permissionId !== null || !rounds || !minutes ||
          !Number.isInteger(rounds) || rounds < 1 || rounds > 10 || !Number.isInteger(minutes) || minutes < 1 || minutes > 1440 ||
          ["active", "paused"].includes(status.state)) return fail("INVALID_PERMISSION", "请核对已有许可、轮次和有效期。");
      const info = this.binding(taskId, rounds);
      const rate = await this.observe(taskId, info.execution);
      this.task(input);
      this.binding(taskId, rounds, rate);
      data = { ...common, ...info, rate, rounds, validUntil: iso(now + minutes * 60_000), permissionId: randomUUID() };
    }
    return { ...data, digest: operationDigest(data) };
  }

  /** Called only with a retained preview after trusted, one-shot confirmation. */
  async confirm(preview: PermissionPreview): Promise<PermissionView> {
    const p = structuredClone(preview), { digest, ...data } = p;
    if (operationDigest(data) !== digest) return fail("PREVIEW_CHANGED", "预览内容已变化。");
    const check = () => {
      this.task(p);
      const prior = latest(this.store.database, p.taskId);
      if ((prior?.id ?? null) !== p.previousId || !(this.clock() < Date.parse(p.expiresAt)))
        return fail("PERMISSION_STALE", "许可已变化或确认已过期。");
      return prior;
    };
    check();
    if (p.decision === "grant" && await this.observe(p.taskId, p.execution) !== p.rate)
      return fail("QUOTE_CHANGED", "费率已变化，请重新确认。");
    return this.store.atomic(() => {
      const prev = check(), id = p.requestId, at = iso(this.clock());
      if (p.decision === "revoke") {
        if (!prev || prev.terms.permissionId !== p.permissionId) return fail("PERMISSION_STALE", "许可已变化。");
        append(this.store.database, { ...prev, id, at, state: "revoked", reason: "许可已撤销。" });
      } else {
        if (this.binding(p.taskId, p.rounds, p.rate).bindingHash !== p.bindingHash || !(this.clock() < Date.parse(p.validUntil)))
          return fail("PERMISSION_STALE", "原任务约定已变化或许可已到期。");
        append(this.store.database, { version: 1, id, at, state: "active", terms: p, remaining: p.rounds, attemptId: p.attemptId,
          reviewId: this.service.listReviews(p.taskId).at(-1)?.reviewId ?? null, lastOperationId: null, reason: null });
      }
      return this.status(p.taskId);
    });
  }

  private evidence(entry: Entry, reviewId: string) {
    const { taskId, rate, bindingHash } = entry.terms;
    const current = latest(this.store.database, taskId);
    if (!current || current.id !== entry.id || view(current, this.clock()).state !== "active")
      return fail("PERMISSION_STALE", "许可已撤销、变更、到期或用完。");
    const task = this.service.requireTask(taskId);
    if (entry.attemptId !== task.attemptId || entry.reviewId === reviewId)
      return fail("REVIEW_STALE", "需要许可生效后本轮的新审查。");
    const binding = this.binding(taskId, 1, rate);
    if (binding.bindingHash !== bindingHash) return fail("CONTRACT_INTEGRITY", "原任务、会话或模型发生变化。");
    const review = this.store.reviews.assertCurrentReview(task, reviewId, task.revision);
    const failed: string[] = [];
    for (const id of ["$provenance", "$scope", ...binding.checks]) {
      const matches = review.checks.filter(c => c.checkId === id), check = matches[0];
      if (matches.length !== 1 || !check || check.attemptId !== entry.attemptId ||
          check.actor !== (check.kind === "semantic" ? "independent_reviewer" : "program") ||
          (check.status !== "passed" && (check.status !== "failed" || id === "$scope" || id === "$provenance")))
        return fail("CHECKS_REQUIRED", "范围、来源或必需检查没有确定的独立结论。");
      if (check.status === "failed") failed.push(id);
    }
    if (!failed.length) return null;
    const snapshot = this.service.readProjection(taskId);
    const draft = snapshot.ok && this.service.readReworkDraft(snapshot);
    if (!draft || draft.kind !== "rework" || draft.status !== "review" || draft.reasons.length ||
        draft.attemptId !== task.attemptId || draft.revision !== task.revision || draft.items.length !== failed.length ||
        !failed.every(id => draft.items.some(item => item.checkId === id && item.status === "failed")))
      return fail("DRAFT_PAUSED", "失败项缺少对应草稿、环境异常或重复失败，请核对草稿。");
    // Never turn test names, diagnostic logs, reviewer notes or worker output
    // into automatic instructions. Ordinals refer to the immutable agreement.
    const positions = failed.map(id => binding.checks.indexOf(id) + 1);
    const feedback = "独立审查未通过原验收清单第 " + positions.join("、") +
      " 项。请按原目标在原范围内完成下一轮修复，复验全部原检查。不得修改检查或扩大权限。";
    return { feedback, draftId: draft.draftId, revision: review.committedRevision };
  }

  private async quote(entry: Entry) {
    const { taskId, execution, rate } = entry.terms;
    if (await this.observe(taskId, execution) !== rate) return fail("QUOTE_CHANGED", "模型费率已变化。");
  }

  /** No timer or reads can cause execution. One new independent review may
   * submit one continuation, with a durable key even across worker restarts. */
  async afterReview(taskId: string, reviewId: string): Promise<Outcome> {
    const entry = latest(this.store.database, taskId);
    if (!entry) return { state: "off" };
    const status = view(entry, this.clock());
    if (status.state !== "active") return { state: "noop", code: status.state };
    const task = this.service.requireTask(taskId);
    if (entry.reviewId === reviewId || this.service.listReviews(taskId).at(-1)?.reviewId !== reviewId)
      return { state: "noop", code: "REVIEW_STALE" };
    const operationId = "auto-rework-" + operationDigest({ permissionId: entry.terms.permissionId, attemptId: entry.attemptId, reviewId });
    const duplicate = (): Outcome => ({ state: "noop", code: "ALREADY_RESERVED", operationId });
    if (this.store.operations.get(operationId)) return duplicate();
    let consumed = false;
    try {
      const result = this.evidence(entry, reviewId);
      if (!result) return { state: "noop", code: "PASSED" };
      await this.quote(entry);
      if (this.store.operations.get(operationId)) return duplicate();
      const gate: ReworkGate = {
        recheck: () => this.quote(entry),
        consume: attemptId => {
          const op = this.store.operations.get(operationId);
          if (op?.state !== "reserved" || op.kind !== "rework" || op.expectedAttemptId !== entry.attemptId ||
              op.taskId !== taskId || this.evidence(entry, reviewId)?.draftId !== result.draftId ||
              !(this.clock() < Date.parse(entry.terms.validUntil)))
            return fail("PERMISSION_STALE", "预留操作、许可或失败证据已改变。");
          append(this.store.database, { ...entry, id: operationId, at: iso(this.clock()), attemptId,
            lastOperationId: operationId, remaining: entry.remaining - 1, reviewId });
          consumed = true;
        },
      };
      const reply = await this.service.continue({ taskId, expectedAttemptId: entry.attemptId, expectedRevision: result.revision,
        operationId, feedback: result.feedback }, gate);
      if (!consumed) return duplicate();
      const op = this.store.operations.get(operationId);
      if (op?.state !== "succeeded" || !reply.ok) return fail("OUTCOME_UNKNOWN", "未确认续派结果，请只读核对原操作。");
      return { state: "submitted", operationId };
    } catch (error) {
      const code = error instanceof AdmissionError ? error.code : "REWORK_UNAVAILABLE";
      return this.store.atomic((): Outcome => {
        const op = this.store.operations.get(operationId), current = latest(this.store.database, taskId);
        if (!consumed && op && op.state !== "rejected") return duplicate();
        if (current?.id !== entry.id && !(consumed && current?.id === operationId)) return { state: "noop", code };
        if (view(current, this.clock()).state === "expired") return { state: "noop", code: "expired" };
        if (!op && this.service.requireTask(taskId).revision !== task.revision) return { state: "noop", code };
        const reason = code === "QUOTE_CHANGED" ? "模型费率已变化，请重新核对。" :
          code === "DRAFT_PAUSED" ? "请核对失败草稿和检查条件。" : "自动返工已停止，请核对原任务和回执。";
        append(this.store.database, { ...current, id: randomUUID(), at: iso(this.clock()), state: "paused",
          reason: reason + " (" + code + ")", lastOperationId: op?.operationId ?? current.lastOperationId });
        return { state: op?.state === "outcome_unknown" || code === "OUTCOME_UNKNOWN" ? "unknown" : "paused", code, ...(op ? { operationId } : {}) };
      });
    }
  }
}
