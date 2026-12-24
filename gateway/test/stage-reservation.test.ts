import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { AdmissionError } from "../src/collaboration.js";
import type { Config } from "../src/config.js";
import { TaskCoordinator } from "../src/coordinator.js";
import type { DshSelection, DshTransport } from "../src/dsh-client.js";
import { DshTaskCoordinator } from "../src/dsh-coordinator.js";
import type { OperationRecord } from "../src/operation-admission.js";
import { TaskApplicationService } from "../src/task-application-service.js";
import { TaskStore } from "../src/task-store.js";
import type { WorkBuddyClient } from "../src/workbuddy-client.js";

type Executor = "workbuddy" | "dsh";

// Two real SQLite connections and synthetic adapters. The test queue row is
// deliberately written through the same store as the operation reservation.
function fixture(t: { after(fn: () => void): void }) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "stage-reservation-")));
  const workspace = path.join(root, "project"), runs = path.join(root, "runs");
  fs.mkdirSync(workspace);
  const store = new TaskStore(path.join(root, "tasks.sqlite")), other = new TaskStore(store.file);
  t.after(() => { other.close(); store.close(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }); });
  store.database.exec("CREATE TABLE stage_claims (operation_id TEXT PRIMARY KEY)");
  const config = { backend: "desktop-queue", dbFile: store.file, runsDir: runs, workbuddyConfigDir: root,
    maxTaskAttempts: 3, taskTimeoutSeconds: 60 } as Config;
  const effects = { reads: 0, preparations: 0, prompts: 0 };
  const client = {
    async sendMessage() { effects.prompts++; return { messageId: "synthetic", raw: {} }; },
    runSnapshot() { return undefined; },
  } as unknown as WorkBuddyClient;
  let selected: DshSelection | null = null;
  const transport: DshTransport = {
    resolveHostId: () => "host", health: async () => ({}), sessions: async () => ({ sessions: [] }),
    create: async () => { throw Error("Unexpected session creation"); },
    async session({ sessionId }) {
      effects.reads++;
      return { sessionId, workspace, attached: true, busy: false, selectedModel: selected };
    },
    models: async () => ({ pricingVerified: false, models: [{ providerId: "provider", modelId: "chosen", credits: null, reasoningEfforts: [] }] }),
    async selectModel({ sessionId, providerId, modelId, reasoningEffort }) {
      effects.preparations++;
      selected = { providerId, modelId, reasoningEffort };
      return { sessionId, workspace, attached: true, selectedModel: selected };
    },
    async prompt({ requestId }) { effects.prompts++; return { requestId, accepted: true }; },
    events: async ({ afterSeq }) => ({ cursor: afterSeq, events: [] }), cancel: async () => ({ requested: true }),
  };
  const serviceFor = (db: TaskStore) => {
    const wb = new TaskCoordinator(config, db, client,
      async () => { effects.preparations++; return { workspace, sessionId: "session" }; },
      async (_, sessionId, modelId) => ({ sessionId, modelId, selectedModel: modelId, credits: null,
        level: "selected", observedAt: new Date().toISOString() }));
    return new TaskApplicationService(wb, 3, runs, new DshTaskCoordinator(db, transport, runs));
  };
  const service = serviceFor(store);
  store.collaboration.registerWorkspace("project", workspace, "Synthetic reservation");
  function input(executorId: Executor, taskId = "task") {
    const proposal = { schemaVersion: "workbuddy-executor/vnext-2", taskId, workspaceId: "project", title: "Synthetic stage",
      objective: "Verify the reservation boundary", execution: { executorId,
        connectionId: executorId === "dsh" ? "host" : "local-workbuddy",
        providerId: executorId === "dsh" ? "provider" : "workbuddy-native", modelId: "chosen", reasoningEffort: null },
      scope: { allowedChanges: ["src/input.ts"], permittedMetadata: [] }, requiredChecks: [], timeoutSeconds: 60, maxAttempts: 3,
      collaboration: { planId: "pending", expectedPlanRevision: "pending" } };
    const plan = service.createCollaborationPlan(proposal, { mode: "manual", reason: "Synthetic test only" });
    service.authorizeCollaborationPlan(plan.planId, plan.revision, "synthetic-user");
    const contract = { ...proposal, collaboration: { planId: plan.planId, expectedPlanRevision: plan.revision } };
    return { taskId, contract, objective: contract.objective, sessionId: "session",
      operationId: "send:" + taskId, expectedRevision: null, expectedAttemptId: null };
  }
  const record = (op: OperationRecord) => {
    store.atomic(() => store.database.prepare("INSERT INTO stage_claims VALUES (?)").run(op.operationId));
  };
  const claims = (db: TaskStore) => db.database.prepare("SELECT operation_id FROM stage_claims").all().map(row => row.operation_id);
  return { store, other, service, competitor: serviceFor(other), input, effects, record, claims };
}

