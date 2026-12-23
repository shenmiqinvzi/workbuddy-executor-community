import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { CommandSpec } from "./bounded-command.js";
import { parseCommandSpec } from "./command-spec.js";
import { currentStage, unavailable, requireCoverage, type CheckStage, type StageKey } from "./check-comparison.js";
import { baseline, lookupStage, prepareLedger, saveStage, worktreeContext, type Channel } from "./check-ledger.js";
import { captureCheckFingerprint } from "./check-fingerprint.js";
import { relocateCheck, runCopiedCheck } from "./check-copy.js";
import type { DeepSeekTask } from "./deepseek-store.js";
import { operationDigest } from "./operation-admission.js";
import type { TaskStore } from "./task-store.js";
import { digest, refuse, repository, verifyTree } from "./worktree-git.js";
import { loadTreeBinding } from "./task-worktrees.js";

export type StageRequest = {
  taskId: string; checkId: string; workspace: string; operationId: string; spec: CommandSpec;
} & ({ stage: "before" } | { stage: "after"; attemptId: string } | { stage: "adopted"; attemptId: string; previewId: string });
type Mode = "copy" | "skip";
type Request = StageRequest;
const invalid = (): never => refuse("CHECK_STAGE_INVALID", "请核对阶段、任务、目录和原命令。");
const stale = (): never => refuse("CHECK_STAGE_STALE", "任务、轮次、检查约定或采纳回执已经变化。");
const matches = (actual: string | undefined, expected: CommandSpec) => {
  const parsed = parseCommandSpec(actual);
  return parsed.ok && operationDigest(parsed.spec) === operationDigest(expected);
};
function validate(input: Request, mode: Mode) {
  if (!["copy","skip"].includes(mode) || !["before","after","adopted"].includes(input.stage)) invalid();
  const keys = ["taskId", "checkId", "workspace", "operationId", "spec", "stage"];
  if (input.stage !== "before") keys.push("attemptId");
  if (input.stage === "adopted") keys.push("previewId");
  if (Object.keys(input).some(key => !keys.includes(key))) invalid();
  for (const key of keys.filter(k => k !== "spec")) {
    const value = (input as Record<string, unknown>)[key];
    if (typeof value !== "string" || !value.trim() || value.trim() !== value || value.length > 4096) invalid();
  }
  if (!path.isAbsolute(input.workspace) || fs.realpathSync.native(input.workspace) !== path.resolve(input.workspace)) invalid();
  const command = parseCommandSpec(JSON.stringify(input.spec),
    input.stage === "adopted" ? {} : { workspaceRoot: input.workspace });
  if (!command.ok) refuse(command.rejection.code, "请提供约定的五字段检查命令。");
}
function transaction<T>(db: DatabaseSync, action: () => T) {
  db.exec("BEGIN IMMEDIATE");
  try { const value = action(); db.exec("COMMIT"); return value; }
  catch (error) { db.exec("ROLLBACK"); throw error; }
}

/** The explicit local invocation is the authority for this one extra check.
 * It cannot dispatch a task, consume a desktop ticket or change any review. */
async function record(db: DatabaseSync, runs: string, channel: Channel, input: Request, mode: Mode,
  validateBinding: () => void, command: () => CommandSpec) {
  validate(input, mode);
  const { taskId, checkId, stage, operationId } = input;
  const key: StageKey = { taskId, checkId, stage, attemptId: input.stage === "before" ? null : input.attemptId };
  const requestHash = operationDigest({ input, mode, channel });
  const prior = transaction(db, () => {
    prepareLedger(db);
    db.exec(`CREATE TABLE IF NOT EXISTS check_stage_operations(
      channel TEXT NOT NULL, operation_id TEXT NOT NULL, task_id TEXT NOT NULL, check_id TEXT NOT NULL,
      request_hash TEXT NOT NULL, result_id TEXT, PRIMARY KEY(channel,operation_id));
      CREATE UNIQUE INDEX IF NOT EXISTS check_stage_running ON check_stage_operations(channel,task_id,check_id)
        WHERE result_id IS NULL`);
    const replay = db.prepare("SELECT * FROM check_stage_operations WHERE channel=? AND operation_id=?").get(channel, operationId);
    if (replay) {
      if (replay.request_hash !== requestHash) refuse("OPERATION_CONFLICT", "原操作编号已用于不同检查。");
      const row = db.prepare("SELECT digest,body FROM check_stage_records WHERE channel=? AND id=?").get(channel, replay.result_id!);
      if (!row) refuse("OUTCOME_UNKNOWN", "原操作尚无结果，请核对原操作，不要重跑。");
      const saved: CheckStage = JSON.parse(String(row.body));
      if (operationDigest(saved) !== row.digest || saved.taskId !== taskId || saved.id !== replay.result_id)
        refuse("REVIEW_INTEGRITY", "检查记录未通过完整性验证。");
      return currentStage(saved);
    }
    validateBinding();
    const claim = db.prepare("INSERT OR IGNORE INTO check_stage_operations VALUES(?,?,?,?,?,NULL)")
      .run(channel, operationId, taskId, checkId, requestHash);
    if (!claim.changes) refuse("OUTCOME_UNKNOWN", "此检查仍有未结束的操作。");
    return null;
  });
  if (prior) return prior;
  let value: CheckStage;
  if (mode === "skip") value = unavailable(key, "本阶段未获运行授权，未执行命令。", "not_run");
  else {
    try { value = await runCopiedCheck(key, input.workspace, command(), runs); }
    catch { value = unavailable(key, "检查未完成，请核对工作区、路径映射、输入及临时目录。"); }
  }
  return transaction(db, () => {
    validateBinding();
    if (stage === "after") value = requireCoverage(baseline(db, channel, taskId, checkId, input.workspace), value);
    if (stage === "adopted") value = requireCoverage(lookupStage(db, channel, { ...key, stage: "after" }), value);
    saveStage(db, channel, value);
    db.prepare("UPDATE check_stage_operations SET result_id=? WHERE channel=? AND operation_id=? AND request_hash=?")
      .run(value.id, channel, operationId, requestHash);
    return value;
  });
}

