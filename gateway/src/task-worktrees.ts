import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { TaskStore, StoredTask } from "./task-store.js";
import { applyTree, createTree, digest, inspectTree, refuse, removeTree, repository, verifyTree, type TreeBinding } from "./worktree-git.js";

type Decision = "adopt" | "discard";
type QualityMode = { crossReview?: true };
type Receipt = QualityMode & { taskId: string; decision: Decision; previewId: string; files: string[]; filesDigest: string; indexDigest?: string; sourceDigest?: string; projectDigest?: string; resolvedAt: string; cleanupPending: boolean; cleanupCode?: string };
type Row = { task_id: string; source: string; workspace: string; stage: string; binding: string | null; checksum: string | null; receipt: string | null };
type Binding = TreeBinding & QualityMode;
const quality = { crossReview: true } as const;
const qualityDomain = "cross-review/1";
// A gateway unaware of quality mode must reject this binding. Preserve the
// original checksum and public shape exactly for ordinary worktrees.
const checksum = (taskId: string, body: string, crossReview = false) =>
  digest(crossReview ? [qualityDomain, taskId, body] : [taskId, body]);
export function loadTreeBinding(row: Row): Binding {
  if (!row.binding) refuse("WORKTREE_IDENTITY", "Missing isolated workspace binding.");
  let binding: Binding;
  try { binding = JSON.parse(row.binding); }
  catch { return refuse("WORKTREE_IDENTITY", "Invalid isolated workspace binding."); }
  if (binding?.repo?.root !== row.source || binding.workspace !== row.workspace ||
      (binding.crossReview !== undefined && binding.crossReview !== true) ||
      row.checksum !== checksum(row.task_id, row.binding, binding.crossReview))
    refuse("WORKTREE_IDENTITY", "Workspace binding does not match.");
  return binding;
}
const same = (a: string, b: string) => process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
const within = (root: string, target: string) => {
  const relative = path.relative(root, target);
  return relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
};

// A review accepts an execution. Transferring the reviewed delta is a separate,
// explicitly confirmed local action. Never replay a write after a process exit.
export class TaskWorktrees {
  constructor(private readonly store: TaskStore) {
    store.database.exec(`CREATE TABLE IF NOT EXISTS task_worktrees (
      task_id TEXT PRIMARY KEY, source TEXT NOT NULL, workspace TEXT NOT NULL UNIQUE,
      stage TEXT NOT NULL, binding TEXT, checksum TEXT, receipt TEXT
    )`);
  }

