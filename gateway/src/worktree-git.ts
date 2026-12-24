import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AdmissionError } from "./collaboration.js";
import { resolveWorkspaceRead, workspaceRelative } from "./workspace-protection.js";

export function refuse(code: string, message: string): never { throw new AdmissionError(code, message); }
export const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const key = (name: string) => name.replaceAll("\\", "/").toLowerCase();
const split = (text: string) => text.split("\0").filter(Boolean);
const limit = 256 * 1024;

type PreviewIndex = { index: string; objects: string; originalObjects: string };
function run(root: string, args: string[], options: { input?: Buffer; index?: PreviewIndex; config?: string[] } = {}) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name)));
  // Never inherit another repository/index or execute checkout hooks, diff
  // drivers or external filters on behalf of the local gateway.
  const result = spawnSync("git", ["--no-optional-locks", "--literal-pathspecs", "-C", root,
    "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "core.untrackedCache=false",
    "-c", "submodule.recurse=false", "-c", "core.quotePath=false", ...(options.config ?? []), ...args], {
    env: { ...env, GIT_TERMINAL_PROMPT: "0", GIT_NO_LAZY_FETCH: "1", ...(options.index ? {
      GIT_INDEX_FILE: options.index.index,
      GIT_OBJECT_DIRECTORY: options.index.objects,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: JSON.stringify(options.index.originalObjects),
    } : {}) },
    input: options.input, windowsHide: true, timeout: 60_000, maxBuffer: 16 * 1024 * 1024,
  });
  return result;
}

function git(root: string, args: string[], config: string[], index?: PreviewIndex, input?: Buffer): Buffer {
  const result = run(root, args, { config, index, input });
  if (result.error || result.status !== 0) refuse("WORKTREE_GIT", "Git " + args[0] + " failed. Check repository state, locks, permissions and Git availability.");
  return result.stdout;
}

function filters(root: string) {
  const result = run(root, ["config", "--name-only", "--get-regexp", "^filter\\..*\\.(smudge|clean|process|required)$"]);
  if (result.error || ![0, 1].includes(result.status!)) refuse("WORKTREE_GIT", "Cannot inspect Git filters.");
  return result.stdout.toString().split(/\r?\n/).filter(Boolean).flatMap(name => ["-c", name + (name.endsWith(".required") ? "=false" : "=")]);
}

function identity(file: string) {
  const stat = fs.lstatSync(file, { bigint: true });
  if (stat.isSymbolicLink() || !stat.isDirectory() || fs.realpathSync.native(file) !== file)
    refuse("WORKTREE_IDENTITY", "The managed directory was replaced or linked.");
  return String(stat.dev) + ":" + stat.ino;
}

export function repository(directory: string) {
  if (!path.isAbsolute(directory)) refuse("WORKTREE_ROOT", "Provide the absolute top-level Git directory.");
  const root = fs.realpathSync.native(directory);
  const [base, top, common] = git(root, ["rev-parse", "HEAD", "--show-toplevel", "--git-common-dir"], []).toString().trimEnd().split(/\r?\n/);
  if (!base || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(base) || !top || !common || fs.realpathSync.native(top) !== root)
    refuse("WORKTREE_ROOT", "Select a Git repository root with a committed HEAD.");
  const gitDir = fs.realpathSync.native(path.resolve(root, common));
  const branch = git(root, ["rev-parse", "--abbrev-ref", "HEAD"], []).toString().trim();
  return { root, base, branch, gitDir, rootId: identity(root), gitId: identity(gitDir) };
}
type Repo = ReturnType<typeof repository>;

function fileHash(file: string, eol?: "lf" | "crlf"): string | null {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile() || stat.nlink !== 1) refuse("WORKTREE_PATH", "Only regular, unlinked files can be transferred.");
  if (stat.size > 64 * 1024 * 1024) refuse("WORKTREE_LIMIT", "File exceeds 64 MiB.");
  let bytes = fs.readFileSync(file);
  if (eol && !bytes.includes(0)) {
    // latin1 is a reversible byte mapping, even for non-UTF-8 input.
    bytes = Buffer.from(bytes.toString("latin1").replace(/\r?\n/g, eol === "crlf" ? "\r\n" : "\n"), "latin1");
  }
  return (stat.mode & 0o111) + ":" + createHash("sha256").update(bytes).digest("hex");
}