export async function runGatewayStage(store: TaskStore, runs: string, input: Request, mode: Mode) {
  const db = store.database;
  const validateBinding = () => {
    const task = store.get(input.taskId);
    if (input.stage === "before") {
      if (task || db.prepare("SELECT 1 FROM task_operations WHERE task_id=? AND kind='send' AND state<>'rejected'").get(input.taskId)) stale();
      const row = db.prepare("SELECT * FROM task_worktrees WHERE task_id=?").get(input.taskId);
      if (row) {
        if (row.stage !== "open" || row.workspace !== input.workspace) stale();
        verifyTree(loadTreeBinding(row as Parameters<typeof loadTreeBinding>[0]));
      }
      return;
    }
    if (input.stage !== "adopted" || !task?.workspace || task.state !== "accepted" || task.attemptId !== input.attemptId)
      return stale();
    const tree = worktreeContext(db, input.taskId, task.workspace);
    if (tree?.adoption !== "adopted" || tree.source !== input.workspace || tree.receipt !== input.previewId ||
        tree.sourceDigest !== digest([input.taskId, tree.receipt, task.workspace, repository(input.workspace)])) return stale();
    const terms = store.getContract(input.taskId);
    if (terms.state === "integrity_failure") return stale();
    const definition = terms.state === "found"
      ? terms.record.contract.requiredChecks.find(c => c.kind === "command" && c.id === input.checkId)?.definition
      : task.acceptanceCommands?.find((_, i) => input.checkId === "legacy-command-" + (i + 1));
    if (!matches(definition, input.spec)) stale();
  };
  return record(db, runs, "gateway", input, mode, validateBinding, () => input.stage === "adopted"
    ? relocateCheck(input.spec, store.get(input.taskId)!.workspace!, input.workspace) : input.spec);
}

/** Standalone DSH has its own receipt database and never borrows a gateway
 * review, session, attempt or code-adoption authority. */
export async function runDshStage(db: DatabaseSync, runs: string, input: Request, mode: Mode) {
  const binding = () => {
    const row = db.prepare("SELECT snapshot FROM deepseek_tasks WHERE task_id=?").get(input.taskId);
    if (input.stage === "before") {
      if (row || !/^check-[1-9]\d*$/.test(input.checkId)) stale();
      return;
    }
    if (!row || input.stage !== "after") return stale();
    const task = JSON.parse(String(row.snapshot)) as DeepSeekTask;
    if (task.taskId !== input.taskId || task.workspace !== input.workspace || task.attemptId !== input.attemptId ||
        task.runOpen || task.state !== "needs_review" || task.modelMismatch ||
        !matches(task.acceptanceCommands.find((_, i) => "check-" + (i + 1) === input.checkId), input.spec)) stale();
  };
  return record(db, runs, "dsh", input, mode, binding, () => input.spec);
}

/** Existing standalone tasks without any local stage keep the original
 * manual review protocol. Once opted in, a previous turn cannot attest to
 * this one and an unfinished observation cannot be ignored. */
export function checkDshStages(db: DatabaseSync, task: DeepSeekTask, boundary: "send" | "accept" | "draft") {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='check_stage_operations'").get()) return;
  const entries = db.prepare("SELECT check_id,result_id FROM check_stage_operations WHERE channel='dsh' AND task_id=?")
    .all(task.taskId);
  if (!entries.length) return;
  if (entries.some(row => !row.result_id)) refuse("OUTCOME_UNKNOWN", "独立检查尚未结束，请先核对原操作。");
  if (!task.workspace || !task.acceptanceCommands.length) return stale();
  const root = task.workspace;
  const ids = new Set(task.acceptanceCommands.map((_, i) => "check-" + (i + 1)));
  if (boundary === "send" && task.attempt === 1 && entries.some(row => !ids.has(String(row.check_id)))) return stale();
  for (const [index, definition] of task.acceptanceCommands.entries()) {
    const checkId = "check-" + (index + 1);
    const spec = parseCommandSpec(definition, { workspaceRoot: root });
    if (!spec.ok) return stale();
    if (boundary === "send") {
      if (task.attempt !== 1) continue;
      const before = lookupStage(db, "dsh", { taskId: task.taskId, stage: "before", attemptId: null, checkId });
      if (before?.fingerprint && (before.status === "passed" || before.status === "failed") &&
          operationDigest(captureCheckFingerprint(spec.spec, root)) !== operationDigest(before.fingerprint)) return stale();
    } else {
      const result = lookupStage(db, "dsh", { taskId: task.taskId, stage: "after", attemptId: task.attemptId, checkId });
      const correctable = boundary === "draft" && result?.status === "failed";
      if (!result || (!correctable && result.status !== "passed") || !result.fingerprint || !result.evidenceRef)
        refuse("CHECKS_REQUIRED", "本轮独立检查尚未通过或证据已失效。");
      if (operationDigest(captureCheckFingerprint(spec.spec, root)) !== operationDigest(result.fingerprint)) return stale();
    }
  }
}
