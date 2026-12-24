import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { lookupStage } from "../src/check-ledger.js";
import type { ComparisonSpec } from "../src/comparison-groups.js";
import type { comparisonDraft } from "../src/comparison-terms.js";
import type { Config } from "../src/config.js";
import { TaskCoordinator, type SendTaskInput } from "../src/coordinator.js";
import type { DshTransport } from "../src/dsh-client.js";
import { DshTaskCoordinator } from "../src/dsh-coordinator.js";
import { TaskApplicationService } from "../src/task-application-service.js";
import { TaskStore } from "../src/task-store.js";
import { openWorkbenchReadStore } from "../scripts/workbench-read-store.mjs";
import type { WorkBuddyClient } from "../src/workbuddy-client.js";

type Draft = ReturnType<typeof comparisonDraft>;
const dsh = { executorId: "dsh" as const, connectionId: "host", providerId: "fixture", modelId: "selected", reasoningEffort: null };
const wb = { executorId: "workbuddy" as const, connectionId: "local-workbuddy", providerId: "workbuddy-native",
  modelId: "selected", reasoningEffort: null };

// Only the adapters are synthetic. Each accepted candidate must pass the same
// local command on its own checkout, with the ordinary scope and stop checks.
function fixture(t: TestContext) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "compare-admit-")));
  const source = path.join(root, "user", "project"), runs = path.join(root, "runs");
  const store = new TaskStore(path.join(root, "state", "tasks.sqlite"));
  t.after(() => { store.close(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }); });
  fs.mkdirSync(path.join(source, "checks"), { recursive: true });
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
    "-c", "commit.gpgsign=false", ...args], { cwd: source, windowsHide: true, stdio: "pipe" });
  git("init", "-q");
  git("config", "core.autocrlf", "false");
  fs.writeFileSync(path.join(source, "checks", "verify.mjs"), [
    "import assert from 'node:assert/strict';",
    "import { due } from '../due.mjs';",
    "assert.deepEqual([47,48,49].map(due), [false,true,true]);",
  ].join("\n"));
  git("add", ".");
  git("commit", "-qm", "baseline");
  const spec: ComparisonSpec = {
    groupId: randomUUID(), taskA: "candidate-a", taskB: "candidate-b", source, objective: "包裹满 48 小时提醒",
    strategyA: "比较已经过的小时数", strategyB: "比较剩余小时数", timeoutSeconds: 600,
    scope: { allowedChanges: ["due.mjs"], permittedMetadata: [] },
    requiredChecks: [{ id: "cutoff", kind: "command", definition: JSON.stringify({
      executable: process.execPath, args: ["checks/verify.mjs"], cwd: source, timeoutSeconds: 10, inputs: ["checks/verify.mjs"],
    }) }],
  };

  const routes = new Map<string, string>(), selected = new Set<string>();
  const calls = { reads: 0, preparations: 0, prompts: [] as string[] };
  const session = (sessionId: string) => ({
    sessionId, workspace: routes.get(sessionId), attached: true, busy: false, selectedModel: selected.has(sessionId) ? dsh : null,
  });
  const client: DshTransport = {
    resolveHostId: () => "host", health: async () => ({}), sessions: async () => ({ sessions: [] }),
    create: async () => { throw Error("No live session creation"); },
    session: async ({ sessionId }) => { calls.reads++; return session(sessionId); },
    models: async () => ({ pricingVerified: false, models: [{ ...dsh, credits: null, reasoningEfforts: [] }] }),
    selectModel: async ({ sessionId }) => { calls.preparations++; selected.add(sessionId); return session(sessionId); },
    prompt: async ({ sessionId, requestId }) => { calls.prompts.push(sessionId); return { requestId, accepted: true }; },
    events: async ({ sessionId, requestId }) => {
      const event = { requestId, turnId: sessionId + ":turn:1", timestamp: new Date().toISOString() };
      return { cursor: 2, events: [
        { ...event, seq: 0, type: "started", rawType: "turn/start" },
        { ...event, seq: 1, type: "progress", rawType: "request/header",
          data: { header: { config: { provider: dsh.providerId, model: dsh.modelId } } } },
        { ...event, seq: 2, type: "completed", rawType: "turn/end", text: "TASK_STATUS: completed\nTEST_RESULT: synthetic" },
      ] };
    },
    cancel: async () => { throw Error("Unexpected cancellation"); },
  };
  const config = { backend: "desktop-queue", dbFile: store.file, runsDir: runs, workbuddyConfigDir: root } as Config;
  const desktop = new TaskCoordinator(config, store, {
    async sendMessage() { calls.prompts.push("workbuddy"); throw Error("Unexpected desktop prompt"); },
  } as unknown as WorkBuddyClient, async () => { calls.preparations++; throw Error("Unexpected desktop preparation"); });
  const service = new TaskApplicationService(desktop, 3, runs, new DshTaskCoordinator(store, client, runs));
  const group = store.worktrees.beginComparison(spec);
  const first = group.candidates.find(c => c.slot === "A")!.draft!;
  assert(first);
  service.registerWorkspace(first.terms.workspaceId, first.workspace, "First");
  service.registerWorkspace("source", source, "Source");

  function request(draft: Draft, options: { unsigned?: boolean; recommend?: boolean; proposalTask?: string; desktop?: boolean } = {}) {
    const { taskId, workspace, terms } = draft, sessionId = "session-" + taskId;
    routes.set(sessionId, workspace);
    const proposal = { ...terms, taskId: options.proposalTask ?? taskId, schemaVersion: "workbuddy-executor/vnext-2",
      execution: options.desktop ? wb : dsh, collaboration: { planId: "pending", expectedPlanRevision: "pending" } };
    const plan = service.createCollaborationPlan(proposal, { mode: options.recommend ? "recommend" : "manual", reason: "Fixture" });
    if (!options.unsigned) service.authorizeCollaborationPlan(plan.planId, plan.revision, "synthetic-user");
    const contract = { ...proposal, taskId, collaboration: { planId: plan.planId, expectedPlanRevision: plan.revision } };
    return { taskId, objective: terms.objective, workspace, sessionId, contract,
      operationId: randomUUID(), expectedRevision: null, expectedAttemptId: null };
  }

  async function refused(input: SendTaskInput, code: string) {
    const before = structuredClone(calls), slot = store.operations.occupant();
    const operationId = input.operationId ?? randomUUID();
    let reserved = false;
    await assert.rejects(service.send({ expectedRevision: null, expectedAttemptId: null, ...input, operationId },
      undefined, () => { reserved = true; }), { code });
    assert.equal(reserved, false);
    assert.equal(store.operations.get(operationId), null);
    assert.deepEqual(store.operations.occupant(), slot);
    assert.equal(store.get(input.taskId!), undefined);
    assert.equal(store.database.prepare("SELECT 1 FROM workspace_scope_baselines WHERE task_id=?").get(input.taskId!), undefined);
    assert.deepEqual(calls, before);
  }

  async function finish(taskId: string, runCommand = true) {
    const op = () => {
      const task = store.get(taskId)!;
      return { taskId, operationId: randomUUID(), expectedRevision: task.revision!, expectedAttemptId: task.attemptId! };
    };
    await service.sync(taskId);
    if (runCommand) {
      const command = await service.runReviewCommand({ ...op(), checkId: "cutoff" });
      assert.equal(command.status, "passed", JSON.stringify(command));
    }
    const { machineCheckIds } = service.reviewChecks(op());
    const { reviewId } = service.review({ ...op(), machineCheckIds, semanticChecks: [], note: "Verified candidate" });
    assert.equal(service.acceptReview({ ...op(), reviewId }).task.state, "accepted");
    assert(store.operations.isClosed(store.get(taskId)!));
  }
  return { root, store, spec, group, first, calls, service, request, refused, finish, git };
}

