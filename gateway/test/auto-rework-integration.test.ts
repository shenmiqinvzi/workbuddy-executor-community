import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { AutoRework } from "../src/auto-rework.js";
import { reviewFixture } from "./support/review-fixture.js";

const taskId = "task", checkId = "test";

async function setup(t: TestContext, executor: "workbuddy" | "dsh") {
  const f = await reviewFixture(t, executor, { command: true, commandExitCode: 1 });
  await f.finish(true);
  let rate: string | null = "x1.00", offset = 0;
  const connect = (observe: () => Promise<string | null> = async () => rate) =>
    new AutoRework(f.store, f.service, observe, () => Date.now() + offset);
  const engine = connect();
  const target = () => ({ taskId, attemptId: f.current().attemptId!, revision: f.current().revision! });
  const grant = async () => {
    const preview = await engine.preview({ ...target(), decision: "grant", permissionId: null, rounds: 1, minutes: 15 });
    assert.equal(engine.status(taskId).state, "off");
    const permission = await engine.confirm(preview);
    const permissionId = permission.permissionId;
    assert.ok(permissionId);
    assert.equal(permission.remaining, 1);
    assert.equal(engine.status(taskId).permissionId, permissionId);
    return { permissionId, preview };
  };
  const failure = async () => {
    const result = await f.service.runReviewCommand({ ...f.op(), checkId });
    assert.equal(result.status, "failed");
    const batch = f.checks();
    assert.equal(batch.checks.find(c => c.checkId === checkId)?.status, "failed");
    return f.review(batch);
  };
  const draft = () => {
    const panel = f.service.readPanelTask(taskId);
    if (!panel.ok) assert.fail(JSON.stringify(panel));
    const value = panel.reworkDraft;
    assert.ok(value && value.kind === "rework");
    assert.equal(value.attemptId, f.current().attemptId);
    assert.ok(value.items.some(item => item.checkId === checkId && item.status === "failed"));
    assert.ok(value.feedback.trim());
    return value;
  };
  const reworks = () => f.store.operations.forTask(taskId).filter(op => op.kind === "rework");
  return { ...f, engine, connect, target, grant, failure, draft, reworks,
    expire() { offset += 16 * 60_000; },
    changeRate(value: string | null) { rate = value; } };
}

for (const executor of ["workbuddy", "dsh"] as const) {
  test("U6.3 concurrent " + executor + " review callbacks consume one round and submit one continuation", async t => {
    const f = await setup(t, executor);
    const { permissionId } = await f.grant();
    const review = await f.failure();
    const first = f.current(), agreement = f.store.getContract(taskId);
    assert.equal(f.draft().status, "review");
    assert.equal(first.attempt, 1);
    assert.equal(f.reworks().length, 0);
    const peer = f.connect();
    assert.equal(peer.status(taskId).permissionId, permissionId);
    assert.equal(peer.status("other-task").state, "off");
    const results = await Promise.all([
      f.engine.afterReview(taskId, review.reviewId),
      peer.afterReview(taskId, review.reviewId),
    ]);
    const submitted = results.find(result => result.state === "submitted");
    assert.ok(submitted?.operationId, JSON.stringify(results));
    assert.deepEqual(f.reworks().map(op => op.operationId), [submitted.operationId]);
    const permission = peer.status(taskId);
    assert.equal(permission.remaining, 0);
    assert.equal(permission.lastOperationId, submitted.operationId);

    const second = f.current();
    assert.equal(second.attempt, 2);
    assert.notEqual(second.attemptId, first.attemptId);
    assert.equal(second.sessionId, first.sessionId);
    assert.equal(second.workspace, first.workspace);
    assert.deepEqual(f.store.getContract(taskId), agreement);
    const models = f.store.collaboration.listAttemptAdmissions(taskId).map(a => a.model.selectedModel);
    assert.deepEqual(models, ["synthetic-user-choice", "synthetic-user-choice"]);
    // Consume the synthetic queue entry or DSH turn to verify actual host delivery.
    await f.finish(true);
    assert.equal(f.prompts(), executor === "dsh" ? 2 : 0);
    assert.equal(f.store.listAttempts(taskId).length, 2);
    assert.throws(() => f.service.acceptReview({ ...f.op(), reviewId: review.reviewId }), { code: "REVIEW_STALE" });
  });
}

test("U6.3 a superseded failed review cannot submit the current failure", async t => {
  const f = await setup(t, "dsh");
  await f.grant();
  const old = await f.failure();
  const current = f.review(f.checks(), "passed", old.reviewId);
  assert.notEqual(current.reviewId, old.reviewId);
  assert.equal(f.draft().revision, current.revision);
  const result = await f.engine.afterReview(taskId, old.reviewId);
  assert.notEqual(result.state, "submitted");
  assert.equal(f.current().attempt, 1);
  assert.equal(f.prompts(), 1);
  assert.equal(f.reworks().length, 0);
  assert.equal(f.draft().revision, current.revision);
});

test("U6.5 an already confirmed preview cannot replenish a revoked permission", async t => {
  const f = await setup(t, "workbuddy");
  const { preview, permissionId } = await f.grant();
  await assert.rejects(async () => f.engine.confirm(preview));
  const review = await f.failure();
  const revoke = await f.engine.preview({ ...f.target(), decision: "revoke", permissionId, rounds: null, minutes: null });
  await f.engine.confirm(revoke);
  const revoked = f.engine.status(taskId);
  await assert.rejects(async () => f.engine.confirm(preview));
  assert.deepEqual(f.engine.status(taskId), revoked);
  assert.notEqual((await f.engine.afterReview(taskId, review.reviewId)).state, "submitted");
  assert.equal(f.current().attempt, 1);
  assert.equal(f.reworks().length, 0);
  f.draft();
});

