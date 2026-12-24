import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { AdmissionError } from "../src/collaboration.js";
import type { DshSelection, DshTransport } from "../src/dsh-client.js";
import { DshTaskCoordinator } from "../src/dsh-coordinator.js";
import type { SendRecheck } from "../src/operation-admission.js";
import { RunJournal } from "../src/run-journal.js";
import { TaskStore } from "../src/task-store.js";

function fixture(t: TestContext) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "dsh-before-send-")));
  const workspace = path.join(root, "project"), runs = path.join(root, "runs");
  fs.mkdirSync(workspace);
  const store = new TaskStore(path.join(root, "tasks.sqlite"));
  t.after(() => { store.close(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }); });
  const events: string[] = [];
  let selected: DshSelection | null = null;
  const execution = { executorId: "dsh", connectionId: "host", providerId: "provider", modelId: "chosen", reasoningEffort: null };
  const client: DshTransport = {
    resolveHostId: () => execution.connectionId, health: async () => ({}), sessions: async () => ({ sessions: [] }),
    create: async () => { throw Error("Unexpected session creation"); },
    async session({ sessionId }) {
      events.push("session");
      return { sessionId, workspace, attached: true, busy: false, selectedModel: selected };
    },
    models: async () => ({ pricingVerified: false, models: [{ ...execution, credits: "unverified", reasoningEfforts: [] }] }),
    async selectModel({ sessionId, providerId, modelId, reasoningEffort }) {
      events.push("select");
      selected = { providerId, modelId, reasoningEffort };
      return { sessionId, workspace, attached: true, selectedModel: selected };
    },
    async prompt({ requestId }) { events.push("prompt"); return { requestId, accepted: true }; },
    events: async ({ afterSeq }) => ({ cursor: afterSeq, events: [] }), cancel: async () => ({ requested: true }),
  };
  const coordinator = new DshTaskCoordinator(store, client, runs);
  store.collaboration.registerWorkspace("project", workspace, "Synthetic project");
  function request(taskId: string) {
    const proposal = { schemaVersion: "workbuddy-executor/vnext-2", taskId, workspaceId: "project", title: "Synthetic DSH task",
      objective: "Verify the synthetic adapter", execution, timeoutSeconds: 60, maxAttempts: 1,
      scope: { allowedChanges: [], permittedMetadata: [] }, requiredChecks: [],
      collaboration: { planId: "placeholder", expectedPlanRevision: "placeholder" } };
    const plan = store.operations.metadata("plan_create", taskId, proposal, {},
      () => store.collaboration.createPlan(proposal, coordinator.policy(), { mode: "manual", reason: "Explicit test action" }));
    store.operations.metadata("plan_authorize", taskId, { planId: plan.planId }, {},
      () => store.collaboration.authorizePlan(plan.planId, plan.revision, coordinator.policy(), "synthetic-user-action"));
    const contract = { ...proposal, collaboration: { planId: plan.planId, expectedPlanRevision: plan.revision } };
    return { taskId, contract, objective: proposal.objective, sessionId: "session", operationId: `send-${taskId}`,
      expectedRevision: null, expectedAttemptId: null };
  }
  return { store, runs, workspace, client, coordinator, request, events };
}

