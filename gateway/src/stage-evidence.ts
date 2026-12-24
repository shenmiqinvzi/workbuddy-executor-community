import path from "node:path";
import { lookupStage, worktreeContext } from "./check-ledger.js";
import { AdmissionError, type TaskAdmission } from "./collaboration.js";
import { insideDirectory, parseCommandSpec } from "./command-spec.js";
import { desktopProjectId, resolveDesktopProject, type DesktopProjectIdentity } from "./desktop-projects.js";
import { operationDigest } from "./operation-admission.js";
import type { Stage } from "./stage-plan-validation.js";
import { contractExecution, validateSupportedTaskContract, type TaskContractCheck } from "./task-contract.js";
import { acceptanceSource } from "./task-metrics.js";
import type { TaskStore } from "./task-store.js";
import { loadTreeBinding } from "./task-worktrees.js";
import { workspaceRelative } from "./workspace-protection.js";
import { digest, repository, verifyTree } from "./worktree-git.js";

export interface StageSource {
  isolated: boolean;
  attemptId: string;
  reportDigest: string;
  reviewId: string | null;
  reviewDigest: string | null;
  adoptionId: string | null;
  adoptedFiles: string[];
  files: Record<string, string>;
}

interface SourceInput { taskId: string; projectId: string; workspace: string; stage: Stage; draftId?: string; inputDigest?: string }

function ensure(value: unknown): asserts value {
  if (!value) throw Error();
}

// Compare the same structured operands that mapIsolatedChecks remaps at dispatch.
// A closed worktree may no longer exist. Do not stat it or re-run any command.
function checks(checks: TaskContractCheck[], root: string) {
  const local = (value: string) => path.isAbsolute(value) && insideDirectory(root, value)
    ? { relative: path.relative(root, value) } : value;
  return checks.map(check => {
    if (check.kind !== "command") return check;
    const parsed = parseCommandSpec(check.definition, { workspaceRoot: root });
    ensure(parsed.ok);
    const { executable, args, cwd, timeoutSeconds, inputs } = parsed.spec;
    return { id: check.id, kind: check.kind, executable: local(executable), cwd: local(cwd), timeoutSeconds,
      inputs: inputs!.map(file => local(path.resolve(cwd, file))),
      args: args.map(arg => {
        const flag = /^--?[\w.-]+=/.exec(arg)?.[0] ?? "";
        return [flag, local(arg.slice(flag.length))];
      }) };
  });
}

function projectBinding(store: TaskStore, taskId: string, project: DesktopProjectIdentity, admission: TaskAdmission) {
  const workspace = admission.workspace.realPath;
  const tree = worktreeContext(store.database, taskId, workspace);
  if (!tree) {
    ensure(desktopProjectId(admission.workspace) === desktopProjectId(project));
    return { isolated: false, receipt: null };
  }
  const workspaceId = admission.workspace.device + ":" + admission.workspace.inode;
  const projectId = project.device + ":" + project.inode;
  const row = store.database.prepare("SELECT * FROM task_worktrees WHERE task_id=?").get(taskId);
  ensure(row && row.source === tree.source && row.workspace === workspace);
  if (tree.adoption === "pending") {
    ensure(row.stage === "open" && tree.source === project.realPath);
    const binding = loadTreeBinding(row as Parameters<typeof loadTreeBinding>[0]);
    ensure(binding.workspaceId === workspaceId && binding.repo.rootId === projectId);
    verifyTree(binding);
    return { isolated: true, receipt: null };
  }
  const { stage, receipt } = store.worktrees.status(taskId);
  ensure(tree.adoption === "adopted" && receipt?.decision === "adopt" && receipt.taskId === taskId &&
    receipt.previewId === tree.receipt && receipt.cleanupPending === (stage === "cleanup"));
  if (receipt.projectDigest !== undefined) {
    ensure(receipt.projectDigest === digest([taskId, tree.receipt, workspaceId, projectId]));
  } else {
    ensure(tree.source === project.realPath &&
      tree.sourceDigest === digest([taskId, tree.receipt, workspace, repository(project.realPath)]));
  }
  return { isolated: true, receipt: stage === "closed" && !receipt.cleanupPending ? receipt : null };
}