// On Windows an untouched file can still have LF in its original checkout
// while a fresh worktree uses CRLF. Bind the original format once, without
// treating future line-ending changes or arbitrary dirty bytes as equivalent.
function sourceFiles(root: string, workspace: string, config: string[], baseline: ReturnType<typeof inventory>) {
  const entries = (dir: string) => new Map(split(git(dir, ["ls-files", "--eol", "-z"], config).toString()).map(line => {
    const tab = line.indexOf("\t");
    return [line.slice(tab + 1), /\bw\/(lf|crlf)\b/.exec(line.slice(0, tab))?.[1]];
  }));
  const source = entries(root), isolated = entries(workspace);
  return baseline.files.map(([file, hash]) => {
    const eol = source.get(file);
    if ((eol === "lf" || eol === "crlf") && isolated.get(file) && isolated.get(file) !== eol)
      return [file, fileHash(path.join(workspace, file), eol)!] as const;
    return [file, hash] as const;
  });
}

// Include ignored, untracked and empty directories in the discard confirmation.
// The Git index alone cannot describe what would disappear on removal.
function inventory(root: string) {
  const files = new Map<string, string>(), directories: string[] = [], seen = new Set<string>();
  let bytes = 0;
  function visit(dir: string) {
    for (const part of fs.readdirSync(dir).sort()) {
      if (dir === root && part === ".git") continue;
      const full = path.join(dir, part), relative = workspaceRelative(path.relative(root, full));
      const stat = fs.lstatSync(full);
      if (part.includes("\\") || key(part) === ".git" || seen.has(key(relative)) || stat.isSymbolicLink())
        refuse("WORKTREE_PATH", "Remove linked, nested Git or ambiguous paths from the isolated tree before retrying.");
      seen.add(key(relative));
      if (seen.size > 40_000 || (bytes += stat.size) > 512 * 1024 * 1024) refuse("WORKTREE_LIMIT", "Isolated workspace exceeds the inventory budget.");
      if (stat.isDirectory()) { directories.push(relative); visit(full); }
      else files.set(relative, fileHash(full)!);
    }
  }
  visit(root);
  return { files: [...files], directories };
}

function changedPaths(root: string, config: string[]) {
  return split(git(root, ["status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all", "--ignore-submodules=all"], config)
    .toString()).map(item => item.slice(3));
}
const dirty = (root: string, config: string[]) => changedPaths(root, config).map(key);
const staged = (dir: string, config: string[]) => digest(git(dir, ["ls-files", "--stage", "-z"], config).toString());

function committedFiles(repo: Repo, config: string[]) {
  const tree = split(git(repo.root, ["ls-tree", "-rzl", repo.base], config).toString());
  if (tree.some(line => !/^100(644|755) blob /.test(line))) refuse("WORKTREE_PATH", "Submodules and tracked links require manual isolation.");
  let bytes = 0;
  const names = new Set<string>();
  for (const line of tree) {
    const start = line.indexOf("\t"), file = workspaceRelative(line.slice(start + 1));
    const size = Number(line.slice(0, start).split(/\s+/).at(-1));
    if (names.has(key(file)) || file.includes("\uFFFD")) refuse("WORKTREE_PATH", "Ambiguous path in the committed tree.");
    names.add(key(file));
    if (!Number.isSafeInteger(size) || size > 64 * 1024 * 1024 || (bytes += size) > 512 * 1024 * 1024 || names.size > 40_000)
      refuse("WORKTREE_LIMIT", "Committed files exceed the isolated workspace budget.");
  }
  return names;
}

// Prediction must see exactly what createTree would check out, including
// staged deletions and excluding staged additions. Never prepare a tree/index.
export function readPreflightGit(repo: Repo, predict: boolean) {
  const config = filters(repo.root);
  return {
    committed: predict ? committedFiles(repo, config) : null,
    changes: changedPaths(repo.root, config),
    index: staged(repo.root, config),
  };
}

export function createTree(repo: Repo, directory: string) {
  const config = filters(repo.root);
  committedFiles(repo, config);
  const protectedPaths = dirty(repo.root, config);
  git(repo.root, ["worktree", "add", "--detach", directory, repo.base], config);
  const workspace = fs.realpathSync.native(directory);
  const baseline = inventory(workspace);
  const binding = { repo, workspace, workspaceId: identity(workspace), gitFile: fileHash(path.join(workspace, ".git")),
    index: staged(workspace, config), protectedPaths, files: baseline.files, sourceFiles: sourceFiles(repo.root, workspace, config, baseline) };
  verifyTree(binding);
  return binding;
}
export type TreeBinding = ReturnType<typeof createTree>;

