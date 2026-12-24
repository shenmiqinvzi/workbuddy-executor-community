import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { TaskStore, StoredTask } from "./task-store.js";
import type { Config } from "./config.js";
import { AdmissionError } from "./collaboration.js";
import { operationDigest, type OperationOptions } from "./operation-admission.js";
import { permissionView } from "./auto-rework.js";
import { RunJournal, hasNativeStopEvidence, writePrivateJson } from "./run-journal.js";
import { readTaskProjection, type TaskProjectionSuccess } from "./task-view-reader.js";
import { readDraft } from "./rework-draft.js";
import { readValidationEvidence, verifyValidationEvidence } from "./worker-result.js";
import { runBounded, type CommandSpec } from "./bounded-command.js";
import { captureCheckFingerprint } from "./check-fingerprint.js";
import { executeInCopy } from "./check-copy.js";
import { observeResult, requireCoverage, unavailable } from "./check-comparison.js";
import { baseline, comparisons, lookupStage, prepareLedger, saveStage } from "./check-ledger.js";
import { scenarioIndex, scenarioImage, scenarioHashes, scenariosCurrent } from "./scenario-evidence.js";
import type { TaskViewCheckResult } from "./task-view.js";

export type CheckStatus = "passed" | "failed" | "unknown" | "not_applicable" | "checker_error";
export interface ReviewCheck extends TaskViewCheckResult {
  id: string; checkId: string; kind: "provenance" | "scope" | "command" | "semantic";
  status: CheckStatus; attemptId: string; actor: "program" | "independent_reviewer" | "worker";
  evidenceRefs: string[]; inputHashes: string[]; fileHashes: Record<string, string>; checkedAt: string; checkerVersion: "t6-1";
  note: string;
}
export interface ReviewOptions extends OperationOptions { taskId: string }
export interface ReviewInput extends ReviewOptions {
  machineCheckIds: string[];
  semanticChecks: Array<{ checkId: string; status: CheckStatus; note: string; evidenceRefs: string[] }>;
  note: string; supersedesReviewId?: string;
}
export interface ReviewRecord {
  reviewId: string; taskId: string; attemptId: string; basisRevision: string; committedRevision: string;
  bindingDigest: string; agreement: { hash: string; version: string | null }; runtimeSource: string; sessionId: string;
  machineCheckIds: string[]; checks: ReviewCheck[]; note: string; createdAt: string;
  reviewer: { actor: "independent_reviewer"; channel: "trusted_local_coordinator" };
  supersedesReviewId: string | null; correction: "reviewer_error" | null;
}
interface Binding { digest: string; agreement: ReviewRecord["agreement"]; scopeDigest: string | null; evidenceDigest: string }
interface Batch { id: string; taskId: string; attemptId: string; runsDir: string; binding: Binding; checks: ReviewCheck[] }
interface Inspection { id: string; taskId: string; attemptId: string; bindingDigest: string; note: string; files: Record<string, string>; actor: "independent_reviewer"; channel: "trusted_local_coordinator" }
interface CommandRecord { id: string; taskId: string; attemptId: string; checkId: string; inventoryDigest: string; status: CheckStatus; path: string; sha256: string; stageId?: string }
/** The fields of a saved command record the panel may show. Optional because a
 * stored record written by an older build may not carry them all. */
interface CommandRecordBody { exitCode?: number; reason?: string; cleanupConfirmed?: boolean; processStarted?: boolean; stdout?: string; stderr?: string; after?: Record<string, string> }
/** A command record as the panel reads it: facts plus whether the bytes on disk
 * still match the digest the record was saved with. */
export interface CommandEvidenceView {
  recordId: string; checkId: string; attemptId: string; status: CheckStatus | null;
  recordPath: string; evidenceCurrent: boolean; readable: boolean;
  exitCode: number | null; reason: string | null; cleanupConfirmed: boolean | null; processStarted: boolean | null;
  stdoutRef: string | null; stderrRef: string | null; inputCount: number;
}
const fail = (code: string, message: string): never => { throw new AdmissionError(code, message); };
const id = (prefix: string) => `${prefix}-${crypto.randomUUID()}`;
const text = (value: unknown, max = 4000): value is string => typeof value === "string" && value.trim().length > 0 && value.length <= max;
const statuses: CheckStatus[] = ["passed", "failed", "unknown", "not_applicable", "checker_error"];
const exact = (value: object, keys: string[]) => { if (Object.keys(value).some(key => !keys.includes(key))) fail("INVALID_REVIEW", "Unknown review fields, including actor overrides, are refused."); };

