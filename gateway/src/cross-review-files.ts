import { isUtf8 } from "node:buffer";
import fs from "node:fs";
import path from "node:path";
import { AdmissionError } from "./collaboration.js";
import { scrubText } from "./delivery-export.js";
import { safeMemoryPath, safeMemoryRelative } from "./memory-export.js";
import { resolveWorkspaceRead } from "./workspace-protection.js";
import type { inspectTree } from "./worktree-git.js";

type Tree = ReturnType<typeof inspectTree>;
type Material = { files: { path: string; text: string }[]; diff: string };
const maxBytes = 2 * 1024 * 1024, maxPatch = 256 * 1024;
function unsafe(): never {
  throw new AdmissionError("CROSS_REVIEW_UNSAFE", "审查输入无法安全核对，请检查文件、差异和敏感信息。");
}
function limit(): never {
  throw new AdmissionError("CROSS_REVIEW_LIMIT", "审查输入超过文件数或字节上限，请缩小范围。");
}

// Check the complete material before handing any bytes to the caller. Never
// redact in place: even a one-character change makes the review inapplicable.
function inspectText(text: string) {
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\ufffd\p{Cs}]/u.test(text)) unsafe();
  const scan = text.normalize("NFKC").replace(/\p{Cf}/gu, "");
  if (scrubText(scan).redacted ||
      /(?:口令|密[码碼钥鑰匙]|私[钥鑰]|令牌|凭[据证]|憑[據證]|授[权權][码碼])/u.test(scan) ||
      /(?:secret|token|passwd|password|credentials?|cookie|authorization|(?:api|access|private|session)[ _-]?key(?:[ _-]?id)?)["'\x60]?\s*[:=]/i.test(scan) ||
      /\b[a-z][a-z0-9+.-]{0,31}:\/\/[^/\s:@]+:[^/\s@]+@/i.test(scan)) unsafe();
}

function checkPatch(tree: Tree) {
  if (tree.diffIssue === "limit" || Buffer.byteLength(tree.diff) > maxPatch) limit();
  if (tree.diffIssue !== null || tree.conflicts.length || tree.conflictFiles.length || !tree.changes.length ||
      !tree.diff.trim() || tree.diffFiles.length !== tree.changes.length ||
      /^(?:GIT binary patch|Binary files .* differ)\r?$/m.test(tree.diff)) unsafe();
  const headers = tree.diff.split("\n").filter(line => line.startsWith("diff --git "));
  if (headers.length !== tree.diffFiles.length ||
      tree.diffFiles.some((name, i) => headers[i] !== "diff --git a/" + name + " b/" + name)) unsafe();
  // Scan old lines and context too. Deleted secrets can survive in the
  // patch even if the current file has been removed or rewritten.
  inspectText(tree.diff);
}

function location(root: string, name: string) {
  const file = resolveWorkspaceRead(root, name);
  if (file !== path.join(root, name)) unsafe();
  return file;
}

function same(a: fs.BigIntStats, b: fs.BigIntStats) {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.nlink === b.nlink &&
    a.ctimeNs === b.ctimeNs && a.mtimeNs === b.mtimeNs;
}

function read(root: string, name: string, remaining: number) {
  if (safeMemoryPath(root, name) !== name) unsafe();
  const file = location(root, name);
  const before = fs.lstatSync(file, { bigint: true });
  if (!before.isFile() || before.nlink !== 1n) unsafe();
  if (before.size > BigInt(remaining)) limit();
  const bytes = Buffer.alloc(Number(before.size));
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    if (!same(before, fs.fstatSync(fd, { bigint: true }))) unsafe();
    for (let offset = 0; offset < bytes.length;) {
      const n = fs.readSync(fd, bytes, offset, bytes.length - offset, null);
      if (!n) unsafe();
      offset += n;
    }
    if (fs.readSync(fd, Buffer.alloc(1), 0, 1, null) || !same(before, fs.fstatSync(fd, { bigint: true }))) unsafe();
  } finally { fs.closeSync(fd); }
  if (!isUtf8(bytes)) unsafe();
  const text = bytes.toString("utf8");
  inspectText(text);
  return { text, before, size: bytes.length };
}

function collect(workspace: string, tree: Tree, context: string[]): Material {
  if (!Array.isArray(context) || !path.isAbsolute(workspace) || /^[\\/]{2}/.test(workspace) ||
      /(?:^|[\\/])\.{1,2}(?:[\\/]|$)/.test(workspace)) unsafe();
  if (context.length > 16) limit();
  checkPatch(tree);
  for (let part = path.resolve(workspace);; part = path.dirname(part)) {
    if (fs.lstatSync(part).isSymbolicLink()) unsafe();
    if (part === path.dirname(part)) break;
  }
  const root = fs.realpathSync.native(workspace), original = fs.lstatSync(root, { bigint: true });
  if (!original.isDirectory()) unsafe();
  const seen = new Map<string, string | null>(), changed = new Set(tree.diffFiles);
  const sources: string[] = [], deleted: string[] = [];
  function checkName(name: string) {
    if (name === "." || safeMemoryRelative(name) !== name) unsafe();
    // A case-sensitive source may still be copied to a Windows directory.
    // Reject device and short names, and conflicting ancestor spellings too.
    for (const part of name.split("/")) {
      if (/^(?:\.(?:azure|kube|docker|pypirc|m2)|node_modules|conin\$|conout\$|(?:com|lpt)[0-9])(?:[.\-_]|$)|~\d+(?:\.|$)/i
        .test(part.normalize("NFKC"))) unsafe();
    }
    for (let i = name.indexOf("/"); i >= 0; i = name.indexOf("/", i + 1)) {
      const dir = name.slice(0, i), key = dir.normalize("NFKC").toUpperCase();
      if (seen.has(key) && seen.get(key) !== dir) unsafe();
      seen.set(key, dir);
    }
    const key = name.normalize("NFKC").toUpperCase();
    if (seen.has(key)) unsafe();
    seen.set(key, null);
  }
  for (const { file, kind } of tree.changes) {
    checkName(file);
    if (!changed.delete(file)) unsafe();
    if (kind === "deleted") deleted.push(file);
    else if (kind === "added" || kind === "modified") sources.push(file);
    else unsafe();
  }
  if (changed.size) unsafe();
  for (const name of context) { checkName(name); sources.push(name); }

  let remaining = maxBytes;
  const files = sources.map(name => {
    const { text, before, size } = read(root, name, remaining);
    remaining -= size;
    return { path: name, text, before };
  });
  // Detect a replacement while reading a later file. Never fall back to
  // the business repository, even for a deleted path.
  for (const { path: name, before } of files)
    if (!same(before, fs.lstatSync(location(root, name), { bigint: true }))) unsafe();
  for (const name of deleted)
    if (fs.lstatSync(location(root, name), { throwIfNoEntry: false })) unsafe();
  if (fs.realpathSync.native(workspace) !== root || !same(original, fs.lstatSync(root, { bigint: true }))) unsafe();
  return { files: files.map(({ path, text }) => ({ path, text })), diff: tree.diff };
}

export function reviewFiles(workspace: string, tree: Tree, context: string[]): Material {
  try { return collect(workspace, tree, context); }
  catch (error) {
    if (error instanceof AdmissionError && error.code === "CROSS_REVIEW_LIMIT") limit();
    return unsafe();
  }
}