test("U11.1 reserved IDs and source overlaps are blocked before a slot, including contract-only and legacy routes", async t => {
  const { store, spec, first, request, refused } = fixture(t);
  const b = request({ ...first, taskId: spec.taskB });
  await refused(b, "COMPARISON_RESERVED");
  assert.throws(() => store.worktrees.prepare(spec.taskB, spec.source), { code: "COMPARISON_RESERVED" });
  const other = request({ ...first, taskId: "third", workspace: spec.source, terms: { ...first.terms, workspaceId: "source" } });
  await refused({ ...other, workspace: undefined }, "WORKTREE_BUSY");
  for (const workspace of [spec.source, path.join(spec.source, "checks"), path.dirname(spec.source)])
    await refused({ taskId: "outside", workspace, model: "selected", objective: "legacy" }, "WORKTREE_BUSY");
  await refused({ taskId: first.taskId, workspace: first.workspace, model: "selected", objective: "legacy" }, "COMPARISON_TERMS");
  assert.equal(store.listTasks().length, 0);
});

test("U11.1 every candidate requires its own authorized, current, immutable proposal", async t => {
  const { spec, first, service, request, refused } = fixture(t);
  await refused(request(first, { unsigned: true }), "CONFIRMATION_REQUIRED");
  await refused(request(first, { recommend: true }), "CONFIRMATION_REQUIRED");
  await refused(request(first, { proposalTask: "other-proposal" }), "CONFIRMATION_REQUIRED");
  const input = request(first);
  await refused({ ...input, workspace: spec.source }, "WORKSPACE_CONFLICT");
  await refused({ ...input, objective: "changed" }, "COMPARISON_TERMS");
  await refused({ ...input, contract: { ...input.contract, requiredChecks: [] } }, "COMPARISON_TERMS");
  const desktop = request(first, { desktop: true });
  await refused({ ...desktop, constraints: ["extra instruction"] }, "COMPARISON_TERMS");
  const plan = service.getCollaborationPlan(input.contract.collaboration.planId);
  const clock = t.mock.method(Date, "now", () => Date.parse(plan.authorizedAt!) + 300_001);
  try { await refused(input, "CONFIRMATION_REQUIRED"); }
  finally { clock.mock.restore(); }
  assert.equal(service.getCollaborationPlan(plan.planId).consumedBy, null);
});

