import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { AdmissionError, verifySelectedModel } from "./collaboration.js";
import { operationDigest, type OperationRecord } from "./operation-admission.js";
import { collaborationTermsHash, contractExecution, validateSupportedTaskContract } from "./task-contract.js";
import { acceptanceSource } from "./task-metrics.js";
import type { StoredTask, TaskStore } from "./task-store.js";
import { loadTreeBinding } from "./task-worktrees.js";
import { inspectTree, readPreflightGit, repository, type TreeBinding } from "./worktree-git.js";
import { workspaceRelative, type ScopeChange } from "./workspace-protection.js";

function ready(ok: unknown): asserts ok {
  if (!ok) throw new AdmissionError("CROSS_REVIEW_NOT_READY", "请先核对实现任务的独立验收、关闭状态、隔离模式与共享容量。");
}
function verify(ok: unknown): asserts ok {
  if (!ok) throw new AdmissionError("CROSS_REVIEW_STALE", "实现任务、验收依据或项目文件已变化，请重新核对交叉审查输入。");
}
const sha = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");

export type ActiveReview = { taskId: string; operationId: string; contractHash: string; sessionId?: string | null };
type Reserved = ActiveReview & { directory: string };

// An unselected WorkBuddy session is authorized only for this task's keyed
// route. Join the identity reserved by the native adapter to its returned
// session, both at the last pre-dispatch check and when reading the report.
export function preparedReviewWorker(store: TaskStore, op: OperationRecord, task: StoredTask,
  workspace: string, model: string, title: string): boolean {
  const target = op.preparationBinding;
  const session = task.sessionId;
  return !!(session?.trim() && op.executor === "workbuddy" && op.taskId === task.taskId &&
    op.effectStartedAt && op.preparationEnteredAt && op.preparationCompletedAt &&
    target?.taskId === task.taskId && target.workerKey === task.taskId && target.sessionId === null &&
    target.workspace === workspace && target.model === model && target.title === title &&
    op.preparationSessionId === session &&
    !store.database.prepare("SELECT 1 FROM tasks WHERE session_id=? AND task_id<>? LIMIT 1").get(session, task.taskId));
}

