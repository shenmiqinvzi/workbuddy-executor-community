import assert from "node:assert/strict";
import test from "node:test";
import { reviewedOutcome, type ReviewedOutcomeInput } from "../src/task-metrics.js";
import type { TaskStore } from "../src/task-store.js";
import { reviewFixture } from "./support/review-fixture.js";

function read(store: TaskStore): ReviewedOutcomeInput {
  const contract = store.getContract("task");
  assert.equal(contract.state, "found");
  return {
    task: store.get("task")!, attempts: store.listAttempts("task"),
    events: store.listTaskEvents("task", { limit: 200 }).events, reviews: store.reviews.list("task"),
    contract: contract.record, usage: null, admission: store.collaboration.getTaskAdmission("task"),
    attemptAdmissions: store.collaboration.listAttemptAdmissions("task"),
  };
}

for (const executor of ["workbuddy", "dsh"] as const) {
  test(`U13 ${executor} first pass requires an independent acceptance and survives restart`, async t => {
    const f = await reviewFixture(t, executor, { semantic: true });
    assert.equal(reviewedOutcome(read(f.store)).outcome, "unfinished");
    await f.finish();
    assert.equal(reviewedOutcome(read(f.store)).outcome, "unfinished");
    const correction = f.review(f.checks(), "checker_error");
    const error = reviewedOutcome(read(f.store));
    assert.equal(error.outcome, "checker_error");
    assert.equal(error.durationMs, null);
    assert.equal(error.reworked, false);
    const review = f.review(f.checks(), "passed", correction.reviewId);
    assert.equal(reviewedOutcome(read(f.store)).outcome, "unfinished");
    f.service.acceptReview({ ...f.op(), reviewId: review.reviewId });
    const input = read(f.store);
    const accepted = reviewedOutcome(input);
    assert.deepEqual(accepted, {
      selection: input.admission!.execution, outcome: "first_pass", reworked: false,
      durationMs: Date.parse(input.task.reviewedAt!) - Date.parse(input.task.createdAt),
    });
    assert.deepEqual(reviewedOutcome(read(f.restart())), accepted);
    assert.deepEqual(reviewedOutcome({ ...input, events: [...input.events, ...input.events] }), accepted);
  });

  test(`U13 ${executor} a definitive failure then a real second attempt counts as rework once`, async t => {
    const f = await reviewFixture(t, executor, { semantic: true });
    await f.finish();
    const first = f.review(f.checks(), "failed");
    const failure = read(f.store);
    assert.deepEqual(reviewedOutcome(failure), {
      selection: failure.admission!.execution, outcome: "reviewed", reworked: false,
      durationMs: Date.parse(first.review.createdAt) - Date.parse(failure.task.createdAt),
    });
    assert.equal(reviewedOutcome({ ...failure, task: { ...failure.task, revision: "stale" } }).outcome, "unknown");
    await f.service.continue({ taskId: "task", feedback: "Handle one more boundary" });
    const pending = reviewedOutcome(read(f.store));
    assert.equal(pending.outcome, "unfinished");
    assert.equal(pending.reworked, false);
    await f.finish();
    const next = f.review();
    f.service.acceptReview({ ...f.op(), reviewId: next.reviewId });
    const input = read(f.store), accepted = reviewedOutcome(input);
    assert.equal(accepted.outcome, "reviewed");
    assert.equal(accepted.reworked, true);
    assert.deepEqual(reviewedOutcome({ ...input, events: input.events.flatMap(event => [event, event]) }), accepted);
    for (const type of ["rework_requested", "native_stop_confirmed", "report_received"]) {
      const events = input.events.filter(e => e.attemptId !== input.task.attemptId || e.type !== type);
      assert.equal(reviewedOutcome({ ...input, events }).outcome, "unknown", type);
    }
    assert.equal(reviewedOutcome({ ...input, reviews: [first.review] }).outcome, "unknown");
    const wrong = structuredClone(input);
    wrong.attemptAdmissions[0]!.model.sessionId = "foreign";
    assert.equal(reviewedOutcome(wrong).selection, null);
  });
}

