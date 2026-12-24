import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { AdmissionError } from "../src/collaboration.js";
import { reviewFiles } from "../src/cross-review-files.js";
import { createTree, inspectTree, repository } from "../src/worktree-git.js";

function fixture(t: TestContext) {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "review-files-")));
  const workspace = path.join(home, "sample");
  fs.mkdirSync(workspace);
  t.after(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 3 }));
  function write(name: string, data: string | Buffer) {
    const file = path.join(workspace, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, data);
    return file;
  }
  return { home, workspace, write };
}

type Tree = ReturnType<typeof inspectTree>;
function change(name = "code.js", kind = "modified"): Tree {
  return { changes: [{ file: name, kind }], conflicts: [], conflictFiles: [], diffIssue: null,
    diffFiles: [name], diff: "diff --git a/" + name + " b/" + name + "\n@@ -1 +1 @@\n-old\n+new\n",
    fingerprint: "", filesDigest: "", indexDigest: "", config: [] };
}
function rejected(action: () => unknown, code = "CROSS_REVIEW_UNSAFE") {
  assert.throws(action, (error: unknown) => error instanceof AdmissionError && error.code === code &&
    !/sample|code\.js|canary|forbidden|[A-Z]:\\|\/tmp/i.test(error.message));
}

test("U10 real Git patch yields only current changed files and selected context, preserving every byte", t => {
  const { home, workspace, write } = fixture(t);
  const git = (...args: string[]) => execFileSync("git", ["--no-optional-locks", "-C", workspace,
    "-c", "core.hooksPath=/dev/null", "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
    "-c", "commit.gpgsign=false", ...args], { windowsHide: true });
  git("init", "-q");
  git("config", "core.autocrlf", "false");
  write("old.js", "removed\n");
  write("code.js", "old\n");
  write("spec.md", "\ufeff满 48 小时。\r\n");
  write("unrelated.js", "not selected\n");
  git("add", ".");
  git("commit", "-qm", "baseline");
  const binding = createTree(repository(workspace), path.join(home, "isolated"));
  const tree = binding.workspace;
  fs.unlinkSync(path.join(tree, "old.js"));
  fs.writeFileSync(path.join(tree, "code.js"), "new\n");
  fs.writeFileSync(path.join(tree, "包裹 处理.js"), "export const pick = true;\n");
  const preview = inspectTree(binding);
  assert.deepEqual(preview.conflicts, []);
  const result = reviewFiles(tree, preview, ["spec.md"]);
  assert.deepEqual(result, { files: [
    { path: "code.js", text: "new\n" }, { path: "包裹 处理.js", text: "export const pick = true;\n" },
    { path: "spec.md", text: "\ufeff满 48 小时。\r\n" },
  ], diff: preview.diff });
  assert.match(result.diff, /-removed\n/);
  assert.equal(fs.existsSync(path.join(tree, "old.js")), false);
  assert.equal(git("status", "--porcelain").length, 0);
  assert.equal(inspectTree(binding).fingerprint, preview.fingerprint);
});

test("U10 empty, incomplete, binary, malformed and contradictory patches are refused", t => {
  const { workspace, write } = fixture(t);
  write("code.js", "new\n");
  const original = change();
  const bad = (patch: Partial<Tree>) => rejected(() => reviewFiles(workspace, { ...original, ...patch }, []));
  for (const diff of ["", "  ", original.diff + "\0", original.diff + "\ud800",
    original.diff + "GIT binary patch\n", original.diff.replace("a/code.js", "a/.env")]) bad({ diff });
  for (const diffIssue of ["binary", "incomplete", "encoding"] as const) bad({ diffIssue });
  bad({ conflicts: ["SOURCE_HEAD_CHANGED"] });
  bad({ conflictFiles: ["code.js"] });
  bad({ changes: [] });
  bad({ diffFiles: ["other.js"] });
  bad({ changes: [{ file: "code.js", kind: "deleted" }] });
  bad({ changes: [{ file: "code.js", kind: "unexpected" }] });
  for (const bytes of [Buffer.from([0xc0, 0xaf]), Buffer.from([0xe4, 0xba]), Buffer.from("binary\0"), Buffer.from([1])]) {
    write("code.js", bytes);
    bad({});
  }
});

