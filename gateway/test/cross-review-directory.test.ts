import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { createReviewDirectory, verifyReviewDirectory } from "../src/cross-review-directory.js";

const material = {
  files: [{ path: "src/订单.ts", text: "export const title = '订单 📦';\r\n" }, { path: "src/sub/empty", text: "" }],
  diff: "diff --git a/src/订单.ts b/src/订单.ts\n+订单 📦\n",
};
const invalid = { code: "CROSS_REVIEW_DIRECTORY" };
const stale = { code: "CROSS_REVIEW_STALE" };

function fixture(t: TestContext) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "cross-review-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const project = path.join(root, "project"), tree = path.join(root, "tree"), state = path.join(root, "state");
  for (const dir of [project, tree, state]) fs.mkdirSync(dir);
  fs.mkdirSync(path.join(project, ".git"));
  fs.writeFileSync(path.join(tree, ".git"), "gitdir: elsewhere\n");
  const db = path.join(state, "tasks.sqlite");
  fs.writeFileSync(db, "");
  const create = (input = material) => createReviewDirectory(db, project, tree, input);
  const verify = (directory: string, input = material) => verifyReviewDirectory(db, project, tree, directory, input);
  return { root, project, tree, state, db, create, verify };
}

test("unique review roots contain exactly the UTF-8 material and verify independently of input order", t => {
  const { state, project, tree, create, verify } = fixture(t);
  const one = create(), two = create();
  assert.equal(path.dirname(one.directory), state);
  assert.notEqual(one.directory, two.directory);
  assert.match(one.digest, /^[a-f\d]{64}$/);
  assert.notEqual(one.digest, two.digest);
  assert.deepEqual(fs.readdirSync(one.directory).sort(), ["files", "patch.diff"]);
  for (const file of material.files) {
    const name = path.join(one.directory, "files", file.path);
    assert.deepEqual(fs.readFileSync(name), Buffer.from(file.text));
    if (process.platform !== "win32") assert.equal(fs.statSync(name).mode & 0o077, 0);
  }
  if (process.platform !== "win32") assert.equal(fs.statSync(one.directory).mode & 0o077, 0);
  assert.deepEqual(fs.readFileSync(path.join(one.directory, "patch.diff")), Buffer.from(material.diff));
  assert.equal(verify(one.directory, { ...material, files: [...material.files].reverse() }), one.digest);
  assert.equal(verify(two.directory), two.digest);
  assert.deepEqual(fs.readdirSync(project), [".git"]);
  assert.deepEqual(fs.readdirSync(tree), [".git"]);
});

test("a deletion-only review has no empty files directory", t => {
  const { create, verify } = fixture(t);
  const input = { files: [], diff: "deleted file mode 100644\n-old\n" };
  const { directory, digest } = create(input);
  assert.deepEqual(fs.readdirSync(directory), ["patch.diff"]);
  assert.equal(verify(directory, input), digest);
  assert.throws(() => verify(directory), stale);
});

test("invalid paths, ambiguous names and malformed text fail before any writes", t => {
  const { state, create } = fixture(t);
  for (const names of [
    [""], ["../outside"], ["C:/outside"], ["//host/share"], ["/root"], ["dir\\name"], ["dir//name"],
    ["./dir"], ["a/../b"], ["dir/.Git/config"], ["git~1/config"], ["data:stream"], ["a."], ["dir /file"],
    ["AUX.txt"], ["CONOUT$"], ["COM¹"], ["a\ud800"], ["a", "a"], ["a", "a/file"], ["a/file", "A/other"],
    ["é", "e\u0301"], ["a", "Ａ"],
  ]) {
    const files = names.map(name => ({ path: name, text: "secret" }));
    assert.throws(() => create({ files, diff: "" }), invalid, JSON.stringify(names));
  }
  for (const text of ["bad\0bytes", "bad\ud800"]) {
    assert.throws(() => create({ files: [{ path: "a", text }], diff: "" }), invalid);
    assert.throws(() => create({ files: [], diff: text }), invalid);
  }
  assert.deepEqual(fs.readdirSync(state), ["tasks.sqlite"]);
});

