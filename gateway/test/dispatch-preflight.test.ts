import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { defaultModelPolicy } from "../src/collaboration.js";
import { DesktopDispatchSession, type DesktopCatalogSource } from "../src/desktop-dispatch.js";
import { inspectGatewayRequest } from "../src/gateway-preflight.js";
import { TaskStore } from "../src/task-store.js";

function fixture(t: TestContext) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "dispatch-preflight-")));
  const workspace = path.join(root, "repo"), database = path.join(root, "tasks.sqlite");
  fs.mkdirSync(workspace);
  const store = new TaskStore(database);
  t.after(() => { store.close(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }); });
  const source: DesktopCatalogSource = {
    dispatchEnabled: true, policy: defaultModelPolicy(), requiredFreeModel: null, errors: [],
    models: [{ execution: { executorId: "workbuddy", connectionId: "local-workbuddy", providerId: "workbuddy-native",
      modelId: "local-test", reasoningEffort: null }, pricingVerified: false, credits: null }],
    sessions: [],
  };
  const file = path.join(workspace, "input.txt");
  fs.writeFileSync(file, "one");
  const command = JSON.stringify({ executable: process.execPath, cwd: workspace,
    args: ["-e", "require('fs').writeFileSync('must-not-run', 'x')"], inputs: ["input.txt"], timeoutSeconds: 1 });
  let sends = 0, reads = 0, registrations = 0;
  const session = new DesktopDispatchSession({
    requireConfirmation: true, isolationDatabase: database,
    projects: { candidates: () => [], find: () => null, remember: () => { registrations++; throw Error("unused"); } },
    catalog: async (_, mode) => { assert.notEqual(mode, "refresh"); reads++; return structuredClone(source); },
    receipt: () => null, enqueue: async () => { sends++; throw Error("unexpected enqueue"); },
  });
  const form = async () => {
    const catalog = await session.catalog();
    assert.equal(catalog.supportsPreflight, true);
    return { catalogId: catalog.catalogId, modelKey: catalog.models[0]!.key, workspace, projectId: null,
      allowedChanges: [], permittedMetadata: [], checks: [command], sessionId: null as string | null };
  };
  return { root, workspace, database, store, source, session, command, form, file,
    counts: () => ({ sends, reads, registrations }) };
}

test("U4.1 gateway preflight compares the caller's tools and never runs even an executable check", async t => {
  const f = fixture(t);
  const parameters = { workspace: f.workspace, model: "local-test", taskId: "preflight-only", acceptanceCommands: [f.command] };
  const inspect = (clientTools?: { name: string; parameters: string[] }[]) =>
    inspectGatewayRequest({ ...parameters, clientTools }, f.store, f.database, async () => f.source);
  const old = await inspect([{ name: "workbuddy_send_task", parameters: ["workspace"] }]);
  assert.equal(old.ready, false);
  assert.equal(old.preflightFingerprint, null);
  assert.ok(old.checks.some(c => c.code.includes("workbuddy_list_models") && c.next));
  assert.ok(old.checks.some(c => c.code.includes("workbuddy_send_task.model") && c.next));
  const tools = [{ name: "workbuddy_send_task", parameters: ["model", "workspace", "preflightFingerprint", "taskId", "acceptanceCommands"] },
    { name: "workbuddy_list_models", parameters: [] }];
  const ready = await inspect(tools);
  assert.equal(ready.ready, true, JSON.stringify(ready.checks));
  assert.equal(ready.readOnly, true);
  assert.match(ready.preflightFingerprint!, /^[a-f0-9]{64}$/);
  const noInventory = await inspect();
  assert.ok(noInventory.checks.some(c => c.code === "client.tools" && !c.required && c.status === "unknown"));
  assert.equal(ready.preflightFingerprint, noInventory.preflightFingerprint);
  fs.writeFileSync(f.file, "two");
  assert.notEqual((await inspect(tools)).preflightFingerprint, ready.preflightFingerprint);
  assert.deepEqual(fs.readdirSync(f.workspace), ["input.txt"]);
  assert.equal(f.store.get("preflight-only"), undefined);
  assert.equal(f.store.database.prepare("SELECT count(*) AS n FROM task_operations").get()!.n, 0);
});

