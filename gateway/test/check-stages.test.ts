import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import test, { type TestContext } from "node:test";
import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import { DeepSeekStore, type DeepSeekTask } from "../src/deepseek-store.js";
import { compareChecks } from "../src/check-comparison.js";
import type { CommandSpec } from "../src/bounded-command.js";

function fixture(t: TestContext, options: Partial<CommandSpec> = {}) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "u6-independent-")));
  const workspace = path.join(root, "project"), runs = path.join(root, "runs");
  const dbFile = path.join(root, "dsh.sqlite");
  const store = new DeepSeekStore(dbFile);
  t.after(() => { store.close(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 4 }); });
  fs.mkdirSync(workspace);
  const file = path.join(workspace, "value.txt");
  fs.writeFileSync(file, "0");
  const spec = { executable: process.execPath, args: ["-e", "process.exit(+require('fs').readFileSync('value.txt','utf8'))"],
    cwd: workspace, inputs: ["value.txt"], timeoutSeconds: 15, ...options };
  const taskId = "orders", checkId = "check-1", attemptId = randomUUID(), now = new Date().toISOString();
  const task: DeepSeekTask = { taskId, workspace, attemptId, sessionId: "session", requestId: attemptId,
    objective: "synthetic order totals", hostId: "host", state: "working", runOpen: true,
    attempt: 1, constraints: [], acceptanceCommands: [JSON.stringify(spec)], dispatchState: "accepted",
    createdAt: now, updatedAt: now, deadlineAt: now, lastEventSeq: -1, artifacts: [], evidence: [] };
  const request = { taskId, workspace, checkId, spec, operationId: randomUUID() };
  const before = { ...request, stage: "before" as const };
  const after = { ...request, stage: "after" as const, attemptId, operationId: randomUUID() };
  const stopped = () => store.update(taskId, attemptId, { state: "needs_review", runOpen: false });
  const accept = () => store.accept(taskId, attemptId, "independent verification", ["source"], [file]);
  return { dbFile, workspace, runs, store, file, task, spec, before, after, stopped, accept };
}

test("U6.2 a known missing executable records a launch failure; an explicit skip never runs a command", async t => {
  const f = fixture(t, { executable: path.join(os.tmpdir(), randomUUID()) });
  const skipped = await f.store.runCheckStage(f.runs, f.before, "skip");
  assert.equal(skipped.status, "not_run");
  assert.match(skipped.reason!, /授权/);
  assert(!fs.existsSync(f.runs));
  f.store.reserve(f.task);
  await assert.rejects(f.store.runCheckStage(f.runs, f.after, "copy"), {code:"CHECK_STAGE_STALE"});
  f.stopped();
  const failed = await f.store.runCheckStage(f.runs, f.after, "copy");
  assert.equal(failed.status, "checker_error");
  assert.match(failed.reason!, /启动/);
  assert.equal(compareChecks(skipped, failed).comparable, false);
  assert.throws(f.accept, {code:"CHECKS_REQUIRED"});
});

test("U6.2 timeout is a checker error, including when cleanup succeeds", async t => {
  const f = fixture(t, { args: ["-e", "setTimeout(()=>{},30000)"], timeoutSeconds: 1 });
  f.store.reserve(f.task);
  f.stopped();
  const result = await f.store.runCheckStage(f.runs, f.after, "copy");
  assert.equal(result.status, "checker_error");
  assert.match(result.reason!, /超时/);
  const [view] = f.store.checkComparisons(f.task);
  assert.equal(view!.before, null);
  assert.equal(view!.changes.comparable, false);
  assert.throws(f.accept, {code:"CHECKS_REQUIRED"});
});

