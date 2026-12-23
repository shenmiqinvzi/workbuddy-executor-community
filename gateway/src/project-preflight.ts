import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { insideDirectory, panelChecks, parseCommandSpec } from "./command-spec.js";
import { checkTemplateScope, mapIsolatedChecks, type DesktopIsolation } from "./desktop-isolation-checks.js";
import type { PreflightCheck } from "./dispatch-preflight-types.js";
import { validateTaskScope } from "./task-contract.js";
import { digest, readPreflightGit, refuse, repository } from "./worktree-git.js";
import { resolveWorkspaceRead } from "./workspace-protection.js";

interface ProjectInput {
  workspace: string;
  checks: readonly string[];
  allowedChanges: readonly string[];
  permittedMetadata?: readonly string[];
  isolation?: DesktopIsolation | null;
  predictIsolation?: boolean;
}

const key = (relative: string) => relative.split(path.sep).join("/").toLowerCase();
const codeOf = (error: unknown) => (error as { code?: string })?.code;
const sample = (names: string[]) => names.slice(0, 6).map(name => name.slice(0, 120)).join("、") + (names.length > 6 ? "…" : "");

function directoryId(root: string) {
  const stat = fs.lstatSync(root, { bigint: true });
  if (!path.isAbsolute(root) || !stat.isDirectory() || fs.realpathSync.native(root) !== root) throw Error();
  // A missing input restored byte-for-byte in the same directory can pass a
  // fresh review. Directory timestamps alone cannot distinguish that repair
  // from a changed layout. Keep the scan bounded and never follow entries.
  const names: string[] = [];
  const dir = fs.opendirSync(root);
  try {
    for (let entry; (entry = dir.readSync());) {
      if (names.length >= 40_000) refuse("SCOPE_SCAN_LIMIT", "目录条目超出预检上限。");
      names.push((entry.isFile() ? "f:" : entry.isDirectory() ? "d:" : "x:") + entry.name);
    }
  } finally { dir.closeSync(); }
  return [root, String(stat.dev), String(stat.ino), digest(names.sort())];
}

// A changed input invalidates even a preview of a non-Git project. Read only
// declared files, once each, within the same size budget as workspace checks.
function inputReader() {
  const files = new Map<string, string>();
  let remaining = 512 * 1024 * 1024;
  return (file: string) => {
    if (files.has(file)) return files.get(file)!;
    const stat = fs.lstatSync(file, { bigint: true });
    if (!stat.isFile() || stat.nlink !== 1n) throw Error();
    if (stat.size > 64n * 1024n * 1024n || (remaining -= Number(stat.size)) < 0)
      refuse("SCOPE_SCAN_LIMIT", "检查输入超过单文件 64 MiB 或合计 512 MiB 上限。");
    const fd = fs.openSync(file, "r");
    try {
      const verify = () => {
        const actual = fs.fstatSync(fd, { bigint: true });
        if (stat.dev !== actual.dev || stat.ino !== actual.ino || stat.size !== actual.size ||
            stat.nlink !== actual.nlink || stat.ctimeNs !== actual.ctimeNs) throw Error();
      };
      verify();
      const hash = createHash("sha256");
      const bytes = Buffer.allocUnsafe(65536);
      for (let left = Number(stat.size); left > 0;) {
        const count = fs.readSync(fd, bytes, 0, Math.min(left, bytes.length), null);
        if (!count) throw Error();
        hash.update(bytes.subarray(0, count));
        left -= count;
      }
      verify();
      const fingerprint = hash.digest("hex");
      files.set(file, fingerprint);
      return fingerprint;
    } finally { fs.closeSync(fd); }
  };
}