test("U10 credentials anywhere in current, explicitly requested, deleted or context lines reject the whole review", t => {
  const { workspace, write } = fixture(t);
  const tree = change(), removed = change("gone.js", "deleted");
  assert.deepEqual(reviewFiles(workspace, removed, []), { files: [], diff: removed.diff });
  const values = [
    "'password': 'canary'", '"Authorization": "canary"', "const apiKey = 'canary'",
    "cookie: canary", "sessionToken='canary'", "令牌为 canary", "密码：canary", "密碼：canary",
    // Construct the marker only in memory. The release also scans test sources.
    "ＡＰＩ＿ＫＥＹ＝canary", ["-----BEGIN", "PRIVATE", "KEY-----"].join(" "), "postgres://fixture:canary@localhost",
  ];
  for (const value of values) {
    write("code.js", "x".repeat(8192) + "\n" + value);
    rejected(() => reviewFiles(workspace, tree, []));
    write("code.js", "new\n");
    write("extra.md", value);
    rejected(() => reviewFiles(workspace, tree, ["extra.md"]));
    for (const prefix of ["-", " ", "+"])
      rejected(() => reviewFiles(workspace, { ...removed, diff: removed.diff + prefix + value + "\n" }, []));
  }
});

test("U10 private paths, aliases, invalid Windows names, links and directories never enter review materials", t => {
  const { workspace, home, write } = fixture(t);
  write("code.js", "new\n");
  const outside = path.join(home, "forbidden");
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, "note.md"), "text");
  fs.symlinkSync(outside, path.join(workspace, "alias"), process.platform === "win32" ? "junction" : "dir");
  fs.linkSync(path.join(outside, "note.md"), path.join(workspace, "hard.md"));
  write("sub/a.md", "read");
  for (const name of [".env", ".azure/file", ".ssh/file", "service.key", ".git/config", "logs/sample", ".kube/config"]) {
    write(name, "plain");
    rejected(() => reviewFiles(workspace, change(name), []));
    rejected(() => reviewFiles(workspace, change(), [name]));
    rejected(() => reviewFiles(workspace, change("nested/" + name, "deleted"), []));
  }
  for (const name of ["hard.md", "alias/note.md", "sub", "sub\\a.md", "../forbidden/note.md", "./code.js",
    "code.js:extra", "con.txt", "code.js.", path.join(workspace, "code.js"), "code.js", "CODE.JS", "missing"]) {
    rejected(() => reviewFiles(workspace, change(), [name]));
  }
  for (const name of ["CONOUT$.md", "lpt³.txt", "PRIVAT~1.TXT"])
    rejected(() => reviewFiles(workspace, change(name, "deleted"), []));
  for (const name of ["SUB/b.md", "sub", "ｓｕｂ/a.md"])
    rejected(() => reviewFiles(workspace, change(name, "deleted"), ["sub/a.md"]));
  rejected(() => reviewFiles(workspace, change(), ["sub/a.md", "sub/a.md"]));
  rejected(() => reviewFiles(workspace, change("hard.md"), []));
  rejected(() => reviewFiles(workspace, change("alias/note.md"), []));
});

test("U10 file, patch and explicit context limits apply to complete UTF-8 bytes, with no truncation", t => {
  const { workspace, write } = fixture(t), tree = change();
  const names = Array.from({ length: 17 }, (_, i) => "note-" + i + ".md");
  names.forEach(name => write(name, ""));
  const code = "CROSS_REVIEW_LIMIT";
  const text = "é".repeat(1024 * 1024);
  write("code.js", text);
  const diff = tree.diff + "x".repeat(256 * 1024 - Buffer.byteLength(tree.diff));
  assert.equal(reviewFiles(workspace, { ...tree, diff }, names.slice(0, 16)).files[0]!.text, text);
  rejected(() => reviewFiles(workspace, tree, names), code);
  rejected(() => reviewFiles(workspace, { ...tree, diff: diff + "x" }, []), code);
  rejected(() => reviewFiles(workspace, { ...tree, diffIssue: "limit" }, []), code);
  write(names[0]!, "x");
  rejected(() => reviewFiles(workspace, tree, names.slice(0, 1)), code);
  write("code.js", text + "x");
  rejected(() => reviewFiles(workspace, tree, []), code);
});

test("U10 a file replaced while reading another file invalidates the full set", t => {
  const { workspace, write } = fixture(t);
  const first = write("code.js", "new\n"), other = write("spec.md", "rule\n");
  const open = fs.openSync;
  let swapped = false;
  t.mock.method(fs, "openSync", (file: fs.PathLike, flags: number | string) => {
    if (!swapped && file === other) {
      swapped = true;
      fs.renameSync(first, first + ".old");
      write("code.js", "new\n");
    }
    return open(file, flags);
  });
  rejected(() => reviewFiles(workspace, change(), ["spec.md"]));
  assert.equal(swapped, true);
});