test("U13 neither a worker report nor a mismatched admission, receipt, model or inspection can establish first pass", async t => {
  const f = await reviewFixture(t, "dsh", { semantic: true });
  await f.finish();
  const review = f.review();
  f.service.acceptReview({ ...f.op(), reviewId: review.reviewId });
  const input = read(f.store);
  assert.equal(reviewedOutcome(input).outcome, "first_pass");
  const negative = (change: (row: ReviewedOutcomeInput) => void, reason: string) => {
    const row = structuredClone(input);
    change(row);
    assert.equal(reviewedOutcome(row).outcome, "unknown", reason);
  };
  negative(row => { row.task.evidence = ["different"]; }, "task receipt");
  negative(row => { row.attempts[0]!.evidence = []; }, "attempt receipt");
  negative(row => { row.reviews[0]!.machineCheckIds = ["different"]; }, "machine check batch");
  negative(row => { row.reviews[0]!.checks.at(-1)!.actor = "worker"; }, "review actor");
  negative(row => { row.reviews[0]!.checks.at(-1)!.evidenceRefs = ["different"]; }, "inspection");
  negative(row => { row.reviews[0]!.checks.pop(); }, "missing required semantic check");
  negative(row => { row.reviews[0]!.checks[0]!.status = "failed"; }, "provenance");
  negative(row => { row.reviews[0]!.checks[1]!.status = "unknown"; }, "scope");
  negative(row => { row.reviews[0]!.agreement.hash = "different"; }, "unrelated contract");
  negative(row => { row.contract!.contract.title = "changed"; }, "invalid contract");
  negative(row => { row.admission!.execution.modelId = "different"; }, "model");
  negative(row => { row.attemptAdmissions[0]!.model.connectionId = "different"; }, "connection");
  negative(row => { row.attemptAdmissions[0]!.model.providerId = "different"; }, "provider");
  negative(row => { row.attemptAdmissions[0]!.model.reasoningEffort = "high"; }, "reasoning");
  negative(row => { row.task.runEvidenceDigest = "{}"; }, "unbound stop");
  negative(row => { row.events.find(e => e.type === "task_closed")!.payload.reviewId = "other"; }, "other review");
  negative(row => { row.events.find(e => e.type === "task_closed")!.actor = "worker"; }, "worker closure");
  negative(row => { row.events.find(e => e.type === "native_stop_confirmed")!.actor = "worker"; }, "forged stop");
  negative(row => { row.events.find(e => e.type === "report_received")!.actor = "worker"; }, "forged report");
  negative(row => { row.events.find(e => e.type === "native_stop_confirmed")!.payload.requestId = "other"; }, "other request");
  for (const field of ["modelId", "providerId", "reasoningEffort", "requestId"]) {
    negative(row => {
      const header = row.events.find(e => e.type === "native_request_observed")!;
      (header.payload.effectiveModel as Record<string, unknown>)[field] = "different";
    }, "header " + field);
  }
  for (const type of ["native_request_observed", "task_closed", "independent_review_recorded"]) {
    negative(row => { row.events = row.events.filter(e => e.type !== type); }, type);
  }
  negative(row => { row.limitations = ["event_stream_truncated"]; }, "incomplete stream");
  assert.equal(reviewedOutcome(input).outcome, "first_pass");
});

test("U13 absent legacy bindings and incomplete time records remain unknown, excluded states stay distinct", async t => {
  const f = await reviewFixture(t, "workbuddy", { semantic: true });
  await f.finish();
  const review = f.review();
  f.service.acceptReview({ ...f.op(), reviewId: review.reviewId });
  const input = read(f.store);
  for (const change of [{ contract: null }, { admission: null }, { attemptAdmissions: [] }]) {
    assert.deepEqual(reviewedOutcome({ ...input, ...change }), {
      outcome: "unknown", selection: null, reworked: false, durationMs: null,
    });
  }
  for (const state of ["cancelled", "blocked"] as const) {
    const row = structuredClone(input);
    row.task.state = state;
    row.attempts[0]!.state = state;
    assert.deepEqual(reviewedOutcome(row), {
      outcome: state, selection: input.admission!.execution, reworked: false, durationMs: null,
    });
  }
  for (const reviewedAt of [undefined, "2026-02-30T23:59:00Z", "1970-01-01T00:00:00Z"]) {
    const task = { ...input.task, reviewedAt };
    const result = reviewedOutcome({ ...input, task });
    assert.equal(result.outcome, "first_pass");
    assert.equal(result.durationMs, null);
  }
});