/** One shared trust boundary for both executors. No model calls or implicit sync. */
export class TaskReviews {
  constructor(private readonly db: DatabaseSync, private readonly store: TaskStore) {
    db.exec(`CREATE TABLE IF NOT EXISTS task_review_records (
      id TEXT PRIMARY KEY, task_id TEXT NOT NULL, kind TEXT NOT NULL, digest TEXT NOT NULL, body TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS task_review_records_task ON task_review_records(task_id,kind);
      CREATE TRIGGER IF NOT EXISTS task_review_no_update BEFORE UPDATE ON task_review_records BEGIN SELECT RAISE(ABORT,'immutable review record'); END;
      CREATE TRIGGER IF NOT EXISTS task_review_no_delete BEFORE DELETE ON task_review_records BEGIN SELECT RAISE(ABORT,'immutable review record'); END;`);
  }
  private save(key: string, taskId: string, kind: string, value: unknown) {
    this.db.prepare("INSERT INTO task_review_records VALUES(?,?,?,?,?)").run(key, taskId, kind, operationDigest(value), JSON.stringify(value));
  }
  private read<T>(key: string, taskId: string, kind: string): T {
    const row = this.db.prepare("SELECT * FROM task_review_records WHERE id=? AND task_id=? AND kind=?").get(key, taskId, kind);
    if (!row) return fail("REVIEW_EVIDENCE_UNKNOWN", "The referenced record does not belong to this task or evidence kind.");
    try { const value = JSON.parse(String(row.body)); if (operationDigest(value) !== row.digest) throw Error(); return value as T; }
    catch { return fail("REVIEW_INTEGRITY", "An immutable review record failed integrity verification."); }
  }
  list(taskId: string): ReviewRecord[] {
    return this.db.prepare("SELECT id FROM task_review_records WHERE task_id=? AND kind='review' ORDER BY rowid").all(taskId).map(row => this.read<ReviewRecord>(String(row.id), taskId, "review"));
  }
  get(taskId: string, reviewId: string) { return this.read<ReviewRecord>(reviewId, taskId, "review"); }
  permission(taskId: string) { return permissionView(this.db, taskId); }
  reworkDraft(snapshot: TaskProjectionSuccess, saved?: ReviewRecord[]) {
    const { row: task, workspaceScope, contract } = snapshot;
    const { taskId, attemptId, workspace, revision } = task;
    if (!task.submissionHash || !attemptId || !workspace || !revision || !["needs_review", "accepted"].includes(task.state))
      return null;
    const reasons: string[] = [];
    const facts = snapshot.projection.facts;
    if (facts?.stop.proven !== true || facts.stop.attemptId !== attemptId || facts.report.state !== "authenticated" ||
        task.cancelNote || !task.sessionId) reasons.push("请先核对本轮原生停止证据、会话和报告。");
    if (workspaceScope?.baseline !== "present" || workspaceScope.check && workspaceScope.check.status !== "passed")
      reasons.push("原修改范围缺少证据或检查未通过，先处理越界或权限问题。");
    if (contract && (!task.attempt || task.attempt >= contract.effectiveMaxAttempts))
      reasons.push("原任务没有可确认的剩余轮次。");
    const previous = task.attempt && task.attempt > 1
      ? this.store.listAttempts(taskId).find(a => a.taskId === taskId && a.attempt === task.attempt! - 1) : undefined;
    const checks = this.terms(task).checks;
    const reviews = checks.some(c => c.kind === "semantic") ? (saved ?? this.list(taskId)) : [];
    const review = reviews.filter(r => r.attemptId === attemptId && r.committedRevision === revision).at(-1);
    const draft = readDraft(this.db, "gateway", { taskId, attemptId, revision, workspace,
      previousAttemptId: previous?.attemptId, accepted: task.state === "accepted", reasons,
      scope: contract?.contract.scope.allowedChanges ?? task.constraints ?? [], scopeIsText: !contract,
      checks, review, previousReview: reviews.filter(r => r.attemptId === previous?.attemptId).at(-1) });
    const current = this.store.get(taskId);
    return current?.attemptId === attemptId && current.revision === revision ? draft : null;
  }
  comparisons(taskId: string) {
    const task = this.store.get(taskId);
    if (!task?.attemptId || !task.submissionHash) return [];
    const checkIds = this.terms(task).checks.filter(check => check.kind === "command").map(check => check.id);
    return comparisons(this.db, "gateway", { taskId, workspace: task.workspace, attemptId: task.attemptId, checkIds });
  }
  private scenarioScope(taskId: string) {
    const task = this.store.get(taskId);
    if (!task?.attemptId || !task.workspace || !task.submissionHash) return;
    const checkIds = this.terms(task).checks.filter(check => check.kind === "command").map(check => check.id);
    return {taskId,attemptId:task.attemptId,workspace:task.workspace,checkIds};
  }
  scenarioEvidence(taskId: string) {
    const scope = this.scenarioScope(taskId);
    if (!scope) return null;
    const value = scenarioIndex(this.db,scope);
    if (this.store.get(taskId)?.attemptId !== scope.attemptId) return fail("READ_CONFLICT", "Task attempt changed.");
    return value;
  }
  scenarioPng(taskId: string, imageId: string) {
    const scope = this.scenarioScope(taskId);
    if (!scope) return;
    const bytes = scenarioImage(this.db,scope,imageId);
    if (this.store.get(taskId)?.attemptId === scope.attemptId) return bytes;
  }
  /**
   * Read-only view of the independent command records saved for a task. Nothing
   * here verifies or re-runs anything: it reports what a stored record says and
   * whether its bytes still match, so the panel can show an exit code next to a
   * machine check instead of only an opaque evidence reference.
   */
  commands(taskId: string): CommandEvidenceView[] {
    return this.db.prepare("SELECT id FROM task_review_records WHERE task_id=? AND kind='command' ORDER BY rowid").all(taskId).map(row => {
      const record = this.read<CommandRecord>(String(row.id), taskId, "command");
      let current = true;
      try { current = this.fileHash(record.path) === record.sha256; } catch { current = false; }
      let detail: Partial<CommandRecordBody> = {}, readable = true;
      try { detail = JSON.parse(fs.readFileSync(record.path, "utf8")) as CommandRecordBody; } catch { readable = false; }
      return {
        recordId: record.id, checkId: record.checkId, attemptId: record.attemptId, status: record.status ?? null,
        recordPath: record.path, evidenceCurrent: current, readable,
        exitCode: typeof detail.exitCode === "number" ? detail.exitCode : null,
        reason: typeof detail.reason === "string" ? detail.reason : null,
        cleanupConfirmed: typeof detail.cleanupConfirmed === "boolean" ? detail.cleanupConfirmed : null,
        processStarted: typeof detail.processStarted === "boolean" ? detail.processStarted : null,
        stdoutRef: typeof detail.stdout === "string" ? detail.stdout : null,
        stderrRef: typeof detail.stderr === "string" ? detail.stderr : null,
        inputCount: detail.after && typeof detail.after === "object" ? Object.keys(detail.after).length : 0,
      };
    });
  }
  /** Advice from stored facts only. Actual accept always rechecks external evidence. */
  storedAcceptanceReady(task: StoredTask): boolean {
    const review = this.list(task.taskId).at(-1);
    if (!review || review.attemptId !== task.attemptId || review.committedRevision !== task.revision) return false;
    return ["$provenance", "$scope", ...this.terms(task).checks.map(check => check.id)].every(checkId => {
      const checks = review.checks.filter(check => check.checkId === checkId);
      return checks.length === 1 && checks[0]!.status === "passed" && checks[0]!.actor !== "worker";
    });
  }
  private task(taskId: string): StoredTask {
    const task = this.store.get(taskId);
    if (!task?.attemptId || !task.revision || !task.sessionId || !task.workspace) return fail("REVIEW_REQUIRED", "A durable current task, attempt, session and workspace are required.");
    if (task.state !== "needs_review" || task.cancelNote) return fail("REVIEW_REQUIRED", "Only an uncancelled needs_review attempt may be reviewed or accepted.");
    return task;
  }
  private terms(task: StoredTask) {
    const saved = this.store.getContract(task.taskId);
    if (saved.state === "integrity_failure") return fail("CONTRACT_INTEGRITY", "The original agreement failed verification.");
    if (saved.state === "found") return { agreement: { hash: saved.record.contractHash, version: saved.record.agreementVersion }, checks: saved.record.contract.requiredChecks };
    if (!task.submissionHash) return fail("REVIEW_REQUIRED", "History without original submission evidence cannot be upgraded to T6.");
    return { agreement: { hash: task.submissionHash, version: null }, checks: (task.acceptanceCommands ?? []).map((definition, index) => ({ id: `legacy-command-${index + 1}`, kind: "command" as const, definition })) };
  }
  // Recheck authenticated evidence for a later read, including after acceptance
  // and worktree removal. This grants no permission to review or accept a task.
  evidenceBinding(task: StoredTask, runsDir: string): Binding {
    return this.binding(task, runsDir);
  }
  private binding(task: StoredTask, runsDir: string): Binding {
    const scope = this.store.workspaceProtection.readView(task.taskId, task.attemptId);
    if (scope.baseline !== "present") return fail("SCOPE_BASELINE_MISSING", "A dispatch-time baseline is required; history is never backfilled.");
    const journal = new RunJournal(runsDir, task.attemptId!), snapshot = journal.snapshot();
    const projection = readTaskProjection({ store: this.store, runsDir }, task.taskId);
    if (!projection.ok || projection.row.revision !== task.revision || projection.projection.facts?.report.state !== "authenticated" ||
        !snapshot || snapshot.taskId !== task.taskId || snapshot.attemptId !== task.attemptId || snapshot.sessionId !== task.sessionId || snapshot.runtimeSource !== task.runtimeSource ||
        !task.report?.rawText.trim() || snapshot.text !== task.report.rawText) return fail("CONTRACT_INTEGRITY", "The current authenticated report, revision and execution identity must agree.");
    if (!hasNativeStopEvidence(snapshot) || snapshot.waitingInput || snapshot.status !== "needs_review") return fail("STOP_UNCONFIRMED", "The original native execution must have explicit stop evidence.");
    if (task.runtimeSource === "dsh") {
      const native = this.store.dshBindings.forTask(task.taskId);
      if (!native || native.runOpen || native.attemptId !== task.attemptId || native.requestId !== snapshot.dsh?.requestId || native.hostId !== snapshot.dsh?.hostId || native.sessionId !== task.sessionId) return fail("STOP_UNCONFIRMED", "The original DSH request is still busy or its source differs.");
    } else if (task.runtimeSource !== "desktop_queue" || snapshot.driver !== "desktop-queue") return fail("REVIEW_REQUIRED", "T6 requires authenticated desktop-queue or DSH provenance; unsupported historical sources remain unchanged.");
    // Every authenticated citation retains T4/T5 validation, even when the
    // agreement has no named command requirement. A review cannot weaken it.
    verifyValidationEvidence(this.config(runsDir), task.attemptId!, snapshot.validationRecords ?? []);
    const citedOutputs: Record<string, string> = {};
    for (const record of snapshot.validationRecords ?? []) {
      const command = JSON.parse(fs.readFileSync(record.path, "utf8"));
      for (const file of [command.stdout, command.stderr]) if (typeof file === "string") {
        if (path.dirname(file) !== path.dirname(record.path)) return fail("REVIEW_EVIDENCE_INVALID", "Cited command output belongs to another directory.");
        citedOutputs[file] = this.fileHash(file);
      }
    }
    const agreement = this.terms(task).agreement;
    const evidenceDigest = operationDigest({ snapshot: { ...snapshot, updatedAt: null }, citedOutputs, request: this.fileHash(path.join(journal.dir, "request.json")), events: this.optionalHash(path.join(journal.dir, "events.jsonl")), cancellation: this.optionalHash(path.join(journal.dir, "cancel.json")) });
    return { agreement, scopeDigest: scope.check?.inventoryDigest ?? null, evidenceDigest,
      digest: operationDigest({ taskId: task.taskId, attemptId: task.attemptId, attempt: task.attempt, sessionId: task.sessionId, source: task.runtimeSource,
        objective: task.objective, constraints: task.constraints, acceptanceCommands: task.acceptanceCommands, submission: task.submissionHash, agreement,
        admission: this.store.collaboration.getTaskAdmission(task.taskId), attemptBinding: this.store.collaboration.getAttempt(task.attemptId!),
        independentCommands: this.db.prepare("SELECT id,digest FROM task_review_records WHERE task_id=? AND kind='command' ORDER BY rowid").all(task.taskId).map(row => ({ id: String(row.id), digest: String(row.digest) })),
        native: task.runtimeSource === "dsh" ? this.store.dshBindings.forTask(task.taskId) : null,
        report: task.report, artifacts: task.artifacts, baseline: scope.baselineDigest, scope: scope.check, evidenceDigest }) };
  }
  private fileHash(file: string): string {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.nlink > 1 || stat.size > 32 * 1024 * 1024) return fail("REVIEW_EVIDENCE_INVALID", "Evidence must be a bounded regular unlinked file.");
    return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
  }
  private optionalHash(file: string) { try { return this.fileHash(file); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; } }
  private config(runsDir: string) { return { dbFile: this.store.file, runsDir } as Config; }
  private check(checkId: string, kind: ReviewCheck["kind"], task: StoredTask, status: CheckStatus, evidenceRefs: string[], inputHashes: Record<string, string>, note: string): ReviewCheck {
    return { id: id("check"), checkId, kind, status, attemptId: task.attemptId!, actor: "program", evidenceRefs, inputHashes: Object.values(inputHashes), fileHashes: inputHashes, note, checkedAt: new Date().toISOString(), checkerVersion: "t6-1" };
  }
  /**
   * How a review check status maps onto an observable call outcome.
   *
   * `not_applicable` maps to null: the check was never run, so publishing a
   * zero-duration success would invent a call that did not happen. `unknown`
   * and `checker_error` map to `outcome_unknown`, not to failure: the service
   * could not tell what the call did, which is a different fact.
   */
  private static readonly callOutcome: Record<CheckStatus, "succeeded" | "failed" | "outcome_unknown" | null> = {
    passed: "succeeded", failed: "failed", checker_error: "outcome_unknown", unknown: "outcome_unknown", not_applicable: null,
  };
  /** Real on-disk sizes and elapsed time of one bounded command, when measured. */
  private static outputSizes(command: { stdout?: unknown; stderr?: unknown; durationMs?: unknown }) {
    const size = (value: unknown) => {
      if (typeof value !== "string") return undefined;
      try { const stat = fs.statSync(value); return stat.isFile() ? stat.size : undefined; } catch { return undefined; }
    };
    const stdout = size(command.stdout), stderr = size(command.stderr);
    const durationMs = command.durationMs;
    return {
      durationSeconds: typeof durationMs === "number" && Number.isFinite(durationMs) && durationMs >= 0 ? Math.round(durationMs) / 1000 : null,
      bytes: { ...(stdout === undefined ? {} : { stdout }), ...(stderr === undefined ? {} : { stderr }) },
    };
  }
  /**
   * Publish one trusted local-check call fact into the task event stream.
   *
   * `calls` in the statistics view is only as trustworthy as its producers: this
   * event is derived from a check THIS service actually performed or refused to
   * trust, never from worker text. `sourceRef` is the dedup key, so a replayed
   * operation or a repeated `sync` appends nothing.
   */
  private publishCallFact(task: StoredTask, sourceRef: string, fact: { checkId: string; kind: ReviewCheck["kind"]; status: CheckStatus; occurredAt: string; durationSeconds?: number | null; bytes?: { stdout?: number; stderr?: number } }) {
    const outcome = TaskReviews.callOutcome[fact.status];
    if (!outcome) return;
    const bytes = fact.bytes && (fact.bytes.stdout !== undefined || fact.bytes.stderr !== undefined) ? { ...fact.bytes } : null;
    const payload: Record<string, unknown> = {
      checkId: fact.checkId, kind: fact.kind, checkStatus: fact.status, channel: "local_check", outcome,
      ...(typeof fact.durationSeconds === "number" && Number.isFinite(fact.durationSeconds) && fact.durationSeconds >= 0 ? { durationSeconds: fact.durationSeconds } : {}),
      ...(bytes ? { bytes } : {}),
    };
    this.store.appendTaskEvent({
      taskId: task.taskId, attemptId: task.attemptId!, type: "local_check_finished",
      occurredAt: fact.occurredAt, observedAt: new Date().toISOString(), actor: "program", payload, sourceRef,
    });
  }
  /** Explicit write: collect existing authenticated command records and re-use T5 inventory. */
  checks(input: ReviewOptions, runsDir: string) {
    exact(input, ["taskId", "operationId", "expectedRevision", "expectedAttemptId"]);
    return this.store.operations.local("review_checks", input.taskId, { runsDir }, input, () => {
      let task = this.task(input.taskId);
      const scope = this.store.workspaceProtection.review(task.taskId, task.attemptId!);
      task = this.task(task.taskId);
      const binding = this.binding(task, runsDir);
      // A failed scope check must say which paths were not authorized: a bare
      // "failed" leaves the operator with no actionable fact (F-ACC-1).
      const unauthorized = scope.changes.filter(change => change.category === "unauthorized").map(change => `${change.kind} ${change.path}`).slice(0, 5);
      const scopeNote = scope.error ?? (unauthorized.length ? `Unauthorized workspace changes: ${unauthorized.join(", ")}` : "T5 inventory and original user changes");
      const checks = [this.check("$provenance", "provenance", task, "passed", ["authenticated_report", "native_stop"], { evidence: binding.evidenceDigest }, "Authenticated current report and explicit native stop verified"),
        this.check("$scope", "scope", task, scope.status, ["workspace_inventory"], { baseline: scope.baselineDigest, inventory: scope.inventoryDigest ?? "unknown" }, scopeNote)];
      for (const required of this.terms(task).checks.filter(check => check.kind === "command")) {
        const records: CommandRecord[] = [];
        for (const row of this.db.prepare("SELECT id FROM task_review_records WHERE task_id=? AND kind='command' ORDER BY rowid DESC").all(task.taskId)) {
          const record = this.read<CommandRecord>(String(row.id), task.taskId, "command");
          if (record.attemptId === task.attemptId && record.checkId === required.id) records.push(record);
        }
        // Authenticated worker citations are verified as report evidence in
        // binding(), but are never promoted to independent program checks.
        // Only commands actually run and registered by this service qualify.
        let result = this.check(required.id, "command", task, "unknown", [], {}, "No verified command record matches the original check definition");
        for (const record of records) {
          try {
            if (record.inventoryDigest && record.inventoryDigest !== scope.inventoryDigest) return fail("REVIEW_STALE", "The independent command inventory is no longer current.");
            if (record.status && record.status !== "passed") {
              if (this.fileHash(record.path) !== record.sha256) return fail("REVIEW_STALE", "Independent command evidence changed.");
              result = this.check(required.id, "command", task, record.status, [record.path], { [record.path]: record.sha256 }, "Independent checker outcome; no worker failure or budget change inferred"); break;
            }
            let artifacts: Record<string,string> = {};
            if (record.stageId) {
              const stage = lookupStage(this.db, "gateway", { taskId: task.taskId, checkId: required.id, attemptId: task.attemptId!, stage: "after" });
              if (stage?.id !== record.stageId || stage.status !== "passed" || stage.evidenceRef !== record.path)
                return fail("REVIEW_STALE", "Independent command outputs no longer match the latest observation.");
              if (stage.screens || stage.observations)
                artifacts = scenarioHashes(this.db,task.taskId,task.attemptId!,required.id,task.workspace!);
            }
            verifyValidationEvidence(this.config(runsDir), task.attemptId!, [record]);
            const command = JSON.parse(fs.readFileSync(record.path, "utf8"));
            if (!this.matches(required.definition, command)) return fail("REVIEW_STALE", "The latest check definition changed.");
            if (!Object.keys(command.after ?? {}).length) return fail("REVIEW_EVIDENCE_INVALID", "A command must fingerprint its actual inputs.");
            for (const output of [command.stdout, command.stderr]) if (typeof output !== "string" || path.dirname(output) !== path.dirname(record.path)) return fail("REVIEW_EVIDENCE_INVALID", "Command output does not belong to the command directory.");
            const hashes = { ...command.after, ...artifacts, [record.path]: record.sha256, [command.stdout]: this.fileHash(command.stdout), [command.stderr]: this.fileHash(command.stderr) };
            if (record.stageId && typeof command.copyRecord === "string") {
              if (path.dirname(command.copyRecord) !== path.dirname(record.path)) return fail("REVIEW_STALE", "Copy evidence is outside the command directory.");
              hashes[command.copyRecord] = this.fileHash(command.copyRecord);
            }
            result = this.check(required.id, "command", task, "passed", [record.path], hashes, "Original command, source hashes, output and cleanup verified"); break;
          } catch { result = this.check(required.id, "command", task, "checker_error", [record.path], {}, "Command evidence verification failed; no worker failure was inferred"); break; }
        }
        checks.push(result);
      }
      const batch: Batch = { id: id("machine"), taskId: task.taskId, attemptId: task.attemptId!, runsDir, binding, checks };
      this.save(batch.id, task.taskId, "machine", batch);
      this.changed(task, "program_checks_recorded", { machineCheckIds: [batch.id] }, "program");
      // One call fact per evaluated check. The batch id is part of the dedup key:
      // replaying the same batch is idempotent, while a genuinely new verification
      // pass is a new observed check. No byte figures here: this pass verifies
      // existing outputs instead of producing new ones.
      for (const check of checks) this.publishCallFact(task, `review-call:batch:${batch.id}:${check.id}`, { checkId: check.checkId, kind: check.kind, status: check.status, occurredAt: check.checkedAt });
      return { machineCheckIds: [batch.id], checks, revision: this.store.get(task.taskId)!.revision! };
    });
  }
  private matches(definition: string, command: CommandSpec): boolean {
    try { const spec = JSON.parse(definition); return operationDigest(spec) === operationDigest({ executable: command.executable, args: command.args, cwd: command.cwd, timeoutSeconds: command.timeoutSeconds, ...(command.inputs ? { inputs: command.inputs } : {}) }); }
    catch { return false; } // Free text cannot prove executable/argument boundaries.
  }
  /** Explicit isolated verification; executes only the exact JSON CommandSpec in the original agreement. */
  async runCommand(input: ReviewOptions & { checkId: string }, runsDir: string) {
    exact(input, ["taskId", "operationId", "expectedRevision", "expectedAttemptId", "checkId"]);
    if (!input.operationId || input.expectedRevision === undefined || input.expectedAttemptId === undefined) return fail("OPERATION_PRECONDITION_REQUIRED", "A review command requires explicit operation preconditions.");
    const executor = this.store.dshBindings.forTask(input.taskId) ? "dsh" : "workbuddy";
    return this.store.operations.run("review_command", input.taskId, executor, { checkId: input.checkId, runsDir }, input, null, async operation => {
      const task = this.task(input.taskId), check = this.terms(task).checks.find(check => check.id === input.checkId && check.kind === "command");
      if (!check) return fail("INVALID_REVIEW", "The command must be an original required command check.");
      this.binding(task, runsDir);
      let spec: CommandSpec;
      try { spec = JSON.parse(check.definition); exact(spec, ["executable", "args", "cwd", "timeoutSeconds", "inputs"]); }
      catch { return fail("COMMAND_SPEC_REQUIRED", "Independent execution requires an exact JSON CommandSpec in the original agreement; free text is never executed."); }
      this.store.workspaceProtection.authorizePath(task.taskId, task.attemptId!, spec.cwd, "read");
      if (!Array.isArray(spec.inputs) || !spec.inputs.length) return fail("COMMAND_SPEC_REQUIRED", "Explicit command inputs are required.");
      for (const file of spec.inputs) this.store.workspaceProtection.authorizePath(task.taskId, task.attemptId!, path.resolve(spec.cwd, file), "read");
      const guard = this.store.workspaceProtection.guard(task.taskId);
      const key = { taskId: task.taskId, attemptId: task.attemptId!, checkId: check.id, stage: "after" as const };
      const directory = path.join(runsDir, task.attemptId!, "commands");
      const before = baseline(this.db, "gateway", task.taskId, check.id, task.workspace!);
      const fingerprint = (() => {
        try { return captureCheckFingerprint(spec, task.workspace!); } catch { return null; }
      })();
      // Record a failure even when no process could start: an earlier pass
      // must not become the latest result of this check.
      if (!fingerprint) {
        const stage = unavailable(key, "检查命令未能启动，请核对程序、工作目录、输入和运行环境。");
        const file = path.join(directory, stage.id + ".json");
        fs.mkdirSync(directory, { recursive: true });
        writePrivateJson(file, { processStarted: false, cleanupConfirmed: true, reason: stage.reason });
        stage.evidenceRef = file;
        stage.hashes[file] = this.fileHash(file);
        const record: CommandRecord = { ...key, id: id("command"), stageId: stage.id, status: "checker_error",
          path: file, sha256: stage.hashes[file]!, inventoryDigest: crypto.createHash("sha256").update(JSON.stringify(guard.inventory)).digest("hex") };
        this.store.atomic(() => {
          this.store.operations.assertTaskVersion(operation);
          prepareLedger(this.db);
          saveStage(this.db, "gateway", stage);
          this.save(record.id, task.taskId, "command", record);
          this.changed(task, "independent_command_recorded", { evidenceId: record.id, status: record.status }, "program");
        });
        return { ok: true, evidenceId: record.id, status: record.status, exitCode: null, cleanupConfirmed: true,
          reason: stage.reason, revision: this.store.get(task.taskId)!.revision! };
      }
      const start = () => this.store.operations.reviewCommandBoundary(operation.operationId);
      let result: Awaited<ReturnType<typeof runBounded>>;
      if (before && before.status !== "not_run") {
        result = await executeInCopy(fingerprint, spec, directory, start);
      } else {
        start();
        result = await runBounded(spec, directory, {captureScenarios:true});
      }
      this.store.operations.assertTaskVersion(operation);
      this.store.workspaceProtection.assertGuard(guard);
      const stage = requireCoverage(before, observeResult(key, fingerprint, result));
      const status: CheckStatus = stage.status === "not_run" ? "unknown" : stage.status;
      const verified = status === "passed" ? readValidationEvidence(this.config(runsDir), task.attemptId!, [result.record])[0]! : { path: result.record, sha256: this.fileHash(result.record) };
      const record: CommandRecord = { id: id("command"), stageId: stage.id, taskId: task.taskId, attemptId: task.attemptId!, checkId: check.id,
        inventoryDigest: crypto.createHash("sha256").update(JSON.stringify(guard.inventory)).digest("hex"), status, ...verified };
      this.store.atomic(() => { this.store.operations.assertTaskVersion(operation);
        prepareLedger(this.db);
        saveStage(this.db, "gateway", stage);
        this.save(record.id, task.taskId, "command", record); this.changed(task, "independent_command_recorded", { evidenceId: record.id, status }, "program");
        const measured = TaskReviews.outputSizes(result);
        this.publishCallFact(task, `review-call:command:${record.id}`, { checkId: check.id, kind: "command", status, occurredAt: new Date().toISOString(), durationSeconds: measured.durationSeconds, bytes: measured.bytes }); });
      return { ok: result.cleanupConfirmed, evidenceId: record.id, status, exitCode: result.exitCode, cleanupConfirmed: result.cleanupConfirmed, reason: result.reason, revision: this.store.get(task.taskId)!.revision! };
    });
  }
  inspect(input: ReviewOptions & { note: string; files: string[] }, runsDir: string) {
    exact(input, ["taskId", "operationId", "expectedRevision", "expectedAttemptId", "note", "files"]);
    return this.store.operations.local("review_inspection", input.taskId, { note: input.note, files: input.files, runsDir }, input, () => {
      const task = this.task(input.taskId), binding = this.binding(task, runsDir);
      if (!text(input.note) || !Array.isArray(input.files) || !input.files.length || input.files.length > 100) return fail("INVALID_REVIEW", "Record a concrete independent inspection and 1-100 files.");
      const files: Record<string, string> = {};
      for (const file of input.files) { if (!path.isAbsolute(file)) return fail("INVALID_REVIEW", "Inspection files must be absolute."); this.store.workspaceProtection.authorizePath(task.taskId, task.attemptId!, file, "read"); files[file] = this.fileHash(file); }
      const inspection: Inspection = { id: id("inspection"), taskId: task.taskId, attemptId: task.attemptId!, bindingDigest: binding.digest, note: input.note, files, actor: "independent_reviewer", channel: "trusted_local_coordinator" };
      this.save(inspection.id, task.taskId, "inspection", inspection);
      this.changed(task, "independent_inspection_recorded", { evidenceId: inspection.id }, "independent_reviewer");
      return { evidenceId: inspection.id, revision: this.store.get(task.taskId)!.revision! };
    });
  }
  review(input: ReviewInput, runsDir: string) {
    exact(input, ["taskId", "operationId", "expectedRevision", "expectedAttemptId", "machineCheckIds", "semanticChecks", "note", "supersedesReviewId"]);
    const { taskId, operationId, expectedRevision, expectedAttemptId, ...parameters } = input;
    return this.store.operations.local("review", taskId, { ...parameters, runsDir }, input, () => {
      const task = this.task(taskId), binding = this.binding(task, runsDir);
      if (!text(input.note) || !Array.isArray(input.machineCheckIds) || input.machineCheckIds.length !== 1 || !Array.isArray(input.semanticChecks) || input.semanticChecks.length > 100) return fail("INVALID_REVIEW", "Reference one complete program check batch and bounded semantic checks; call workbuddy_check_task first to create that batch.");
      const batch = this.read<Batch>(input.machineCheckIds[0]!, taskId, "machine");
      if (batch.attemptId !== task.attemptId || batch.runsDir !== runsDir || batch.binding.digest !== binding.digest) return fail("REVIEW_STALE", "Program checks belong to different source, attempt or evidence.");
      this.verifyHashes(batch.checks);
      const required = this.terms(task).checks, seen = new Set<string>();
      const checks = [...batch.checks];
      for (const semantic of input.semanticChecks) {
        exact(semantic, ["checkId", "status", "note", "evidenceRefs"]);
        if (!required.some(check => check.id === semantic.checkId && check.kind === "semantic") || seen.has(semantic.checkId) || !statuses.includes(semantic.status) || !text(semantic.note) || !Array.isArray(semantic.evidenceRefs) || !semantic.evidenceRefs.length || semantic.evidenceRefs.length > 100) return fail("INVALID_REVIEW", "Semantic checks must uniquely name original semantic requirements and real independent inspections.");
        seen.add(semantic.checkId);
        const hashes: Record<string, string> = {};
        for (const ref of semantic.evidenceRefs) {
          const inspection = this.read<Inspection>(ref, taskId, "inspection");
          if (inspection.attemptId !== task.attemptId || inspection.bindingDigest !== binding.digest) return fail("REVIEW_STALE", "The inspection belongs to different source or evidence.");
          Object.assign(hashes, inspection.files);
        }
        checks.push({ ...this.check(semantic.checkId, "semantic", task, semantic.status, semantic.evidenceRefs, hashes, semantic.note), actor: "independent_reviewer" });
      }
      this.verifyHashes(checks);
      if (input.supersedesReviewId) {
        const previous = this.get(taskId, input.supersedesReviewId);
        if (previous.attemptId !== task.attemptId) return fail("STALE_ATTEMPT", "A correction must reference the same attempt; rework history is never erased.");
      }
      const reviewId = id("review"), committedRevision = crypto.randomBytes(18).toString("base64url");
      const record: ReviewRecord = { reviewId, taskId, attemptId: task.attemptId!, basisRevision: task.revision!, committedRevision,
        bindingDigest: binding.digest, agreement: binding.agreement, runtimeSource: task.runtimeSource!, sessionId: task.sessionId!, machineCheckIds: [...input.machineCheckIds], checks,
        note: input.note, createdAt: new Date().toISOString(), reviewer: { actor: "independent_reviewer", channel: "trusted_local_coordinator" },
        supersedesReviewId: input.supersedesReviewId ?? null, correction: input.supersedesReviewId ? "reviewer_error" : null };
      this.save(reviewId, taskId, "review", record);
      this.changed(task, "independent_review_recorded", { reviewId, supersedesReviewId: record.supersedesReviewId, correction: record.correction }, "independent_reviewer", committedRevision);
      return { reviewId, revision: committedRevision, review: record };
    });
  }
  private verifyHashes(checks: ReviewCheck[]) {
    for (const check of checks) for (const [file, hash] of Object.entries(check.fileHashes)) {
      if (!path.isAbsolute(file)) continue; // named program digests are not file paths
      if (this.fileHash(file) !== hash) return fail("REVIEW_STALE", "A checked source, artifact or evidence file changed.");
    }
  }
  /** Revalidate immutable evidence under the caller's transaction for either decision. */
  assertCurrentReview(task: StoredTask, reviewId?: string, expectedRevision?: string | null) {
    if (!reviewId) return fail("REVIEW_REQUIRED", "A current immutable reviewId is required; legacy acceptance cannot bypass T6.");
    const record = this.get(task.taskId, reviewId), current = this.task(task.taskId);
    if (record.attemptId !== current.attemptId || record.committedRevision !== current.revision || expectedRevision !== current.revision) return fail("REVIEW_STALE", "Review or operation revision/attempt is no longer current.");
    const batch = this.read<Batch>(record.machineCheckIds[0]!, task.taskId, "machine"), binding = this.binding(current, batch.runsDir);
    if (binding.digest !== record.bindingDigest || operationDigest(binding.agreement) !== operationDigest(record.agreement)) return fail("REVIEW_STALE", "Current agreement, execution, source or report evidence differs from the review.");
    this.store.workspaceProtection.assertAcceptance(task.taskId, task.attemptId!);
    if (!scenariosCurrent(this.db,task.taskId,task.attemptId!,current.workspace!,record.checks))
      return fail("REVIEW_STALE","Scenario evidence or its source observations changed.");
    this.verifyHashes(record.checks);
    return record;
  }
  assertAcceptance(task: StoredTask, reviewId?: string, expectedRevision?: string | null) {
    const record = this.assertCurrentReview(task, reviewId, expectedRevision), current = this.task(task.taskId);
    for (const checkId of ["$provenance", "$scope", ...this.terms(current).checks.map(check => check.id)]) {
      const checks = record.checks.filter(check => check.checkId === checkId);
      if (checks.length !== 1 || checks[0]!.status !== "passed" || checks[0]!.actor === "worker") return fail("CHECKS_REQUIRED", "Every original required check must pass independently; unknown, failed, checker_error and not_applicable cannot accept.");
    }
    return record;
  }
  accept(input: ReviewOptions & { reviewId: string }) {
    exact(input, ["taskId", "operationId", "expectedRevision", "expectedAttemptId", "reviewId"]);
    return this.store.operations.local("accept", input.taskId, { reviewId: input.reviewId }, input, () => {
      const task = this.task(input.taskId), review = this.assertAcceptance(task, input.reviewId, input.expectedRevision);
      const at = new Date().toISOString();
      const accepted = this.store.acceptAttempt(task.taskId, task.attemptId!, { state: "accepted", reviewNote: review.note, reviewedAt: at, evidence: [review.reviewId] },
        { type: "task_closed", occurredAt: at, actor: "independent_reviewer", payload: { closedAs: "accepted", reviewId: review.reviewId }, sourceRef: `${task.attemptId}:task_closed` },
        { expectedStates: ["needs_review"], reviewId: review.reviewId, expectedRevision: input.expectedRevision });
      if (!accepted.applied) return fail("STALE_ATTEMPT", "The reviewed attempt changed before acceptance.");
      return { task: accepted.task, reviewId: review.reviewId };
    });
  }
  private changed(task: StoredTask, type: string, payload: Record<string, unknown>, actor: string, revision = crypto.randomBytes(18).toString("base64url")) {
    const now = new Date().toISOString();
    this.db.prepare("UPDATE tasks SET revision=?,updated_at=? WHERE task_id=?").run(revision, now, task.taskId);
    this.store.appendTaskEvent({ taskId: task.taskId, attemptId: task.attemptId!, type, occurredAt: now, observedAt: now, actor, payload, sourceRef: null });
  }
}
