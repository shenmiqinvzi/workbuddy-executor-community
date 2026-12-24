import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";
import { AdmissionError } from "../src/collaboration.js";
import { operationDigest, type SendReservation } from "../src/operation-admission.js";
import { stageHandoffs } from "../src/stage-handoffs.js";
import { manualStageAdmission } from "../src/stage-manual-admission.js";
import { StagePlans, editStagePlan } from "../src/stage-plans.js";
import { StageQueueControl } from "../src/stage-queue-control.js";
import { StageQueueStore } from "../src/stage-queue-store.js";
import { validateSupportedTaskContract } from "../src/task-contract.js";
import { TaskStore } from "../src/task-store.js";

function fixture(t: TestContext) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "stage-manual-")));
  const workspace = path.join(root, "sample"), runs = path.join(root, "runs");
  fs.mkdirSync(workspace);
  const store = new TaskStore(path.join(root, "tasks.sqlite")), other = new TaskStore(store.file);
  t.after(() => { other.close(); store.close(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 4 }); });
  const plans = new StagePlans(store.file, 3), flow = stageHandoffs(plans, store, runs);
  const control = new StageQueueControl(other, plans), queue = new StageQueueStore(other);
  function create(id: string) {
    const saved = plans.save({ id, workspace, title: "阶段", objective: "核对规则", expectedRevision: null,
      stages: [{ id: "survey", role: "调查", objective: "核对规则", dependencies: [], inputRefs: [],
        scope: { allowedChanges: [], permittedMetadata: [] }, deliverables: ["结果"], deliveryConditions: ["确认结果"],
        requiredChecks: [{ id: "proof", kind: "semantic", definition: "核对规则" }], timeoutSeconds: 600, maxAttempts: 1 }] });
    assert(saved.ok, JSON.stringify(saved));
    const draft = flow.draft({ id, revision: 1, stageId: "survey" });
    assert(draft.ok, JSON.stringify(draft));
    return draft;
  }
  const { reference, draft } = create("plan");
  const legacy = create("legacy").reference;
  const { title, objective, projectId, scope, requiredChecks, timeoutSeconds, maxAttempts } = draft;
  const taskId = "queued", sessionId = "fixture", collaborationId = "choice";
  const contract = { schemaVersion: "workbuddy-executor/vnext-2", taskId, title, objective, workspaceId: projectId,
    scope, requiredChecks, timeoutSeconds, maxAttempts, collaboration: { planId: collaborationId, expectedPlanRevision: "1" },
    execution: { executorId: "dsh", connectionId: "local", providerId: "test", modelId: "synthetic", reasoningEffort: "max" } };
  const params = { taskId, contract, objective, sessionId, workspace };
  const op = { operationId: "send-queued", expectedRevision: null, expectedAttemptId: null };
  async function failQueuedStart() {
    const valid = validateSupportedTaskContract(contract);
    assert(valid.ok, JSON.stringify(valid));
    const ticket = { reference, taskId, operationId: op.operationId, contractHash: valid.contractHash, collaborationId,
      sessionId, quoteDigest: operationDigest("synthetic"), expiresAt: Date.now() + 60_000 };
    const key = queue.issue(ticket);
    // Commit a real reservation, then fail before the adapter sees any work.
    await assert.rejects(other.operations.run("send", taskId, "dsh", params, op, { contract, sessionId },
      async () => { throw new AdmissionError("FIXTURE_REFUSAL", "Synthetic refusal"); },
      () => queue.consume(ticket, key)), { code: "FIXTURE_REFUSAL" });
    assert.equal(other.operations.occupant(), null);
  }
  let effects = 0;
  const reserve = (guard: SendReservation) => store.operations.run("send", "manual", "workbuddy", {},
    { ...op, operationId: "send-manual" }, {}, async () => ({ effects: ++effects }), guard);
  function unchanged() {
    assert.equal(effects, 0);
    assert.equal(store.operations.get("send-manual"), null);
    assert.equal(store.operations.occupant(), null);
  }
  return { root, runs, store, plans, control, queue, reference, legacy, reserve, unchanged, failQueuedStart,
    args: { ...params, ...op, stageReference: reference, detail: "full" } };
}

