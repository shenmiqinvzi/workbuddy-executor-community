import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { mapIsolatedChecks } from "../src/desktop-isolation-checks.js";
import { blocksDispatch } from "../src/dispatch-preflight-types.js";
import { inspectProject } from "../src/project-preflight.js";

function fixture(t: TestContext) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "wb-project-preflight-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const source = path.join(root, "原项目"), workspace = path.join(root, "隔离目录");
  const file = path.join(source, "src", "check.cjs");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "require('node:fs').writeFileSync('ran', 'unexpected')\n");
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Synthetic", "-c", "user.email=test@example.invalid",
    "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args],
    { cwd: source, encoding: "utf8", stdio: "pipe", windowsHide: true, timeout: 60_000 }).trim();
  const commit = () => {
    git("init", "-q");
    git("add", ".");
    git("commit", "-qm", "initial");
    return git("rev-parse", "HEAD");
  };
  const command = (override: object = {}) => JSON.stringify({
    executable: process.execPath, args: [file], cwd: source, inputs: ["src/check.cjs"], timeoutSeconds: 5, ...override,
  });
  const input = { workspace: source, checks: [command(), "Inspect by hand"], allowedChanges: ["src/**", "new/output.md"] };
  return { root, source, file, workspace, git, commit, command, input };
}

type Report = ReturnType<typeof inspectProject>;
const blocked = (report: Report) => report.checks.filter(blocksDispatch).map(item => item.code);

test("U4 direct non-Git checks are read-only, support new output paths and bind actual input bytes", t => {
  const f = fixture(t);
  const first = inspectProject(f.input);
  assert.deepEqual(blocked(first), []);
  assert.deepEqual(inspectProject(f.input), first);
  assert.deepEqual(fs.readdirSync(f.source), ["src"]);
  assert.deepEqual(fs.readdirSync(path.dirname(f.file)), ["check.cjs"]);
  const bytes = fs.readFileSync(f.file, "utf8");
  fs.writeFileSync(f.file, bytes.replace("unexpected", "0123456789"));
  assert.notEqual(inspectProject(f.input).fingerprint, first.fingerprint);
  assert.deepEqual(blocked(inspectProject({ ...f.input, checks: ["npm test", "{}", "not JSON"] })), []);
  assert.deepEqual(blocked(inspectProject({ ...f.input, predictIsolation: true, checks: [] })), ["GIT_BASELINE"]);
});

test("U4 all independent malformed, missing or unsafe checks are located without running them", t => {
  const f = fixture(t);
  const escape = path.join(f.source, "escape");
  fs.symlinkSync(f.root, escape, process.platform === "win32" ? "junction" : "dir");
  fs.linkSync(f.file, path.join(f.root, "outside.cjs"));
  const result = inspectProject({
    ...f.input,
    allowedChanges: ["escape/new", ".git/config", "new/output.md"],
    checks: [
      "Inspect by hand", '{"executable":"node"}', f.command({ cwd: f.root }), f.command({ args: [], inputs: ["absent"] }),
      f.command({ inputs: ["escape/outside.cjs"] }), f.command(), f.command({ executable: path.join(f.root, "absent") }),
      f.command({ inputs: ["../outside"] }), f.command({ inputs: [".git/config"] }),
      f.command({ args: ["--output=escape/secret"] }), f.command({ args: ["src/../../outside"] }),
      f.command({ args: [path.join(f.root, "outside.cjs")] }),
    ],
  });
  assert.deepEqual(blocked(result), [
    "SCOPE_PATH_INVALID", "SCOPE_PATH_INVALID", "COMMAND_SPEC_MISSING_FIELD", "COMMAND_SPEC_PATH", "CHECK_INPUT_MISSING",
    "COMMAND_SPEC_PATH", "COMMAND_SPEC_PATH", "CHECK_INPUT_MISSING", "COMMAND_SPEC_PATH", "COMMAND_SPEC_PATH",
    "COMMAND_SPEC_PATH", "COMMAND_SPEC_PATH", "COMMAND_SPEC_PATH",
  ]);
  assert.ok(result.checks.filter(blocksDispatch).every(check => check.next));
  assert.ok(result.checks.some(check => check.source === "第 4 项检查" && check.message.includes("absent")));
  // A corrected draft no longer traverses the link. Leave the unrelated
  // junction intact to prove observation did not repair or remove it.
  fs.writeFileSync(path.join(f.source, "src", "safe.txt"), "safe");
  const corrected = inspectProject({ ...f.input, checks: [f.command({ inputs: ["src/safe.txt"], args: [] })] });
  assert.deepEqual(blocked(corrected), []);
  assert.ok(fs.lstatSync(escape).isSymbolicLink());
  assert.equal(fs.existsSync(path.join(f.source, "ran")), false);
});

