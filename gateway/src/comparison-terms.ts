import fs from "node:fs";
import path from "node:path";
import { AdmissionError } from "./collaboration.js";
import { insideDirectory, parseCommandSpec } from "./command-spec.js";
import type { ComparisonMember, ComparisonSpec } from "./comparison-groups.js";
import { desktopWorkspace } from "./desktop-dispatch.js";
import { checkTemplateScope, mapIsolatedChecks } from "./desktop-isolation-checks.js";
import { desktopProjectId } from "./desktop-projects.js";
import { TASK_CONTRACT_SCHEMA_VERSION, TASK_CONTRACT_V2_SCHEMA_VERSION, validateSupportedTaskContract,
  validateTaskContract, type TaskContractCheck, type TaskContractScope } from "./task-contract.js";
import { resolveWorkspaceRead } from "./workspace-protection.js";
import { readPreflightGit, type TreeBinding } from "./worktree-git.js";

function invalid(): never {
  throw new AdmissionError("COMPARISON_TERMS", "请核对比较组的共同目标、两份策略、隔离目录、修改范围、命令检查和超时。");
}

// Keep filesystem errors, command operands and text supplied by the caller
// out of diagnostics, including errors from the general worktree mapper.
function checked<T>(read: () => T): T {
  try { return read(); } catch { return invalid(); }
}

const treeName = /wb-tree-[a-f0-9-]{36}/i;
const text = (s: string) => typeof s === "string" && !!s.trim() &&
  !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\ud800-\udfff]/u.test(s) && !treeName.test(s);
const privatePart = /^(?:\.git|\.workbuddy|\.codex|\.agents|\.dsh|\.deepseek|\.ssh|\.aws|\.gnupg|\.kube|\.azure|\.npmrc|\.netrc|\.env|\.mcp|\.config|credentials|secrets)(?:$|[.\-_])/i;

// Validate both sides of the mapping. In particular, the general isolation
// mapper leaves external argument paths alone. They cannot be common inputs.
function checkPaths(root: string, scope: TaskContractScope, checks: TaskContractCheck[]) {
  const local = (value: string, cwd = root) => {
    if (/^[\\/]{2}|^[A-Za-z]:(?![\\/])|(?:^|[\\/])\.\.(?:$|[\\/])/.test(value) ||
        (!path.isAbsolute(value) && path.win32.isAbsolute(value))) invalid();
    const file = path.resolve(cwd, value.replaceAll("\\", "/"));
    if (!insideDirectory(root, file)) invalid();
    const target = resolveWorkspaceRead(root, file);
    if (path.relative(root, target).split(path.sep).some(p => privatePart.test(p))) invalid();
  };
  checkTemplateScope(root, scope);
  for (const file of [...scope.allowedChanges, ...scope.permittedMetadata]) local(file.replace(/\/\*\*$/, ""));
  for (const check of checks) {
    if (check.kind !== "command") continue;
    const parsed = parseCommandSpec(check.definition, { workspaceRoot: root });
    if (!parsed.ok) invalid();
    const { cwd, inputs, executable, args } = parsed.spec;
    local(cwd);
    if (/^[\\/]{2}/.test(executable)) invalid();
    if (insideDirectory(root, executable)) local(executable);
    else if (treeName.test(fs.realpathSync.native(executable))) invalid();
    for (const file of inputs!) local(file, cwd);
    for (const arg of args) {
      const value = arg.replace(/^--?[\w.-]+=/, "");
      if (/(?:^|[\\/])\.\.(?:$|[\\/])/.test(value)) invalid();
      if (path.isAbsolute(value) || path.win32.isAbsolute(value) || /^[A-Za-z]:/.test(value) ||
          (!value.startsWith("-") && /^[\p{L}\p{N}_.@ +\-/\\]+$/u.test(value))) local(value, cwd);
    }
  }
}

function instructions(spec: ComparisonSpec, slot: ComparisonMember["slot"], digest: string) {
  return [
    "比较组摘要 " + digest + "，候选 " + slot + "。",
    "只在本次隔离目录内按约定范围工作，不访问其他候选或原项目。",
    "共同目标\n" + spec.objective,
    "本次策略\n" + (slot === "A" ? spec.strategyA : spec.strategyB),
  ].join("\n");
}