export function inspectProject(input: ProjectInput): { checks: PreflightCheck[]; fingerprint: string } {
  const tree = input.isolation;
  const predict = !tree && input.predictIsolation === true;
  const isolated = Boolean(tree || predict);
  const source = tree?.source ?? input.workspace, workspace = tree?.workspace ?? source;
  const checks: PreflightCheck[] = [];
  const facts: unknown[] = [source, workspace, tree?.base, predict];
  const add = (code: string, status: PreflightCheck["status"], source: string, message: string, next = "", required = true) =>
    checks.push({ code, status, source, message, next, required });
  const finish = () => ({ checks, fingerprint: digest([facts, checks]) });
  const location = predict ? "隔离预测" : tree ? "隔离目录" : "项目目录";
  try {
    if ((input.workspace !== source && input.workspace !== workspace) || (tree && source === workspace)) throw Error();
    facts.push(directoryId(source), tree && directoryId(workspace));
    add("PROJECT_DIRECTORY", "ready", location, "已核对目录身份。");
  } catch {
    add("PROJECT_DIRECTORY", "blocked", location, "项目或隔离目录不可用、经过链接或与选择不符。", "重新选择真实项目目录并核对隔离任务。");
    return finish();
  }

  let committed: Set<string> | null = null;
  const directories = new Set([""]);
  if (!isolated && !fs.existsSync(path.join(source, ".git"))) {
    add("GIT_BASELINE", "unknown", "Git", "当前目录没有独立 Git 基线，可直接派工。", "需要隔离时请选择已有提交的仓库根目录。", false);
  } else {
    try {
      const repo = repository(source);
      facts.push(repo);
      if (tree) {
        const actual = repository(workspace);
        facts.push(actual);
        if (repo.base !== tree.base || actual.base !== tree.base || actual.branch !== "HEAD" || actual.gitId !== repo.gitId)
          refuse("WORKTREE_STALE", "原项目或隔离目录的提交与创建时不一致。");
      }
      const git = readPreflightGit(repo, predict);
      facts.push(git.index, git.changes);
      committed = git.committed;
      if (committed) for (const file of committed) {
        for (let i = file.indexOf("/"); i >= 0; i = file.indexOf("/", i + 1)) directories.add(file.slice(0, i));
      }
      add("GIT_BASELINE", "ready", "Git", location + "基线 " + repo.branch + " · " + repo.base, "", isolated);
      if (git.changes.length) {
        add("LOCAL_CHANGES", "warning", "Git", "本地有 " + git.changes.length + " 项未提交改动" +
          (isolated ? "，不会带入隔离目录。" : "，派工时保留原有改动。") + sample(git.changes), "核对这些文件是否影响本次任务。", false);
      } else add("LOCAL_CHANGES", "ready", "Git", "未发现暂存、未暂存或未跟踪改动。", "", false);
    } catch (error) {
      const code = codeOf(error);
      const reason = ["WORKTREE_STALE", "WORKTREE_LIMIT", "WORKTREE_PATH"].includes(code ?? "");
      add(reason ? code! : "GIT_BASELINE", isolated ? "blocked" : "unknown", "Git",
        reason ? (error as Error).message : "无法核对 Git 提交、工作树或本地改动。",
        "检查 Git 可用性、仓库根目录、提交和隔离任务的原始基线。", isolated);
    }
  }

  if (isolated) {
    const absent = ["node_modules", ".venv", "venv", "vendor"].filter(name =>
      fs.lstatSync(path.join(source, name), { throwIfNoEntry: false }) &&
      (predict ? !directories.has(name) : !fs.lstatSync(path.join(workspace, name), { throwIfNoEntry: false })));
    if (absent.length) add("LOCAL_DEPENDENCIES", "warning", location, "本地依赖目录未带入 " + absent.join("、") + "。",
      "核对检查所需的依赖，预检不会自动安装。", false);
  }

  const scope = validateTaskScope({ allowedChanges: input.allowedChanges, permittedMetadata: input.permittedMetadata ?? [] });
  if (!scope.ok) {
    add("SCOPE_PATH_INVALID", "blocked", "修改范围", scope.rejection.message, "填写工作区相对路径，目录以 /** 结尾。");
  } else {
    facts.push(scope.scope);
    for (const entry of [...scope.scope.allowedChanges, ...scope.scope.permittedMetadata]) {
      try {
        checkTemplateScope(workspace, { allowedChanges: [entry], permittedMetadata: [] });
        const file = resolveWorkspaceRead(workspace, entry.replace(/\/\*\*$/, ""));
        const stat = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
        facts.push([entry, stat && [String(stat.ino), String(stat.mtimeNs), String(stat.size)]]);
      } catch {
        add("SCOPE_PATH_INVALID", "blocked", "修改范围", "无法使用范围「" + entry + "」。", "核对链接、目录类型、越界路径和 Git 控制文件。");
      }
    }
  }

  const hashFile = inputReader();
  for (const [index, row] of panelChecks(input.checks).entries()) {
    if (row.kind === "semantic") { facts.push(row); continue; }
    const label = "第 " + (index + 1) + " 项检查";
    const format = parseCommandSpec(row.definition, { position: label, workspaceRoot: tree ? null : workspace });
    if (!format.ok) {
      add(format.rejection.code, "blocked", label, format.rejection.position + " · " + format.rejection.reason,
        "核对 executable、args、cwd、timeoutSeconds 和非空 inputs 五个字段。");
      continue;
    }
    const missing = isolated ? "WORKTREE_INPUT_MISSING" : "CHECK_INPUT_MISSING";
    const invalid = isolated ? "WORKTREE_PATH" : "COMMAND_SPEC_PATH";
    let field = "命令路径";
    try {
      const mapped = tree ? mapIsolatedChecks(tree, [row])[0]! : row;
      const parsed = parseCommandSpec(mapped.definition, { workspaceRoot: workspace });
      if (!parsed.ok) refuse(parsed.rejection.code, parsed.rejection.reason);
      const spec = parsed.spec;
      facts.push(spec);
      const verify = (file: string, kind: "cwd" | "input" | "arg" | "program") => {
        if (!insideDirectory(workspace, file)) throw Error();
        const target = resolveWorkspaceRead(workspace, file);
        const relative = key(path.relative(workspace, target));
        if (relative.split("/").includes(".git")) throw Error();
        if (committed) {
          if ((kind !== "cwd" && committed.has(relative)) || ((kind === "cwd" || kind === "arg") && directories.has(relative))) return;
          refuse(missing, field + " 不在当前提交中，隔离目录不会包含 " + relative + "。");
        }
        const stat = fs.lstatSync(target, { throwIfNoEntry: false });
        if (!stat || !(kind !== "cwd" && stat.isFile() || (kind === "cwd" || kind === "arg") && stat.isDirectory()))
          refuse(missing, field + " 在当前目录中缺失或类型不符，路径为 " + relative + "。");
        facts.push([target, stat.isFile() ? hashFile(target) : directoryId(target)]);
      };
      field = "工作目录";
      verify(spec.cwd, "cwd");
      field = "程序";
      if (insideDirectory(workspace, spec.executable)) verify(spec.executable, "program");
      else {
        const stat = fs.statSync(spec.executable, { bigint: true, throwIfNoEntry: false });
        if (!stat?.isFile()) refuse(missing, "检查程序不存在或类型不符。");
        const actual = fs.realpathSync.native(spec.executable);
        if (insideDirectory(source, actual) || insideDirectory(workspace, actual)) throw Error();
        facts.push([actual, String(stat.ino), String(stat.size), String(stat.mtimeNs)]);
      }
      for (const [i, file] of spec.inputs!.entries()) {
        field = "输入文件 inputs[" + i + "]";
        verify(path.isAbsolute(file) ? file : path.resolve(spec.cwd, file), "input");
      }
      for (const [i, arg] of spec.args.entries()) {
        field = "程序参数 args[" + i + "]";
        const value = arg.replace(/^--?[\w.-]+=/, "");
        if (path.isAbsolute(value)) verify(value, "arg");
        // A relative argument might be an output, so check its existing
        // ancestors without requiring it to exist. Don't parse scripts/URLs.
        else if (/^[\p{L}\p{N}_.@ +\-/\\]+$/u.test(value) && /[\\/]/.test(value)) {
          if (value.split(/[\\/]/).some(segment => segment === ".." || segment.toLowerCase() === ".git")) throw Error();
          resolveWorkspaceRead(workspace, path.resolve(spec.cwd, value));
        }
      }
      add("CHECK_COMMAND", "ready", label, location + "中的命令格式与声明的输入路径已核对。");
    } catch (error) {
      const code = codeOf(error);
      const specific = code === missing || code === "SCOPE_SCAN_LIMIT";
      add(specific ? code! : invalid, "blocked", label, specific ? (error as Error).message :
        field + " 无法核对，可能越界、含链接或指向 Git 控制文件。", "核对工作目录、输入文件和依赖，修复后重新预检。");
    }
  }
  return finish();
}
