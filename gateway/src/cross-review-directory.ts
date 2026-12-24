import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { AdmissionError } from "./collaboration.js";
import { insideDirectory } from "./command-spec.js";
import { safeMemoryRelative } from "./memory-export.js";
import { workspaceRelative } from "./workspace-protection.js";

type Material = { files: { path: string; text: string }[]; diff: string };
type Proof = { bytes: number; sha256: string };
type Expected = { diff: Proof; files: (Proof & { path: string })[] };
type Manifest<T> = Map<string, T | null>;
type Purpose = "review" | "repair";
const maxFiles = 100, maxBytes = 2 * 1024 * 1024, maxDiff = 256 * 1024;
const sha = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");
const identity = (stat: fs.BigIntStats) => [stat.dev, stat.ino, stat.birthtimeNs].join(":");
const version = (stat: fs.BigIntStats) => [identity(stat), stat.size, stat.ctimeNs, stat.mtimeNs, stat.nlink].join(":");
const noFollow = fs.constants.O_NOFOLLOW ?? 0;

function check(value: unknown): asserts value {
  if (!value) throw Error();
}

// Validate the whole layout before creating anything. Match every directory
// component as well as the leaf, even on case-sensitive test hosts.
function layout<T>(diff: T, files: { path: string; data: T }[], purpose: Purpose): Manifest<T> {
  const entries: Manifest<T> = new Map([["", null]]);
  const names = new Map<string, string>();
  function add(name: string, data: T | null) {
    const key = name.normalize("NFKC").toUpperCase();
    const known = names.get(key);
    if (known !== undefined) {
      check(known === name && data === null && entries.get(known) === null);
      return;
    }
    names.set(key, name);
    entries.set(name, data);
  }
  add("patch.diff", diff);
  for (const { path: relative, data } of files) {
    if (purpose === "repair") check(safeMemoryRelative(relative) === relative);
    check(relative === workspaceRelative(relative) && !/[\x7f\ud800-\udfff]/u.test(relative));
    const name = "files/" + relative;
    for (const part of relative.split("/")) {
      const normalized = part.normalize("NFKC");
      if (purpose === "repair") check(normalized !== "." && !normalized.includes("/") && safeMemoryRelative(normalized) === normalized);
      check(!/^(?:\.git|conin\$|conout\$|(?:com|lpt)[0-9])(?:\.|$)|~\d+(?:\.|$)/i.test(normalized));
    }
    for (let i = name.indexOf("/"); i >= 0; i = name.indexOf("/", i + 1)) add(name.slice(0, i), null);
    add(name, data);
  }
  return new Map([...entries].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
}

function manifest(material: Material, purpose: Purpose) {
  const repair = purpose === "repair";
  check(Array.isArray(material.files) && (!repair || material.files.length <= maxFiles));
  function utf8(text: string, limit: number) {
    check(typeof text === "string" && (!repair || (text.length <= limit && Buffer.byteLength(text) <= limit)) &&
      !/[\x00\ud800-\udfff]/u.test(text));
    return Buffer.from(text, "utf8");
  }
  const diff = utf8(material.diff, maxDiff);
  if (repair) check(diff.length > 0);
  let remaining = maxBytes;
  return layout(diff, material.files.map(({ path, text }) => {
    const data = utf8(text, remaining);
    remaining -= data.length;
    return { path, data };
  }), purpose);
}

function repairManifest(expected: Expected) {
  check(Array.isArray(expected.files) && expected.files.length <= maxFiles);
  function proof({ bytes, sha256 }: Proof, limit: number) {
    check(Number.isSafeInteger(bytes) && bytes >= 0 && bytes <= limit &&
      typeof sha256 === "string" && /^[0-9a-f]{64}$/.test(sha256));
    return { bytes, sha256 };
  }
  const diff = proof(expected.diff, maxDiff);
  check(diff.bytes > 0);
  let remaining = maxBytes;
  return layout(diff, expected.files.map(file => {
    const data = proof(file, remaining);
    remaining -= data.bytes;
    return { path: file.path, data };
  }), "repair");
}

function named(file: string, directory: boolean) {
  const stat = fs.lstatSync(file, { bigint: true });
  check(!stat.isSymbolicLink() && stat.ino !== 0n && fs.realpathSync.native(file) === file);
  check(directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1n);
  return stat;
}

function absolute(value: string) {
  check(path.isAbsolute(value) && !/^[\\/]{2}/.test(value) && !/(?:^|[\\/])\.{1,2}(?:[\\/]|$)/.test(value));
  if (process.platform === "win32") check(/^[a-z]:[\\/]/i.test(value));
  return path.resolve(value);
}

// Windows may legitimately spell the configured data directory with a short
// name. Check for junctions before expanding that spelling, then bind the
// canonical directory identity. Never walk upwards looking for writable space.
function anchor(input: string) {
  const value = absolute(input);
  for (let cursor = value;; cursor = path.dirname(cursor)) {
    const stat = fs.lstatSync(cursor);
    check(stat.isDirectory() && !stat.isSymbolicLink());
    if (cursor === path.dirname(cursor)) break;
  }
  const root = fs.realpathSync.native(value);
  return { root, id: identity(named(root, true)) };
}

function context(dbFile: string, source: string, workspace: string | null) {
  const db = absolute(dbFile);
  const file = fs.lstatSync(db, { throwIfNoEntry: false });
  check(!file || (file.isFile() && !file.isSymbolicLink() && file.nlink === 1));
  const parent = anchor(path.dirname(db)), project = anchor(source);
  const tree = workspace === null ? undefined : anchor(workspace);
  check(!insideDirectory(project.root, parent.root) && (!tree || !insideDirectory(tree.root, parent.root)));
  for (let dir = parent.root;; dir = path.dirname(dir)) {
    const has = (name: string) => !!fs.lstatSync(path.join(dir, name), { throwIfNoEntry: false });
    check(path.basename(dir).toLowerCase() !== ".git" && !has(".git") && !(has("HEAD") && has("objects") && has("refs")));
    if (dir === path.dirname(dir)) break;
  }
  return { parent, project, tree };
}

// Reject an invalid control directory before reserving an input identifier.
// Creation and verification still repeat these checks against live paths.
export function checkReviewLocation(dbFile: string, source: string, workspace: string) {
  try { check(context(dbFile, source, workspace).tree); }
  catch { throw new AdmissionError("CROSS_REVIEW_DIRECTORY", "请将任务库放在项目、工作树和 Git 仓库之外，再准备审查材料。"); }
}

function readFile(file: string, expected: Buffer | Proof, before: fs.BigIntStats) {
  const size = Buffer.isBuffer(expected) ? expected.length : expected.bytes;
  check(before.size === BigInt(size));
  const fd = fs.openSync(file, fs.constants.O_RDONLY | noFollow | (fs.constants.O_NONBLOCK ?? 0));
  try {
    check(version(fs.fstatSync(fd, { bigint: true })) === version(before) && version(named(file, false)) === version(before));
    // A file could grow after the size check. Bound the read by the screened input.
    const bytes = Buffer.alloc(size);
    for (let offset = 0; offset < bytes.length;) {
      const n = fs.readSync(fd, bytes, offset, bytes.length - offset, null);
      check(n > 0);
      offset += n;
    }
    check(fs.readSync(fd, Buffer.alloc(1), 0, 1, null) === 0);
    check(version(fs.fstatSync(fd, { bigint: true })) === version(before));
    const hash = sha(bytes);
    check(Buffer.isBuffer(expected) ? bytes.equals(expected) : hash === expected.sha256);
    return hash;
  } finally { fs.closeSync(fd); }
}

function inspect(dbFile: string, source: string, workspace: string | null, directory: string,
    entries: Manifest<Buffer | Proof>, purpose: Purpose,
    roots = context(dbFile, source, workspace), created?: Map<string, string>) {
  const name = path.basename(directory);
  check(directory === path.join(roots.parent.root, name) && name.startsWith("wb-" + purpose + "-") &&
    /^wb-(?:review|repair)-[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(name));
  if (purpose === "repair") check(!insideDirectory(directory, roots.project.root));
  else check(roots.tree);
  const observed = [];
  for (const [name, expected] of entries) {
    const file = path.join(directory, name);
    const before = named(file, expected === null);
    if (created) check(created.get(file) === identity(before));
    if (expected === null) {
      const dir = fs.opendirSync(file);
      try {
        check(version(named(file, true)) === version(before));
        for (let child = dir.readSync(); child; child = dir.readSync())
          check(entries.has(name ? name + "/" + child.name : child.name));
      } finally { dir.closeSync(); }
    }
    observed.push({ name, version: version(before), hash: expected === null ? null : readFile(file, expected, before) });
  }
  // Recheck names and versions after reading the whole tree. The saved digest
  // also distinguishes a byte-for-byte replacement between two separate reads.
  for (const item of observed) {
    check(version(named(path.join(directory, item.name), item.hash === null)) === item.version);
  }
  check(JSON.stringify(roots) === JSON.stringify(context(dbFile, source, workspace)));
  // Review input receipts retain the exact original hash format. A repair
  // copy must still verify after the user has discarded the old checkout.
  const bound = purpose === "repair" ? { parent: roots.parent, project: roots.project } : roots;
  return sha(JSON.stringify({ roots: bound, directory, observed }));
}

function create(dbFile: string, source: string, workspace: string, material: Material, purpose: Purpose) {
  try {
    const entries = manifest(material, purpose);
    const roots = context(dbFile, source, workspace);
    const { parent, project, tree } = roots;
    check(tree);
    if (purpose === "repair") check(!insideDirectory(project.root, tree.root) && !insideDirectory(tree.root, project.root));
    const directory = path.join(parent.root, "wb-" + purpose + "-" + randomUUID());
    const created = new Map([[parent.root, parent.id]]);
    for (const [name, data] of entries) {
      const file = path.join(directory, name), owner = path.dirname(file);
      check(identity(named(owner, true)) === created.get(owner));
      if (data === null) {
        fs.mkdirSync(file, { mode: 0o700 });
        created.set(file, identity(named(file, true)));
        continue;
      }
      const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | noFollow, 0o600);
      try {
        const id = identity(fs.fstatSync(fd, { bigint: true }));
        check(identity(named(owner, true)) === created.get(owner) && identity(named(file, false)) === id);
        fs.writeFileSync(fd, data);
        created.set(file, id);
      } finally { fs.closeSync(fd); }
    }
    return { directory, digest: inspect(dbFile, source, workspace, directory, entries, purpose, roots, created) };
  } catch {
    // Never clean up by pathname after a failed check. It may have been replaced.
    if (purpose === "repair") throw new AdmissionError("CROSS_REVIEW_REPAIR_DIRECTORY", "无法安全另存修复材料，请检查任务库位置、文件清单和大小。");
    throw new AdmissionError("CROSS_REVIEW_DIRECTORY", "无法安全创建独立审查目录，请检查任务库位置和输入路径。");
  }
}

export function createReviewDirectory(dbFile: string, source: string, workspace: string, material: Material) {
  return create(dbFile, source, workspace, material, "review");
}

export function verifyReviewDirectory(dbFile: string, source: string, workspace: string, directory: string, material: Material) {
  try { return inspect(dbFile, source, workspace, directory, manifest(material, "review"), "review"); }
  catch { throw new AdmissionError("CROSS_REVIEW_STALE", "独立审查目录或材料已变化，请重新核对。"); }
}

/** The coordinator supplies the screened patch and non-deleted deliverables only. */
export function createRepairDirectory(dbFile: string, source: string, workspace: string, material: Material) {
  return create(dbFile, source, workspace, material, "repair");
}

/** Compare the returned digest with the original receipt to detect identical-byte replacements. */
export function verifyRepairDirectory(dbFile: string, source: string, directory: string, expected: Expected) {
  try { return inspect(dbFile, source, null, directory, repairManifest(expected), "repair"); }
  catch { throw new AdmissionError("CROSS_REVIEW_REPAIR_STALE", "修复材料目录、清单或内容无法核实，请保留现场。"); }
}