for (const executor of ["workbuddy", "dsh"] as const) {
  test("U9.1 " + executor + " reserves once before native reads and skips pending, completed and same-task replays", async t => {
    const f = fixture(t), input = f.input(executor);
    let calls = 0;
    const first = f.service.send(input, undefined, op => {
      calls++;
      assert.equal(op.state, "reserved");
      assert.equal(op.kind, "send");
      assert.equal(op.executor, executor);
      assert.equal(op.operationId, input.operationId);
      assert.deepEqual(f.store.operations.get(op.operationId), op);
      assert.deepEqual(f.store.operations.occupant(), { operationId: op.operationId, taskId: op.taskId, executor });
      assert.deepEqual(f.effects, { reads: 0, preparations: 0, prompts: 0 });
      f.record(op);
      assert.equal(f.other.operations.get(op.operationId), null);
      assert.equal(f.other.operations.occupant(), null);
      assert.deepEqual(f.claims(f.other), []);
      // The hook must not be able to modify the operation or input contract.
      op.operationId = "modified";
      (op.binding as { contract: { title: string } }).contract.title = "modified";
    });
    const forbidden = () => assert.fail("replay invoked the reservation callback");
    const pending = f.service.send(input, undefined, forbidden);
    const sent = await first;
    assert.ok(sent.ok);
    assert.deepEqual(await pending, sent);
    assert.deepEqual(await f.competitor.send(input, undefined, forbidden), sent);
    assert.deepEqual(await f.service.send(input), sent);
    const task = f.store.get(input.taskId)!;
    const old = await f.service.send({ ...input, operationId: "existing", expectedRevision: task.revision,
      expectedAttemptId: task.attemptId }, undefined, forbidden);
    assert.equal(old.created, false);
    assert.equal(f.store.getContract(input.taskId).state, "found");
    assert.equal(calls, 1);
    assert.deepEqual(f.claims(f.other), [input.operationId]);
    assert.equal(f.effects.prompts, 1);
    assert.equal(f.effects.preparations, 1);
    assert.doesNotMatch(JSON.stringify(f.other.operations.get(input.operationId)), /modified|onReserved/);
  });

  test("U9.1 " + executor + " rolls back rejected and asynchronous reservations without entering the host", async t => {
    const f = fixture(t), input = f.input(executor);
    const empty = () => {
      for (const db of [f.store, f.other]) {
        assert.equal(db.operations.get(input.operationId), null);
        assert.equal(db.operations.occupant(), null);
        assert.equal(db.get(input.taskId), undefined);
        assert.deepEqual(f.claims(db), []);
      }
      assert.deepEqual(f.effects, { reads: 0, preparations: 0, prompts: 0 });
    };
    await assert.rejects(f.service.send(input, undefined, op => {
      f.record(op);
      throw new AdmissionError("STAGE_INPUT_STALE", "阶段已变化。");
    }), { code: "STAGE_INPUT_STALE" });
    empty();
    await assert.rejects(f.service.send(input, undefined, op => {
      f.record(op);
      return Promise.reject(Error("unexpected asynchronous result"));
    }), { code: "INVALID_OPERATION" });
    empty();
    let resumed = false;
    await assert.rejects(f.service.send(input, undefined, async () => { await Promise.resolve(); resumed = true; }),
      { code: "INVALID_OPERATION" });
    assert.equal(resumed, false);
    empty();
    const retry = await f.service.send(input, undefined, f.record);
    assert.ok(retry.ok);
    assert.deepEqual(f.claims(f.other), [input.operationId]);
    assert.equal(f.effects.prompts, 1);
  });
}

test("U9.1 a competing connection, stale request and non-send operation never reserve another stage", async t => {
  const f = fixture(t), one = f.input("dsh", "one"), two = f.input("workbuddy", "two");
  let unexpected = 0;
  const forbidden = () => { unexpected++; };
  await assert.rejects(f.service.send({ ...one, expectedRevision: "stale" }, undefined, forbidden), { code: "STALE_REVISION" });
  const winner = f.service.send(one, undefined, f.record);
  await assert.rejects(f.competitor.send(two, undefined, forbidden), { code: "CAPACITY_OCCUPIED" });
  assert.ok((await winner).ok);
  assert.deepEqual(f.claims(f.other), [one.operationId]);
  assert.equal(f.other.operations.get(two.operationId), null);
  assert.equal(f.effects.prompts, 1);
  const task = f.store.get(one.taskId)!;
  await f.store.operations.run("rework", one.taskId, "dsh", {}, { operationId: "test-other-kind",
    expectedRevision: task.revision, expectedAttemptId: task.attemptId }, {}, async () => ({ ok: true }), forbidden);
  assert.equal(unexpected, 0);
});
