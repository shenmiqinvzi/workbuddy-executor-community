import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import type { DeepSeekEvent } from "../src/deepseek-client.js";
import { stageHandoffs } from "../src/stage-handoffs.js";
import type { Stage } from "../src/stage-plan-validation.js";
import { editStagePlan, StagePlans } from "../src/stage-plans.js";
import { StageQueue, type StageRequest } from "../src/stage-queue.js";
import { StageQueueStore } from "../src/stage-queue-store.js";
import { reviewFixture } from "./support/review-fixture.js";

async function branches(t: TestContext) {
  // Use an authenticated synthetic DSH transport. Drive each task through its
  // own native request cursor, queue confirmation and independent acceptance.
  const f = await reviewFixture(t, "dsh", { semantic: true });
  await f.finish();
  const review = f.review();
  f.service.acceptReview({ ...f.op(), reviewId: review.reviewId });
  const { service, dsh, store, runs, workspace } = f;
  const baseline = f.prompts();
  const execution = store.collaboration.getTaskAdmission("task")!.execution;
  const sessionId = "session", id = "branches";
  const events: DeepSeekEvent[] = [];
  dsh.client.events = async ({ requestId, afterSeq }) => {
    const page = events.filter(event => event.requestId === requestId && event.seq > afterSeq);
    return { events: page, cursor: page.at(-1)?.seq ?? afterSeq };
  };
  const plans = new StagePlans(store.file, 3);
  const stage = (id: string, ...inputRefs: string[]): Stage => ({
    id, role: "调查", objective: "核对结果 " + id, inputRefs,
    dependencies: inputRefs.map(stageId => ({ stageId, requirement: "accepted" })),
    scope: { allowedChanges: [], permittedMetadata: [] },
    requiredChecks: [{ id: "proof", kind: "semantic", definition: "核对结果" }],
    deliverables: ["调查记录"], deliveryConditions: ["复核报告"], timeoutSeconds: 600, maxAttempts: 1,
  });
  // The join is intentionally listed first. Its two paths back to A should
  // explain a single blocker, even when the other branch is also unavailable.
  const saved = plans.save({ id, title: "两条支路", objective: "核对汇总", workspace, expectedRevision: null,
    stages: [stage("join", "A2", "A", "B"), stage("A"), stage("A2", "A"), stage("B")] });
  assert.ok(saved.ok, JSON.stringify(saved));
  const { projectId } = saved.plan;
  service.registerWorkspace(projectId, workspace, "临时项目");
  const flow = stageHandoffs(plans, store, runs);
  const queue = new StageQueue(store, service, plans, runs, async () => ({
    models: [{ execution, credits: null, pricingVerified: false }],
    sessions: [{ hostId: "host", sessionId, workspace, attached: true, busy: false }],
    policy: dsh.policy(), requiredFreeModel: null, dispatchEnabled: false, errors: [],
  }));
  const view = () => queue.view(id);
  const row = (stageId: string) => view().stages.find(item => item.stageId === stageId)!;
  const intents = () => new StageQueueStore(store).intents(id);
  function request(stageId: string, taskId: string) {
    const ready = flow.draft({ id, stageId, revision: plans.get(id)!.revision });
    assert.ok(ready.ok, JSON.stringify(ready));
    const { title, objective, timeoutSeconds, maxAttempts, scope, requiredChecks } = ready.draft;
    const proposal = { schemaVersion: "workbuddy-executor/vnext-2", taskId, execution, title, objective,
      timeoutSeconds, maxAttempts, scope, requiredChecks, workspaceId: projectId,
      collaboration: { planId: "pending", expectedPlanRevision: "pending" } };
    const plan = service.createCollaborationPlan(proposal, { mode: "manual", reason: "Synthetic test selection" });
    service.authorizeCollaborationPlan(plan.planId, plan.revision, "synthetic");
    return { reference: ready.reference, taskId, operationId: "start-" + taskId, workspace, sessionId,
      contract: { ...proposal, collaboration: { planId: plan.planId, expectedPlanRevision: plan.revision } } };
  }
  async function confirm(input: StageRequest) {
    return queue.confirmFromTrustedAction(input, (await queue.review(input)).digest);
  }
  async function start(stageId: string, taskId: string) {
    const input = request(stageId, taskId);
    const token = await confirm(input);
    const result = await queue.start(input, token);
    assert.ok(result.ok);
    return { input, token };
  }
  async function event(taskId: string, type: "waiting_input" | "failed" | "cancelled" | "completed") {
    const { requestId, cursor } = store.dshBindings.forTask(taskId)!;
    const append = (kind: DeepSeekEvent["type"], rawType: string, data?: unknown) => {
      events.push({ requestId, turnId: "turn-" + taskId, type: kind, rawType, seq: events.length,
        timestamp: new Date().toISOString(), data, text: kind === "completed" ? "TASK_STATUS: completed\nVerified" : undefined });
    };
    if (cursor < 0) {
      append("started", "turn/start");
      append("progress", "request/header", { header: { config: { provider: execution.providerId, model: execution.modelId } } });
    }
    append(type, type === "waiting_input" ? "turn/wait" : "turn/end");
    return service.sync(taskId);
  }
  async function accept({ taskId, reference }: StageRequest) {
    assert.equal((await event(taskId, "completed")).state, "needs_review");
    const op = () => ({ taskId, operationId: randomUUID(), expectedAttemptId: store.get(taskId)!.attemptId!,
      expectedRevision: store.get(taskId)!.revision! });
    const batch = service.reviewChecks(op());
    const check = service.recordInspection({ ...op(), files: [f.source], note: "Independently inspected the source" });
    const review = service.review({ ...op(), machineCheckIds: batch.machineCheckIds, note: "Checked branch result",
      semanticChecks: [{ checkId: "proof", status: "passed", note: "Reviewed the result", evidenceRefs: [check.evidenceId] }] });
    service.acceptReview({ ...op(), reviewId: review.reviewId });
    const recorded = flow.record({ ...reference, taskId, previousId: null, level: "accepted",
      summary: "已确认支路 " + reference.stageId, files: [], unresolved: [] });
    assert.ok(recorded.ok, JSON.stringify(recorded));
  }
  function correctA() {
    const edit = editStagePlan(plans.get(id)!);
    edit.stages.find(stage => stage.id === "A")!.objective = "更正规则后复核";
    const changed = plans.save(edit);
    assert.ok(changed.ok, JSON.stringify(changed));
  }
  return { service, store, queue, view, row, intents, request, confirm, start, event, accept, correctA,
    prompts: () => f.prompts() - baseline };
}

