import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import type { CommandSpec } from "../src/bounded-command.js";
import { captureCheckFingerprint } from "../src/check-fingerprint.js";

function fixture(t: TestContext) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "wb-check-fingerprint-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  function project(name: string) {
    const root = path.join(dir, name), cwd = path.join(root, "module A");
    const code = path.join(cwd, "src", "app.js"), script = path.join(cwd, "run.cjs");
    fs.mkdirSync(path.dirname(code), { recursive: true });
    fs.writeFileSync(code, "module.exports = 1;\n");
    fs.writeFileSync(script, "throw Error('fingerprinting never runs a check');\n");
    const spec: CommandSpec = { executable: process.execPath, cwd, args: [script, "--input=" + code, "--cwd=" + cwd],
      inputs: ["src/app.js", script], timeoutSeconds: 30 };
    return { root, cwd, code, script, spec, capture: (patch: Partial<CommandSpec> = {}) => captureCheckFingerprint({ ...spec, ...patch }, root) };
  }
  return { dir, project, ...project("源项目") };
}

test("U6 maps only verified workspace paths, including flags and absolute or relative inputs", t => {
  const f = fixture(t), isolated = f.project("隔离目录");
  const baseline = f.capture(), after = isolated.capture({ inputs: [isolated.script, isolated.code] });
  assert.equal(baseline.root, f.root);
  assert.equal(baseline.codeVersion, null);
  assert.deepEqual({ ...baseline, root: isolated.root }, after);
  assert.deepEqual(Object.keys(baseline.inputHashes), ["module A/run.cjs", "module A/src/app.js"]);
  assert.equal(baseline.inputHashes["module A/src/app.js"], createHash("sha256").update(fs.readFileSync(f.code)).digest("hex"));
  assert.equal(f.capture().commandHash, baseline.commandHash);
  assert.notEqual(f.capture({ timeoutSeconds: 60 }).commandHash, baseline.commandHash);
  const sibling = (root: string) => ["--data=" + root + "-backup/not-a-project-input"];
  assert.notEqual(f.capture({ args: sibling(f.root) }).commandHash, isolated.capture({ args: sibling(isolated.root) }).commandHash);
  assert.equal(f.capture({ args: sibling(f.root) }).commandHash, isolated.capture({ args: sibling(f.root) }).commandHash);
  const literal = (root: string) => ["-e", "console.log(" + JSON.stringify(root) + ")"];
  assert.notEqual(f.capture({ args: literal(f.root) }).commandHash, isolated.capture({ args: literal(isolated.root) }).commandHash);
});

test("U6 business changes affect input evidence, while script changes invalidate comparison even without a declared script", t => {
  const f = fixture(t);
  const capture = () => f.capture({ args: ["run.cjs", f.code], inputs: [f.code] });
  const syntax = () => f.capture({ args: ["--check", "src/app.js"], inputs: [f.code] });
  const inline = () => f.capture({ args: ["-e", "process.exitCode = 0", f.code], inputs: [f.code] });
  const data = () => f.capture({ args: ["--test", "--input=" + f.code], inputs: [f.code] });
  const before = capture(), originalSyntax = syntax();
  const originalInline = inline(), originalData = data();
  fs.writeFileSync(f.code, "module.exports = 2;\n");
  const fixed = capture();
  assert.notDeepEqual(fixed.inputHashes, before.inputHashes);
  assert.deepEqual({ ...fixed, inputHashes: before.inputHashes }, before);
  assert.equal(syntax().scriptHash, originalSyntax.scriptHash);
  assert.equal(inline().scriptHash, originalInline.scriptHash);
  assert.equal(data().scriptHash, originalData.scriptHash);
  fs.writeFileSync(f.script, "process.exit(0)");
  const changed = capture();
  assert.notEqual(changed.scriptHash, fixed.scriptHash);
  assert.deepEqual({ ...changed, scriptHash: fixed.scriptHash }, fixed);
});

test("U6 local check executables map by relative path and content across separate roots", t => {
  const f = fixture(t), other = f.project("sibling");
  const executable = (cwd: string) => path.join(cwd, "check-tool");
  for (const cwd of [f.cwd, other.cwd]) fs.writeFileSync(executable(cwd), "synthetic");
  const a = f.capture({ executable: executable(f.cwd) });
  const b = other.capture({ executable: executable(other.cwd) });
  assert.deepEqual({ ...a, root: other.root }, b);
  fs.writeFileSync(executable(other.cwd), "different");
  const c = other.capture({ executable: executable(other.cwd) });
  assert.equal(b.commandHash, c.commandHash);
  assert.notEqual(b.environmentHash, c.environmentHash);
});