test("U11.1 isolated candidates use separate sessions, run the same checks and keep their distinct results", async t => {
  const { root, store, spec, group, first, calls, service, request, refused, finish } = fixture(t);
  const trees = store.worktrees;
  const a = request(first);
  await service.send(a);
  assert.throws(() => trees.prepareComparisonB(group.groupId, group.groupDigest), { code: "COMPARISON_WAIT" });
  const fileA = path.join(first.workspace, "due.mjs");
  const codeA = "export const due = elapsed => elapsed >= 48;\n";
  fs.writeFileSync(fileA, codeA, { flag: "wx" });
  await finish(first.taskId);
  const next = trees.prepareComparisonB(group.groupId, group.groupDigest);
  const second = next.candidates.find(c => c.slot === "B")!.draft!;
  assert(second);
  assert.equal(second.base, first.base);
  assert.notEqual(second.workspace, first.workspace);
  const fileB = path.join(second.workspace, "due.mjs");
  assert(!fs.existsSync(fileB));
  service.registerWorkspace(second.terms.workspaceId, second.workspace, "Second");
  const b = request(second);
  await refused({ ...b, sessionId: a.sessionId }, "COMPARISON_SESSION");
  await refused({ ...b, workspace: first.workspace }, "WORKSPACE_CONFLICT");
  await service.send(b);
  await service.send(a); // Immutable replay must still read A while B owns the shared slot.
  assert.equal(store.operations.occupant()?.taskId, second.taskId);
  const codeB = "export const due = elapsed => 48 - elapsed <= 0;\n";
  fs.writeFileSync(fileB, codeB, { flag: "wx" });
  await finish(second.taskId);
  assert.deepEqual(calls.prompts, [a.sessionId, b.sessionId]);
  assert.equal(calls.preparations, 2);
  assert.equal(fs.readFileSync(fileA, "utf8"), codeA);
  assert.equal(fs.readFileSync(fileB, "utf8"), codeB);
  assert(!fs.existsSync(path.join(spec.source, "due.mjs")));
  for (const taskId of [first.taskId, second.taskId]) assert.equal(trees.preview(taskId).canAdopt, false);

  // A new ordinary task outside the group still uses its own normal agreement.
  const independent = path.join(root, "independent");
  fs.mkdirSync(independent);
  service.registerWorkspace("independent", independent, "Ordinary");
  const ordinary = request({ ...first, taskId: "ordinary", workspace: independent, terms: {
    ...first.terms, title: "Ordinary", objective: "Read only", workspaceId: "independent",
    scope: { allowedChanges: [], permittedMetadata: [] }, requiredChecks: [],
  } });
  await service.send(ordinary);
  await finish("ordinary", false);
  assert.deepEqual(calls.prompts, [a.sessionId, b.sessionId, ordinary.sessionId]);
});