function common(spec: ComparisonSpec) {
  const { source, objective, strategyA, strategyB, scope, requiredChecks, timeoutSeconds } = spec;
  if (![objective, strategyA, strategyB].every(text) || strategyA.trim() === strategyB.trim() ||
      spec.taskA === spec.taskB || desktopWorkspace(source).realPath !== source) invalid();

  // The probe validates the final instruction length for both slots. No
  // executor, model, collaboration plan or authorization enters the draft.
  const slot = strategyA.length >= strategyB.length ? "A" : "B";
  const probe = validateTaskContract({ schemaVersion: TASK_CONTRACT_SCHEMA_VERSION, taskId: spec.taskA,
    workspaceId: "comparison", model: "comparison", title: "comparison",
    objective: instructions(spec, slot, "0".repeat(64)), scope, requiredChecks, timeoutSeconds, maxAttempts: 1 });
  if (!probe.ok || !probe.contract.scope.allowedChanges.length ||
      !requiredChecks.some(check => check.kind === "command") ||
      requiredChecks.some(check => !text(check.id) || !text(check.definition))) invalid();
  checkPaths(source, probe.contract.scope, requiredChecks);
  return probe.contract;
}

export function validateComparisonTerms(spec: ComparisonSpec): void {
  checked(() => {
    const { requiredChecks } = common(spec);
    // Resolve inputs before reserving a tree. Never run the check here.
    mapIsolatedChecks({ source: spec.source, workspace: spec.source, base: "", taskId: spec.taskA,
      modelKey: "", sessionId: null }, requiredChecks);
  });
}

export function assertCommittedInputs(spec: ComparisonSpec, repo: TreeBinding["repo"]) {
  const names = readPreflightGit(repo, true).committed!;
  const directories = new Set([""]);
  for (const name of names) {
    for (let i = name.indexOf("/"); i >= 0; i = name.indexOf("/", i + 1)) directories.add(name.slice(0, i));
  }
  const verify = (file: string, directory = false) => {
    const key = path.relative(repo.root, file).replaceAll("\\", "/").toLowerCase();
    if (!(directory ? directories : names).has(key))
      throw new AdmissionError("WORKTREE_INPUT_MISSING", "共同检查的目录、程序、输入和路径参数必须存在于同一提交。");
  };
  for (const check of spec.requiredChecks) {
    if (check.kind !== "command") continue;
    const parsed = parseCommandSpec(check.definition, { workspaceRoot: repo.root });
    if (!parsed.ok) invalid();
    const {cwd, executable, inputs, args} = parsed.spec;
    verify(cwd, true);
    for (const file of inputs!) verify(path.resolve(cwd, file));
    if (insideDirectory(repo.root, executable)) verify(executable);
    for (const arg of args) {
      const value = arg.replace(/^--?[\w.-]+=/, "");
      if (path.isAbsolute(value)) verify(value, fs.statSync(value).isDirectory());
    }
  }
}

export function comparisonDraft(member: ComparisonMember, workspace: string) {
  return checked(() => {
    const { group: { spec, digest: groupDigest, repo }, slot } = member;
    const target = desktopWorkspace(workspace);
    if ((slot !== "A" && slot !== "B") || !/^[a-f0-9]{64}$/.test(groupDigest) ||
        repo.root !== spec.source || target.realPath !== workspace ||
        insideDirectory(spec.source, workspace) || insideDirectory(workspace, spec.source)) invalid();
    const { scope, requiredChecks, timeoutSeconds } = common(spec);
    const taskId = slot === "A" ? spec.taskA : spec.taskB;
    const mapped = mapIsolatedChecks({ source: spec.source, workspace, base: repo.base, taskId,
      modelKey: "", sessionId: null }, requiredChecks);
    checkPaths(workspace, scope, mapped);
    const terms = {
      title: "隔离候选 " + slot, objective: instructions(spec, slot, groupDigest),
      workspaceId: desktopProjectId(target), scope, requiredChecks: mapped, timeoutSeconds, maxAttempts: 1 as const,
    };
    if (!validateTaskContract({ schemaVersion: TASK_CONTRACT_SCHEMA_VERSION, taskId, ...terms, model: "comparison" }).ok)
      invalid();
    return { taskId, groupId: spec.groupId, groupDigest, slot, base: repo.base, workspace, terms };
  });
}

export function assertComparisonTerms(member: ComparisonMember, workspace: string, contract: unknown): void {
  checked(() => {
    const actual = validateSupportedTaskContract(contract);
    if (!actual.ok || !("execution" in actual.contract)) invalid();
    const { taskId, terms } = comparisonDraft(member, workspace);
    const { execution, collaboration } = actual.contract;
    const expected = validateSupportedTaskContract({ schemaVersion: TASK_CONTRACT_V2_SCHEMA_VERSION,
      taskId, ...terms, execution, collaboration });
    if (!expected.ok || expected.contractHash !== actual.contractHash) invalid();
  });
}
