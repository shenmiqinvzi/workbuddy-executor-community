import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { projectAttemptModels } from "../src/workbench-panel.js";
import type { StoredAttempt } from "../src/task-store.js";
import { TaskStore } from "../src/task-store.js";
import type { AttemptAdmission } from "../src/collaboration.js";

function tempRoot(t: { after: (fn: () => void) => void }): string {
  const root = mkdtempSync(path.join(tmpdir(), "wb-attempt-model-"));
  t.after(() => {
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // A closed SQLite file can still be held for a moment on Windows.
    }
  });
  return root;
}

function attempt(attemptId: string, attempt: number, state: string): StoredAttempt {
  return {
    taskId: "task-1", attemptId, attempt, messageId: `message-${attempt}`, state: state as StoredAttempt["state"],
    lastEventSeq: 0, artifacts: [], evidence: [], createdAt: `2026-11-15T0${attempt}:00:00.000Z`,
    updatedAt: `2026-11-15T0${attempt}:10:00.000Z`,
  };
}

function admission(attemptId: string, sessionId: string, observedAt: string, modelId = "deepseek-v4.1-flash"): AttemptAdmission {
  return {
    taskId: "task-1", attemptId, deadlineAt: "2026-11-15T12:00:00.000Z",
    model: {
      sessionId, modelId, selectedModel: modelId, credits: "x0", observedAt, level: "selected",
      providerId: "workbuddy-native", connectionId: "local-workbuddy", reasoningEffort: "high",
    },
  };
}

test("each attempt shows the model its own admission recorded", () => {
  const rows = projectAttemptModels(
    [attempt("attempt-b", 2, "working"), attempt("attempt-a", 1, "accepted")],
    [
      admission("attempt-a", "session-one", "2026-11-15T01:00:05.000Z"),
      admission("attempt-b", "session-two", "2026-11-15T02:00:05.000Z", "deepseek-v4.1-pro"),
    ],
  );
  assert.deepEqual(rows.map((row) => row.attempt), [1, 2]);
  assert.equal(rows[0]!.model?.sessionId, "session-one");
  assert.equal(rows[0]!.model?.modelId, "deepseek-v4.1-flash");
  assert.equal(rows[1]!.model?.sessionId, "session-two");
  assert.equal(rows[1]!.model?.modelId, "deepseek-v4.1-pro");
  assert.equal(rows[0]!.deadlineAt, "2026-11-15T12:00:00.000Z");
});

test("an attempt with no admission stays unknown instead of borrowing a neighbour", () => {
  const rows = projectAttemptModels(
    [attempt("attempt-a", 1, "needs_review"), attempt("attempt-b", 2, "working")],
    [admission("attempt-a", "session-one", "2026-11-15T01:00:05.000Z")],
  );
  assert.equal(rows[0]!.model?.modelId, "deepseek-v4.1-flash");
  assert.equal(rows[1]!.model, null);
  assert.equal(rows[1]!.deadlineAt, null);
});

test("two sessions never collapse into one latest answer", () => {
  const rows = projectAttemptModels(
    [attempt("attempt-a", 1, "accepted"), attempt("attempt-b", 2, "accepted")],
    [
      admission("attempt-a", "session-one", "2026-11-15T01:00:05.000Z"),
      admission("attempt-b", "session-two", "2026-11-15T09:00:05.000Z"),
    ],
  );
  const sessions = rows.map((row) => row.model?.sessionId);
  assert.deepEqual(sessions, ["session-one", "session-two"]);
  assert.notEqual(sessions[0], sessions[1]);
});

test("the stored admissions are read back per task, and a tampered record is refused", (t) => {
  const store = new TaskStore(path.join(tempRoot(t), "tasks.sqlite"));
  t.after(() => store.close());
  for (const record of [
    admission("attempt-a", "session-one", "2026-11-15T01:00:05.000Z"),
    admission("attempt-b", "session-two", "2026-11-15T02:00:05.000Z"),
  ]) store.collaboration.saveAttempt(record);

  const listed = store.collaboration.listAttemptAdmissions("task-1");
  assert.deepEqual(listed.map((record) => record.attemptId), ["attempt-a", "attempt-b"]);
  assert.equal(listed[0]!.model.sessionId, "session-one");
  assert.deepEqual(store.collaboration.listAttemptAdmissions("another-task"), []);

  store.database.prepare("UPDATE task_attempt_admissions SET body_json=? WHERE attempt_id=?").run(
    JSON.stringify({ ...admission("attempt-b", "session-two", "2026-11-15T02:00:05.000Z"), taskId: "task-9" }),
    "attempt-b",
  );
  assert.throws(() => store.collaboration.listAttemptAdmissions("task-1"), (error: unknown) => {
    return (error as { code?: string }).code === "CONTRACT_INTEGRITY";
  });
});

test("a repeated admission never doubles the row or rewrites the first one", () => {
  const rows = projectAttemptModels(
    [attempt("attempt-a", 1, "accepted")],
    [
      admission("attempt-a", "session-one", "2026-11-15T01:00:05.000Z"),
      admission("attempt-a", "session-two", "2026-11-15T03:00:05.000Z"),
    ],
  );
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.model?.sessionId, "session-one");
  assert.deepEqual(projectAttemptModels([], []), []);
});

test("the panel renders the attempt rows and names an absent observation as unknown", () => {
  const source = readFileSync(new URL("../workbench/app.mjs", import.meta.url), "utf8");
  assert.match(source, /逐尝试模型观测/);
  assert.match(source, /record\.attemptModels/);
  assert.match(source, /这一轮没有落库的模型观测：界面显示未知/);
  assert.match(source, /不是“会话里读到的模型”/);
});
