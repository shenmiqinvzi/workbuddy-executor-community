import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { AdmissionError } from "./collaboration.js";
import { checkDesktopTarget } from "./desktop-isolation-checks.js";
import { desktopProjectId, resolveDesktopProject } from "./desktop-projects.js";
import { safeMemoryPath } from "./memory-export.js";
import type { TaskStore } from "./task-store.js";
import { loadTreeBinding } from "./task-worktrees.js";
import { readPreflightGit } from "./worktree-git.js";
import { resolveWorkspaceRead, workspaceRelative } from "./workspace-protection.js";

interface Target {
  workspace: string;
  projectId: string;
  isolationId?: string;
  activeSendId?: string;
  files: Record<string, string>;
}
const invalid = (): never => { throw new AdmissionError("STAGE_TARGET_INVALID", "无法核实阶段目录、隔离绑定或输入路径，请重新选择。"); };
const pending = (): never => { throw new AdmissionError("STAGE_FILES_PENDING", "目标目录缺少已核对的文件或内容已变化，请重新核对交接依据。"); };
const baseline = (): never => { throw new AdmissionError("STAGE_BASELINE_PENDING", "隔离基线尚未包含所需成果，请准备含这些改动的提交后重新建立隔离目录。"); };

function project(directory: string) {
  if (typeof directory !== "string" || /^[\\/]{2}/.test(directory)) return invalid();
  const current = resolveDesktopProject(directory);
  if (!current.ok || current.linked) return invalid();
  // A Windows short name may be legitimate. Ancestor junctions are not.
  if (current.identity.realPath !== path.resolve(directory)) {
    for (let p = path.resolve(directory);; p = path.dirname(p)) {
      if (fs.lstatSync(p).isSymbolicLink()) return invalid();
      if (p === path.dirname(p)) break;
    }
  }
  return { workspace: current.identity.realPath, identity: desktopProjectId(current.identity) };
}

function requirements(files: Record<string, string>) {
  if (!files || typeof files !== "object" || Array.isArray(files) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(files))) return invalid();
  const seen = new Set<string>();
  return Reflect.ownKeys(files).map(key => {
    if (typeof key !== "string" || key.length > 500) return invalid();
    const name = workspaceRelative(key);
    const descriptor = Object.getOwnPropertyDescriptor(files, key);
    const sha: unknown = descriptor?.value;
    if (!descriptor?.enumerable || typeof sha !== "string" || !/^[a-f0-9]{64}$/.test(sha) ||
        /(?:^|\/)\.(?:git|azure|kube)(?:[.\-_\/]|$)/i.test(name) || seen.has(name.toLowerCase())) return invalid();
    seen.add(name.toLowerCase());
    return {name, sha};
  });
}

function visible(root: string, files: ReturnType<typeof requirements>) {
  let total = 0;
  for (const {name, sha} of files) {
    const file = resolveWorkspaceRead(root, name);
    const before = fs.lstatSync(file, {bigint:true, throwIfNoEntry:false});
    if (!before) return pending();
    if (safeMemoryPath(root, name) !== name || !before.isFile() || before.nlink !== 1n ||
        before.size > 64n * 1024n * 1024n || (total += Number(before.size)) > 512 * 1024 * 1024) return invalid();
    const unchanged = (stat: fs.BigIntStats) => stat.dev === before.dev && stat.ino === before.ino &&
      stat.size === before.size && stat.mtimeNs === before.mtimeNs && stat.ctimeNs === before.ctimeNs && stat.nlink === 1n;
    const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    try {
      if (!unchanged(fs.fstatSync(fd,{bigint:true}))) return pending();
      const actual = createHash("sha256").update(fs.readFileSync(fd)).digest("hex");
      if (actual !== sha || !unchanged(fs.lstatSync(file,{bigint:true})) || safeMemoryPath(root, name) !== name) return pending();
    } finally { fs.closeSync(fd); }
  }
}

/** Read existing evidence only. No worktree creation, copying or fallback to the source. */
export function verifyStageVisibility(store: TaskStore, input: Target): { workspace: string; identity: string; base: string | null } {
  try {
    const source = project(input.workspace);
    if (source.identity !== input.projectId) return invalid();
    const files = requirements(input.files);
    const id = input.isolationId;
    if (id === undefined) {
      checkDesktopTarget(store.file, source.workspace);
      visible(source.workspace, files);
      if (project(source.workspace).identity !== source.identity) return invalid();
      return {...source, base:null};
    }
    if (typeof id !== "string" || !id.trim()) return invalid();
    const query = store.database.prepare("SELECT * FROM task_worktrees WHERE task_id=?");
    const row = query.get(id) as Parameters<typeof loadTreeBinding>[0] | undefined;
    if (!row || row.stage !== "open" || row.receipt !== null || row.source !== source.workspace) return invalid();
    const binding = loadTreeBinding(row);
    const target = project(binding.workspace);
    const base = binding.repo.base;
    checkDesktopTarget(store.file, target.workspace, { taskId:id, source:source.workspace, workspace:target.workspace,
      base, modelKey:"", sessionId:null },input.activeSendId);
    // Compare the immutable checkout inventory (mode:sha256) and committed names
    // before looking at current bytes. A manual copy or staged file is insufficient.
    const initial = new Map(binding.files);
    const git = readPreflightGit({...binding.repo,root:target.workspace},true);
    if (git.index !== binding.index) return baseline();
    for (const {name,sha} of files) {
      if (!git.committed?.has(name.toLowerCase()) || initial.get(name)?.split(":")[1] !== sha) return baseline();
    }
    visible(target.workspace, files);
    if (project(target.workspace).identity !== target.identity || project(source.workspace).identity !== input.projectId ||
        JSON.stringify(query.get(id)) !== JSON.stringify(row)) return invalid();
    return {...target,base};
  } catch (error) {
    if (error instanceof AdmissionError) {
      if (error.code === "WORKTREE_STALE") return baseline();
      if (error.code.startsWith("STAGE_")) throw error;
    }
    return invalid();
  }
}