test("U6 detects replaced or removed tests in declared inputs and implicit discovery", t => {
  const f = fixture(t);
  const detect = () => f.capture({ args: ["--test"], inputs: [f.code] }).scriptHash;
  for (const name of ["test/run.js", "tests/sub/script.py", "checks/verify.cjs", "src/app.spec.ts", "src/app.test.js"]) {
    const file = path.join(f.cwd, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const empty = detect();
    fs.writeFileSync(file, "assert(false)");
    const hash = detect();
    const declared = () => f.capture({ args: ["--run"], inputs: [name] }).scriptHash;
    const previous = declared();
    assert.notEqual(hash, empty);
    fs.writeFileSync(file, "assert(true)");
    assert.notEqual(detect(), hash);
    assert.notEqual(declared(), previous);
    fs.unlinkSync(file);
    assert.equal(detect(), empty);
  }
});

test("U6 distinguishes package scripts, dependency locks, runtime options and replaced executable bytes without exposing their contents", t => {
  const f = fixture(t), manifest = path.join(f.cwd, "package.json"), lock = path.join(f.root, "pnpm-lock.yaml");
  const tool = path.join(f.dir, "synthetic-tool");
  fs.writeFileSync(tool, "version 1");
  fs.writeFileSync(lock, "first lock");
  fs.writeFileSync(manifest, JSON.stringify({ scripts: { test: "hidden-first" } }));
  const capture = () => f.capture({ executable: tool, args: ["test"] });
  const first = capture();
  fs.writeFileSync(manifest, JSON.stringify({ scripts: { test: "hidden-second" } }));
  const second = capture();
  assert.notEqual(first.scriptHash, second.scriptHash);
  assert.equal(first.environmentHash, second.environmentHash);
  fs.writeFileSync(lock, "next lock");
  const next = capture();
  assert.notEqual(next.environmentHash, second.environmentHash);
  assert.equal(next.scriptHash, second.scriptHash);
  fs.writeFileSync(tool, "version 2");
  const updated = capture();
  assert.notEqual(updated.environmentHash, next.environmentHash);
  assert.equal(updated.commandHash, next.commandHash);
  const previous = process.env.NODE_OPTIONS;
  try {
    process.env.NODE_OPTIONS = "--conditions=synthetic-private-value";
    const env = capture();
    assert.notEqual(env.environmentHash, updated.environmentHash);
    assert.doesNotMatch(JSON.stringify(env), /synthetic-private-value|hidden-second|version 2|next lock|synthetic-tool/);
  } finally {
    if (previous === undefined) delete process.env.NODE_OPTIONS; else process.env.NODE_OPTIONS = previous;
  }
});

test("U6 rejects missing, out-of-scope, linked, metadata and oversized check inputs", t => {
  const f = fixture(t);
  const other = path.join(f.dir, "outside");
  fs.mkdirSync(other);
  fs.writeFileSync(path.join(other, "data.txt"), "outside");
  fs.symlinkSync(other, path.join(f.cwd, "link"), process.platform === "win32" ? "junction" : "dir");
  fs.linkSync(path.join(other, "data.txt"), path.join(f.cwd, "shared"));
  for (const patch of [
    { cwd: other }, { cwd: path.join(f.cwd, "link"), inputs: ["data.txt"] }, { inputs: ["link/data.txt"] },
    { inputs: ["shared"] }, { inputs: ["missing"] }, { inputs: [path.join(other, "data.txt")] },
    { inputs: ["../outside"] }, { inputs: [".git/HEAD"] }, { inputs: [f.cwd] }, { inputs: [] },
    { args: ["link/data.js"] }, { executable: path.join(f.cwd, "link", "data.txt") },
  ]) assert.throws(() => f.capture(patch));
  const large = path.join(f.cwd, "large");
  fs.writeFileSync(large, "");
  fs.truncateSync(large, 64 * 1024 * 1024 + 1);
  assert.throws(() => f.capture({ inputs: [large] }), { code: "SCOPE_SCAN_LIMIT" });
});

test("U6 records the committed code version without changing the index or treating a new commit as a new command", t => {
  const f = fixture(t);
  const git = (...args: string[]) => execFileSync("git", ["-C", f.root, "-c", "user.name=Synthetic",
    "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args],
    { encoding: "utf8", windowsHide: true, stdio: "pipe", timeout: 60_000 }).trim();
  git("init", "-q");
  git("add", ".");
  git("commit", "-qm", "baseline");
  const index = path.join(f.root, ".git", "index"), bytes = fs.readFileSync(index);
  const first = f.capture();
  assert.equal(first.codeVersion, git("rev-parse", "HEAD"));
  assert.deepEqual(fs.readFileSync(index), bytes);
  git("commit", "--allow-empty", "-qm", "new version");
  const current = f.capture();
  assert.notEqual(current.codeVersion, first.codeVersion);
  assert.deepEqual({ ...current, codeVersion: first.codeVersion }, first);
});