test("U11.1 checkout line-ending drift keeps B stale after reconnect and requires separate discards in reverse order", async t => {
  const { store, spec, group, first, calls, service, request, finish, git } = fixture(t);
  const a = request(first);
  await service.send(a);
  const candidate = path.join(first.workspace, "due.mjs");
  fs.writeFileSync(candidate, "export const due = hours => hours >= 48;\n", { flag: "wx" });
  await finish(spec.taskA);
  const check = (root: string) => fs.readFileSync(path.join(root, "checks", "verify.mjs"), "utf8");
  const baseline = check(first.workspace);
  assert(baseline.includes("\n") && !baseline.includes("\r"));
  git("config", "--local", "core.autocrlf", "true");
  const stale = { code: "WORKTREE_STALE" };
  assert.throws(() => store.worktrees.prepareComparisonB(group.groupId, group.groupDigest), stale);

  const reopened = new TaskStore(store.file);
  try {
    const trees = reopened.worktrees;
    const b = trees.comparison(group.groupId).candidates[1]!;
    assert.equal(b.taskId, spec.taskB);
    assert.equal(b.stage, "open");
    assert.equal(b.draftIssue, "WORKTREE_STALE");
    assert.equal(b.draft, undefined);
    assert(b.workspace);
    assert.equal(check(b.workspace), baseline.replaceAll("\n", "\r\n"));
    assert.throws(() => trees.assertWorkspace(spec.taskB, b.workspace), stale);
    assert.equal(reopened.get(spec.taskB), undefined);
    assert.deepEqual(calls.prompts, [a.sessionId]);
    const blocked = trees.preview(spec.taskA);
    assert.equal(blocked.canDiscard, false);
    assert.equal(blocked.adoptionBlocker, "COMPARISON_PEER");
    assert.throws(() => trees.finish(spec.taskA, "discard", blocked.previewId), { code: "WORKTREE_ACTIVE" });
    assert(fs.existsSync(candidate) && fs.existsSync(b.workspace));

    const previewB = trees.preview(spec.taskB);
    assert(previewB.canDiscard && !previewB.canAdopt);
    assert.throws(() => trees.finish(spec.taskB, "discard", blocked.previewId), stale);
    assert(fs.existsSync(candidate) && fs.existsSync(b.workspace));
    assert.equal(trees.finish(spec.taskB, "discard", previewB.previewId).cleanupPending, false);
    assert(!fs.existsSync(b.workspace) && fs.existsSync(candidate));
    const previewA = trees.preview(spec.taskA);
    assert(previewA.canDiscard && !previewA.canAdopt);
    assert.equal(trees.finish(spec.taskA, "discard", previewA.previewId).cleanupPending, false);
    assert(!fs.existsSync(first.workspace));
    assert.equal(check(spec.source), baseline);
    assert(!fs.existsSync(path.join(spec.source, "due.mjs")));
    const ordinary = trees.prepare("ordinary-after-comparison", spec.source);
    assert.equal(ordinary.stage, "open");
    assert.equal(ordinary.comparison, undefined);
    trees.assertWorkspace(ordinary.taskId, ordinary.workspace);
    assert.throws(() => trees.prepare("second-ordinary", spec.source), {code:"WORKTREE_BUSY"});
    assert.equal(trees.finish(ordinary.taskId, "discard", trees.preview(ordinary.taskId).previewId).cleanupPending, false);
  } finally { reopened.close(); }
});