type Receipt = ReturnType<typeof projectBinding>["receipt"];
function adoption(store: TaskStore, taskId: string, attemptId: string, inventory: string | null, receipt: Receipt) {
  const none = { adoptionId: null, adoptedFiles: [] as string[] };
  if (!receipt) return none;
  // readView caps the visible delta. Only the complete scope check can rule
  // out an omitted path. Git transfers files, not their parent directories.
  const scope = store.workspaceProtection.latest(taskId, attemptId);
  ensure(scope?.status === "passed" && inventory && scope.inventoryDigest === inventory);
  const changes = scope.changes.filter(item => item.category === "deliverable");
  if (changes.some(item => item.kind === "deleted" || item.previousPath || item.kind === "renamed")) return none;
  const paths = new Set(changes.map(item => workspaceRelative(item.path)));
  for (const name of paths) {
    for (let i = name.indexOf("/"); i >= 0; i = name.indexOf("/", i + 1)) paths.delete(name.slice(0, i));
  }
  ensure(receipt.files.length > 0 && paths.size === receipt.files.length &&
    receipt.files.every(name => name === workspaceRelative(name) && paths.delete(name)));
  return { adoptionId: receipt.previewId, adoptedFiles: receipt.files };
}

function inspect(store: TaskStore, runsDir: string, { taskId, workspace, projectId, stage, draftId, inputDigest }: SourceInput): StageSource {
  const project = resolveDesktopProject(workspace);
  ensure(project.ok && !project.linked && desktopProjectId(project.identity) === projectId);
  const task = store.get(taskId), saved = store.getContract(taskId);
  ensure(saved.state === "found" && task && task.taskId === taskId && task.revision && !task.cancelNote &&
    (task.state === "needs_review" || task.state === "accepted"));
  const { attemptId, sessionId, report } = task;
  ensure(attemptId && sessionId && task.workspace && report && report.rawText.trim());

  const { contract, contractHash, agreementVersion } = saved.record;
  if (stage.dependencies.length) {
    const row = store.database.prepare("SELECT * FROM stage_dispatches WHERE task_id=?").get(taskId);
    ensure(draftId && inputDigest && row && typeof row.operation_id === "string" &&
      row.digest === operationDigest([taskId,row.operation_id,contractHash,draftId,inputDigest,row.target_digest]));
    const operation = store.operations.get(row.operation_id);
    ensure(operation && operation.kind === "send" && operation.taskId === taskId);
  }
  const admission = store.collaboration.getTaskAdmission(taskId);
  ensure(admission && admission.contractHash === contractHash && admission.workspace.realPath === task.workspace &&
    admission.workspace.id === contract.workspaceId &&
    operationDigest(contractExecution(contract)) === operationDigest(admission.execution));
  const expected = validateSupportedTaskContract({ ...contract, taskId, title: stage.role, objective: stage.objective,
    scope: stage.scope, requiredChecks: stage.requiredChecks, timeoutSeconds: stage.timeoutSeconds, maxAttempts: stage.maxAttempts });
  ensure(expected.ok && contract.taskId === taskId && contract.title === expected.contract.title &&
    task.objective === contract.objective && contract.objective === expected.contract.objective &&
    contract.timeoutSeconds === stage.timeoutSeconds && contract.maxAttempts === stage.maxAttempts &&
    operationDigest(contract.scope) === operationDigest(expected.contract.scope) &&
    operationDigest(checks(contract.requiredChecks, task.workspace)) ===
      operationDigest(checks(expected.contract.requiredChecks, project.identity.realPath)));

  const { isolated, receipt } = projectBinding(store, taskId, project.identity, admission);
  const binding = store.reviews.evidenceBinding(task, runsDir);
  ensure(binding.agreement.hash === contractHash && binding.agreement.version === agreementVersion);
  // Acceptance and adoption advance separately. Neither may change the
  // identity of a report that a downstream stage has already consumed.
  const reportDigest = operationDigest({ taskId, attemptId, sessionId, contractHash, report: report.rawText });
  if (task.state === "needs_review") {
    ensure(!receipt && store.get(taskId)?.revision === task.revision);
    return { isolated, attemptId, reportDigest, reviewId: null, reviewDigest: null, adoptionId: null, adoptedFiles: [], files: {} };
  }

  const reviewId = task.evidence?.[0];
  ensure(reviewId && task.evidence?.length === 1);
  const review = store.reviews.get(taskId, reviewId);
  ensure(review.reviewId === reviewId && store.reviews.list(taskId).at(-1)?.reviewId === reviewId &&
    acceptanceSource(task, [review]) === "gateway_review" && review.agreement.hash === contractHash &&
    review.agreement.version === agreementVersion && review.bindingDigest === binding.digest);
  const required = new Map<string, string>([["$scope", "scope"], ["$provenance", "provenance"]]);
  for (const check of contract.requiredChecks) required.set(check.id, check.kind);
  const files = new Map<string, string>();
  function add(relative: string, hash: string) {
    const file = workspaceRelative(relative);
    ensure(/^[a-f0-9]{64}$/.test(hash) && (!files.has(file) || files.get(file) === hash));
    if (file.split("/").some(p => /^(?:\.git|\.workbuddy|\.codex|\.agents|\.dsh|\.deepseek|\.ssh|\.aws|\.gnupg|\.kube|\.azure|\.npmrc|\.netrc|\.env|\.mcp|\.config|credentials|secrets)(?:$|[.\-_])/i.test(p))) return;
    files.set(file, hash);
  }
  for (const check of review.checks) {
    ensure(required.get(check.checkId) === check.kind && required.delete(check.checkId) &&
      check.attemptId === attemptId && check.actor === (check.kind === "semantic" ? "independent_reviewer" : "program"));
    if (check.kind === "provenance") {
      ensure(check.fileHashes.evidence === binding.evidenceDigest);
    } else if (check.kind === "scope") {
      ensure(binding.scopeDigest && check.fileHashes.inventory === binding.scopeDigest);
    } else if (check.kind === "semantic") {
      for (const [name, hash] of Object.entries(check.fileHashes)) {
        ensure(path.isAbsolute(name) && insideDirectory(task.workspace, name));
        add(path.relative(task.workspace, name), hash);
      }
    } else if (check.kind === "command") {
      // fileHashes also contains private command output and log paths.
      // Only the independently fingerprinted project inputs can be handed on.
      const after = lookupStage(store.database, "gateway", { taskId, attemptId, checkId: check.checkId, stage: "after" });
      ensure(after?.status === "passed" && after.fingerprint?.root === task.workspace &&
        after.evidenceRef && check.evidenceRefs.includes(after.evidenceRef));
      for (const [name, hash] of Object.entries(after.fingerprint.inputHashes)) {
        ensure(check.fileHashes[path.join(task.workspace, name)] === hash);
        add(name, hash);
      }
    }
  }
  const adopted = adoption(store, taskId, attemptId, binding.scopeDigest, receipt);
  ensure(required.size === 0 && store.get(taskId)?.revision === task.revision);
  return { isolated, attemptId, reportDigest, reviewId, reviewDigest: operationDigest(review), ...adopted, files: Object.fromEntries(files) };
}

export function verifyStageSource(store: TaskStore, runsDir: string, input: SourceInput): StageSource {
  try { return inspect(store, runsDir, input); }
  catch { throw new AdmissionError("STAGE_EVIDENCE", "阶段的任务约定、项目身份或执行依据无法核实，请重新核对。"); }
}