test("U9.3 a native failure blocks only its descendants, a corrected branch rejoins the accepted sibling exactly once", async t => {
  const f = await branches(t);
  const original = await f.start("A", "first");
  assert.equal((await f.event("first", "waiting_input")).state, "blocked");
  assert.equal(f.store.operations.isClosed(f.store.get("first")!), false);
  assert.equal(f.view().active?.taskId, "first");
  assert.equal(f.view().nextStageId, null);
  await assert.rejects(f.queue.review(f.request("B", "too-early")), { code: "STAGE_IN_PROGRESS" });
  assert.equal(f.prompts(), 1);

  assert.equal((await f.event("first", "failed")).state, "failed");
  assert.equal(f.store.operations.isClosed(f.store.get("first")!), true);
  assert.equal(f.view().active, null);
  assert.equal(f.view().nextStageId, "B");
  assert.equal(f.row("A").status, "blocked");
  assert.equal(f.row("A").blockedBy, undefined);
  assert.equal(f.row("A").previous, undefined);
  for (const stage of ["A2", "join"]) {
    assert.equal(f.row(stage).status, "blocked");
    assert.deepEqual(f.row(stage).blockedBy, ["A"]);
  }
  assert.equal(f.row("B").blockedBy, undefined);
  const sibling = await f.start("B", "independent");
  await f.accept(sibling.input);
  assert.equal(f.view().nextStageId, null);
  assert.equal(f.view().counts.completed, 1);
  const prior = f.view();
  f.correctA();
  for (const stage of ["A", "A2", "join"]) {
    assert.notEqual(f.row(stage).draftId, prior.stages.find(row => row.stageId === stage)!.draftId);
    assert.equal(f.row(stage).blockedBy, undefined);
  }
  assert.deepEqual(f.row("A").previous, { revision: 1, stageId: "A", taskId: "first", operationId: "start-first", status: "blocked" });
  assert.equal(f.row("A").taskId, null);
  assert.equal(f.row("A2").previous, undefined);
  assert.deepEqual(f.row("B"), prior.stages.find(row => row.stageId === "B"));
  assert.equal(f.view().nextStageId, "A");
  const repair = f.request("A", "corrected");
  await assert.rejects(f.queue.start(repair, original.token), { code: "CONFIRMATION_REQUIRED" });
  assert.equal(f.prompts(), 2);
  assert.ok((await f.queue.start(repair, await f.confirm(repair))).ok);
  await f.accept(repair);
  assert.equal(f.view().nextStageId, "A2");
  await f.accept((await f.start("A2", "follow")).input);
  assert.equal(f.view().nextStageId, "join");
  const left = f.request("join", "merge-one"), right = f.request("join", "merge-two");
  const keys = await Promise.all([f.confirm(left), f.confirm(right)]);
  const attempts = await Promise.allSettled([f.queue.start(left, keys[0]), f.queue.start(right, keys[1])]);
  assert.equal(attempts.filter(result => result.status === "fulfilled").length, 1);
  const joins = f.intents().filter(intent => intent.reference.stageId === "join");
  assert.equal(joins.length, 1);
  const winner = joins[0]!.taskId === left.taskId ? left : right;
  await f.accept(winner);
  assert.equal(f.view().counts.completed, 4);
  assert.equal(f.view().counts.blocked, 0);
  assert.equal(f.prompts(), 5);
  assert.equal(f.store.listAttempts("independent").length, 1);
  assert.equal(f.store.get("first")?.state, "failed");
  assert.equal(f.intents().length, 5);
});

