import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { commandSpecAdmissionMessage, insideDirectory, parseCommandSpec } from "./command-spec.js";
import type { TaskContractCheck } from "./task-contract.js";
import type { DesktopDraft } from "./desktop-dispatch.js";
import { loadTreeBinding } from "./task-worktrees.js";
import { digest, refuse, repository, verifyTree } from "./worktree-git.js";
import { resolveWorkspaceRead } from "./workspace-protection.js";

export interface DesktopIsolation {
  taskId: string;
  source: string;
  workspace: string;
  base: string;
  modelKey: string;
  sessionId: string | null;
}

// The private desktop host owns these identities. A page may only refer to
// one it was issued in this session. Re-read the reservation at each boundary.
export function checkDesktopTarget(file: string | undefined, directory: string, isolation?: DesktopIsolation) {
  if (!file) {
    if (isolation) refuse("WORKTREE_BINDING", "无法核验隔离目录，请重新打开工作台。");
    return;
  }
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    if (!isolation) {
      if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='task_worktrees'").get()) return;
      const trees = db.prepare("SELECT workspace FROM task_worktrees WHERE stage<>'closed'").all();
      if (trees.some(row => insideDirectory(String(row.workspace), directory) || insideDirectory(directory, String(row.workspace))))
        refuse("WORKTREE_BINDING", "该目录属于隔离任务，请从原项目创建草稿，或在待处理中查看隔离修改。");
      return;
    }
    const { taskId, workspace, source, base } = isolation;
    const row = db.prepare("SELECT * FROM task_worktrees WHERE task_id=?").get(taskId) as Parameters<typeof loadTreeBinding>[0] | undefined;
    if (!row || row.stage !== "open" || row.receipt || row.source !== source || row.workspace !== workspace || directory !== workspace)
      refuse("WORKTREE_BINDING", "隔离目录已关闭或与草稿不匹配，请查看原任务的隔离修改。");
    if (db.prepare("SELECT 1 FROM tasks WHERE task_id=?").get(taskId) ||
        db.prepare("SELECT 1 FROM task_operations WHERE task_id=? AND kind='send'").get(taskId))
      refuse("DRAFT_CONSUMED", "此隔离任务已有派工记录，请查询原任务和回执。");
    let unchanged: boolean;
    try {
      const binding = loadTreeBinding(row);
      verifyTree(binding);
      unchanged = binding.repo.base === base && digest(repository(source)) === digest(binding.repo);
    } catch {
      refuse("WORKTREE_IDENTITY", "无法核实原项目或隔离目录的身份。请保留现场，从隔离修改核对目录和 Git 状态。");
    }
    if (!unchanged)
      refuse("WORKTREE_STALE", "原项目的分支、提交或目录身份已变化，请核对隔离任务的基线。");
  } finally { db.close(); }
}

function mappedPath(tree: DesktopIsolation, input: string, kind: "directory" | "file" | "argument", field: string) {
  const { source, workspace } = tree;
  let mapped: string;
  try {
    const root = insideDirectory(source, input) ? source : workspace;
    if (!insideDirectory(root, input)) throw Error();
    const relative = path.relative(root, resolveWorkspaceRead(root, input));
    if (relative.split(path.sep).some(part => part.toLowerCase() === ".git")) throw Error();
    mapped = resolveWorkspaceRead(workspace, path.join(workspace, relative));
  } catch {
    refuse("WORKTREE_PATH", `${field} 无法映射到隔离目录，请移除链接、越界路径或 Git 控制文件。路径为 ${input}`);
  }
  const stat = fs.statSync(mapped, { throwIfNoEntry: false });
  if (!stat || !((kind !== "file" && stat.isDirectory()) || (kind !== "directory" && stat.isFile())))
    refuse("WORKTREE_INPUT_MISSING", `${field} 在隔离目录中不可用。请核对提交或手动准备缺少的依赖，不会自动安装。路径为 ${mapped}`);
  return mapped;
}

// Map only structured paths. Never evaluate shell text, split an argument,
// look up an executable through PATH or run an installer to make it exist.
export function mapIsolatedChecks(tree: DesktopIsolation, checks: readonly TaskContractCheck[]): TaskContractCheck[] {
  return checks.map((check, index) => {
    if (check.kind !== "command") return check;
    const label = `第 ${index + 1} 项检查`;
    const parsed = parseCommandSpec(check.definition, { position: label });
    if (!parsed.ok) refuse(parsed.rejection.code, commandSpecAdmissionMessage(parsed.rejection));
    const spec = parsed.spec;
    const cwd = mappedPath(tree, spec.cwd, "directory", label + "的工作目录");
    // parseCommandSpec requires a non-empty inputs array.
    const inputs = spec.inputs!.map(file => mappedPath(tree, path.isAbsolute(file) ? file : path.resolve(spec.cwd, file), "file", label + "的输入文件"));
    let executable = spec.executable;
    if (insideDirectory(tree.source, executable) || insideDirectory(tree.workspace, executable)) {
      executable = mappedPath(tree, executable, "file", label + "的程序");
    } else {
      if (!fs.statSync(executable, { throwIfNoEntry: false })?.isFile())
        refuse("WORKTREE_INPUT_MISSING", `${label}的程序不存在，请核对程序路径 ${executable}`);
      const real = fs.realpathSync.native(executable);
      if (insideDirectory(tree.source, real) || insideDirectory(tree.workspace, real))
        refuse("WORKTREE_PATH", `${label}的程序通过外部链接指向项目，请使用项目内的真实路径。`);
    }
    const args = spec.args.map(arg => {
      const flag = /^--?[\w.-]+=/.exec(arg)?.[0] ?? "";
      const value = arg.slice(flag.length);
      if (path.isAbsolute(value) && (insideDirectory(tree.source, value) || insideDirectory(tree.workspace, value)))
        return flag + mappedPath(tree, value, "argument", label + "的程序参数");
      return arg;
    });
    return { ...check, definition: JSON.stringify({ executable, args, cwd, timeoutSeconds: spec.timeoutSeconds, inputs }) };
  });
}

export function checkDesktopDraft(file: string | undefined, draft: DesktopDraft) {
  const workspace = draft.workspace.realPath;
  const tree = draft.isolation && { ...draft.isolation, taskId: draft.taskId, workspace, sessionId: draft.sessionId, modelKey: digest(draft.contract.execution) };
  checkDesktopTarget(file, workspace, tree);
  if (!tree) return;
  if (draft.taskId !== draft.contract.taskId || (draft.contract.execution.executorId === "dsh") !== Boolean(draft.sessionId))
    refuse("WORKTREE_BINDING", "隔离目录、任务编号或执行器与原约定不匹配。");
  const checks = draft.contract.requiredChecks;
  if (digest(mapIsolatedChecks(tree, checks)) !== digest(checks))
    refuse("WORKTREE_PATH", "检查路径与确认时不一致，请重新核对。");
}