test("U4.2 unified DSH checks the registered project, plan and original session without consuming authorization", async t => {
  const f = fixture(t);
  const execution = { executorId: "dsh" as const, connectionId: "host", providerId: "provider", modelId: "demo", reasoningEffort: "low" };
  f.source.models[0]!.execution = execution;
  const session = { hostId: "host", sessionId: "original", workspace: f.workspace, attached: true, busy: false };
  f.source.sessions.push(session);
  const proposal = { schemaVersion: "workbuddy-executor/vnext-2", taskId: "task-u4", workspaceId: "project-u4", title: "Check",
    objective: "Review input", timeoutSeconds: 60, maxAttempts: 1, execution,
    collaboration: { planId: "pending", expectedPlanRevision: "pending" }, scope: { allowedChanges: [], permittedMetadata: [] },
    requiredChecks: [{ id: "check-input", kind: "command", definition: f.command }] };
  const service = f.store.collaboration;
  service.registerWorkspace(proposal.workspaceId, f.workspace, "synthetic");
  const plan = service.createPlan(proposal, f.source.policy, { mode: "manual", reason: "isolated fixture" });
  const contract = { ...proposal, collaboration: { planId: plan.planId, expectedPlanRevision: plan.revision } };
  const inspect = (workspace: string, complete = true) => inspectGatewayRequest({
    contract, workspace, sessionId: session.sessionId, clientTools: [
      { name: "workbuddy_send_task", parameters: ["workspace", "preflightFingerprint", "contract", ...(complete ? ["sessionId"] : [])] },
      { name: "workbuddy_list_dsh_sessions", parameters: ["workspace"] },
    ],
  }, f.store, f.database, async () => f.source);
  const before = await inspect(f.workspace);
  assert.ok(before.checks.some(c => c.code === "PLAN_CONFIRMATION_REQUIRED"));
  service.authorizePlan(plan.planId, plan.revision, f.source.policy, "test-only");
  assert.equal((await inspect(f.workspace, false)).ready, false);
  const valid = await inspect(f.workspace);
  assert.equal(valid.ready, true, JSON.stringify(valid.checks));
  assert.equal(service.getPlan(plan.planId).consumedBy, null);
  session.workspace = f.root;
  const other = await inspect(f.root);
  assert.ok(other.checks.some(c => c.code === "WORKSPACE_CONFLICT"));
  assert.equal(f.store.get(proposal.taskId), undefined);
});

test("U4.2 desktop lists independent blockers, rechecks live facts and never re-registers, prepares or enqueues", async t => {
  const f = fixture(t);
  const model = f.source.models[0]!;
  model.execution = { executorId: "dsh", connectionId: "host", providerId: "provider", modelId: "demo", reasoningEffort: "low" };
  const session = { hostId: "host", sessionId: "selected", workspace: f.workspace, attached: true, busy: true };
  f.source.sessions.push(session);
  const request = { ...await f.form(), sessionId: "selected", predictIsolation: false };
  fs.unlinkSync(f.file);
  model.execution.reasoningEffort = "high";
  const invalid = await f.session.inspect(request);
  assert.equal(invalid.ready, false);
  for (const code of ["MODEL_UNVERIFIED", "SESSION_REQUIRED", "CHECK_INPUT_MISSING"]) {
    assert.ok(invalid.checks.some(c => c.code === code && c.status === "blocked" && c.source && c.next), JSON.stringify(invalid));
  }
  fs.writeFileSync(f.file, "one");
  model.execution.reasoningEffort = "low";
  session.busy = false;
  session.workspace = f.root;
  const wrong = await f.session.inspect(request);
  assert.equal(wrong.ready, false);
  assert.ok(wrong.checks.some(c => c.code === "SESSION_REQUIRED" && c.message.includes("不属于")));
  session.workspace = f.workspace;
  const ready = await f.session.inspect(request);
  assert.equal(ready.ready, true, JSON.stringify(ready.checks));
  assert.equal(ready.phase, "actual");
  assert.equal(ready.binding.revision, null);
  assert.deepEqual(f.counts(), { sends: 0, registrations: 0, reads: 4 });
  assert.deepEqual(fs.readdirSync(f.workspace), ["input.txt"]);
  await assert.rejects(f.session.inspect({ ...request, confirmationId: "not-a-ticket" }), { code: "INVALID_REQUEST" });
});

test("U4.3 editing an input or the catalog after review invalidates the native confirmation before enqueue", async t => {
  const f = fixture(t);
  for (const change of ["input", "catalog"]) {
    const draft = f.session.preview({ ...await f.form(), title: "Check", objective: "Review", maxAttempts: 1, timeoutSeconds: 60 });
    assert.equal(draft.preflight?.ready, true, JSON.stringify(draft.preflight));
    assert.equal(draft.preflight.binding.revision, draft.revision);
    const ticket = f.session.review(draft.draftId, draft.digest);
    if (change === "input") fs.writeFileSync(f.file, "two");
    else f.source.models.push({ ...f.source.models[0]!, execution: { ...f.source.models[0]!.execution, modelId: "another" } });
    await assert.rejects(f.session.commit(draft.draftId, draft.digest, ticket.confirmationId), { code: "PREFLIGHT_STALE" });
    assert.equal(f.counts().sends, 0);
    assert.equal(f.session.receipt(draft.draftId)?.retryable, true);
  }
});

test("U4.3 missing input prevents native review even when a client bypasses the form", async t => {
  const f = fixture(t);
  fs.unlinkSync(f.file);
  const draft = f.session.preview({ ...await f.form(), title: "Check", objective: "Review", maxAttempts: 1, timeoutSeconds: 60 });
  assert.equal(draft.preflight?.ready, false);
  assert.throws(() => f.session.review(draft.draftId, draft.digest), { code: "PREFLIGHT_BLOCKED" });
  assert.equal(f.counts().sends, 0);
});
