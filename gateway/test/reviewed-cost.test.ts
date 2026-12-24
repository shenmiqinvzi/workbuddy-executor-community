import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { reviewedCostIndex, reviewedCosts, type ReviewedCostRow } from "../src/reviewed-cost.js";
import {
  attributeTaskUsage, readUsageRecords, UsageLedger, usageSourceKey, type StoredUsageRecord,
  type UpstreamUsageRecord, UPSTREAM_USAGE_LIMITS,
} from "../src/usage-attribution.js";
import type { ExecutionSelection } from "../src/task-contract.js";

const now = "2026-12-12T08:00:00.000Z";
const selection: ExecutionSelection = {
  executorId: "dsh", connectionId: "example-connection", providerId: "example-provider",
  modelId: "example-model", reasoningEffort: "high",
};
const unknown = { status: "unknown", requests: 0, amounts: [], coveredTasks: 0 };

function line(changes: Partial<UpstreamUsageRecord> = {}): UpstreamUsageRecord {
  return {
    ...selection, requestId: "q1", retryOf: null, retryIndex: 0, occurredAt: now, observedAt: now,
    runtimeSource: "dsh", sessionId: "example-session", taskId: "example-task", attemptId: "attempt-a",
    role: "worker", unit: "currency", currency: "CNY", scopeKind: "routed_pool", scopeId: "example-pool",
    value: 0.1, valueKind: "reported", method: "upstream", limitations: [], ...changes,
  };
}

function record(changes: Partial<UpstreamUsageRecord> = {}, sourceScope = "example-source"): StoredUsageRecord {
  const item = line(changes);
  return { ...item, sourceScope, recordedAt: now, sourceKey: usageSourceKey(sourceScope, item.requestId, item.unit) };
}

function sample(records: StoredUsageRecord[], changes: Partial<ReviewedCostRow> = {}): ReviewedCostRow {
  return { taskId: "example-task", attemptIds: ["attempt-a"], selection, attribution: null, records, ...changes };
}

test("U13.1 the ledger reader counts only reported worker bills, keeps currencies and credits separate", () => {
  const db = new DatabaseSync(":memory:");
  try {
    const ledger = new UsageLedger(db, () => now);
    const items = [
      line(), line({ unit: "tokens", currency: null, value: 240 }),
      line({ requestId: "q2", value: 0.2 }),
      line({ requestId: "q3", value: 0.00000001 }),
      line({ requestId: "q4", currency: "USD", value: 0.09 }),
      line({ requestId: "q5", unit: "credits", currency: null, value: 7 }),
      line({ requestId: "q6", role: "reviewer", value: 10 }),
      line({ requestId: "q7", role: "planner", value: 120 }),
      line({ requestId: "q8", role: "checker", value: 240 }),
    ];
    for (const item of items) assert.equal(ledger.record(item, "example-source").status, "inserted");
    assert.equal(ledger.record(line(), "example-source").status, "duplicate");
    const { records } = readUsageRecords(db, { taskId: "example-task" });
    const attribution = attributeTaskUsage({ taskId: "example-task", attemptIds: ["attempt-a"], records });
    const row = sample(records, { attribution });
    const totals = reviewedCosts([row, row]);
    assert.deepEqual(totals, {
      status: "known", requests: 5, coveredTasks: 1, amounts: [
        { unit: "CNY", amount: "0.30000001" }, { unit: "USD", amount: "0.09" }, { unit: "credits", amount: "7" },
      ],
    });
    assert.doesNotMatch(JSON.stringify(totals), /example-|attempt-a|upstream|q[1-8]/);
    assert.equal(ledger.count(), items.length);
    assert.deepEqual(reviewedCosts([sample([], { attribution })]), unknown);
  } finally { db.close(); }
});

test("U13.1 same source and request count once despite replay, distinct sources count independently", () => {
  const first = record();
  const later = record({ observedAt: "2026-12-12T08:01:00.000Z" });
  const other = record({ value: 1.5 }, "other-source");
  const rows = [sample([first, later, other, first])];
  assert.deepEqual(reviewedCosts(rows), {
    status: "known", requests: 2, coveredTasks: 1, amounts: [{ unit: "CNY", amount: "1.6" }],
  });
  assert.deepEqual(reviewedCosts([sample([record({ value: 0 })])]), {
    status: "known", requests: 1, coveredTasks: 1, amounts: [{ unit: "CNY", amount: "0" }],
  });
});

test("U13.1 all groups reject cross-task conflicts even when only one group is requested", () => {
  const own = sample([record(), record({ requestId: "q2", value: 0.75 })]);
  const other = sample([record({ taskId: "other", attemptId: "other-1" })],
    { taskId: "other", attemptIds: ["other-1"] });
  const expected = { status: "partial", requests: 1, coveredTasks: 1, amounts: [{ unit: "CNY", amount: "0.75" }] };
  for (const all of [[own, other], [other, own]]) {
    const costsFor = reviewedCostIndex(all);
    assert.deepEqual(costsFor([other]), unknown);
    assert.deepEqual(costsFor([own]), expected);
    assert.deepEqual(reviewedCosts([own], all), expected);
    assert.deepEqual(costsFor(all), expected);
  }
});

