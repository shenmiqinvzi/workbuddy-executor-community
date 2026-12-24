import { createHash } from "node:crypto";
import { AdmissionError } from "./collaboration.js";
import type { CrossReviewInputs } from "./cross-review-inputs.js";
import { heldForReview } from "./cross-review-readiness.js";
import { safeMemoryRelative } from "./memory-export.js";
import { operationDigest } from "./operation-admission.js";
import { validateTaskScope, type TaskContractScope } from "./task-contract.js";
import type { TaskStore } from "./task-store.js";
import type { ScopeChange } from "./workspace-protection.js";

type Input = ReturnType<CrossReviewInputs["get"]>;
type Kind = "added" | "modified" | "deleted";

function check(value: unknown): asserts value {
  if (!value) throw Error("Unverified repair scope");
}

// Match the workspace policy's case-insensitive exact files and directory trees.
// Only literal paths from the verified patch can enter the new scope.
function covers(paths: string[], file: string) {
  return paths.some(path => path.endsWith("/**")
    ? file.startsWith(path.slice(0, -2).toLowerCase())
    : file === path.toLowerCase());
}

function deliverables(changes: ScopeChange[]) {
  const files = new Map<string, Kind>();
  function add(file: string, kind: Kind) {
    check(file && !files.has(file));
    files.set(file, kind);
  }
  for (const change of changes) {
    check(!change.problem && (change.category === "deliverable" || change.category === "metadata"));
    if (change.category !== "deliverable") continue;
    if (change.kind === "renamed") {
      check(change.previousPath);
      add(change.previousPath, "deleted");
      add(change.path, "added");
    } else {
      check(!change.previousPath);
      add(change.path, change.kind);
    }
  }
  // The workspace inventory also records parent directories. Git covers files only.
  for (const file of files.keys()) {
    for (let pos = file.indexOf("/"); pos >= 0; pos = file.indexOf("/", pos + 1)) files.delete(file.slice(0, pos));
  }
  return files;
}

function inspect(store: TaskStore, input: Input) {
  const { taskId, attemptId, contractHash, reviewId, patchDigest } = input.binding;
  const task = store.get(taskId), saved = store.getContract(taskId);
  check(input.taskId === taskId && task?.state === "accepted" && task.attemptId === attemptId &&
    task.submissionHash === contractHash && !task.cancelNote && task.evidence?.length === 1 && task.evidence[0] === reviewId &&
    store.operations.isClosed(task) && !store.recoveries.closure(taskId) && !store.operations.pendingForWorktree(taskId));
  check(saved.state === "found" && saved.record.contractHash === contractHash && saved.record.contract.taskId === taskId);
  const { scope: original, requiredChecks } = saved.record.contract;
  const view = store.workspaceProtection.readView(taskId, attemptId);
  // readView truncates large inventories. Never use its list to grant paths.
  const full = store.workspaceProtection.latest(taskId, attemptId);
  check(view.mode === "contract" && view.baseline === "present" && operationDigest(view.scope) === operationDigest(original) &&
    full?.status === "passed" && full.inventoryDigest && full.baselineDigest === view.baselineDigest);

  const tree = store.worktrees.preview(taskId);
  check(tree.stage === "open" && tree.crossReview && !tree.comparison && !tree.receipt && tree.workspace === task.workspace &&
    tree.base === input.binding.base && !tree.canAdopt && heldForReview(tree) &&
    !tree.diffIssue && !tree.conflicts.length && !tree.conflictFiles.length && tree.changes.length > 0);
  check(input.diff.sha256 === patchDigest && Buffer.byteLength(tree.diff) === input.diff.bytes &&
    createHash("sha256").update(tree.diff).digest("hex") === patchDigest);

  const files = deliverables(full.changes), patch = new Set(tree.diffFiles);
  const context = new Set(input.context.map(name => name.toLowerCase()));
  const copied = new Set(input.files.map(entry => entry.path));
  check(input.context.every(name => copied.delete(name)));
  check(files.size === tree.changes.length && patch.size === tree.diffFiles.length);
  const changes = tree.changes.map(({ file, kind }) => {
    check(kind === "added" || kind === "modified" || kind === "deleted");
    const name = file.toLowerCase();
    check(safeMemoryRelative(file) === file && !context.has(name) && covers(original.allowedChanges, name) &&
      !covers(original.permittedMetadata, name) && files.get(file) === kind && patch.delete(file));
    if (kind !== "deleted") check(copied.delete(file));
    return { file, kind } as const;
  });
  check(!patch.size && !copied.size);
  const scope = { allowedChanges: changes.map(change => change.file), permittedMetadata: [] as [] } satisfies TaskContractScope;
  check(validateTaskScope(scope).ok);

  // A caller cannot replace the verified input with an edited in-memory manifest.
  const row = store.database.prepare("SELECT body,request_digest,digest FROM cross_review_inputs WHERE input_id=? AND state='ready'").get(input.inputId);
  check(row?.body === JSON.stringify(input) && row.digest === operationDigest([input.inputId, row.request_digest, row.body]) &&
    store.get(taskId)?.revision === task.revision && store.worktrees.status(taskId).stage === "open");
  const checks = requiredChecks.map(({ id, kind, definition }) => ({ id, kind, definitionDigest: operationDigest(definition) }));
  return { scope, changes, checks };
}

/** The caller must obtain input from CrossReviewInputs.get on this request. */
export function repairScope(store: TaskStore, input: Input) {
  try { return inspect(store, input); }
  catch {
    throw new AdmissionError("CROSS_REVIEW_REPAIR_SCOPE", "原实现、验收范围或补丁已变化，无法核对修复范围。请重新检查原审查材料。");
  }
}