test("reject project or tree overlap, enclosing Git metadata, linked parents and linked databases", t => {
  const { root, state, project, tree, db } = fixture(t);
  const attempt = (file: string) => createReviewDirectory(file, project, tree, material);
  for (const dir of [project, tree]) {
    const nested = path.join(dir, "nested");
    fs.mkdirSync(nested);
    assert.throws(() => attempt(path.join(nested, "db")), invalid);
    assert.deepEqual(fs.readdirSync(nested), []);
  }
  const alias = path.join(root, "state-alias");
  fs.symlinkSync(state, alias, "junction");
  assert.throws(() => attempt(path.join(alias, "db")), invalid);
  fs.linkSync(db, path.join(root, "db-link"));
  assert.throws(() => attempt(db), invalid);
  for (const name of ["repo", "linked-worktree", "bare"]) {
    const repo = path.join(root, name), sub = path.join(repo, "sub");
    fs.mkdirSync(sub, { recursive: true });
    if (name === "repo") fs.mkdirSync(path.join(repo, ".git"));
    else if (name === "linked-worktree") fs.writeFileSync(path.join(repo, ".git"), "gitdir: elsewhere\n");
    else {
      fs.writeFileSync(path.join(repo, "HEAD"), "");
      for (const part of ["refs", "objects"]) fs.mkdirSync(path.join(repo, part));
    }
    assert.throws(() => attempt(path.join(sub, "db")), invalid);
    assert.deepEqual(fs.readdirSync(sub), []);
  }
  assert.deepEqual(fs.readdirSync(state), ["tasks.sqlite"]);
});

test("a pre-empted destination survives a failed create without overwrite or recursive cleanup", t => {
  const { state, create } = fixture(t);
  const mkdir = fs.mkdirSync;
  let occupied = "";
  const interception = t.mock.method(fs, "mkdirSync", (dir: fs.PathLike, options?: fs.MakeDirectoryOptions) => {
    const result = mkdir(dir, options);
    if (typeof dir === "string" && path.dirname(dir) === state) {
      occupied = path.join(dir, "patch.diff");
      fs.writeFileSync(occupied, "another writer", { flag: "wx" });
    }
    return result;
  });
  assert.throws(() => create({ files: [], diff: "my diff" }), invalid);
  interception.mock.restore();
  assert.equal(fs.readFileSync(occupied, "utf8"), "another writer");
});

test("verify rejects edited bytes, missing items, additions, empty directories and links", t => {
  const { root, create, verify } = fixture(t);
  for (const change of [
    (d: string) => fs.writeFileSync(path.join(d, "patch.diff"), material.diff.replace("+", "-")),
    (d: string) => fs.writeFileSync(path.join(d, "files/src/订单.ts"), "changed"),
    (d: string) => fs.renameSync(path.join(d, "files/src/sub/empty"), path.join(root, "moved")),
    (d: string) => fs.writeFileSync(path.join(d, "extra"), ""),
    (d: string) => fs.mkdirSync(path.join(d, "files/src/extra")),
    (d: string) => fs.linkSync(path.join(d, "patch.diff"), path.join(root, "other-link")),
    (d: string) => {
      const real = path.join(root, "actual-files");
      fs.renameSync(path.join(d, "files"), real);
      fs.symlinkSync(real, path.join(d, "files"), "junction");
    },
  ]) {
    const { directory } = create();
    change(directory);
    assert.throws(() => verify(directory), stale);
  }
});

test("bind the canonical review path and require a non-Git parent on every read", t => {
  const { root, state, create, verify } = fixture(t);
  const { directory } = create();
  const name = path.basename(directory);
  assert.throws(() => verify(state + path.sep + "." + path.sep + name), stale);
  const moved = path.join(root, name);
  fs.renameSync(directory, moved);
  assert.throws(() => verify(moved), stale);
  fs.symlinkSync(moved, directory, "junction");
  assert.throws(() => verify(directory), stale);
  const next = create();
  fs.mkdirSync(path.join(root, ".git"));
  assert.throws(() => verify(next.directory), stale);
});

test("the saved digest detects byte-identical replacements of files, review and control directories", t => {
  const { root, state, create, verify } = fixture(t);
  const { directory, digest } = create();
  const patch = path.join(directory, "patch.diff");
  fs.renameSync(patch, path.join(root, "original"));
  fs.writeFileSync(patch, material.diff);
  const afterFile = verify(directory);
  assert.notEqual(afterFile, digest);
  function replaceDirectory(dir: string, label: string) {
    const old = path.join(root, label);
    fs.renameSync(dir, old);
    fs.mkdirSync(dir);
    for (const entry of fs.readdirSync(old)) fs.renameSync(path.join(old, entry), path.join(dir, entry));
  }
  replaceDirectory(directory, "old-review");
  const afterReview = verify(directory);
  assert.notEqual(afterReview, afterFile);
  replaceDirectory(state, "old-state");
  assert.notEqual(verify(directory), afterReview);
});