for (const phase of ["preparing", "reserved"] as const) for (const failure of ["material", "quote"]) {
  test(`DSH ${phase} ${failure} refusal keeps the original slot until a verified U5 close`, async t => {
    const { store, runs, coordinator, request, events } = fixture(t);
    const input = request("original"), { taskId, operationId } = input;
    const verify = (kind: string) => {
      if (kind === failure && store.dshBindings.forTask(taskId)?.dispatch === phase)
        throw new AdmissionError("CROSS_REVIEW_STALE", "Synthetic change.");
    };
    const recheck: SendRecheck = () => verify("material");
    recheck.verifyQuote = async () => verify("quote");
    const result = await coordinator.send(input, recheck);
    assert.equal(result.ok, false);
    assert.equal("code" in result && result.code, "CROSS_REVIEW_STALE");
    assert.equal(events.includes("prompt"), false);
    assert.equal(events.includes("select"), phase === "reserved");
    const operation = store.operations.get(operationId)!, binding = store.dshBindings.forTask(taskId)!;
    assert.equal(operation.dispatchEnteredAt, undefined);
    assert.equal(operation.attemptId, phase === "reserved" ? binding.attemptId : null);
    assert.equal(binding.dispatch, phase === "reserved" ? "rejected" : "preparing");
    assert.equal(binding.runOpen, phase === "preparing");
    assert.equal(binding.terminalSeq, undefined);
    if (phase === "reserved") {
      const snapshot = new RunJournal(runs, binding.attemptId).snapshot()!;
      assert.equal(snapshot.nativeStopSource, "not_dispatched");
      assert.equal(snapshot.dsh?.terminal, undefined);
    }
    assert.equal(store.operations.occupant()?.operationId, operationId);
    await assert.rejects(coordinator.send(request("too-soon")), { code: "CAPACITY_OCCUPIED" });

    // A separate connection resolves only this exact operation and attempt.
    const reopened = new TaskStore(store.file);
    try {
      const recovery = reopened.recoveries, view = recovery.inspect(operationId, runs);
      assert.deepEqual(view.available, ["close"]);
      assert.equal(view.proof.close, "not_dispatched");
      assert.equal(view.proof.reconcile, null);
      const close = { action: "close" as const, operationId: "close-original", targetOperationId: operationId,
        expectedOperationToken: view.operationToken, expectedEvidenceToken: view.evidenceToken,
        expectedRevision: view.revision, expectedAttemptId: view.attemptId, reason: "Verified local refusal" };
      assert.throws(() => recovery.resolve(close, runs, "missing"), { code: "AUTHORIZATION_REQUIRED" });
      const decision = recovery.resolve(close, runs, recovery.authorize(close, runs, "synthetic-human"));
      assert.equal(decision.proof, "not_dispatched");
      assert.equal(decision.attemptId, operation.attemptId);
    } finally { reopened.close(); }

    assert.equal(store.operations.occupant(), null);
    assert.equal(store.operations.isClosed(store.get(taskId)!), true);
    assert.equal(store.dshBindings.forTask(taskId)!.runOpen, false);
    assert.deepEqual(store.operations.listUnfinished(), []);
    const original = store.get(taskId)!;
    assert.equal(original.state, "cancelled");
    if (operation.state === "succeeded") assert.deepEqual(await coordinator.send(input), result);
    else await assert.rejects(coordinator.send(input), { code: "OPERATION_RESOLVED" });
    assert.equal((await coordinator.send(request("next"))).ok, true);
    assert.deepEqual(store.operations.get(operationId), operation);
    assert.deepEqual(store.get(taskId), original);
    assert.equal(events.filter(event => event === "prompt").length, 1);
  });
}

test("DSH selection returns before a workspace race, preserving the unconsumed reservation for U5", async t => {
  const { store, runs, workspace, client, coordinator, request, events } = fixture(t);
  const input = request("original"), { taskId, operationId } = input;
  const file = path.join(workspace, "README.md"), select = client.selectModel;
  fs.writeFileSync(file, "Original");
  client.selectModel = async args => {
    const result = await select(args);
    fs.appendFileSync(file, "Changed");
    return result;
  };
  const result = await coordinator.send(input);
  assert.equal("code" in result && result.code, "SCOPE_WORKSPACE_CHANGED");
  assert.equal(events.includes("prompt"), false);
  const operation = store.operations.get(operationId)!, binding = store.dshBindings.forTask(taskId)!;
  assert.equal(operation.attemptId, binding.requestId);
  assert.equal(operation.dispatchEnteredAt, undefined);
  assert.ok(operation.preparationCompletedAt);
  assert.equal(store.get(taskId)!.attemptId, undefined);
  assert.equal(store.collaboration.getAttempt(binding.requestId), null);
  const db = store.database.prepare("UPDATE task_operations SET body_json=? WHERE operation_id=?");
  for (const marker of [undefined, "different-reservation"]) {
    const historical = { ...operation, result: { ok: false, refusedBeforeAttempt: marker } };
    db.run(JSON.stringify(historical), operationId);
    assert.deepEqual(store.recoveries.inspect(operationId, runs).available, []);
  }
  db.run(JSON.stringify(operation), operationId);
  const recovery = store.recoveries, view = recovery.inspect(operationId, runs);
  assert.equal(view.attemptId, null);
  assert.deepEqual(view.available, ["close"]);
  const close = { action: "close" as const, operationId: "close-original", targetOperationId: operationId,
    expectedOperationToken: view.operationToken, expectedEvidenceToken: view.evidenceToken,
    expectedRevision: view.revision, expectedAttemptId: null, reason: "Verified original guard refusal" };
  const decision = recovery.resolve(close, runs, recovery.authorize(close, runs, "synthetic-human"));
  assert.equal(decision.proof, "not_dispatched");
  assert.equal(decision.attemptId, null);
  assert.equal(recovery.inspect(operationId, runs).guidance.code, "closed");
  assert.equal(store.operations.occupant(), null);
  assert.equal((await coordinator.send(request("next"))).ok, true);
  assert.equal(events.filter(event => event === "prompt").length, 1);
  assert.deepEqual(store.operations.get(operationId), operation);
});

