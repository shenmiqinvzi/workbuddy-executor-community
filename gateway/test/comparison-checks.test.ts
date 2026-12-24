import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { observeResult, type CheckStage } from "../src/check-comparison.js";
import { captureCheckFingerprint } from "../src/check-fingerprint.js";
import { prepareLedger, saveStage } from "../src/check-ledger.js";
import { compareCandidateChecks } from "../src/comparison-checks.js";
import { saveComparison } from "../src/comparison-groups.js";
import { comparisonDraft } from "../src/comparison-terms.js";
import { operationDigest } from "../src/operation-admission.js";
import { persistedTaskContract, TASK_CONTRACT_V2_SCHEMA_VERSION, validateSupportedTaskContract } from "../src/task-contract.js";
import { TaskStore } from "../src/task-store.js";
import { digest } from "../src/worktree-git.js";

const pass = "TAP version 13\nok 1 - private-case\n1..1\n";
const fail = "TAP version 13\nnot ok 1 - private-case\n1..1\n";
const extra = "TAP version 13\nok 1 - private-case\nok 2 - another\n1..2\n";
const one = { status: "passed", passed: 1, total: 1 };

// Build durable records only. The fixture never starts a checker or an executor.
function fixture(t: TestContext, differentContract = false) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "candidate-evidence-")));
  const store = new TaskStore(path.join(root, "tasks.sqlite")), db = store.database;
  t.after(() => { store.close(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 4 }); });
  function project(name: string) {
    const dir = path.join(root, name);
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, "due.mjs"), "export const result = " + JSON.stringify(name));
    fs.writeFileSync(path.join(dir, "due.test.mjs"), "throw Error('never run')");
    return dir;
  }
  const source = project("source"), base = "a".repeat(40);
  const spec = { executable: process.execPath, args: ["--test", path.join(source, "due.test.mjs"),
    "--source=" + path.join(source, "due.mjs")], cwd: source, inputs: ["due.test.mjs", "due.mjs"], timeoutSeconds: 15 };
  const group = saveComparison(store, {
    source, groupId: randomUUID(), taskA: "test-A", taskB: "test-B", objective: "提醒逾期",
    strategyA: "按时差", strategyB: "按到期日", timeoutSeconds: 100,
    scope: { allowedChanges: ["due.mjs"], permittedMetadata: [] },
    requiredChecks: [{ id: "inspect", kind: "semantic", definition: "检查临界值" },
      { id: "run", kind: "command", definition: JSON.stringify(spec) }],
  }, { root: source, rootId: "1:1", gitId: "1:2", gitDir: path.join(source, ".git"), base, branch: "main" });
  prepareLedger(db);
  function candidate(slot: "A" | "B") {
    const workspace = project(slot), attemptId = randomUUID(), sessionId = randomUUID(), now = new Date().toISOString();
    const { taskId, terms } = comparisonDraft({ group, slot }, workspace);
    const check = terms.requiredChecks.find(c => c.id === "run")!, command = JSON.parse(check.definition);
    if (differentContract && slot === "B") check.definition = JSON.stringify({ ...command, timeoutSeconds: 17 });
    const valid = validateSupportedTaskContract({ schemaVersion: TASK_CONTRACT_V2_SCHEMA_VERSION, taskId, ...terms,
      execution: { executorId: "dsh", connectionId: "host", providerId: "provider", modelId: "selected", reasoningEffort: "max" },
      collaboration: { planId: "plan", expectedPlanRevision: "rev" } });
    assert(valid.ok);
    const saved = persistedTaskContract(valid.contract, valid.contractHash, now, { maxAttempts: 1 });
    db.prepare("INSERT INTO tasks(task_id,message_id,workspace,objective,state,created_at,updated_at,attempt_id,session_id) VALUES(?,?,?,?,?,?,?,?,?)")
      .run(taskId, randomUUID(), workspace, terms.objective, "needs_review", now, now, attemptId, sessionId);
    db.prepare("INSERT INTO task_attempts VALUES(?,?,1,?)").run(attemptId, taskId, JSON.stringify({ taskId, attemptId, sessionId }));
    db.prepare("INSERT INTO task_contracts VALUES(?,?,?,?,?,1,1,1,?)")
      .run(taskId, saved.agreementVersion, saved.contractHash, saved.schemaVersion, JSON.stringify(saved.contract), now);
    const admission = { workspace: { id: terms.workspaceId, realPath: workspace }, contractHash: saved.contractHash };
    db.prepare("INSERT INTO task_admissions VALUES(?,?,?)").run(taskId, JSON.stringify(admission), digest(admission));
    const comparison = { slot, groupId: group.spec.groupId, groupDigest: group.digest };
    const body = JSON.stringify({ comparison, workspace, repo: group.repo });
    db.prepare("INSERT INTO task_worktrees VALUES(?,?,?,'open',?,?,NULL)")
      .run(taskId, source, workspace, body, digest(["comparison/1", taskId, body]));
    const fingerprint = captureCheckFingerprint(command, workspace);
    function record(output: string, exitCode = 0, change?: (stage: CheckStage) => void) {
      const file = path.join(root, randomUUID()), stdout = file + ".out", stderr = file + ".err";
      const result = { ...command, stdout, stderr, record: file, reason: "exit", exitCode,
        endedAt: now, cleanupConfirmed: true, processStarted: true };
      fs.writeFileSync(file, JSON.stringify(result));
      fs.writeFileSync(stdout, output);
      fs.writeFileSync(stderr, "private-diagnostic");
      const key = { taskId, attemptId, checkId: "run", stage: "after" as const };
      const stage = observeResult(key, structuredClone(fingerprint), result);
      change?.(stage);
      saveStage(db, "gateway", stage);
      const commandRecord = { ...key, id: randomUUID(), stageId: stage.id, path: file,
        status: stage.status, sha256: stage.hashes[file] };
      db.prepare("INSERT INTO task_review_records VALUES(?,?,'command',?,?)")
        .run(commandRecord.id, taskId, operationDigest(commandRecord), JSON.stringify(commandRecord));
      return { file, stdout, stderr, stage };
    }
    return { taskId, workspace, record };
  }
  const a = candidate("A"), b = candidate("B");
  function read() {
    db.exec("PRAGMA query_only=ON");
    try {
      const rows = compareCandidateChecks(store, group);
      assert.equal(rows.length, 1);
      assert.doesNotMatch(JSON.stringify(rows), /candidate-evidence-|private-|due\.mjs|[a-f0-9]{64}/);
      return rows[0]!;
    } finally { db.exec("PRAGMA query_only=OFF"); }
  }
  return { a, b, read, db };
}

