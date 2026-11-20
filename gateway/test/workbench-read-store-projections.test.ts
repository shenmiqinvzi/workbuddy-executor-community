import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { TaskStore } from "../src/task-store.js";
import { operationDigest } from "../src/operation-admission.js";
import { openWorkbenchReadStore } from "../scripts/workbench-read-store.mjs";

// The desktop window never imports TaskStore: it reads the same file through the
// read-only facade in scripts/workbench-read-store.mjs. These tests therefore seed
// a real database with the real store, close it, and then ask the facade the two
// questions the panel asks (commands, attempt admissions). A facade that forgets
// one of them shows up here as a failure, not as a null in a window.

const sha = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");

function admission(attemptId: string, sessionId: string, observedAt: string) {
  return {
    taskId: "task-1", attemptId, attempt: Number(attemptId.slice(-1)),
    deadlineAt: "2026-11-16T00:00:00.000Z",
    model: {
      executor: "workbuddy", providerId: null, connectionId: null, modelId: "synthetic-model-alpha",
      reasoningEffort: null, sessionId, selectedModel: "synthetic-model-alpha", credits: null,
      observedAt, level: "selected" as const,
    },
  };
}

function fixture(t: test.TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "workbench-read-store-"));
  const file = path.join(dir, "tasks.sqlite");
  const runsDir = path.join(dir, "runs");
  const commandsDir = path.join(runsDir, "attempt-1", "commands");
  fs.mkdirSync(commandsDir, { recursive: true });
  const writer = new TaskStore(file);
  writer.createOrGet({ taskId: "task-1", messageId: "message-1", objective: "synthetic objective", state: "queued" });
  writer.collaboration.saveAttempt(admission("attempt-1", "session-one", "2026-11-15T01:00:05.000Z"));
  writer.collaboration.saveAttempt(admission("attempt-2", "session-two", "2026-11-15T02:00:05.000Z"));
  const recordPath = path.join(commandsDir, "check-1.json");
  const body = { exitCode: 0, reason: "command_succeeded", cleanupConfirmed: true, processStarted: true, stdout: "stdout.log", stderr: "stderr.log", after: { "package.json": sha("a"), "src/index.ts": sha("b") } };
  fs.writeFileSync(recordPath, JSON.stringify(body));
  const record = { id: "command-record-1", taskId: "task-1", attemptId: "attempt-1", checkId: "verify", inventoryDigest: sha("inventory"), status: "passed" as const, path: recordPath, sha256: sha(fs.readFileSync(recordPath)) };
  writer.database.prepare("INSERT INTO task_review_records VALUES(?,?,?,?,?)").run(record.id, "task-1", "command", operationDigest(record), JSON.stringify(record));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch { /* Windows can hold the -wal handle; the temp dir is disposable */ } });
  return { dir, file, runsDir, recordPath, writer, body, record };
}

test("the read-only window store answers what the panel asks about commands and admissions", (t) => {
  const f = fixture(t);
  f.writer.close();
  const store = openWorkbenchReadStore(f.file, { runsDir: f.runsDir });
  t.after(() => store.close());

  const admissions = store.collaboration.listAttemptAdmissions("task-1");
  assert.deepEqual(admissions.map((row: { attemptId: string }) => row.attemptId), ["attempt-1", "attempt-2"]);
  assert.equal(admissions[1].model.sessionId, "session-two");
  assert.deepEqual(store.collaboration.listAttemptAdmissions("task-2"), []);

  const commands = store.reviews.commands("task-1");
  assert.equal(commands.length, 1);
  assert.equal(commands[0].checkId, "verify");
  assert.equal(commands[0].status, "passed");
  assert.equal(commands[0].evidenceCurrent, true);
  assert.equal(commands[0].readable, true);
  assert.equal(commands[0].exitCode, 0);
  assert.equal(commands[0].cleanupConfirmed, true);
  assert.equal(commands[0].processStarted, true);
  assert.equal(commands[0].inputCount, 2);
  assert.deepEqual(store.reviews.commands("task-2"), []);
});

test("a record whose file changed, or is gone, is reported as such instead of trusted", (t) => {
  const f = fixture(t);
  f.writer.close();
  const store = openWorkbenchReadStore(f.file, { runsDir: f.runsDir });
  t.after(() => store.close());

  fs.writeFileSync(f.recordPath, JSON.stringify({ ...f.body, exitCode: 1 }));
  const changed = store.reviews.commands("task-1")[0];
  assert.equal(changed.evidenceCurrent, false, "bytes no longer match the digest saved with the record");
  assert.equal(changed.exitCode, 1, "it still reports what the file says");

  fs.rmSync(f.recordPath);
  const missing = store.reviews.commands("task-1")[0];
  assert.equal(missing.readable, false);
  assert.equal(missing.evidenceCurrent, false);
  assert.equal(missing.exitCode, null);
  assert.equal(missing.inputCount, 0);
});

test("a rewritten admission row or command digest is refused, never silently served", (t) => {
  const f = fixture(t);
  f.writer.database.prepare("UPDATE task_attempt_admissions SET body_json=? WHERE attempt_id=?").run(
    JSON.stringify({ ...admission("attempt-1", "session-one", "2026-11-15T01:00:05.000Z"), taskId: "task-9" }),
    "attempt-1",
  );
  // A rewrite has to defeat the immutability triggers first; the reader must still
  // refuse the result, so the test does exactly what an outside writer would do.
  f.writer.database.exec("DROP TRIGGER task_review_no_update; DROP TRIGGER task_review_no_delete;");
  f.writer.database.prepare("UPDATE task_review_records SET digest=? WHERE id=?").run(sha("tampered"), "command-record-1");
  f.writer.close();
  const store = openWorkbenchReadStore(f.file, { runsDir: f.runsDir });
  t.after(() => store.close());

  assert.throws(() => store.collaboration.listAttemptAdmissions("task-1"), /Stored admission integrity failure/);
  assert.throws(() => store.reviews.commands("task-1"), /Stored review integrity failure/);
});

test("the window facade exposes the same two queries the panel projection calls", () => {
  const source = fs.readFileSync(new URL("../workbench/app.mjs", import.meta.url), "utf8");
  assert.match(source, /record\.commandChecks/);
  assert.match(source, /record\.attemptModels/);
  assert.match(source, /命令检查记录/);
  assert.match(source, /逐尝试模型观测/);
  const facade = fs.readFileSync(new URL("../scripts/workbench-read-store.mjs", import.meta.url), "utf8");
  assert.match(facade, /listAttemptAdmissions\(taskId\)/);
  assert.match(facade, /commands\(taskId\)/);
  assert.match(facade, /store\.collaboration = context\.collaboration/);
});