// Only the internal send callbacks may revisit the material after reserving
// capacity. The review directory is taken from the saved receipt. A caller's
// task ID alone never allows a second open task or a replay after dispatch.
function reviewer(store: TaskStore, implementation: StoredTask, active: Reserved) {
  const { taskId, operationId, contractHash, directory } = active;
  const owner = store.operations.occupant();
  ready(taskId !== implementation.taskId && owner?.taskId === taskId && owner.operationId === operationId &&
    owner.executor === (implementation.runtimeSource === "desktop_queue" ? "dsh" : "workbuddy"));
  const op = store.operations.get(operationId);
  ready(op && op.kind === "send" && op.taskId === taskId && op.executor === owner.executor &&
    op.expectedAttemptId === null && op.expectedRevision === null && !op.dispatchEnteredAt &&
    (op.state === "reserved" || op.state === "effect_started"));
  const pending = store.operations.listUnfinished();
  ready(pending.length === 1 && pending[0]!.operationId === operationId);

  const binding = op.binding as { contract?: unknown; sessionId?: string | null } | null;
  const valid = validateSupportedTaskContract(binding?.contract);
  ready(valid.ok && "execution" in valid.contract && valid.contractHash === contractHash);
  const { contract } = valid;
  const { collaboration, execution } = contract;
  ready(contract.taskId === taskId && execution.executorId === op.executor &&
    !contract.scope.allowedChanges.length && !contract.scope.permittedMetadata.length && contract.maxAttempts === 1 &&
    contract.requiredChecks.length === 1 && contract.requiredChecks[0]!.id === "findings" &&
    contract.requiredChecks[0]!.kind === "semantic");
  const workspace = store.collaboration.getWorkspace(contract.workspaceId);
  const plan = store.collaboration.getPlan(collaboration.planId);
  const task = store.get(taskId), saved = store.getContract(taskId);
  ready(workspace.realPath === directory && plan.mode === "manual" && !plan.automation &&
    plan.authorizedAt && plan.authorizationSource?.trim() && plan.proposal.taskId === taskId &&
    plan.revision === collaboration.expectedPlanRevision && plan.termsHash === collaborationTermsHash(contract) &&
    plan.consumedBy === (task ? taskId : null));
  const admission = store.collaboration.getTaskAdmission(taskId);
  const native = store.dshBindings.forTask(taskId);
  const open = store.database.prepare("SELECT attempt_id FROM dsh_attempt_bindings WHERE run_open=1").all();
  ready(native ? open.length === 1 && open[0]!.attempt_id === native.attemptId : open.length === 0);
  const session = binding?.sessionId;
  const automatic = active.sessionId === null;
  if (automatic) {
    ready(op.executor === "workbuddy" && session == null && !native && op.attemptId === null);
    if (op.state === "reserved") {
      ready(!task?.sessionId && !op.effectStartedAt && !op.resolvedBinding && !op.preparationBinding &&
        !op.preparationEnteredAt && !op.preparationSessionId && !op.preparationCompletedAt);
    } else {
      // nativeBoundary("prepare") records the task before the adapter returns.
      // Only nativeBoundary("dispatch") replaces this null with the real ID.
      ready(task && op.resolvedBinding?.sessionId === null &&
        preparedReviewWorker(store, op, task, directory, execution.modelId, contract.title));
    }
  } else {
    ready(session?.trim() && (active.sessionId === undefined || active.sessionId === session) &&
      (op.state === "reserved" || (op.effectStartedAt && op.resolvedBinding?.sessionId === session)));
  }
  if (!task) {
    ready(op.state === "reserved" && op.attemptId === null && !native && !admission && saved.state === "absent");
    return;
  }
  ready(task.state === "queued" && !task.cancelNote && !task.report && task.workspace === directory &&
    (automatic || task.sessionId === session) &&
    task.objective === contract.objective && task.submissionHash === contractHash &&
    saved.state === "found" && saved.record.contractHash === contractHash &&
    admission && admission.planId === plan.planId && admission.planRevision === plan.revision &&
    admission.policy.version === plan.policyVersion &&
    operationDigest(admission.workspace) === operationDigest(workspace) &&
    operationDigest(admission.execution) === operationDigest(execution));

  // WorkBuddy resolves its session before opening an attempt. DSH creates a
  // private preparing binding together with the task, then reserves attempt 1
  // before the final session read. Neither may already have sent the prompt.
  if (op.executor === "workbuddy") {
    ready(!native && !task.attemptId && op.attemptId === null);
    if (!automatic && op.state === "effect_started") {
      const target = op.preparationBinding;
      ready(target && target.taskId === taskId && target.workspace === directory && target.sessionId === session &&
        target.model === execution.modelId && op.preparationCompletedAt);
    }
    return;
  }
  ready(native && native.runOpen && !native.cancelRequested && native.cursor === -1 &&
    native.requestId === native.attemptId && native.hostId === execution.connectionId &&
    native.sessionId === session &&
    operationDigest(native.execution) === operationDigest(execution));
  if (op.state === "reserved") {
    ready(native.dispatch === "preparing" && !task.attemptId && op.attemptId === null);
    return;
  }
  ready(native.dispatch === "reserved" && task.runtimeSource === "dsh" && task.attempt === 1 &&
    task.attemptId === native.attemptId && op.attemptId === native.attemptId && op.preparationCompletedAt);
  const attempt = store.collaboration.getAttempt(native.attemptId);
  ready(attempt && attempt.taskId === taskId && attempt.attemptId === native.attemptId);
  verifySelectedModel(execution, attempt.model, native.sessionId, admission.policy.requireFree);
}

// A completed workflow can still own the physical slot until the next claim.
// Use the same closure rule as admission, without claiming or releasing it.
export function assertReviewIdle(store: TaskStore, implementation: StoredTask, active?: Reserved) {
  if (active) reviewer(store, implementation, active);
  else {
    const owner = store.operations.occupant();
    if (owner) {
      const task = store.get(owner.taskId);
      ready(task && store.operations.isClosed(task));
    }
    ready(!store.operations.listUnfinished().some(op => ["send", "rework", "queue"].includes(op.kind)));
    ready(!store.database.prepare("SELECT 1 FROM dsh_attempt_bindings WHERE run_open=1 LIMIT 1").get());
  }
  for (const row of store.database.prepare("SELECT task_id FROM tasks").iterate()) {
    if (active && row.task_id === active.taskId) continue;
    const task = store.get(String(row.task_id));
    ready(task && store.operations.isClosed(task));
  }
}

