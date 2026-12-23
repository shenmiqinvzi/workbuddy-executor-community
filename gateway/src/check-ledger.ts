import type { DatabaseSync } from "node:sqlite";
import type { WorkspaceBaseline } from "./workspace-protection.js";
import { operationDigest } from "./operation-admission.js";
import { comparison, currentStage, type Adoption, type CheckStage, type StageKey } from "./check-comparison.js";
import { digest, refuse } from "./worktree-git.js";
import { loadTreeBinding } from "./task-worktrees.js";

export type Channel = "gateway" | "dsh";
const table = "check_stage_records";
const has = (db: DatabaseSync, name: string) => !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name);

/** Called within both task creation transactions. Never let dispatch race
 * a before-stage copy and retroactively label its result a baseline. */
export function assertNoPendingBaseline(db: DatabaseSync, taskId: string) {
  if (has(db, "check_stage_operations") &&
      db.prepare("SELECT 1 FROM check_stage_operations WHERE channel='gateway' AND task_id=? AND result_id IS NULL").get(taskId))
    refuse("CHECK_STAGE_PENDING", "派工前检查尚未结束，请先查原操作。");
}

/** Additional observations have no role in review ids or acceptance receipts.
 * Only the independent command in TaskReviews can publish a machine check. */
export function prepareLedger(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS check_stage_records (
    id TEXT PRIMARY KEY, channel TEXT NOT NULL, task_id TEXT NOT NULL, attempt_id TEXT,
    check_id TEXT NOT NULL, stage TEXT NOT NULL, digest TEXT NOT NULL, body TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS check_stage_lookup ON check_stage_records(channel, task_id, attempt_id, check_id, stage);
    CREATE TRIGGER IF NOT EXISTS check_stage_no_update BEFORE UPDATE ON check_stage_records
      BEGIN SELECT RAISE(ABORT,'immutable check stage'); END;
    CREATE TRIGGER IF NOT EXISTS check_stage_no_delete BEFORE DELETE ON check_stage_records
      BEGIN SELECT RAISE(ABORT,'immutable check stage'); END;`);
}
export function saveStage(db: DatabaseSync, channel: Channel, stage: CheckStage) {
  db.prepare("INSERT INTO check_stage_records VALUES(?,?,?,?,?,?,?,?)")
    .run(stage.id, channel, stage.taskId, stage.attemptId, stage.checkId, stage.stage, operationDigest(stage), JSON.stringify(stage));
}

export function lookupStage(db: DatabaseSync, channel: Channel, key: StageKey): CheckStage | null {
  if (!has(db, table)) return null;
  const row = db.prepare(`SELECT id, digest, body FROM check_stage_records WHERE channel=? AND task_id=? AND
    attempt_id IS ? AND check_id=? AND stage=? ORDER BY rowid DESC LIMIT 1`)
    .get(channel, key.taskId, key.attemptId, key.checkId, key.stage);
  if (!row) return null;
  const value: CheckStage = JSON.parse(String(row.body));
  if (operationDigest(value) !== row.digest || value.id !== row.id || value.taskId !== key.taskId ||
      value.attemptId !== key.attemptId || value.checkId !== key.checkId || value.stage !== key.stage)
    refuse("REVIEW_INTEGRITY", "阶段记录未通过完整性检查。");
  return currentStage(value);
}

export function baseline(db: DatabaseSync, channel: Channel, taskId: string, checkId: string, workspace: string) {
  const before = lookupStage(db, channel, { taskId, checkId, stage: "before", attemptId: null });
  if (!before?.fingerprint) return before;
  const invalid = { ...before, status: "unknown" as const, reason: "派工目录或原始输入与基线不一致。", fingerprint: null };
  if (before.fingerprint.root !== workspace) return invalid;
  if (channel === "gateway") {
    const row = db.prepare("SELECT digest,body FROM workspace_scope_baselines WHERE task_id=?").get(taskId);
    if (!row) return invalid;
    const body: WorkspaceBaseline = JSON.parse(String(row.body));
    if (digest(body) !== row.digest || body.taskId !== taskId || body.inventory.root !== workspace) return invalid;
    const inputs = new Map(body.inventory.entries.map(e => [e.path, e.sha256]));
    if (Object.entries(before.fingerprint.inputHashes).some(([file, hash]) => inputs.get(file) !== hash)) return invalid;
  }
  return before;
}

export function worktreeContext(db: DatabaseSync, taskId: string, workspace: string) {
  if (!has(db, "task_worktrees")) return null;
  const row = db.prepare("SELECT * FROM task_worktrees WHERE task_id=?").get(taskId);
  if (!row) return null;
  if (row.workspace !== workspace || typeof row.source !== "string") refuse("WORKTREE_IDENTITY", "任务与隔离目录绑定不一致。");
  if (row.stage !== "closed") loadTreeBinding(row as Parameters<typeof loadTreeBinding>[0]);
  if (row.stage === "closed" || row.stage === "cleanup") {
    const receipt = JSON.parse(String(row.receipt));
    if (receipt?.taskId !== taskId || !["adopt","discard"].includes(receipt.decision) ||
        receipt.cleanupPending !== (row.stage === "cleanup") || !/^[a-f0-9]{64}$/.test(receipt.previewId) ||
        !Array.isArray(receipt.files) || !Number.isFinite(Date.parse(receipt.resolvedAt)))
      refuse("WORKTREE_IDENTITY", "无法核实原采纳回执。");
    return { source: row.source, sourceDigest: receipt.sourceDigest as string | undefined,
      adoption: receipt.decision === "adopt" ? "adopted" as const : "discarded" as const,
      receipt: receipt.previewId as string };
  }
  if (row.receipt) refuse("WORKTREE_IDENTITY", "目录决定未核实。");
  return { source: row.source, sourceDigest: undefined, adoption: "pending" as const, receipt: null };
}

export function comparisons(db: DatabaseSync, channel: Channel, task: {
  taskId: string; attemptId?: string; workspace?: string; checkIds: string[];
}) {
  const { taskId, attemptId, workspace } = task;
  if (!workspace || !attemptId || !task.checkIds.length) return [];
  const tree = channel === "gateway" ? worktreeContext(db, taskId, workspace) : null;
  const adoption: Adoption = tree?.adoption ?? "not_applicable";
  return task.checkIds.map(checkId => {
    const before = baseline(db, channel, taskId, checkId, workspace);
    const after = lookupStage(db, channel, { taskId, attemptId, checkId, stage: "after" });
    const adopted = adoption === "adopted" ? lookupStage(db, channel, { taskId, attemptId, checkId, stage: "adopted" }) : null;
    if ((after?.fingerprint && after.fingerprint.root !== workspace) ||
        (adopted?.fingerprint && adopted.fingerprint.root !== tree?.source))
      refuse("REVIEW_INTEGRITY", "检查阶段引用了其他目录。");
    return comparison(checkId, before, after, adoption, adopted);
  });
}