test("U11.2 a failed required check retains A's evidence and blocks B until explicit closure", async t => {
  const { store, spec, group, first, calls, service, request, refused, finish } = fixture(t);
  const { taskA, taskB } = spec;
  const trees = store.worktrees, a = request(first);
  await service.send(a);
  const broken = "export const due = hours => hours > 48;\n";
  const original = path.join(first.workspace, "due.mjs");
  fs.writeFileSync(original, broken, { flag: "wx" });
  const stopped = await service.sync(taskA);
  assert.equal(service.executionStatus(taskA).remoteStopped, true);
  assert.equal(stopped.state, "needs_review");
  const attemptId = stopped.attemptId!;
  const op = () => ({ taskId: taskA, operationId: randomUUID(), expectedRevision: store.get(taskA)!.revision!,
    expectedAttemptId: attemptId });
  const run = { ...op(), checkId: "cutoff" };
  const result = await service.runReviewCommand(run);
  assert.equal(result.status, "failed");
  assert.equal(result.exitCode, 1);
  assert.equal(result.cleanupConfirmed, true);
  const after = () => lookupStage(store.database, "gateway", { taskId: taskA, attemptId, checkId: "cutoff", stage: "after" });
  const stage = after(), commands = store.reviews.commands(taskA);
  assert(stage && stage.status === "failed" && stage.exitCode === 1);
  assert.equal(commands.length, 1);
  assert.equal(commands[0]!.recordId, result.evidenceId);
  assert.equal(commands[0]!.recordPath, stage.evidenceRef);
  assert.equal(commands[0]!.evidenceCurrent, true);
  assert.deepEqual(service.listReviews(taskA), []);

  // A native stop alone does not release the slot. Recording independent
  // machine checks and a review of the failure must not close A either.
  const prepareB = () => trees.prepareComparisonB(group.groupId, group.groupDigest);
  assert.throws(prepareB, { code: "COMPARISON_WAIT" });
  const batch = service.reviewChecks(op());
  const failed = batch.checks.find(c => c.checkId === "cutoff")!;
  assert.equal(failed.status, "failed");
  assert.equal(failed.actor, "program");
  assert.equal(failed.attemptId, attemptId);
  const { reviewId } = service.review({ ...op(), machineCheckIds: batch.machineCheckIds,
    semanticChecks: [], note: "Exactly 48 hours must trigger a reminder." });
  const record = store.reviews.get(taskA, reviewId);
  assert.deepEqual(record.machineCheckIds, batch.machineCheckIds);
  assert.deepEqual(record.checks.find(c => c.checkId === "cutoff"), failed);
  assert.throws(() => service.acceptReview({ ...op(), reviewId }), { code: "CHECKS_REQUIRED" });
  assert.equal(store.operations.isClosed(store.get(taskA)!), false);
  assert.equal(store.operations.occupant()?.taskId, taskA);
  assert.throws(prepareB, { code: "COMPARISON_WAIT" });
  assert.equal(trees.comparison(group.groupId).candidates[1]!.stage, "reserved");
  await refused(request({ ...first, taskId: taskB }), "COMPARISON_RESERVED");
  assert.deepEqual(calls.prompts, [a.sessionId]);

  const closed = await service.cancelCurrent({ taskId: taskA, expectedAttemptId: attemptId,
    expectedRevision: store.get(taskA)!.revision!, reason: "Close the failed candidate and retain its evidence." });
  assert.equal(closed.task.state, "cancelled");
  assert(store.operations.isClosed(store.get(taskA)!));
  assert(store.listTaskEvents(taskA, { limit: 500 }).events.some(e => e.type === "task_closed" && e.attemptId === attemptId));
  const second = prepareB().candidates[1]!.draft!;
  assert(second && !fs.existsSync(path.join(second.workspace, "due.mjs")));
  service.registerWorkspace(second.terms.workspaceId, second.workspace, "Second");
  const b = request(second);
  await service.send(b);
  assert.equal(store.operations.occupant()?.taskId, taskB);
  fs.writeFileSync(path.join(second.workspace, "due.mjs"), "export const due = hours => hours >= 48;\n", { flag: "wx" });
  await finish(taskB);
  assert.equal(store.reviews.commands(taskB)[0]!.status, "passed");
  assert.deepEqual(calls.prompts, [a.sessionId, b.sessionId]);

  const evidence = () => trees.evidence(group.groupId, group.groupDigest);
  assert.throws(() => trees.evidence(group.groupId, "0".repeat(64)), {code:"COMPARISON_CONFLICT"});
  const comparison = evidence();
  assert.equal(comparison.readOnly, true);
  assert.equal(comparison.canAdopt, false);
  assert.deepEqual(comparison.candidates.map(s => [s.state,s.closed,s.cost,s.rework,s.changes?.files]), [
    ["cancelled",true,null,0,["due.mjs"]], ["accepted",true,null,0,["due.mjs"]],
  ]);
  assert.deepEqual(comparison.checks, [{checkId:"cutoff",comparable:true,reason:null,
    a:{status:"failed",passed:null,total:null}, b:{status:"passed",passed:null,total:null}}]);
  const panel = service.readPanelWorktree(taskB);
  assert("comparisonEvidence" in panel && panel.comparisonEvidence);
  assert.deepEqual(panel.comparisonEvidence,comparison);
  assert(!JSON.stringify(comparison).includes("wb-tree-"));
  const reader = openWorkbenchReadStore(store.file);
  try {
    const before = store.database.prepare("PRAGMA data_version").get();
    const readonly = Reflect.get(reader, "worktrees");
    assert.deepEqual(readonly.evidence(group.groupId, group.groupDigest), comparison);
    assert.throws(() => readonly.evidence(group.groupId, "0".repeat(64)), {code:"COMPARISON_CONFLICT"});
    assert.deepEqual(store.database.prepare("PRAGMA data_version").get(), before);
  } finally { reader.close(); }

  const preview = trees.preview(taskA);
  assert.equal(preview.canAdopt, false);
  assert.throws(() => trees.finish(taskA, "adopt", preview.previewId));
  assert.equal(store.get(taskA)!.state, "cancelled");
  assert.deepEqual(after(), stage);
  assert.deepEqual(store.reviews.commands(taskA), commands);
  assert.deepEqual(store.reviews.get(taskA, reviewId), record);
  assert.deepEqual(await service.runReviewCommand(run), result);
  assert.equal(fs.readFileSync(original, "utf8"), broken);
  assert(!fs.existsSync(path.join(spec.source, "due.mjs")));
});