test("U9.3 manual admission remains read-only for U8 plans and detects a pause/resume during preflight", async t => {
  const { store, plans, reference, reserve, control, unchanged } = fixture(t);
  const guard = () => manualStageAdmission(store, plans, reference);
  const before = guard();
  assert.deepEqual(store.database.prepare("SELECT name FROM sqlite_schema WHERE name LIKE 'stage_queue_%'").all(), []);
  const { id, revision } = reference;
  control.set({ id, revision, expectedVersion: 0, paused: true });
  assert.throws(guard, { code: "STAGE_PAUSED" });
  assert.throws(() => reserve(before), { code: "STAGE_PAUSED" });
  unchanged();
  control.set({ id, revision, expectedVersion: 1, paused: false });
  assert.throws(() => reserve(before), { code: "STAGE_CONTROL_CONFLICT" });
  unchanged();
  assert.equal((await reserve(guard())).effects, 1);
  assert.equal(store.database.prepare("SELECT name FROM sqlite_schema WHERE name='stage_queue_intents'").get(), undefined);
});

test("U9.3 editing a legacy plan during admission rolls back the manual reservation", t => {
  const { store, plans, reference, reserve, unchanged } = fixture(t);
  const before = manualStageAdmission(store, plans, reference);
  const edit = editStagePlan(plans.get(reference.id)!);
  edit.stages[0]!.objective = "重新核对条件";
  assert(plans.save(edit).ok);
  assert.throws(() => reserve(before), { code: "STAGE_REVISION_CONFLICT" });
  unchanged();
});

test("U9.3 a competing queue reservation wins even after refusal and across revisions, only for its own plan", async t => {
  const { store, plans, reference, legacy, reserve, failQueuedStart, unchanged, queue } = fixture(t);
  const stale = manualStageAdmission(store, plans, reference);
  await failQueuedStart();
  const required = { code: "STAGE_QUEUE_REQUIRED" };
  assert.throws(() => reserve(stale), required);
  unchanged();
  const edit = editStagePlan(plans.get(reference.id)!);
  edit.stages[0]!.objective = "核对修订后的规则";
  assert(plans.save(edit).ok);
  assert.throws(() => manualStageAdmission(store, plans, { ...reference, revision: 2 }), required);
  assert.equal((await reserve(manualStageAdmission(store, plans, legacy))).effects, 1);
  assert.deepEqual(queue.intents(legacy.id), []);
  assert.equal(queue.intents(reference.id).length, 1);
});

test("U9.3 MCP forbids a new manual stage but retains parameter-checked historical receipts while paused", async t => {
  const { root, runs, store, args, control, reference, failQueuedStart } = fixture(t);
  await failQueuedStart();
  const client = new Client({ name: "synthetic-stage-admission", version: "1" });
  const transport = new StdioClientTransport({ command: process.execPath, stderr: "pipe",
    args: ["--import", new URL("./support/typescript-loader.mjs", import.meta.url).href,
      fileURLToPath(new URL("../src/server.ts", import.meta.url))],
    cwd: path.dirname(fileURLToPath(new URL("../package.json", import.meta.url))),
    env: { ...getDefaultEnvironment(), WORKBUDDY_BACKEND: "desktop-queue", WORKBUDDY_DB_FILE: store.file,
      WORKBUDDY_RUNS_DIR: runs, WORKBUDDY_CONFIG_DIR: root, WORKBUDDY_DSH_ENABLED: "0",
      WORKBUDDY_CLI_ELECTRON: process.execPath, WORKBUDDY_SERVICE_CONFIG: path.join(root, "unused-service.json") } });
  const send = async (overrides: Record<string, unknown>) => {
    const response = await client.callTool({ name: "workbuddy_send_task", arguments: { ...args, ...overrides } });
    const data = JSON.parse((response.content as { text: string }[])[0]!.text);
    assert.equal(data.ok, false);
    return data.code;
  };
  try {
    await client.connect(transport);
    const replacement = { operationId: "new-send", taskId: "other", contract: { ...args.contract, taskId: "other" } };
    assert.equal(await send(replacement), "STAGE_QUEUE_REQUIRED");
    control.set({ id: reference.id, revision: 1, expectedVersion: 0, paused: true });
    assert.equal(await send(replacement), "STAGE_PAUSED");
    assert.equal(await send({}), "FIXTURE_REFUSAL");
    assert.equal(await send({ objective: "changed" }), "OPERATION_CONFLICT");
    assert.equal(store.operations.get("new-send"), null);
    assert.equal(store.operations.forTask(args.taskId).length, 1);
  } finally { await client.close(); }
});