test("U4 prediction uses committed files, leaves the index unchanged and never runs a project Git filter", t => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.source, ".gitignore"), "node_modules/\n");
  const base = f.commit();
  f.git("rm", "-q", "src/check.cjs");
  fs.mkdirSync(path.join(f.source, "node_modules"));
  fs.writeFileSync(path.join(f.source, "node_modules", "local.js"), "");
  fs.writeFileSync(path.join(f.source, "staged.js"), "");
  f.git("add", "staged.js");
  f.git("config", "filter.preflight.clean", "echo unsafe > sentinel");
  fs.writeFileSync(path.join(f.source, ".gitattributes"), "staged.js filter=preflight\n");
  fs.writeFileSync(path.join(f.source, "staged.js"), "changed\n");
  const index = path.join(f.source, ".git", "index");
  const before = fs.readFileSync(index), stamp = fs.statSync(index, { bigint: true }).mtimeNs;
  const predict = { ...f.input, predictIsolation: true };
  const report = inspectProject(predict);
  assert.deepEqual(blocked(report), []);
  assert.ok(report.checks.some(check => check.code === "GIT_BASELINE" && check.message.includes(base)));
  assert.ok(report.checks.some(check => check.code === "LOCAL_CHANGES" && check.message.includes("staged.js")));
  assert.ok(report.checks.some(check => check.code === "LOCAL_DEPENDENCIES" && check.message.includes("node_modules")));
  assert.deepEqual(blocked(inspectProject({ ...predict, checks: [] })), []);
  const missing = ["staged.js", "node_modules/local.js"].map(file => f.command({ inputs: [file] }));
  assert.deepEqual(blocked(inspectProject({ ...predict, checks: missing })), ["WORKTREE_INPUT_MISSING", "WORKTREE_INPUT_MISSING"]);
  assert.deepEqual(fs.readFileSync(index), before);
  assert.equal(fs.statSync(index, { bigint: true }).mtimeNs, stamp);
  assert.equal(fs.existsSync(path.join(f.source, "sentinel")), false);
  assert.equal(fs.existsSync(path.join(f.source, ".git", "worktrees")), false);
});

test("U4 actual worktree accepts original or mapped checks and rejects missing inputs or a new source HEAD", t => {
  const f = fixture(t);
  const base = f.commit();
  f.git("worktree", "add", "-q", "--detach", f.workspace, base);
  const isolation = { taskId: "synthetic", modelKey: "selected", sessionId: null, source: f.source, workspace: f.workspace, base };
  const raw = { ...f.input, isolation };
  const mapped = mapIsolatedChecks(isolation, [{ id: "check-1", kind: "command", definition: f.command() }])[0]!;
  const actual = { ...raw, workspace: f.workspace, checks: [mapped.definition, f.input.checks[1]!] };
  const first = inspectProject(raw);
  assert.deepEqual(blocked(first), []);
  assert.deepEqual(inspectProject(actual), first);
  const isolatedFile = path.join(f.workspace, "src", "check.cjs");
  fs.writeFileSync(isolatedFile, "altered");
  assert.notEqual(inspectProject(actual).fingerprint, first.fingerprint);
  fs.unlinkSync(isolatedFile);
  assert.deepEqual(blocked(inspectProject(raw)), ["WORKTREE_INPUT_MISSING"]);
  f.git("commit", "--allow-empty", "-qm", "advance");
  assert.deepEqual(blocked(inspectProject(actual)), ["WORKTREE_STALE", "WORKTREE_INPUT_MISSING"]);
  fs.copyFileSync(f.file, isolatedFile);
  assert.deepEqual(blocked(inspectProject(actual)), ["WORKTREE_STALE"]);
  const newBase = f.git("rev-parse", "HEAD").trim();
  const replacement = path.join(f.root, "replacement");
  f.git("worktree", "add", "-q", "--detach", replacement, newBase);
  const recovered = inspectProject({ ...raw, isolation: {
    ...isolation, taskId: "replacement", base: newBase, workspace: replacement,
  } });
  assert.deepEqual(blocked(recovered), []);
  assert.notEqual(recovered.fingerprint, first.fingerprint);
  assert.equal(fs.existsSync(path.join(f.workspace, "ran")), false);
  assert.equal(fs.existsSync(path.join(f.source, "ran")), false);
});
