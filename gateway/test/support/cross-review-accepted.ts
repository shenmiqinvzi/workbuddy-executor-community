import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { TestContext } from "node:test";
import { TaskCoordinator } from "../../src/coordinator.js";
import { CrossReviewDispatch } from "../../src/cross-review-dispatch.js";
import { CrossReviewDrafts } from "../../src/cross-review-drafts.js";
import { CrossReviewInputs } from "../../src/cross-review-inputs.js";
import type { DeepSeekEvent } from "../../src/deepseek-client.js";
import { TaskApplicationService } from "../../src/task-application-service.js";
import { TaskStore } from "../../src/task-store.js";
import { reviewInputFixture } from "./cross-review-fixture.js";
import { SelectedModelClient } from "./selected-model-client.js";

const report = [
  "TASK_STATUS: completed",
  "B1: src/change.js:1 misses the inclusive 48 hour boundary.",
  "B2: src/change.js:1 wrongly reminds at 47 hours.",
  "Scope: checked the patch and the requirement.",
].join("\n");

/** Synthetic adapters with real dispatch, isolated review material and persisted acceptance. */
export async function acceptedReviewFixture(t: TestContext) {
  // Register before reviewInputFixture's cleanup so Windows can remove the SQLite files.
  const readers: TaskStore[] = [];
  t.after(() => { for (const reader of readers) if (reader.database.isOpen) reader.close(); });
  const { f, inputs, receipt, ref } = await reviewInputFixture(t);
  const { store, runs, service, dsh } = f;
  const taskId = "independent-review", sessionId = "independent-session", workspace = receipt.directory;
  const execution = { executorId: "dsh" as const, connectionId: "host", providerId: "synthetic", modelId: "reviewer", reasoningEffort: null };
  const session = { hostId: execution.connectionId, sessionId, workspace, attached: true, busy: false };
  let selected = false;
  dsh.client.session = async () => ({ ...session, selectedModel: selected ? execution : null });
  dsh.client.models = async () => ({ pricingVerified: false, models: [{ ...execution, credits: null, reasoningEfforts: [] }] });
  dsh.client.selectModel = async () => { selected = true; return { ...session, selectedModel: execution }; };
  const drafts = new CrossReviewDrafts(inputs, store, service, async () => ({
    models: [{ execution, credits: null, pricingVerified: false }], sessions: [session],
    policy: dsh.policy(), requiredFreeModel: null, dispatchEnabled: false, errors: [],
  }));
  const dispatch = new CrossReviewDispatch(store, service, inputs, drafts, runs);
  const draft = drafts.draft(ref);
  service.registerWorkspace(draft.terms.workspaceId, workspace, "Independent material");
  const proposal = { schemaVersion: "workbuddy-executor/vnext-2", ...draft.terms, taskId, execution,
    collaboration: { planId: "pending", expectedPlanRevision: "pending" } };
  const plan = service.createCollaborationPlan(proposal, { mode: "manual", reason: "Synthetic reviewer" });
  service.authorizeCollaborationPlan(plan.planId, plan.revision, "synthetic");
  const contract = { ...proposal, collaboration: { planId: plan.planId, expectedPlanRevision: plan.revision } };
  const request = { ...ref, taskId, sessionId, contract, expectedDigest: draft.draftDigest };
  const { reviewDigest } = await drafts.inspect(request);
  const sent = await dispatch.start({ ...request, operationId: randomUUID(), reviewDigest });
  assert.equal(sent.operationState, "succeeded");
  assert.equal(f.prompts(), 1);

  const { requestId } = store.dshBindings.forTask(taskId)!;
  const events: DeepSeekEvent[] = [];
  const append = (type: DeepSeekEvent["type"], rawType: string, data?: unknown, text?: string) =>
    events.push({ type, rawType, data, text, seq: events.length, timestamp: new Date().toISOString(), requestId, turnId: "review" });
  append("started", "turn/start");
  append("progress", "request/header", { header: { config: { provider: execution.providerId, model: execution.modelId } } });
  append("completed", "turn/end", undefined, report);
  dsh.client.events = async ({ requestId: id, afterSeq, limit }) => {
    assert.equal(id, requestId);
    const page = events.filter(event => event.seq > afterSeq).slice(0, limit);
    return { events: page, cursor: page.at(-1)?.seq ?? afterSeq };
  };
  await service.sync(taskId);
  assert.equal(store.get(taskId)?.state, "needs_review");

  const op = () => ({ taskId, operationId: randomUUID(), expectedRevision: store.get(taskId)!.revision!,
    expectedAttemptId: store.get(taskId)!.attemptId! });
  const batch = service.reviewChecks(op());
  const files = ["patch.diff", "files/README.md", "files/src/change.js"].map(file => path.join(workspace, file));
  assert.match(fs.readFileSync(files[0]!, "utf8"), /\+export const overdue = hours => hours > 48;/);
  assert.match(fs.readFileSync(files[1]!, "utf8"), /包含 48 小时/);
  assert.equal(fs.readFileSync(files[2]!, "utf8").trim(), "export const overdue = hours => hours > 48;");
  const note = "Verified the patch against the inclusive threshold. B1 reproduces at 48 hours. B2 is false at 47 hours. Finding decisions remain pending.";
  const inspection = service.recordInspection({ ...op(), files, note });
  const review = service.review({ ...op(), note, machineCheckIds: batch.machineCheckIds,
    semanticChecks: [{ checkId: "findings", status: "passed", note, evidenceRefs: [inspection.evidenceId] }] });
  assert.equal(dispatch.get(ref.inputId).report, null);
  service.acceptReview({ ...op(), reviewId: review.reviewId });
  const evidence = dispatch.get(ref.inputId).report;
  assert.ok(evidence);
  assert.equal(evidence.reviewId, review.reviewId);
  assert.equal(evidence.report, report);
  assert.ok(store.worktrees.waitingCrossReview("task"));

  function reopen() {
    const store = new TaskStore(f.config.dbFile);
    readers.push(store);
    const inputs = new CrossReviewInputs(store, runs);
    const coordinator = new TaskCoordinator(f.config, store, new SelectedModelClient(f.config));
    const service = new TaskApplicationService(coordinator, 3, runs);
    const drafts = new CrossReviewDrafts(inputs, store, service, async () => {
      throw Error("Reading accepted evidence must not query an executor.");
    });
    return { store, inputs, dispatch: new CrossReviewDispatch(store, service, inputs, drafts, runs) };
  }
  return { f, dispatch, inputs, ref, evidence, workspace, reopen };
}