test("DSH verifies one catalog price and refreshes the quote before the last session read and material check", async t => {
  const { request, coordinator, events } = fixture(t);
  const recheck: SendRecheck = () => { events.push("material"); };
  recheck.verifyRate = (verified, credits) => events.push(`rate:${verified}:${credits}`);
  recheck.verifyQuote = async () => { events.push("quote"); };
  assert.equal((await coordinator.send(request("original"), recheck)).ok, true);
  assert.deepEqual(events, ["session", "rate:false:null", "material", "session", "quote", "material", "select",
    "session", "quote", "session", "material", "prompt"]);
});

test("DSH rejects a changed rate or duplicate catalog before selection and task creation", async t => {
  for (const duplicate of [true, false]) {
    const { store, client, coordinator, request, events } = fixture(t);
    const model = { providerId: "provider", modelId: "chosen", credits: "x2", reasoningEfforts: [] };
    client.models = async () => ({ pricingVerified: true, models: duplicate ? [model, model] : [model] });
    const recheck: SendRecheck = () => { throw Error("Unexpected material check"); };
    recheck.verifyRate = (verified, credits) => {
      assert.deepEqual([verified, credits], [true, "x2"]);
      throw new AdmissionError("CROSS_REVIEW_STALE", "Synthetic rate change.");
    };
    await assert.rejects(coordinator.send(request("original"), recheck), { code: duplicate ? "MODEL_UNVERIFIED" : "CROSS_REVIEW_STALE" });
    assert.equal(store.get("original"), undefined);
    assert.equal(store.operations.occupant(), null);
    assert.deepEqual(events, ["session"]);
  }
});

for (const failure of ["selection", "boundary", "legacy", "operation", "journal", "prompt"]) {
  test(`DSH retains the original uncertain binding on ${failure} failure`, async t => {
    const { store, runs, client, coordinator, request } = fixture(t);
    const input = request("original"), { operationId, taskId } = input;
    if (failure === "selection") client.selectModel = async () => { throw Error("Lost selection response"); };
    if (failure === "prompt") client.prompt = async () => { throw Error("Lost prompt response"); };
    const result = await coordinator.send(input, () => {
      const binding = store.dshBindings.forTask(taskId);
      if (binding?.dispatch !== "reserved") return;
      if (failure === "boundary") store.operations.nativeBoundary(taskId, binding.attemptId);
      else if (failure === "legacy" || failure === "operation") {
        const operation = store.operations.get(operationId)!;
        if (failure === "legacy") delete operation.phaseVersion;
        else operation.parameterDigest = "different-operation";
        store.database.prepare("UPDATE task_operations SET body_json=? WHERE operation_id=?").run(JSON.stringify(operation), operationId);
      } else if (failure === "journal") {
        const journal = new RunJournal(runs, binding.attemptId);
        journal.save({ ...journal.snapshot()!, attemptId: RunJournal.newId() });
      } else return;
      throw new AdmissionError("CROSS_REVIEW_STALE", "Synthetic race.");
    });
    assert.equal(result.ok, false);
    const binding = store.dshBindings.forTask(taskId)!;
    assert.equal(binding.dispatch, "uncertain");
    assert.equal(binding.runOpen, true);
    assert.equal(store.operations.occupant()?.operationId, operationId);
    assert.deepEqual(store.recoveries.inspect(operationId, runs).available, []);
    await assert.rejects(coordinator.send(input), { code: failure === "operation" ? "OPERATION_CONFLICT" : "OUTCOME_UNKNOWN" });
    await assert.rejects(coordinator.send(request("other")), { code: "CAPACITY_OCCUPIED" });
    assert.deepEqual(store.dshBindings.forTask(taskId), binding);
  });
}
