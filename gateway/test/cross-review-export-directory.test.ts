import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import {
  createRepairDirectory, createReviewDirectory, verifyRepairDirectory, verifyReviewDirectory,
} from "../src/cross-review-directory.js";

const material = {
  diff: "diff --git a/src/订单.ts b/src/订单.ts\r\n+订单 📦\r\n",
  files: [{ path: "src/订单.ts", text: "export const label = '订单 📦';\r\n" }, { path: "src/sub/empty", text: "" }],
};
const invalid = { code: "CROSS_REVIEW_REPAIR_DIRECTORY" };
const stale = { code: "CROSS_REVIEW_REPAIR_STALE" };
const sha = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const proof = (text: string) => ({ bytes: Buffer.byteLength(text), sha256: sha(text) });
const expected = (input = material) => ({
  diff: proof(input.diff), files: input.files.map(({ path, text }) => ({ path, ...proof(text) })),
});

function fixture(t: TestContext) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "repair-export-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const project = path.join(root, "project"), tree = path.join(root, "tree"), state = path.join(root, "state");
  for (const dir of [project, tree, state]) fs.mkdirSync(dir);
  fs.mkdirSync(path.join(project, ".git"));
  fs.writeFileSync(path.join(tree, ".git"), "gitdir: synthetic\n");
  const db = path.join(state, "tasks.sqlite");
  fs.writeFileSync(db, "");
  const create = (input = material) => createRepairDirectory(db, project, tree, input);
  const verify = (directory: string, input = expected()) => verifyRepairDirectory(db, project, directory, input);
  return { root, project, tree, state, db, create, verify };
}

test("repair copies are exclusive, bounded to selected files and verifiable without the old checkout", t => {
  const { root, project, tree, state, create, verify } = fixture(t);
  fs.writeFileSync(path.join(tree, "context.md"), "Not a deliverable");
  const first = create(), second = create();
  const removal = { diff: "deleted file mode 100644\n-old\n", files: [] };
  const deleted = create(removal);
  assert.notEqual(first.directory, second.directory);
  assert.notEqual(first.digest, second.digest);
  assert.equal(path.dirname(first.directory), state);
  assert.match(path.basename(first.directory), /^wb-repair-[a-f0-9-]{36}$/);
  assert.deepEqual(fs.readdirSync(first.directory).sort(), ["files", "patch.diff"]);
  assert.deepEqual(fs.readdirSync(path.join(first.directory, "files")), ["src"]);
  assert.deepEqual(fs.readFileSync(path.join(first.directory, "patch.diff")), Buffer.from(material.diff));
  for (const file of material.files)
    assert.deepEqual(fs.readFileSync(path.join(first.directory, "files", file.path)), Buffer.from(file.text));
  assert.deepEqual(fs.readdirSync(deleted.directory), ["patch.diff"]);
  assert.deepEqual(fs.readdirSync(project), [".git"]);
  assert.deepEqual(fs.readdirSync(tree).sort(), [".git", "context.md"]);
  fs.renameSync(tree, path.join(root, "retired"));
  const manifest = expected();
  manifest.files.reverse();
  assert.equal(verify(first.directory, manifest), first.digest);
  assert.equal(verify(deleted.directory, expected(removal)), deleted.digest);
  assert.throws(create, invalid);
  fs.mkdirSync(tree);
  assert.equal(verify(second.directory), second.digest);
});

test("legacy review receipts retain the original digest and cannot be substituted for a repair", t => {
  const { project, state, db, tree, create, verify } = fixture(t);
  const { directory, digest } = createReviewDirectory(db, project, tree, material);
  const identity = (s: fs.BigIntStats) => [s.dev, s.ino, s.birthtimeNs].join(":");
  const anchor = (root: string) => ({ root, id: identity(fs.lstatSync(root, { bigint: true })) });
  const roots = { parent: anchor(state), project: anchor(project), tree: anchor(tree) };
  const observed = ["", "files", "files/src", "files/src/sub", "files/src/sub/empty", "files/src/订单.ts", "patch.diff"]
    .map(name => {
      const file = path.join(directory, name), s = fs.lstatSync(file, { bigint: true });
      const version = [identity(s), s.size, s.ctimeNs, s.mtimeNs, s.nlink].join(":");
      return { name, version, hash: s.isDirectory() ? null : sha(fs.readFileSync(file)) };
    });
  assert.equal(digest, sha(JSON.stringify({ roots, directory, observed })));
  assert.equal(verifyReviewDirectory(db, project, tree, directory, material), digest);
  assert.throws(() => verify(directory), stale);
  const repair = create();
  assert.throws(() => verifyReviewDirectory(db, project, tree, repair.directory, material), { code: "CROSS_REVIEW_STALE" });
});