for (const cause of ["no permission", "expiry", "rate change", "unknown rate", "workspace change"] as const) {
  test("U6.5 " + cause + " preserves the failed review draft without another host turn", async t => {
    const f = await setup(t, "dsh");
    if (cause !== "no permission") await f.grant();
    const review = await f.failure();
    const original = f.draft();
    assert.equal(original.status, "review");
    if (cause === "expiry") f.expire();
    if (cause === "rate change") f.changeRate("x2.00");
    if (cause === "unknown rate") f.changeRate(null);
    if (cause === "workspace change") {
      // This file is within the authorized scope but was absent during the review.
      fs.writeFileSync(path.join(f.workspace, "src", "late.js"), "export const late = true;\n");
    }
    const result = await f.engine.afterReview(taskId, review.reviewId);
    if (cause === "no permission") assert.equal(result.state, "off");
    else assert.notEqual(result.state, "submitted");
    assert.equal(f.current().attemptId, original.attemptId);
    assert.equal(f.store.listAttempts(taskId).length, 1);
    assert.equal(f.prompts(), 1);
    assert.equal(f.reworks().length, 0);
    assert.deepEqual(f.draft().items, original.items);
  });
}

for (const [executor, change, code] of [
  ["dsh", "revocation", "PERMISSION_STALE"],
  ["dsh", "rate change", "QUOTE_CHANGED"],
  ["dsh", "expiry", "PERMISSION_STALE"],
  ["dsh", "model drift", "MODEL_BINDING_CHANGED"],
  ["dsh", "reduced budget", "ATTEMPT_LIMIT"],
  ["workbuddy", "revocation", "PERMISSION_STALE"],
] as const) {
  test("U6.5 " + executor + " rejects " + change + " at the final quote before reserving a turn", async t => {
    const f = await setup(t, executor);
    const { permissionId } = await f.grant();
    const review = await f.failure();
    const original = f.draft();
    const sample = () => ({
      operation: f.reworks()[0]?.state ?? null, attemptId: f.current().attemptId,
      binding: f.store.dshBindings.forTask(taskId), remaining: f.engine.status(taskId).remaining,
    });
    const initial = sample(), quotes: ReturnType<typeof sample>[] = [];
    assert.equal(initial.operation, null);
    if (executor === "dsh") assert.equal(initial.binding?.attemptId, initial.attemptId);

    // Drive the race from the trusted quote callback, with no timers or polling.
    // The second call runs after operation admission but before the atomic debit.
    const runner = f.connect(async () => {
      const current = sample();
      quotes.push(current);
      if (current.operation !== "reserved") return "x1.00";
      if (change === "rate change") return "x2.00";
      if (change === "expiry") f.expire();
      if (change === "revocation") {
        const preview = await f.engine.preview({ ...f.target(), decision: "revoke", permissionId, rounds: null, minutes: null });
        await f.engine.confirm(preview);
      }
      if (change === "reduced budget") f.store.collaboration.setPolicy({ ...f.dsh.policy(), maxAttempts: 1 });
      if (change === "model drift") {
        const session = await f.dsh.client.session(initial.binding!);
        t.mock.method(f.dsh.client, "session", async () => ({
          ...session, selectedModel: { ...session.selectedModel!, modelId: "different-native-selection" },
        }));
      }
      return "x1.00";
    });
    const result = await runner.afterReview(taskId, review.reviewId);
    assert.deepEqual(quotes, [initial, { ...initial, operation: "reserved" }]);
    assert.equal(result.code, change === "expiry" ? "expired" : code);
    assert.equal(result.state, change === "expiry" || change === "revocation" ? "noop" : "paused");
    const operations = f.reworks();
    assert.equal(operations.length, 1);
    assert.equal(operations[0]!.error?.code, code);
    assert.deepEqual(sample(), { ...initial, operation: "rejected" });
    const status = f.engine.status(taskId);
    assert.equal(status.permissionId, permissionId);
    assert.equal(status.remaining, 1);
    assert.ok(status.reason?.trim());
    assert.equal(status.state, change === "revocation" ? "revoked" : change === "expiry" ? "expired" : "paused");
    assert.equal(f.store.listAttempts(taskId).length, 1);
    assert.equal(f.prompts(), executor === "dsh" ? 1 : 0);
    assert.deepEqual(f.draft().items, original.items);
  });
}

test("U6.3 an unconfirmed stop or a grant beyond the original attempt limit fails before pricing", async t => {
  const f = await reviewFixture(t, "workbuddy", { command: true });
  await f.finish(false);
  let quotes = 0;
  const engine = new AutoRework(f.store, f.service, async () => { quotes++; return "x1.00"; });
  const preview = (rounds: number) => engine.preview({
    taskId, attemptId: f.current().attemptId!, revision: f.current().revision!,
    decision: "grant", permissionId: null, rounds, minutes: 15,
  });
  await assert.rejects(preview(1), { code: "STOP_UNCONFIRMED" });
  f.queue.observeNative(f.current().attemptId!, { state: "idle", workspace: f.workspace });
  await f.service.sync(taskId);
  // The fixture contract allows three turns in total. The first has already run.
  await assert.rejects(preview(3), { code: "ATTEMPT_LIMIT" });
  assert.equal(quotes, 0);
  assert.equal(engine.status(taskId).state, "off");
  assert.equal(f.store.listAttempts(taskId).length, 1);
});
