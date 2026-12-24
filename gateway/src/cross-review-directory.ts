import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { AdmissionError } from "./collaboration.js";
import { insideDirectory } from "./command-spec.js";
import { workspaceRelative } from "./workspace-protection.js";

type Material = { files: { path: string; text: string }[]; diff: string };
type Manifest = Map<string, Buffer | null>;
const sha = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");
const identity = (stat: fs.BigIntStats) => [stat.dev, stat.ino, stat.birthtimeNs].join(":");
const version = (stat: fs.BigIntStats) => [identity(stat), stat.size, stat.ctimeNs, stat.mtimeNs, stat.nlink].join(":");
const noFollow = fs.constants.O_NOFOLLOW ?? 0;

function check(value: unknown): asserts value {
  if (!value) throw Error();
}

// Validate the whole layout before creating anything. Match every directory
// component as well as the leaf, even on case-sensitive test hosts.
function manifest(material: Material): Manifest {
  check(Array.isArray(material.files));
  const entries: Manifest = new Map([["", null]]);
  const names = new Map<string, string>();
  function add(name: string, data: Buffer | null) {
    const key = name.normalize("NFKC").toUpperCase();
    const known = names.get(key);
    if (known !== undefined) {
      check(known === name && data === null && entries.get(known) === null);
      return;
    }
    names.set(key, name);
    entries.set(name, data);
  }
  function utf8(text: string) {
    check(typeof text === "string" && !/[\x00\ud800-\udfff]/u.test(text));
    return Buffer.from(text, "utf8");
  }
  add("patch.diff", utf8(material.diff));
  for (const { path: relative, text } of material.files) {
    check(relative === workspaceRelative(relative) && !/[\x7f\ud800-\udfff]/u.test(relative));
    const name = "files/" + relative;
    for (const part of relative.split("/")) {
      const normalized = part.normalize("NFKC");
      check(!/^(?:\.git|conin\$|conout\$|(?:com|lpt)[0-9])(?:\.|$)|~\d+(?:\.|$)/i.test(normalized));
    }
    for (let i = name.indexOf("/"); i >= 0; i = name.indexOf("/", i + 1)) add(name.slice(0, i), null);
    add(name, utf8(text));
  }
  return new Map([...entries].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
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

function context(dbFile: string, source: string, workspace: string) {
  const db = absolute(dbFile);
  const file = fs.lstatSync(db, { throwIfNoEntry: false });
  check(!file || (file.isFile() && !file.isSymbolicLink() && file.nlink === 1));
  const parent = anchor(path.dirname(db)), project = anchor(source), tree = anchor(workspace);
  check(!insideDirectory(project.root, parent.root) && !insideDirectory(tree.root, parent.root));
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
  try { context(dbFile, source, workspace); }
  catch { throw new AdmissionError("CROSS_REVIEW_DIRECTORY", "请将任务库放在项目、工作树和 Git 仓库之外，再准备审查材料。"); }
}

function readFile(file: string, expected: Buffer, before: fs.BigIntStats) {
  check(before.size === BigInt(expected.length));
  const fd = fs.openSync(file, fs.constants.O_RDONLY | noFollow | (fs.constants.O_NONBLOCK ?? 0));
  try {
    check(version(fs.fstatSync(fd, { bigint: true })) === version(before));
    // A file could grow after the size check. Bound the read by the screened input.
    const bytes = Buffer.alloc(expected.length);
    for (let offset = 0; offset < bytes.length;) {
      const n = fs.readSync(fd, bytes, offset, bytes.length - offset, null);
      check(n > 0);
      offset += n;
    }
    check(fs.readSync(fd, Buffer.alloc(1), 0, 1, null) === 0 && bytes.equals(expected));
    check(version(fs.fstatSync(fd, { bigint: true })) === version(before));
    return sha(bytes);
  } finally { fs.closeSync(fd); }
}

function inspect(dbFile: string, source: string, workspace: string, directory: string, entries: Manifest,
    roots = context(dbFile, source, workspace), created?: Map<string, string>) {
  check(directory === path.join(roots.parent.root, path.basename(directory)) &&
    /^wb-review-[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(path.basename(directory)));
  const observed = [];
  for (const [name, expected] of entries) {
    const file = path.join(directory, name);
    const before = named(file, expected === null);
    if (created) check(created.get(file) === identity(before));
    if (expected === null) {
      for (const child of fs.readdirSync(file)) check(entries.has(name ? name + "/" + child : child));
    }
    observed.push({ name, version: version(before), hash: expected === null ? null : readFile(file, expected, before) });
  }
  // Recheck names and versions after reading the whole tree. The saved digest
  // also distinguishes a byte-for-byte replacement between two separate reads.
  for (const item of observed) {
    check(version(named(path.join(directory, item.name), item.hash === null)) === item.version);
  }
  check(JSON.stringify(roots) === JSON.stringify(context(dbFile, source, workspace)));
  return sha(JSON.stringify({ roots, directory, observed }));
}

export function createReviewDirectory(dbFile: string, source: string, workspace: string, material: Material) {
  try {
    const entries = manifest(material);
    const roots = context(dbFile, source, workspace);
    const { parent } = roots;
    const directory = path.join(parent.root, "wb-review-" + randomUUID());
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
    return { directory, digest: inspect(dbFile, source, workspace, directory, entries, roots, created) };
  } catch {
    // Never clean up by pathname after a failed check. It may have been replaced.
    throw new AdmissionError("CROSS_REVIEW_DIRECTORY", "无法安全创建独立审查目录，请检查任务库位置和输入路径。");
  }
}

export function verifyReviewDirectory(dbFile: string, source: string, workspace: string, directory: string, material: Material) {
  try { return inspect(dbFile, source, workspace, directory, manifest(material)); }
  catch { throw new AdmissionError("CROSS_REVIEW_STALE", "独立审查目录或材料已变化，请重新核对。"); }
}
