import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { CrossReviewDrafts } from "../src/cross-review-drafts.js";
import { CrossReviewInputs } from "../src/cross-review-inputs.js";
import type { DesktopCatalogSource } from "../src/desktop-dispatch.js";
import { validateSupportedTaskContract } from "../src/task-contract.js";
import { reviewFixture } from "./support/review-fixture.js";

test("U10 WorkBuddy implementation permits a read-only DSH preflight and rechecks authority and inputs after catalog waits", async t => {
  const f = await reviewFixture(t, "workbuddy", { isolated: true, crossReview: true, semantic: true });
  const { store, service, runs } = f;
  const candidate = path.join(f.workspace, "src", "change.js");
  await f.finish(true, undefined, () => fs.writeFileSync(candidate, "export const overdue = hours => hours > 48;\n"));
  const { reviewId } = f.review();
  service.acceptReview({ ...f.op(), reviewId });

  const inputs = new CrossReviewInputs(store, runs);
  const selection = { taskId: "task", context: ["README.md"] };
  const inputId = randomUUID();
  const receipt = inputs.prepare({ ...selection, inputId, expectedDigest: inputs.preview(selection).snapshotDigest });
  const execution = {
    executorId: "dsh" as const, connectionId: "host", providerId: "synthetic-reviewer",
    modelId: "review-choice", reasoningEffort: "high",
  };
  const sessionId = "review-session";
  const session = { hostId: execution.connectionId, sessionId, workspace: receipt.directory, attached: true, busy: false };
  const model = { execution, credits: null, pricingVerified: false };
  const source: DesktopCatalogSource = {
    models: [model], sessions: [session], policy: f.dsh.policy(), requiredFreeModel: null,
    dispatchEnabled: false, errors: [],
  };
  const reads: string[][] = [];
  let whileReading: (() => void) | undefined;
  const drafts = new CrossReviewDrafts(inputs, store, service, async preferred => {
    reads.push([...preferred]);
    await Promise.resolve();
    whileReading?.();
    return structuredClone(source);
  });
  const ref = { inputId, requirementsPath: "README.md" };
  const draft = drafts.draft(ref);
  assert.equal(draft.requiredExecutor, "dsh");
  assert.equal(draft.workspace, receipt.directory);
  assert.equal(draft.requirements, "files/README.md");
  assert.equal(reads.length, 0);

  const taskId = "review-only";
  service.registerWorkspace(draft.terms.workspaceId, draft.workspace, "Synthetic review input");
  const proposal = {
    ...draft.terms, taskId, schemaVersion: "workbuddy-executor/vnext-2", execution,
    collaboration: { planId: "pending", expectedPlanRevision: "pending" },
  };
  const plan = service.createCollaborationPlan(proposal, { mode: "manual", reason: "Synthetic independent reviewer choice" });
  service.authorizeCollaborationPlan(plan.planId, plan.revision, "synthetic-user");
  const authorized = service.getCollaborationPlan(plan.planId);
  assert.equal(authorized.consumedBy, null);
  const contract = { ...proposal, collaboration: { planId: plan.planId, expectedPlanRevision: plan.revision } };
  const validated = validateSupportedTaskContract(contract);
  assert(validated.ok, JSON.stringify(validated));
  const request = { ...ref, expectedDigest: draft.draftDigest, taskId, contract, sessionId };
  const original = f.current(), slot = store.operations.occupant();
  const operations = store.operations.forTask(taskId);
  assert.deepEqual(operations.map(op => op.kind), ["plan_create", "plan_authorize"]);
  const send = t.mock.method(service, "send");
  const prepare = t.mock.method(f.dsh.client, "selectModel");
  const prompt = t.mock.method(f.dsh.client, "prompt");
  const create = t.mock.method(f.dsh.client, "create");
  function unchanged() {
    assert.equal(send.mock.callCount(), 0);
    assert.equal(prepare.mock.callCount(), 0);
    assert.equal(prompt.mock.callCount(), 0);
    assert.equal(create.mock.callCount(), 0);
    assert.deepEqual(service.getCollaborationPlan(plan.planId), authorized);
    assert.deepEqual(store.operations.occupant(), slot);
    assert.deepEqual(store.operations.forTask(taskId), operations);
    assert.equal(store.get(taskId), undefined);
    assert.equal(store.listTasks().length, 1);
    assert.deepEqual(f.current(), original);
    assert.equal(store.worktrees.waitingCrossReview("task"), true);
  }

  // The previous release could prepare a valid input before the roster
  // existed. Keep its evidence readable, but never quote an unsendable draft.
  const db = store.database;
  const writes = () => db.prepare("SELECT total_changes() AS n").get()!.n;
  for (const fault of ["DROP TABLE cross_review_roster", "DELETE FROM cross_review_roster"]) {
    db.exec("SAVEPOINT legacy");
    try {
      db.exec(fault);
      const before = writes();
      assert.deepEqual(drafts.draft(ref), draft);
      await assert.rejects(drafts.inspect(request), { code: "CROSS_REVIEW_STALE", message: /登记/ });
      assert.equal(writes(), before);
      assert.equal(reads.length, 0);
      unchanged();
    } finally { db.exec("ROLLBACK TO legacy; RELEASE legacy"); }
  }
  const result = await drafts.inspect(request);
  assert.deepEqual(reads, [[sessionId]]);
  assert.equal(result.taskId, taskId);
  assert.equal(result.draftDigest, draft.draftDigest);
  assert.equal(result.sessionId, sessionId);
  assert.equal(result.contractHash, validated.contractHash);
  assert.deepEqual(result.execution, execution);
  assert.equal(result.pricingVerified, false);
  assert.equal(result.credits, null);
  assert.equal(result.policyVersion, source.policy.version);
  assert.match(result.preflightFingerprint, /^[a-f0-9]{64}$/);
  const expiry = new Date(result.expiresAt).getTime();
  assert(expiry > Date.now() && expiry <= Date.parse(authorized.expiresAt));
  assert.equal(result.dispatchAuthorized, false);
  assert.equal(result.reviewCompleted, false);
  unchanged();

  db.exec("SAVEPOINT changed");
  whileReading = () => db.exec("DELETE FROM cross_review_roster");
  try {
    await assert.rejects(drafts.inspect(request), { code: "CROSS_REVIEW_STALE" });
    assert.equal(reads.length, 2);
    unchanged();
  } finally {
    whileReading = undefined;
    db.exec("ROLLBACK TO changed; RELEASE changed");
  }

  // A repeat reads live pricing and the selected session, without consuming the manual plan.
  source.models = [{ execution, credits: "x1.00", pricingVerified: true }];
  const quoted = await drafts.inspect(request);
  assert.equal(quoted.pricingVerified, true);
  assert.equal(quoted.credits, "x1.00");
  assert.equal(quoted.dispatchAuthorized, false);
  assert.equal(quoted.reviewCompleted, false);
  source.models = [model];
  for (const unavailable of [{ ...session, busy: true }, { ...session, workspace: f.workspace }, { ...session, attached: false }]) {
    source.sessions = [unavailable];
    await assert.rejects(drafts.inspect(request), { code: "CROSS_REVIEW_PREFLIGHT" });
  }
  source.sessions = [session];
  source.models = [{ ...model, execution: { ...execution, reasoningEffort: "low" } }];
  await assert.rejects(drafts.inspect(request), { code: "CROSS_REVIEW_PREFLIGHT" });
  source.models = [model];
  unchanged();

  // Expire a previously valid plan only after its catalog request has begun.
  const now = Date.now;
  let expired = false;
  const clock = t.mock.method(Date, "now", () => expired ? Date.parse(authorized.expiresAt) + 1 : now());
  whileReading = () => { expired = true; };
  try {
    await assert.rejects(drafts.inspect(request));
    assert.equal(expired, true);
  } finally {
    clock.mock.restore();
    whileReading = undefined;
  }
  unchanged();

  // Replace the copied requirement with identical bytes. The implementation
  // and approval were untouched, but this is no longer the reviewed directory.
  const requirements = path.join(receipt.directory, "files", "README.md");
  const backup = path.join(f.root, "old-requirements");
  whileReading = () => {
    fs.renameSync(requirements, backup);
    fs.copyFileSync(backup, requirements, fs.constants.COPYFILE_EXCL);
  };
  await assert.rejects(drafts.inspect(request), { code: "CROSS_REVIEW_STALE" });
  assert.deepEqual(fs.readFileSync(requirements), fs.readFileSync(backup));
  unchanged();
});