function fileDigest(file: string, before = fs.lstatSync(file, { bigint: true })) {
  verify(before.isFile() && before.nlink === 1n && before.size <= 64n * 1024n * 1024n &&
    fs.realpathSync.native(file) === file);
  const same = (stat: fs.BigIntStats) => stat.dev === before.dev && stat.ino === before.ino &&
    stat.size === before.size && stat.ctimeNs === before.ctimeNs && stat.mtimeNs === before.mtimeNs && stat.nlink === 1n;
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    verify(same(fs.fstatSync(fd, { bigint: true })));
    const digest = sha(fs.readFileSync(fd));
    verify(same(fs.fstatSync(fd, { bigint: true })) && same(fs.lstatSync(file, { bigint: true })));
    return digest;
  } finally { fs.closeSync(fd); }
}

// Git's staged listing does not include index flags. Bind the actual index
// bytes as well, using only the original repository's verified admin paths.
function indexBytes(root: string, common: string) {
  const dot = path.join(root, ".git"), stat = fs.lstatSync(dot);
  let admin = dot;
  if (stat.isFile()) {
    verify(stat.nlink === 1 && stat.size <= 16_384);
    const target = /^gitdir: ([^\r\n]+)\r?\n?$/.exec(fs.readFileSync(dot, "utf8"))?.[1];
    verify(target);
    admin = fs.realpathSync.native(path.resolve(root, target));
  } else verify(stat.isDirectory());
  verify(admin === common || path.dirname(admin) === path.join(common, "worktrees"));
  return fileDigest(path.join(admin, "index"));
}

// Cover unrelated dirty, ignored and untracked paths too. Only their combined
// digest crosses this boundary. Never expose the source inventory to a worker.
export function projectDigest(repo: TreeBinding["repo"]) {
  verify(operationDigest(repository(repo.root)) === operationDigest(repo));
  const entries: [string, number, string | null][] = [];
  const seen = new Set<string>();
  let bytes = 0n;
  function walk(directory: string) {
    for (const part of fs.readdirSync(directory).sort()) {
      if (directory === repo.root && part === ".git") continue;
      const file = path.join(directory, part);
      const name = workspaceRelative(path.relative(repo.root, file));
      verify(!part.includes("\\") && part.toLowerCase() !== ".git" && !seen.has(name.toLowerCase()) && seen.size < 40_000);
      seen.add(name.toLowerCase());
      const stat = fs.lstatSync(file, { bigint: true });
      verify(!stat.isSymbolicLink() && fs.realpathSync.native(file) === file);
      if (stat.isDirectory()) {
        entries.push([name, Number(stat.mode), null]);
        walk(file);
      } else {
        verify((bytes += stat.size) <= 512n * 1024n * 1024n);
        entries.push([name, Number(stat.mode), fileDigest(file, stat)]);
      }
    }
  }
  walk(repo.root);
  return operationDigest([repo, entries, readPreflightGit(repo, false).index, indexBytes(repo.root, repo.gitDir)]);
}

// Scope checks include parent directories and coalesce moves. inspectTree
// describes the transferable patch as files, with renames split into add/delete.
function matchChanges(scope: ScopeChange[], tree: ReturnType<typeof inspectTree>) {
  const files = new Map<string, string>();
  function add(name: string, kind: string) {
    verify(workspaceRelative(name) === name && !files.has(name));
    files.set(name, kind);
  }
  for (const item of scope) {
    verify(!item.problem && item.category !== "unauthorized");
    if (item.category !== "deliverable") continue;
    if (item.kind === "renamed") {
      verify(item.previousPath);
      add(item.previousPath, "deleted");
      add(item.path, "added");
    } else add(item.path, item.kind);
  }
  for (const name of files.keys()) {
    for (let i = name.indexOf("/"); i >= 0; i = name.indexOf("/", i + 1)) files.delete(name.slice(0, i));
  }
  verify(files.size === tree.changes.length && tree.changes.every(c => files.get(c.file) === c.kind) &&
    tree.diffFiles.every(file => files.delete(file)) && files.size === 0);
}