export function verifyTree(binding: TreeBinding) {
  const { repo, workspace } = binding;
  if (identity(repo.root) !== repo.rootId || identity(repo.gitDir) !== repo.gitId || identity(workspace) !== binding.workspaceId ||
      fileHash(path.join(workspace, ".git")) !== binding.gitFile) refuse("WORKTREE_IDENTITY", "The repository or worktree identity changed.");
  const linked = repository(workspace);
  const admin = fs.realpathSync.native(git(workspace, ["rev-parse", "--absolute-git-dir"], []).toString().trimEnd());
  const back = fs.readFileSync(path.join(admin, "gitdir"), "utf8").trimEnd();
  if (linked.gitDir !== repo.gitDir || linked.branch !== "HEAD" || linked.base !== repo.base ||
      path.dirname(admin) !== path.join(repo.gitDir, "worktrees") ||
      fs.realpathSync.native(path.resolve(admin, back)) !== path.join(workspace, ".git"))
    refuse("WORKTREE_IDENTITY", "Keep the original detached HEAD and Git worktree registration.");
}

function sourceConflicts(binding: TreeBinding, names: string[], config: string[]) {
  const { repo } = binding, expected = new Map(binding.sourceFiles);
  const protectedPaths = new Set([...binding.protectedPaths, ...dirty(repo.root, config)]);
  return names.filter(name => {
    try {
      const target = resolveWorkspaceRead(repo.root, name);
      return protectedPaths.has(key(name)) || fileHash(target) !== (expected.get(name) ?? null);
    } catch { return true; }
  });
}

// A second checkout of the same HEAD can still acquire local changes between
// preparation and dispatch. Never use those files as a candidate's input.
export function assertCleanCandidate(binding: TreeBinding) {
  const current = new Map(inventory(binding.workspace).files);
  if (current.size !== binding.files.length || binding.files.some(([name, hash]) => current.get(name) !== hash) ||
      staged(binding.workspace, filters(binding.repo.root)) !== binding.index)
    refuse("WORKTREE_STALE", "派工前候选目录已有文件或暂存区变化，请核对原始基线。");
}

export function inspectTree(binding: TreeBinding) {
  verifyTree(binding);
  const { repo, workspace } = binding, config = filters(repo.root), source = repository(repo.root);
  if (source.gitDir !== repo.gitDir) refuse("WORKTREE_IDENTITY", "Original repository was replaced.");
  const snapshot = inventory(workspace);
  const before = new Map(binding.files), after = new Map(snapshot.files);
  const names = [...new Set([...before.keys(), ...after.keys()])].filter(name => before.get(name) !== after.get(name)).sort();
  const changes = names.map(file => ({ file, kind: !before.has(file) ? "added" : !after.has(file) ? "deleted" : "modified" }));
  const conflicts = new Set<string>();
  if (source.base !== repo.base || source.branch !== repo.branch) conflicts.add("SOURCE_HEAD_CHANGED");
  const indexDigest = staged(workspace, config);
  if (indexDigest !== binding.index) conflicts.add("ISOLATED_INDEX_CHANGED");
  const conflictFiles = sourceConflicts(binding, names, config);
  for (const name of conflictFiles) conflicts.add(name);

  // A private index exposes untracked additions without staging anything in
  // either real checkout. Refuse hidden or unrepresentable changes.
  let patch = Buffer.alloc(0) as Buffer, diffFiles: string[] = [];
  let diffIssue: "binary" | "limit" | "encoding" | "incomplete" | null = null;
  if (names.length) {
    // add -N can write an empty blob even with a private index. Keep that
    // object outside the shared repository too, reading originals as alternates.
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), "wb-preview-"));
    const index = { index: path.join(temp, "index"), objects: path.join(temp, "objects"), originalObjects: path.join(repo.gitDir, "objects") };
    const privateConfig = [...config, "-c", "core.splitIndex=false"];
    try {
      fs.mkdirSync(index.objects);
      git(workspace, ["read-tree", repo.base], privateConfig, index);
      git(workspace, ["add", "--intent-to-add", "--", "."], privateConfig, index);
      const args = ["diff", "--no-ext-diff", "--no-textconv", "--no-color", "--no-renames", "--ita-invisible-in-index",
        "--src-prefix=a/", "--dst-prefix=b/", "--full-index"];
      diffFiles = split(git(workspace, [...args, "--name-only", "-z", repo.base, "--"], privateConfig, index).toString());
      const result = run(workspace, [...args, "--binary", repo.base, "--"], { config: privateConfig, index });
      patch = result.stdout;
      if ((result.error as NodeJS.ErrnoException)?.code === "ENOBUFS" || patch?.length > limit) diffIssue = "limit";
      else if (result.error || result.status !== 0 || !patch.length || digest([...diffFiles].sort()) !== digest(names)) diffIssue = "incomplete";
      else if (patch.includes("\nGIT binary patch\n") || patch.includes(0)) diffIssue = "binary";
      else if (!Buffer.from(patch.toString()).equals(patch)) diffIssue = "encoding";
    } catch { diffIssue = "incomplete"; }
    finally { fs.rmSync(temp, { recursive: true, force: true, maxRetries: 3 }); }
  }
  if (diffIssue) { conflicts.add("INCOMPLETE_TEXT_DIFF"); patch = Buffer.alloc(0); diffFiles = []; }
  if (!conflicts.size && patch.length && run(repo.root, ["apply", "--check", "--whitespace=nowarn", "-"], { config, input: patch }).status !== 0)
    conflicts.add("PATCH_CONFLICT");
  const fingerprint = digest({ snapshot, source, indexDigest, patch: createHash("sha256").update(patch).digest("hex"), conflicts: [...conflicts] });
  return { changes, conflicts: [...conflicts], conflictFiles, diff: patch.toString(), diffFiles, diffIssue, fingerprint, filesDigest: digest(snapshot), indexDigest, config };
}