  private find(id: string) {
    return this.store.database.prepare("SELECT * FROM task_worktrees WHERE task_id=?").get(id) as Row | undefined;
  }
  // The original choice survives cleanup. It also prevents replacing a
  // quality binding with a newly checksummed ordinary binding.
  private mode(row: Row): QualityMode {
    const db = this.store.database;
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='task_worktree_quality'").get()) return {};
    const saved = db.prepare("SELECT digest FROM task_worktree_quality WHERE task_id=?").get(row.task_id);
    if (!saved) return {};
    if (saved.digest !== digest([qualityDomain, row.task_id, row.source, row.workspace]))
      refuse("WORKTREE_IDENTITY", "隔离目录与原交叉审查选择不匹配。");
    return quality;
  }
  private load(row: Row): Binding {
    const binding = loadTreeBinding(row);
    if (binding.crossReview !== this.mode(row).crossReview)
      refuse("WORKTREE_IDENTITY", "隔离目录的交叉审查选择已改变。");
    return binding;
  }
  private describe(row: Row) {
    const binding = row.binding ? this.load(row) : null;
    const mode: QualityMode = binding ? (binding.crossReview ? quality : {}) : this.mode(row);
    const receipt = row.receipt ? JSON.parse(row.receipt) as Receipt : null;
    if ((receipt && receipt.crossReview !== mode.crossReview) ||
        (mode.crossReview && ((!binding && row.stage !== "creating" && row.stage !== "closed") ||
          Boolean(receipt) !== (row.stage === "cleanup" || row.stage === "closed"))))
      refuse("WORKTREE_IDENTITY", "交叉审查选择与隔离记录不一致。");
    return { taskId: row.task_id, source: row.source, workspace: row.workspace, stage: row.stage,
      base: binding?.repo.base ?? null, receipt, ...mode };
  }
  status(taskId: string) {
    const row = this.find(taskId);
    if (!row) refuse("WORKTREE_UNKNOWN", "No isolated worktree for this task.");
    return this.describe(row);
  }
  waitingCrossReview(taskId: string): boolean {
    if (!this.store.database.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='task_worktrees'").get()) return false;
    const row = this.find(taskId);
    if (!row) return false;
    const status = this.describe(row);
    return status.crossReview === true && status.stage !== "closed" && !status.receipt;
  }
  // Worktrees outlive their tasks, and may not have a task yet. Do not join
  // through the paginated task list or read bindings, file lists or diffs here.
  summaries() {
    const db = this.store.database;
    const hasQuality = !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='task_worktree_quality'").get();
    const rows = db.prepare(`SELECT w.task_id AS taskId, w.source, w.workspace, w.stage,
      ${hasQuality ? "q.digest" : "NULL"} AS qualityId,
      t.state AS taskState, json_extract(w.receipt,'$.decision') AS decision,
      json_extract(w.receipt,'$.cleanupPending') AS pending, json_extract(w.receipt,'$.taskId') AS receiptId
      FROM task_worktrees w LEFT JOIN tasks t ON t.task_id=w.task_id
      ${hasQuality ? "LEFT JOIN task_worktree_quality q ON q.task_id=w.task_id" : ""}
      ORDER BY w.rowid DESC`).all();
    return rows.map(({ taskId, source, workspace, stage, taskState, decision, pending, receiptId, qualityId }) => {
      if (qualityId !== null && qualityId !== digest([qualityDomain, taskId, source, workspace]))
        refuse("WORKTREE_IDENTITY", "隔离目录与原交叉审查选择不匹配。");
      const decided = stage === "cleanup" || stage === "closed";
      if (!["creating", "resolving", "open", "cleanup", "closed"].includes(String(stage)) ||
          (decided ? (receiptId !== taskId || pending !== Number(stage === "cleanup") || (decision !== "adopt" && decision !== "discard"))
                   : decision !== null || pending !== null || receiptId !== null))
        refuse("WORKTREE_IDENTITY", "The saved worktree decision is inconsistent.");
      return { taskId, source, workspace, stage, taskState, decision, ...(qualityId !== null ? quality : {}) };
    });
  }

  panel(taskId: string) {
    const snapshot = this.store.database.prepare(`SELECT w.stage, w.checksum, w.receipt, w.source, w.workspace, t.state, t.revision
      FROM task_worktrees w LEFT JOIN tasks t ON t.task_id=w.task_id WHERE w.task_id=?`);
    const before = snapshot.get(taskId);
    if (!before) refuse("WORKTREE_UNKNOWN", "No isolated worktree for this task.");
    const result = before.stage === "open" ? this.preview(taskId) : this.status(taskId);
    // A decision need not change the task revision. Do not display a preview
    // alongside a receipt written by another client during Git inspection.
    if (JSON.stringify(before) !== JSON.stringify(snapshot.get(taskId)))
      refuse("READ_CONFLICT", "The task or worktree changed during inspection.");
    const receipt = result.receipt;
    if (result.stage === "cleanup" || result.stage === "closed") {
      if (!receipt || receipt.taskId !== taskId || !["adopt", "discard"].includes(receipt.decision) ||
          receipt.cleanupPending !== (result.stage === "cleanup") || !Array.isArray(receipt.files) ||
          !receipt.files.every(file => typeof file === "string") || !Number.isFinite(Date.parse(receipt.resolvedAt)) ||
          !/^[a-f0-9]{64}$/.test(receipt.previewId)) refuse("WORKTREE_IDENTITY", "The saved receipt is invalid.");
      const { decision, previewId, files, resolvedAt, cleanupPending, cleanupCode } = receipt;
      return { ...result, taskState: before.state, receipt: { taskId, decision, previewId, files, resolvedAt, cleanupPending, cleanupCode,
        ...(receipt.crossReview ? quality : {}) } };
    }
    if (receipt || !["creating", "resolving", "open"].includes(result.stage))
      refuse("WORKTREE_IDENTITY", "The saved worktree stage is invalid.");
    return { ...result, taskState: before.state };
  }
  private open(taskId: string) {
    const row = this.find(taskId);
    if (!row || row.stage !== "open") refuse("WORKTREE_NOT_OPEN", "Inspect the persisted worktree status before continuing.");
    return this.load(row);
  }

  // Enforce the reservation both at baseline capture and at task creation,
  // including non-MCP callers. Never fall back to the user's source tree.
  assertWorkspace(taskId: string, workspace?: string) {
    const rows = this.store.database.prepare("SELECT task_id, workspace, stage FROM task_worktrees WHERE task_id=? OR stage<>'closed'").all(taskId) as Row[];
    if (!rows.length) return;
    const root = workspace && fs.existsSync(workspace) ? fs.realpathSync.native(workspace) : undefined;
    for (const row of rows) {
      if (row.task_id === taskId) {
        if (row.stage !== "open" || !root || !same(root, row.workspace))
          refuse("WORKTREE_BINDING", "Use this task's open isolated workspace, never its source.");
        verifyTree(this.open(taskId));
      } else if (root && (within(row.workspace, root) || within(root, row.workspace))) {
        refuse("WORKTREE_BINDING", "This isolated workspace belongs to another task.");
      }
    }
  }

  prepare(taskId: string, directory: string, expectedRepoDigest?: string, crossReview = false) {
    if (typeof crossReview !== "boolean") refuse("WORKTREE_BINDING", "请明确选择隔离任务的交叉审查模式。");
    const repo = repository(directory);
    if (expectedRepoDigest && expectedRepoDigest !== digest(repo))
      refuse("WORKTREE_STALE", "原项目或基线已改变，请重新核对。");
    const existing = this.find(taskId);
    if (existing) {
      if (!same(repo.root, existing.source)) refuse("WORKTREE_BINDING", "Task ID belongs to another repository.");
      const status = this.describe(existing);
      if ((status.crossReview === true) !== crossReview)
        refuse("WORKTREE_BINDING", "已有隔离任务不能更改交叉审查模式。");
      if (existing.stage === "open") verifyTree(this.load(existing));
      return status;
    }
    const parent = fs.realpathSync.native(path.dirname(path.resolve(this.store.file)));
    const workspace = path.join(within(repo.root, parent) ? path.dirname(repo.root) : parent, "wb-tree-" + randomUUID());
    if (within(repo.root, workspace)) refuse("WORKTREE_ROOT", "The isolated tree must be outside the source.");
    this.store.atomic(() => {
      if (this.store.get(taskId) || this.store.operations.unresolvedForTask(taskId) ||
          this.store.database.prepare("SELECT 1 FROM workspace_scope_baselines WHERE task_id=?").get(taskId))
        refuse("WORKTREE_TASK_EXISTS", "Prepare isolation before submitting a new task.");
      for (const row of this.store.database.prepare("SELECT source,workspace FROM task_worktrees WHERE stage<>'closed'").all() as Row[]) {
        if (within(row.source, repo.root) || within(repo.root, row.source) || within(row.workspace, repo.root))
          refuse("WORKTREE_BUSY", "Resolve the existing worktree for this project first.");
      }
      this.store.database.prepare("INSERT INTO task_worktrees(task_id,source,workspace,stage) VALUES(?,?,?,'creating')").run(taskId, repo.root, workspace);
      if (crossReview) {
        this.store.database.exec("CREATE TABLE IF NOT EXISTS task_worktree_quality(task_id TEXT PRIMARY KEY NOT NULL, digest TEXT NOT NULL)");
        this.store.database.prepare("INSERT INTO task_worktree_quality(task_id,digest) VALUES(?,?)")
          .run(taskId, digest([qualityDomain, taskId, repo.root, workspace]));
      }
    });
    try {
      const tree = createTree(repo, workspace);
      const binding = JSON.stringify(crossReview ? { ...tree, ...quality } : tree);
      this.store.database.prepare("UPDATE task_worktrees SET stage='open', binding=?, checksum=? WHERE task_id=? AND stage='creating'")
        .run(binding, checksum(taskId, binding, crossReview), taskId);
    } catch (error) {
      // Never recursively delete an unverified path on a failed checkout.
      if (!fs.existsSync(workspace)) this.store.atomic(() => {
        const removed = this.store.database.prepare("DELETE FROM task_worktrees WHERE task_id=? AND stage='creating'").run(taskId);
        if (removed.changes && crossReview) this.store.database.prepare("DELETE FROM task_worktree_quality WHERE task_id=?").run(taskId);
      });
      throw error;
    }
    return this.status(taskId);
  }

  private closed(taskId: string, binding: TreeBinding) {
    const task = this.store.get(taskId);
    if ((task && (!task.workspace || !same(path.resolve(task.workspace), binding.workspace) || !this.store.operations.isClosed(task))) ||
        (this.store.operations.unresolvedForTask(taskId) && !this.store.recoveries.closure(taskId)))
      refuse("WORKTREE_ACTIVE", "Wait for verified stop, then accept or close the original task before deciding.");
    return task;
  }

  private review(task: StoredTask | undefined, files: string[], binding: Binding) {
    if (!task || task.state !== "accepted" || !task.attemptId || !task.evidence?.[0]) return "WORKTREE_REVIEW_REQUIRED";
    const record = this.store.reviews.get(task.taskId, task.evidence[0]);
    const check = this.store.workspaceProtection.latest(task.taskId, task.attemptId);
    const scope = record.checks.find(item => item.checkId === "$scope");
    if (record.taskId !== task.taskId || record.reviewId !== task.evidence[0] ||
        this.store.reviews.list(task.taskId).at(-1)?.reviewId !== record.reviewId ||
        record.attemptId !== task.attemptId || record.sessionId !== task.sessionId || record.runtimeSource !== task.runtimeSource ||
        !check?.inventoryDigest || scope?.status !== "passed" || scope.fileHashes.inventory !== check.inventoryDigest)
      return "WORKTREE_REVIEW_STALE";
    this.store.workspaceProtection.assertAcceptance(task.taskId, task.attemptId);
    const allowed = new Set(check.changes.filter(change => change.category === "deliverable").flatMap(change => [change.path, change.previousPath]));
    if (!files.every(file => allowed.has(file))) return "WORKTREE_NOT_DELIVERABLE";
    return binding.crossReview ? "WORKTREE_CROSS_REVIEW_REQUIRED" : null;
  }

  private inspect(taskId: string, binding: Binding) {
    const tree = inspectTree(binding);
    const task = this.store.get(taskId);
    let blocker: string | null, canDiscard = false;
    try {
      this.closed(taskId, binding);
      canDiscard = true;
      blocker = !tree.changes.length ? "WORKTREE_EMPTY" : tree.conflicts.length ? "WORKTREE_CONFLICT"
        : this.review(task, tree.changes.map(change => change.file), binding);
    } catch (error) { blocker = (error as {code?: string}).code ?? "WORKTREE_REVIEW_STALE"; }
    const previewId = digest([taskId, binding.workspaceId, task?.revision, tree.fingerprint, task?.state, task?.evidence, blocker, canDiscard,
      ...(binding.crossReview ? [qualityDomain] : [])]);
    return { tree, previewId, blocker, canDiscard, revision: task?.revision };
  }

  preview(taskId: string) {
    const binding = this.open(taskId);
    const { tree, previewId, blocker, canDiscard } = this.inspect(taskId, binding);
    const status = this.status(taskId);
    if (status.stage !== "open" || status.crossReview !== binding.crossReview) refuse("READ_CONFLICT", "The worktree changed during inspection.");
    return { ...status, previewId, changes: tree.changes, diff: tree.diff, diffFiles: tree.diffFiles, diffIssue: tree.diffIssue,
      conflicts: tree.conflicts, conflictFiles: tree.conflictFiles,
      canAdopt: !blocker, adoptionBlocker: blocker, canDiscard };
  }

  finish(taskId: string, decision: Decision, previewId: string, mode: "resume" | "decide" = "resume"): Receipt {
    if (decision !== "adopt" && decision !== "discard") refuse("WORKTREE_DECISION", "Choose adopt or discard.");
    const prior = this.status(taskId).receipt;
    if (mode === "resume" && prior && prior.decision === decision && prior.previewId === previewId)
      return prior.cleanupPending ? this.cleanup(prior) : prior;
    const binding = this.open(taskId);
    const { tree, previewId: expected, blocker, canDiscard, revision } = this.inspect(taskId, binding);
    if (expected !== previewId) refuse("WORKTREE_STALE", "Files or task state changed. Review a fresh preview.");
    if (decision === "discard" && !canDiscard) refuse("WORKTREE_ACTIVE", "Wait for closure before discarding the worktree.");
    if (decision === "adopt" && blocker) refuse(blocker, "This preview cannot be applied. Resolve the reported conflict or discard the isolated changes.");
    this.store.atomic(() => {
      const current = this.open(taskId);
      if (digest(current) !== digest(binding)) refuse("WORKTREE_STALE", "隔离目录绑定已改变，请重新核对预览。");
      const task = this.closed(taskId, current);
      if (task?.revision !== revision || (decision === "adopt" && this.review(task, tree.changes.map(change => change.file), current)))
        refuse("WORKTREE_STALE", "Task or review changed during confirmation.");
      const claim = this.store.database.prepare("UPDATE task_worktrees SET stage='resolving' WHERE task_id=? AND stage='open'").run(taskId);
      if (!claim.changes) refuse("WORKTREE_NOT_OPEN", "The worktree is already being resolved.");
    });
    if (decision === "adopt") applyTree(binding, tree);
    const receipt: Receipt = { taskId, decision, previewId, files: tree.changes.map(change => change.file),
      ...(binding.crossReview ? quality : {}),
      // Cleanup drops the full inventory. Keep only a commitment to the original
      // repository identity so an explicit retest cannot follow a reused path.
      ...(decision === "adopt" ? {
        sourceDigest: digest([taskId, previewId, binding.workspace, binding.repo]),
        // Project knowledge can follow a rename. Its identity commitment does
        // not relax the stricter path, HEAD and branch checks for an actual retest.
        projectDigest: digest([taskId, previewId, binding.workspaceId, binding.repo.rootId]),
      } : {}),
      filesDigest: tree.filesDigest, indexDigest: tree.indexDigest, resolvedAt: new Date().toISOString(), cleanupPending: true };
    this.store.database.prepare("UPDATE task_worktrees SET stage='cleanup', receipt=? WHERE task_id=?").run(JSON.stringify(receipt), taskId);
    return this.cleanup(receipt);
  }

  // The transfer is already final. A locked file (common on Windows) must
  // never turn a cleanup retry into a second attempt to write the source.
  retryCleanup(taskId: string, decision: Decision, previewId: string): Receipt {
    const { stage, receipt } = this.status(taskId);
    if (stage !== "cleanup" || !receipt?.cleanupPending || receipt.taskId !== taskId ||
        receipt.decision !== decision || receipt.previewId !== previewId)
      refuse("WORKTREE_STALE", "Refresh the original cleanup receipt.");
    return this.cleanup(receipt);
  }

  private cleanup(receipt: Receipt) {
    // The durable decision already exists. Serialize concurrent removals
    // without leaving a permanent owner or a new stage on process exit.
    return this.store.atomic(() => this.cleanupLocked(receipt));
  }

  private cleanupLocked(receipt: Receipt) {
    const { taskId } = receipt;
    const row = this.find(taskId)!;
    const current = this.describe(row).receipt;
    if (!current || current.taskId !== taskId || current.decision !== receipt.decision ||
        current.previewId !== receipt.previewId || current.filesDigest !== receipt.filesDigest || current.indexDigest !== receipt.indexDigest ||
        current.crossReview !== receipt.crossReview)
      refuse("WORKTREE_STALE", "The saved decision changed.");
    if (row.stage === "closed") return current;
    if (row.stage !== "cleanup" || !current.cleanupPending) refuse("WORKTREE_STALE", "Refresh the original receipt.");
    receipt = current;
    const binding = this.load(row);
    this.closed(taskId, binding);
    try { removeTree(binding, receipt.filesDigest, receipt.indexDigest); }
    catch (error) {
      receipt.cleanupCode = (error as NodeJS.ErrnoException).code ?? "WORKTREE_CLEANUP_FAILED";
      this.store.database.prepare("UPDATE task_worktrees SET receipt=? WHERE task_id=? AND stage='cleanup'").run(JSON.stringify(receipt), taskId);
      return receipt;
    }
    delete receipt.cleanupCode;
    receipt.cleanupPending = false;
    this.store.database.prepare("UPDATE task_worktrees SET stage='closed', receipt=?, binding=NULL, checksum=NULL WHERE task_id=?").run(JSON.stringify(receipt), taskId);
    return receipt;
  }
}