function inspect(store: TaskStore, runsDir: string, taskId: string, active?: Reserved) {
  const task = store.get(taskId);
  ready(task && task.state === "accepted" && task.attemptId && task.sessionId && task.workspace &&
    !task.cancelNote && store.operations.isClosed(task) && !store.recoveries.closure(taskId) &&
    !store.operations.pendingForWorktree(taskId));
  assertReviewIdle(store, task, active);
  const select = store.database.prepare("SELECT * FROM task_worktrees WHERE task_id=?");
  const row = select.get(taskId) as Parameters<typeof loadTreeBinding>[0] | undefined;
  ready(row?.stage === "open" && row.receipt === null && store.worktrees.waitingCrossReview(taskId));
  const origin = loadTreeBinding(row);
  const { repo, workspace, workspaceId } = origin;
  verify(origin.crossReview && task.workspace === workspace && task.revision);
  const saved = store.getContract(taskId), admission = store.collaboration.getTaskAdmission(taskId);
  verify(saved.state === "found" && admission);
  const { contract, contractHash, agreementVersion } = saved.record;
  const execution = contractExecution(contract);
  verify(contract.taskId === taskId && task.objective === contract.objective && admission.contractHash === contractHash &&
    admission.workspace.realPath === workspace && admission.workspace.id === contract.workspaceId &&
    admission.workspace.device + ":" + admission.workspace.inode === workspaceId &&
    operationDigest(execution) === operationDigest(admission.execution) &&
    task.runtimeSource === (execution.executorId === "dsh" ? "dsh" : "desktop_queue"));
  const { attemptId } = task, reviewId = task.evidence?.[0];
  verify(reviewId && task.evidence?.length === 1);
  const review = store.reviews.get(taskId, reviewId);
  const evidence = store.reviews.evidenceBinding(task, runsDir);
  const scope = store.workspaceProtection.latest(taskId, attemptId);
  verify(store.reviews.list(taskId).at(-1)?.reviewId === reviewId && review.reviewId === reviewId &&
    acceptanceSource(task, [review]) === "gateway_review" && review.bindingDigest === evidence.digest &&
    review.agreement.hash === contractHash && review.agreement.version === agreementVersion &&
    scope?.status === "passed" && scope.inventoryDigest && scope.inventoryDigest === evidence.scopeDigest);
  const required = new Map<string, string>([["$scope", "scope"], ["$provenance", "provenance"]]);
  for (const check of contract.requiredChecks) required.set(check.id, check.kind);
  for (const check of review.checks) {
    verify(check.attemptId === attemptId && required.get(check.checkId) === check.kind && required.delete(check.checkId) &&
      check.actor === (check.kind === "semantic" ? "independent_reviewer" : "program"));
    if (check.kind === "scope") verify(check.fileHashes.inventory === scope.inventoryDigest);
    if (check.kind === "provenance") verify(check.fileHashes.evidence === evidence.evidenceDigest);
  }
  verify(required.size === 0);
  const sourceDigest = projectDigest(repo);
  const index = indexBytes(workspace, repo.gitDir);
  const tree = inspectTree(origin);
  store.workspaceProtection.assertAcceptance(taskId, attemptId);
  ready(tree.changes.length);
  verify(tree.diff && !tree.diffIssue && !tree.conflicts.length && tree.indexDigest === origin.index);
  matchChanges(scope.changes, tree);
  verify(projectDigest(repo) === sourceDigest && indexBytes(workspace, repo.gitDir) === index);
  assertReviewIdle(store, task, active);
  // A concurrent discard enters resolving before cleanup. Pending review
  // alone cannot distinguish that intermediate state from an open checkout.
  const current = select.get(taskId);
  verify(current?.stage === "open" && current.receipt === null && current.checksum === row.checksum &&
    store.worktrees.waitingCrossReview(taskId) && store.get(taskId)?.revision === task.revision);
  return { workspace, source: repo.root, tree, binding: {
    taskId, attemptId, reviewId, contractHash, executorId: execution.executorId, base: repo.base, sourceDigest,
    workspaceDigest: operationDigest([workspaceId, tree.filesDigest, tree.indexDigest, index]),
    patchDigest: sha(tree.diff),
  } };
}

export function reviewSource(store: TaskStore, runsDir: string, taskId: string, active?: Reserved) {
  try { return inspect(store, runsDir, taskId, active); }
  catch (error) {
    if (error instanceof AdmissionError && error.code === "CROSS_REVIEW_NOT_READY") throw error;
    throw new AdmissionError("CROSS_REVIEW_STALE", "实现任务、验收依据或项目文件已变化，请重新核对交叉审查输入。");
  }
}