test("U11.2 compare different checkouts, preserve a failure and keep exit-only counts unknown", t => {
  const { a, b, read } = fixture(t);
  a.record(fail, 1);
  assert.equal(read().b.status, "not_run");
  b.record(pass);
  assert.deepEqual(read(), { checkId: "run", comparable: true, reason: null, a: { status: "failed", passed: 0, total: 1 }, b: one });
  a.record("private-log");
  assert.match(read().reason!, /格式/);
  b.record("private-log");
  const exit = { status: "passed", passed: null, total: null };
  assert.deepEqual(read(), { checkId: "run", comparable: true, reason: null, a: exit, b: exit });
});

test("U11.2 comparing runs requires both directions of case coverage and matching execution fingerprints", t => {
  const { a, b, read } = fixture(t);
  a.record(pass);
  b.record(extra);
  assert.match(read().reason!, /用例集合/);
  a.record(extra);
  b.record(pass);
  assert.match(read().reason!, /用例集合/);
  a.record(pass);
  for (const [name, reason] of [["environmentHash", /环境/], ["scriptHash", /脚本/], ["commandHash", /命令/]] as const) {
    b.record(pass, 0, s => { s.fingerprint![name] = "c".repeat(64); });
    assert.match(read().reason!, reason);
    assert.deepEqual(read().b, one);
  }
  b.record(pass, 0, s => { s.fingerprint!.root = a.workspace; });
  assert.match(read().reason!, /目录/);
  b.record("TAP version 13\nok 1 - private-case\n1..2\n");
  assert.match(read().reason!, /不完整/);
});

test("U11.2 never surface a prior pass after evidence replacement, absent stage, or a different attempt", t => {
  const { a, b, db, read } = fixture(t);
  a.record(pass);
  b.record(pass, 0, s => { s.attemptId = randomUUID(); });
  assert.match(read().reason!, /缺少对应的检查阶段/);
  b.record(pass, 0, s => { delete s.hashes[Object.keys(s.hashes).find(k => k.endsWith(".out"))!]; });
  assert.match(read().reason!, /输出证据不完整/);
  for (const key of ["stdout", "stderr", "file"] as const) {
    const files = b.record(pass);
    fs.writeFileSync(files[key], "private-altered");
    assert.deepEqual(read().b, { status: "checker_error", passed: null, total: null });
    assert.match(read().reason!, /证据/);
  }
  b.record(pass);
  assert.equal(read().comparable, true);
  db.prepare("UPDATE tasks SET attempt_id=? WHERE task_id=?").run(randomUUID(), a.taskId);
  assert.match(read().reason!, /轮次/);
});

test("U11.2 a different saved command stays incomparable even when its staged outputs match", t => {
  const { a, b, read } = fixture(t, true);
  a.record(pass);
  b.record(pass);
  assert.match(read().reason!, /共同检查约定/);
});

test("U11.2 a saved comparison survives removal of its isolated checkouts", t => {
  const { a, b, db, read } = fixture(t);
  for (const c of [b, a]) {
    c.record(pass);
    db.prepare(`UPDATE task_worktrees SET stage='closed', receipt=json_object('taskId', task_id, 'decision','discard',
      'comparison',json_extract(binding,'$.comparison')), binding=NULL, checksum=NULL WHERE task_id=?`).run(c.taskId);
    fs.renameSync(c.workspace, c.workspace + "-removed");
  }
  assert.deepEqual(read(), { checkId: "run", comparable: true, reason: null, a: one, b: one });
});