export function applyTree(binding: TreeBinding, preview: ReturnType<typeof inspectTree>) {
  // Git can apply a hunk despite an unrelated edit elsewhere in the same
  // file. Check the entire destination again after claiming the decision.
  verifyTree(binding);
  if (preview.conflicts.length || preview.diffIssue || !preview.diff ||
      digest(repository(binding.repo.root)) !== digest(binding.repo) || digest(inventory(binding.workspace)) !== preview.filesDigest ||
      staged(binding.workspace, preview.config) !== binding.index ||
      sourceConflicts(binding, preview.changes.map(change => change.file), preview.config).length)
    refuse("WORKTREE_STALE", "Repository or isolated files changed during the decision.");
  git(binding.repo.root, ["apply", "--whitespace=nowarn", "-"], preview.config, undefined, Buffer.from(preview.diff));
}
// Windows can release Git's registration before the last directory handle
// closes. A process exit can also leave a receipt after Git finished removal.
// Only reconcile the exact old checkout. Never prune unrelated registrations
// or recursively remove anything when the linked .git pointer is gone.
function reconcileRemoved(binding: TreeBinding): boolean {
  const { workspace, workspaceId, repo } = binding;
  const stat = fs.lstatSync(workspace, { throwIfNoEntry: false });
  if (stat && identity(workspace) !== workspaceId) refuse("WORKTREE_IDENTITY", "The isolated directory has been replaced.");
  if (stat && fs.lstatSync(path.join(workspace, ".git"), { throwIfNoEntry: false })) return false;
  const source = repository(repo.root);
  if (source.rootId !== repo.rootId || source.gitDir !== repo.gitDir || source.gitId !== repo.gitId)
    refuse("WORKTREE_IDENTITY", "Cannot confirm the original repository.");
  const entries = split(git(repo.root, ["worktree", "list", "--porcelain", "-z"], []).toString())
    .filter(line => line.startsWith("worktree ")).map(line => line.slice("worktree ".length));
  if (!entries.length || entries.some(entry => key(path.resolve(entry)) === key(workspace)))
    refuse("WORKTREE_REGISTERED", "Git still has a registration for this directory.");
  if (stat) {
    if (fs.readdirSync(workspace).length || identity(workspace) !== workspaceId)
      refuse("WORKTREE_STALE", "Unregistered directory contains new files or belongs to another checkout.");
    fs.rmdirSync(workspace);
  }
  return true;
}

export function removeTree(binding: TreeBinding, fingerprint: string, indexDigest = binding.index) {
  if (reconcileRemoved(binding)) return;
  verifyTree(binding);
  const config = filters(binding.repo.root);
  if (digest(inventory(binding.workspace)) !== fingerprint || staged(binding.workspace, config) !== indexDigest)
    refuse("WORKTREE_STALE", "The isolated files or index changed during cleanup.");
  try {
    git(binding.repo.root, ["worktree", "remove", "--force", "--", binding.workspace], config);
  } catch (error) {
    if (!reconcileRemoved(binding)) throw error;
  }
}