test("U13.1 a conflicting amount, unit, attempt, model or role invalidates the entire request in either order", () => {
  for (const conflict of [
    record({ value: 0.11 }), record({ currency: "JPY" }), record({ unit: "credits", currency: null, value: 1 }),
    record({ attemptId: "attempt-b" }), record({ modelId: "other" }), record({ role: "reviewer" }),
    record({ occurredAt: "2026-12-12T08:00:01.000Z" }),
  ]) {
    for (const records of [[record(), conflict, record()], [conflict, record()]]) {
      assert.deepEqual(reviewedCosts([sample(records, { attemptIds: ["attempt-a", "attempt-b"] })]), unknown);
    }
  }
});

test("U13.1 retries require an unbroken chain within the same source, task and attempt", () => {
  const retry = record({ requestId: "q2", retryOf: "q1", retryIndex: 1, limitations: ["request_retried"] });
  const last = record({ requestId: "q3", retryOf: "q2", retryIndex: 2 });
  assert.deepEqual(reviewedCosts([sample([last, retry, record()])]), {
    status: "known", requests: 3, coveredTasks: 1, amounts: [{ unit: "CNY", amount: "0.3" }],
  });
  assert.deepEqual(reviewedCosts([sample([last, retry])]), unknown);
  for (const parent of [record({}, "other-source"), record({ attemptId: "attempt-b" })]) {
    const result = reviewedCosts([sample([parent, retry], { attemptIds: ["attempt-a", "attempt-b"] })]);
    assert.equal(result.status, "partial");
    assert.equal(result.requests, 1);
  }
  const loop = record({ retryOf: "q2", retryIndex: 2 });
  assert.deepEqual(reviewedCosts([sample([loop, retry])]), unknown);
});

test("U13.2 no inferred, estimated, unbound, corrupt or unsafe amount can be treated as measured", () => {
  const missing = [
    record({ valueKind: "estimated" }), record({ valueKind: "unavailable", value: null }),
    record({ unit: "tokens", currency: null, value: 120 }),
    record({ taskId: "different" }), record({ attemptId: null }), record({ attemptId: "wrong" }),
    record({ executorId: "workbuddy" }), record({ connectionId: null }), record({ modelId: "wrong" }),
    record({ reasoningEffort: null }), record({ providerId: "wrong" }),
    record({ value: -1 }), record({ value: Number.NaN }), record({ value: Number.MAX_SAFE_INTEGER + 1 }),
    record({ scopeKind: "gateway_pool" }), record({ scopeKind: "unverified" }),
    record({ limitations: ["shared_pool"] }), record({ limitations: ["partial_stream"] }),
    record({ limitations: ["price_unknown"] }), record({ limitations: ["task_attribution_inferred"] }),
    record({ requestId: "x\0y" }), record({}, "invalid/scope"),
    { ...record(), recordedAt: "0" }, { ...record(), sourceKey: "unrelated" },
  ];
  for (const item of missing) assert.deepEqual(reviewedCosts([sample([item])]), unknown);
  assert.deepEqual(reviewedCosts([]), unknown);
  assert.deepEqual(reviewedCosts([sample([])]), unknown);
  assert.deepEqual(reviewedCosts([sample([record()], { selection: null })]), unknown);
  assert.deepEqual(reviewedCosts([sample([record()], { attemptIds: ["attempt-a", "attempt-a"] })]), unknown);
  assert.deepEqual(reviewedCosts([sample(Array(UPSTREAM_USAGE_LIMITS.records).fill(record()))]), unknown);
});

test("U13.2 incomplete measurement retains verified amounts without presenting a full bill", () => {
  const first = record(), second = record({ requestId: "q2" });
  const attribution = attributeTaskUsage({ taskId: "example-task", attemptIds: ["attempt-a"], records: [first, second] });
  const rows = [
    [sample([first, first], { attribution })],
    [sample([first], { attemptIds: ["attempt-a", "attempt-b"] })],
    [sample([first, record({ requestId: "q2", valueKind: "estimated" })])],
    [sample([first]), sample([], { taskId: "other", attemptIds: ["other-1"] })],
  ];
  for (const input of rows) assert.deepEqual(reviewedCosts(input), {
    status: "partial", requests: 1, coveredTasks: 1, amounts: [{ unit: "CNY", amount: "0.1" }],
  });
  assert.deepEqual(reviewedCosts([sample([first], { attribution: { ...attribution, taskId: "other" } })]), unknown);
});