test("U6 an independently checked standalone attempt binds its inputs, operation and exact original spec", async t => {
  const f = fixture(t);
  fs.writeFileSync(f.file, "1");
  const before = await f.store.runCheckStage(f.runs, f.before, "copy");
  assert.equal(before.status, "failed");
  assert.deepEqual(await f.store.runCheckStage(f.runs, f.before, "copy"), before);
  await assert.rejects(f.store.runCheckStage(f.runs, f.before, "skip"), { code: "OPERATION_CONFLICT" });
  fs.writeFileSync(f.file, "0");
  assert.throws(() => f.store.reserve(f.task), { code: "CHECK_STAGE_STALE" });
  fs.writeFileSync(f.file, "1");
  f.store.reserve(f.task);
  f.stopped();
  assert.throws(f.accept, {code:"CHECKS_REQUIRED"});
  await assert.rejects(f.store.runCheckStage(f.runs, { ...f.after, spec: { ...f.spec, args: ["-v"] } }, "copy"), { code:"CHECK_STAGE_STALE" });
  fs.writeFileSync(f.file, "0");
  const after = await f.store.runCheckStage(f.runs, f.after, "copy");
  assert.equal(after.status, "passed");
  const view = f.store.checkComparisons(f.task)[0]!;
  assert.equal(view.changes.cases[0]!.change, "fixed");
  assert.equal(view.adoption, "not_applicable");
  fs.writeFileSync(f.file, "1");
  assert.throws(f.accept, {code:"CHECK_STAGE_STALE"});
  fs.writeFileSync(f.file, "0");
  const result = JSON.parse(fs.readFileSync(after.evidenceRef!, "utf8"));
  fs.appendFileSync(result.stdout, "changed");
  assert.equal(f.store.checkComparisons(f.task)[0]!.after?.status, "checker_error");
  assert.throws(f.accept, {code:"CHECKS_REQUIRED"});
  const newer = await f.store.runCheckStage(f.runs, { ...f.after, operationId: randomUUID() }, "copy");
  assert.equal(newer.status, "passed");
  assert.equal(f.accept().state, "accepted");
});

test("U6 checks write only to a temporary project copy and refuse ambiguous paths", async t => {
  const f = fixture(t, { args: ["-e", "require('fs').writeFileSync('local-output','ok')"] });
  const record = await f.store.runCheckStage(f.runs, f.before, "copy");
  assert.equal(record.status, "passed");
  assert(!fs.existsSync(path.join(f.workspace, "local-output")));
  const other = { ...f.before, operationId: randomUUID(), spec: { ...f.spec, inputs: ["../value.txt"] } };
  await assert.rejects(f.store.runCheckStage(f.runs, other, "copy"), { code: "COMMAND_SPEC_PATH" });
});

test("U6.1 damaged baseline output cannot make a lost TAP case acceptable", async t => {
  const f = fixture(t, { args: ["-e", [
    "const names = require('fs').readFileSync('value.txt','utf8').split(',')",
    "console.log('TAP version 13')",
    "names.forEach((name, i) => console.log('ok', i + 1, '-', name))",
    "console.log('1..' + names.length)",
  ].join(";")] });
  fs.writeFileSync(f.file, "A,B");
  const before = await f.store.runCheckStage(f.runs, f.before, "copy");
  assert.equal(before.status, "passed");
  assert.deepEqual(before.report.cases.map(c => c.name), ["A", "B"]);
  f.store.reserve(f.task);
  const record = JSON.parse(fs.readFileSync(before.evidenceRef!, "utf8"));
  fs.appendFileSync(record.stdout, "changed");
  assert.equal(f.store.checkComparisons(f.task)[0]!.before?.status, "checker_error");
  fs.writeFileSync(f.file, "A");
  f.stopped();
  const after = await f.store.runCheckStage(f.runs, f.after, "copy");
  assert.equal(after.exitCode, 0);
  assert.deepEqual(after.report.cases.map(c => c.name), ["A"]);
  assert.notEqual(after.status, "passed");
  assert.throws(f.accept, { code: "CHECKS_REQUIRED" });
});

test("U6.2 a skipped baseline or timed-out check cannot imply TAP case additions or losses", async t => {
  const f = fixture(t, { args: ["-e", "console.log('TAP version 13\\nok 1 - A\\n1..1')"] });
  const skipped = await f.store.runCheckStage(f.runs, f.before, "skip");
  f.store.reserve(f.task);
  f.stopped();
  const full = await f.store.runCheckStage(f.runs, f.after, "copy");
  assert.equal(full.status, "passed");
  assert.equal(full.report.cases.length, 1);
  const baseline = { ...full, stage: "before" as const, attemptId: null };
  const timeout = { ...full, status: "checker_error" as const, reason: "检查命令超时", exitCode: null, report: skipped.report };
  for (const delta of [compareChecks(skipped, full), compareChecks(baseline, timeout)]) {
    assert.equal(delta.comparable, false);
    assert.ok(!delta.cases.some(c => c.change === "missing" || c.change === "added"));
  }
});
