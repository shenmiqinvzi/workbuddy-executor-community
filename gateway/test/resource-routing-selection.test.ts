import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { buildRoutingEvidence } from "../src/resource-routing.js";
import { TaskStore } from "../src/task-store.js";
import type { AttemptAdmission } from "../src/collaboration.js";

// The selection layer used to be a constant: it said "a declaration exists"
// without ever counting one. These tests pin the two halves of the fix — the
// document now counts the admissions the gateway wrote, and it still refuses to
// promote that count into routing evidence.

const directory = () => fs.mkdtempSync(path.join(os.tmpdir(), "routing-selection-"));

const emptyQuota = { connections: [], observations: [], schemaVersion: "quota-1" } as never;
const emptyCredit = { connections: [], balances: [], schemaVersion: "credit-balance-1" } as never;

const admission = (taskId: string, attemptId: string, modelId: string, observedAt: string): AttemptAdmission => ({
  taskId, attemptId, deadlineAt: observedAt,
  model: { sessionId: "session-1", modelId, selectedModel: modelId, credits: null, observedAt, level: "selected" },
});

test("a document with no selection reader says so instead of guessing", () => {
  const evidence = buildRoutingEvidence(emptyQuota, emptyCredit, new Date("2026-11-16T02:00:00.000Z"));
  assert.equal(evidence.routingVerified, false);
  assert.equal(evidence.layers.executionSelection.status, "unread");
  assert.equal(evidence.layers.executionSelection.verified, false);
  assert.equal(evidence.layers.executionSelection.reason, "no_selection_reader_attached");
  // The third layer is untouched by any of this: a payload still names no request.
  assert.equal(evidence.layers.requestRouting.verified, false);
  assert.equal(evidence.layers.requestRouting.level, "unavailable");
});

test("the layer counts the admissions it was given and keeps them declared", () => {
  const evidence = buildRoutingEvidence(emptyQuota, emptyCredit, new Date("2026-11-16T02:00:00.000Z"), {
    selections: [
      { taskId: "task-a", attemptId: "run-1", executor: "desktop_queue", sessionId: "s1", modelId: "minimax-m3.1-flash", selectedModel: "minimax-m3.1-flash", observedAt: "2026-11-16T01:00:00.000Z" },
      { taskId: "task-b", attemptId: "run-2", executor: null, sessionId: "s2", modelId: "model-z", selectedModel: "model-z", observedAt: "2026-11-16T01:30:00.000Z" },
      { taskId: "task-b", attemptId: "run-3", executor: null, sessionId: "s2", modelId: "minimax-m3.1-flash", selectedModel: "minimax-m3.1-flash", observedAt: "2026-11-16T01:45:00.000Z" },
    ],
    selectionsSkipped: 1,
  });
  const layer = evidence.layers.executionSelection as unknown as {
    status: string; verified: boolean; level: string;
    observed: { attempts: number; tasks: number; models: string[]; latestObservedAt: string; skipped: number };
    note: string;
  };
  assert.equal(layer.status, "observed");
  assert.equal(layer.verified, false, "a declaration is never routing proof");
  assert.equal(layer.level, "gateway_observation_only");
  assert.equal(layer.observed.attempts, 3);
  assert.equal(layer.observed.tasks, 2, "two attempts of one task are one task");
  assert.deepEqual(layer.observed.models, ["minimax-m3.1-flash", "model-z"]);
  assert.equal(layer.observed.latestObservedAt, "2026-11-16T01:45:00.000Z");
  assert.equal(layer.observed.skipped, 1);
  assert.match(layer.note, /not evidence that an upstream call used that model/);
  assert.equal(evidence.routingVerified, false);
});

test("an empty reader is unobserved, not verified", () => {
  const evidence = buildRoutingEvidence(emptyQuota, emptyCredit, new Date("2026-11-16T02:00:00.000Z"), { selections: [] });
  const layer = evidence.layers.executionSelection as unknown as { status: string; reason: string; verified: boolean };
  assert.equal(layer.status, "unobserved");
  assert.equal(layer.reason, "no_attempt_declaration_recorded");
  assert.equal(layer.verified, false);
});

test("the store reads its own admissions, skips a tampered one and names the executor", () => {
  const root = directory();
  const store = new TaskStore(path.join(root, "tasks.sqlite"));
  try {
    store.database.prepare(`INSERT INTO tasks (task_id, message_id, objective, workspace, state, created_at, updated_at, runtime_source, attempt, revision)
      VALUES ('task-a','m-1','objective','C:/work','accepted','2026-11-16T00:00:00.000Z','2026-11-16T00:30:00.000Z','desktop_queue',1,'r1')`).run();
    store.collaboration.saveAttempt(admission("task-a", "run-good", "minimax-m3.1-flash", "2026-11-16T00:20:00.000Z"));
    store.collaboration.saveAttempt(admission("task-a", "run-bad", "model-x", "2026-11-16T00:25:00.000Z"));
    store.database.prepare("UPDATE task_attempt_admissions SET body_json = ? WHERE attempt_id = 'run-bad'")
      .run(JSON.stringify({ ...admission("task-a", "run-bad", "model-forged", "2026-11-16T00:25:00.000Z") }));

    const page = store.listSelectionObservations(10);
    assert.equal(page.observations.length, 1, "the tampered row is skipped, not shown");
    assert.equal(page.skipped, 1);
    const [observed] = page.observations;
    assert.equal(observed!.attemptId, "run-good");
    assert.equal(observed!.executor, "desktop_queue");
    assert.equal(observed!.modelId, "minimax-m3.1-flash");
  } finally {
    store.close();
    try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch { /* windows keeps a handle */ }
  }
});