test("U9.3 cancellation keeps the slot until native stop and never counts as a completed branch", async t => {
  const f = await branches(t);
  await f.start("A", "cancelled");
  await f.service.cancel("cancelled", "Synthetic stop requested");
  assert.equal(f.store.dshBindings.forTask("cancelled")?.runOpen, true);
  assert.equal(f.store.operations.isClosed(f.store.get("cancelled")!), false);
  assert.equal(f.view().nextStageId, null);
  assert.equal(f.view().active?.taskId, "cancelled");
  await assert.rejects(f.queue.review(f.request("B", "premature")), { code: "STAGE_IN_PROGRESS" });
  assert.equal(f.prompts(), 1);
  assert.equal((await f.event("cancelled", "cancelled")).state, "cancelled");
  assert.equal(f.store.operations.isClosed(f.store.get("cancelled")!), true);
  assert.equal(f.view().nextStageId, "B");
  assert.equal(f.row("A").status, "cancelled");
  assert.equal(f.view().counts.cancelled, 1);
  assert.equal(f.view().counts.completed, 0);
  assert.deepEqual(f.row("join").blockedBy, ["A"]);
  await f.start("B", "failed");
  await f.event("failed", "failed");
  assert.deepEqual(f.row("join").blockedBy?.sort(), ["A", "B"]);
  assert.deepEqual(f.row("A2").blockedBy, ["A"]);
  f.correctA();
  assert.deepEqual(f.row("A").previous, { revision: 1, stageId: "A", taskId: "cancelled",
    operationId: "start-cancelled", status: "cancelled" });
  assert.equal(f.row("B").previous, undefined);
  assert.equal(f.row("B").status, "blocked");
  assert.deepEqual(f.row("join").blockedBy, ["B"]);
  assert.equal(f.view().counts.completed, 0);
  assert.equal(f.prompts(), 2);
});
