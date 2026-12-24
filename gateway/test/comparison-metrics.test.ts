import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { candidateMetrics } from "../src/comparison-metrics.js";
import { STATISTICS_EVENT_PAGE_CAP, STATISTICS_EVENT_PAGE_LIMIT } from "../src/statistics-service.js";
import { TaskStore } from "../src/task-store.js";
import type { UpstreamUsageRecord } from "../src/usage-attribution.js";

const createdAt = "2026-12-01T09:00:00.000Z";
const reviewedAt = "2026-12-01T09:00:12.345Z";
const taskId = "candidate-A";
const attemptId = "run-A1";
function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "candidate-metrics-"));
  const store = new TaskStore(path.join(root, "store.sqlite"));
  t.after(() => { store.close(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }); });
  store.createOrGet({ taskId, messageId: "message", objective: "private-objective", state: "accepted",
    attemptId, attempt: 1, createdAt, reviewedAt });
  const record = (change: Partial<UpstreamUsageRecord> = {}) => store.usage.record({
    taskId, attemptId, requestId: "private-request", role: "worker", unit: "currency", currency: "CNY",
    value: 0.15, valueKind: "reported", scopeKind: "routed_pool", scopeId: "pool", executorId: "dsh",
    runtimeSource: "dsh", sessionId: "private-session", connectionId: "private-connection", modelId: "model",
    providerId: "provider", reasoningEffort: null, method: "private-method", limitations: [], retryIndex: 0,
    retryOf: null, occurredAt: createdAt, observedAt: reviewedAt, ...change,
  }, "synthetic-source");
  return { store, record, db: store.database, read: () => candidateMetrics(store, taskId) };
}

test("U11.2 reads elapsed seconds and genuine zero rework without creating a missing usage ledger", t => {
  const { db, store, read } = fixture(t);
  db.exec("PRAGMA query_only=ON");
  const metrics = read();
  assert.equal(metrics.seconds, 12.345);
  assert.equal(metrics.rework, 0);
  assert.equal(metrics.cost, null);
  assert.match(metrics.limitations.join(""), /费用/);
  assert.equal(db.prepare("SELECT name FROM sqlite_schema WHERE name='usage_records'").get(), undefined);
  assert.equal(candidateMetrics(store, "missing").rework, null);
  assert.doesNotMatch(JSON.stringify(metrics), /private-/);
});

test("U11.2 worker cost covers every round and request without counting other roles or another candidate", t => {
  const { store, record, read, db } = fixture(t);
  record();
  record({ taskId: "candidate-B", requestId: "other", value: 99 });
  record({ role: "reviewer", requestId: "review", value: 77 });
  record({ unit: "tokens", currency: null, value: 800 });
  store.update(taskId, { attempt: 2, attemptId: "run-A2" });
  assert.equal(read().cost, null);
  assert.equal(read().rework, null);
  store.appendTaskEvent({ taskId, type: "rework_requested", attemptId: "run-A2", actor: "codex",
    occurredAt: createdAt, observedAt: createdAt, payload: { reason: "worker_content" }, sourceRef: null });
  record({ requestId: "second", attemptId: "run-A2", value: 0.3 });
  db.exec("PRAGMA query_only=ON");
  assert.deepEqual(read(), { seconds: 12.345, rework: 1, cost: { amount: 0.45, unit: "CNY" }, limitations: [] });
});

test("U11.2 reported credits retain their unit, including an explicitly measured zero", t => {
  const { record, read } = fixture(t);
  record({ unit: "credits", currency: null, value: 0 });
  assert.deepEqual(read().cost, { amount: 0, unit: "credits" });
  record({ unit: "credits", currency: null, requestId: "retry", retryOf: "private-request", retryIndex: 1,
    limitations: ["request_retried"], value: 2 });
  assert.deepEqual(read().cost, { amount: 2, unit: "credits" });
});

test("U11.2 uncertain attribution, incomplete amounts, mixed units and malformed records never become a price", t => {
  const { db, record, read } = fixture(t);
  const scenarios: Partial<UpstreamUsageRecord>[][] = [
    [{ valueKind: "estimated" }], [{ valueKind: "unavailable", value: null }], [{ scopeKind: "gateway_pool" }],
    [{ attemptId: "other" }], [{ retryOf: "missing", retryIndex: 1 }], [{ limitations: ["partial_stream"] }],
    [{ limitations: ["task_attribution_inferred"] }], [{ limitations: ["pool_shared_by_multiple_clients"] }],
    [{ unit: "tokens", currency: null, value: 42 }], [{ value: 0.00000001 }],
    [{}, { requestId: "next", unit: "tokens", currency: null, value: 42 }],
    [{}, { requestId: "next", currency: "USD" }], [{}, { unit: "credits", currency: null, value: 5 }],
    [{ currency: "private-invalid" }], [{ value: -1 }],
  ];
  for (const scenario of scenarios) {
    scenario.forEach(row => record(row));
    const metrics = read();
    assert.equal(metrics.cost, null);
    assert.equal(metrics.seconds, 12.345);
    assert.equal(metrics.rework, 0);
    assert.match(metrics.limitations.join(""), /费用/);
    assert.doesNotMatch(JSON.stringify(metrics), /private-/);
    db.exec("DELETE FROM usage_records");
  }
  record();
  db.exec("UPDATE usage_records SET limitations_json='private-invalid'");
  assert.equal(read().cost, null);
  assert.doesNotMatch(JSON.stringify(read()), /private-/);
});

test("U11.2 missing or truncated event streams cannot produce complete figures", t => {
  const { db, read, record } = fixture(t);
  record();
  db.exec("DELETE FROM task_events");
  assert.equal(read().seconds, null);
  assert.equal(read().rework, null);
  const count = STATISTICS_EVENT_PAGE_CAP * STATISTICS_EVENT_PAGE_LIMIT;
  db.prepare("WITH RECURSIVE ids(id) AS (SELECT 1 UNION ALL SELECT id+1 FROM ids WHERE id < ?) " +
    "INSERT INTO task_events(task_id,event_id,type,occurred_at,observed_at,actor,payload_json) " +
    "SELECT ?,id,'task_received',?,?,'codex','{}' FROM ids").run(count, taskId, createdAt, createdAt);
  const metrics = read();
  assert.equal(metrics.seconds, null);
  assert.equal(metrics.rework, null);
  assert.equal(metrics.cost, null);
  assert.match(metrics.limitations.join(""), /截断/);
});