test("proof binds the project, control parent, export directory and individual file identities", t => {
  const { root, state, project, create, verify } = fixture(t);
  const { directory, digest } = create();
  const patch = path.join(directory, "patch.diff");
  fs.renameSync(patch, path.join(root, "previous.patch"));
  fs.writeFileSync(patch, material.diff);
  let previous = verify(directory);
  assert.notEqual(previous, digest);
  for (const dir of [directory, state, project]) {
    const old = path.join(root, "old-" + path.basename(dir));
    fs.renameSync(dir, old);
    fs.mkdirSync(dir);
    for (const entry of fs.readdirSync(old)) fs.renameSync(path.join(old, entry), path.join(dir, entry));
    const current = verify(directory);
    assert.notEqual(current, previous);
    previous = current;
  }
});

test("paths, aliases, counts, UTF-8 byte limits and malformed proofs fail before opening file contents", t => {
  const { state, create, verify } = fixture(t);
  const diff = "x".repeat(256 * 1024), text = "é".repeat(1024 * 1024);
  const limit = { diff, files: Array.from({ length: 100 }, (_, i) => ({ path: "file-" + i, text: i ? "" : text })) };
  const { directory, digest } = create(limit);
  assert.equal(verify(directory, expected(limit)), digest);
  const before = fs.readdirSync(state);
  const reads = t.mock.method(fs, "openSync");
  for (const names of [["../outside"], ["C:/other"], ["dir\\name"], ["./part"], ["dir/.git/config"],
    ["bad/**"], ["x:stream"], ["a", "a/b"], ["a/b", "Ａ/c"], ["dir／outside"], ["COM¹"], ["src", "src"]]) {
    const bad = { diff: "patch", files: names.map(path => ({ path, text: "data" })) };
    assert.throws(() => create(bad), invalid);
    assert.throws(() => verify(directory, expected(bad)), stale);
  }
  for (const bad of [
    { diff: diff + "x", files: [] }, { diff, files: [...limit.files, { path: "extra", text: "" }] },
    { diff, files: [{ path: "a", text }, { path: "b", text: "x" }] },
  ]) {
    assert.throws(() => create(bad), invalid);
    assert.throws(() => verify(directory, expected(bad)), stale);
  }
  for (const bad of [NaN, -1, 1.5, Number.MAX_SAFE_INTEGER])
    assert.throws(() => verify(directory, { ...expected(), diff: { ...proof(diff), bytes: bad } }), stale);
  assert.throws(() => verify(directory, { ...expected(), diff: { ...proof(diff), sha256: "bad" } }), stale);
  assert.throws(() => create({ diff: "\ud800", files: [] }), invalid);
  assert.throws(() => create({ diff: "patch", files: [{ path: "a", text: "a\0b" }] }), invalid);
  assert.equal(reads.mock.callCount(), 0);
  reads.mock.restore();
  assert.deepEqual(fs.readdirSync(state), before);
});

test("reject changed content, extra entries, missing files, links and oversized on-disk copies", t => {
  const { root, create, verify } = fixture(t);
  const outside = path.join(root, "outside");
  fs.writeFileSync(outside, material.diff);
  for (const change of [
    (dir: string) => fs.writeFileSync(path.join(dir, "patch.diff"), material.diff.replace("+", "-")),
    (dir: string) => fs.mkdirSync(path.join(dir, "files", "extra")),
    (dir: string) => fs.writeFileSync(path.join(dir, "unlisted"), ""),
    (dir: string) => fs.renameSync(path.join(dir, "files/src/sub/empty"), path.join(root, "missing")),
    (dir: string) => {
      fs.renameSync(path.join(dir, "files"), path.join(root, "actual-files"));
      fs.symlinkSync(path.join(root, "actual-files"), path.join(dir, "files"), "junction");
    },
  ]) {
    const { directory } = create();
    change(directory);
    assert.throws(() => verify(directory), stale);
  }
  const big = create({ diff: "x", files: [] }), linked = create({ diff: material.diff, files: [] });
  fs.writeFileSync(path.join(big.directory, "patch.diff"), "xx");
  fs.unlinkSync(path.join(linked.directory, "patch.diff"));
  fs.linkSync(outside, path.join(linked.directory, "patch.diff"));
  const reads = t.mock.method(fs, "openSync");
  assert.throws(() => verify(big.directory, { diff: proof("x"), files: [] }), stale);
  assert.throws(() => verify(linked.directory, { diff: proof(material.diff), files: [] }), stale);
  assert.equal(reads.mock.callCount(), 0);
});

test("a repair cannot be relocated, mixed with the source, or created in a linked or Git control directory", t => {
  const { root, db, project, tree, state, create, verify } = fixture(t);
  const { directory } = create();
  assert.throws(() => verify(state + path.sep + "." + path.sep + path.basename(directory)), stale);
  assert.throws(() => createRepairDirectory(db, project, project, material), invalid);
  assert.throws(() => createRepairDirectory(path.join(tree, "db"), project, tree, material), invalid);
  assert.throws(() => createRepairDirectory(path.join(project, "db"), project, tree, material), invalid);
  const alias = path.join(root, "alias");
  fs.symlinkSync(state, alias, "junction");
  assert.throws(() => createRepairDirectory(path.join(alias, "db"), project, tree, material), invalid);
  fs.mkdirSync(path.join(state, ".git"));
  assert.throws(create, invalid);
  assert.throws(() => verify(directory), stale);
});
