import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import type { DeepSeekEvent } from "../src/deepseek-client.js";
import { operationDigest } from "../src/operation-admission.js";
import { compareResearch, draftResearch } from "../src/research-comparison.js";
import { reviewFixture } from "./support/review-fixture.js";

const question = "如何实现未取件提醒？";
const requirements = "未取件满 48 小时提醒。每个包裹只能提醒一次。\n";

test("U10 compares independently accepted read-only research only for the same question and unchanged evidence", async t => {
  const f = await reviewFixture(t, "workbuddy", { semantic: true, requirements });
  const { service, store, runs, workspace, dsh } = f;
  await f.finish();
  const prior = f.review();
  service.acceptReview({ ...f.op(), reviewId: prior.reviewId });
  const file = path.join(workspace, "README.md");
  const initial = [file, f.source].map(name => fs.readFileSync(name));
  const pair = { leftTaskId: "threshold", rightTaskId: "duplicate" };
  const compare = () => compareResearch(store, runs, pair);

  // Separate native sessions, plans and independent inspections. Only the DSH transport is simulated.
  async function research(taskId: string, topic: string, focus: string, answer: string) {
    const { terms, dispatchAuthorized, adoptionAuthorized } = draftResearch({ workspace, question: topic, focus });
    assert.equal(dispatchAuthorized, false);
    assert.equal(adoptionAuthorized, false);
    assert.deepEqual(terms.scope, { allowedChanges: [], permittedMetadata: [] });
    assert.deepEqual(terms.requiredChecks.map(c => [c.id, c.kind]), [["research", "semantic"]]);
    const sessionId = "session-" + taskId;
    const execution = { executorId: "dsh" as const, connectionId: "host", providerId: "synthetic", modelId: "researcher", reasoningEffort: null };
    const session = { hostId: execution.connectionId, sessionId, workspace, attached: true, busy: false };
    let selected = false;
    dsh.client.session = async () => ({ ...session, selectedModel: selected ? execution : null });
    dsh.client.models = async () => ({ pricingVerified: false, models: [{ ...execution, credits: null, reasoningEfforts: [] }] });
    dsh.client.selectModel = async () => { selected = true; return { ...session, selectedModel: execution }; };
    service.registerWorkspace(terms.workspaceId, workspace, "Synthetic research project");
    const proposal = { schemaVersion: "workbuddy-executor/vnext-2", ...terms, taskId, execution,
      collaboration: { planId: "pending", expectedPlanRevision: "pending" } };
    const { planId, revision } = service.createCollaborationPlan(proposal, { mode: "manual", reason: "Synthetic research" });
    service.authorizeCollaborationPlan(planId, revision, "synthetic");
    const contract = { ...proposal, collaboration: { planId, expectedPlanRevision: revision } };
    const sent = await service.send({ operationId: randomUUID(), taskId, workspace, sessionId, contract, objective: contract.objective,
      expectedRevision: null, expectedAttemptId: null });
    assert.ok(sent.ok, JSON.stringify(sent));

    const report = "TASK_STATUS: completed\nREADME.md:1 " + answer;
    const { requestId, attemptId } = store.dshBindings.forTask(taskId)!;
    const events: DeepSeekEvent[] = [];
    const emit = (type: DeepSeekEvent["type"], rawType: string, data?: unknown, text?: string) =>
      events.push({ type, rawType, data, text, seq: events.length, timestamp: new Date().toISOString(), requestId, turnId: taskId });
    emit("started", "turn/start");
    emit("progress", "request/header", { header: { config: { provider: execution.providerId, model: execution.modelId } } });
    emit("completed", "turn/end", undefined, report);
    dsh.client.events = async ({ requestId: id, afterSeq, limit }) => {
      const page = events.filter(event => event.requestId === id && event.seq > afterSeq).slice(0, limit);
      return { events: page, cursor: page.at(-1)?.seq ?? afterSeq };
    };
    assert.equal((await service.sync(taskId)).state, "needs_review");
    const op = () => ({ taskId, operationId: randomUUID(), expectedAttemptId: attemptId, expectedRevision: store.get(taskId)!.revision! });
    const batch = service.reviewChecks(op());
    assert.equal(fs.readFileSync(file, "utf8"), requirements);
    const note = "已逐项核对 README.md 第一行的提醒条件与次数约束。";
    const inspection = service.recordInspection({ ...op(), files: [file], note });
    const { reviewId } = service.review({ ...op(), note, machineCheckIds: batch.machineCheckIds,
      semanticChecks: [{ checkId: "research", status: "passed", note, evidenceRefs: [inspection.evidenceId] }] });
    if (taskId === pair.rightTaskId) assert.throws(compare);
    service.acceptReview({ ...op(), reviewId });
    const contractHash = store.get(taskId)!.submissionHash;
    return { taskId, attemptId, focus, executorId: execution.executorId, modelId: execution.modelId, reviewId, report,
      reportDigest: operationDigest({ taskId, attemptId, sessionId, contractHash, report }) };
  }

  const left = await research(pair.leftTaskId, question, "边界条件", "取件等待时长大于或等于 48 小时才触发。");
  const right = await research(pair.rightTaskId, question, "避免重复", "以包裹编号作为幂等键，避免重复提醒。");
  const other = await research("other", "提醒的时间阈值是多少？", "时间单位", "按小时计时，阈值为 48。");
  const tasks = store.listTasks();
  store.database.exec("PRAGMA query_only=ON");
  const changes = () => store.database.prepare("SELECT total_changes() AS n").get();
  const before = changes();
  assert.throws(() => compareResearch(store, runs, { ...pair, rightTaskId: left.taskId }));
  assert.throws(() => compareResearch(store, runs, { ...pair, rightTaskId: other.taskId }));
  const result = compare();
  assert.equal(result.question, question);
  assert.equal(result.sameExecutor, true);
  assert.equal(result.dispatchAuthorized, false);
  assert.equal(result.adoptionAuthorized, false);
  const { comparisonDigest, ...data } = result;
  assert.equal(comparisonDigest, operationDigest(["research-comparison/1", data]));
  assert.partialDeepStrictEqual(result.left, left);
  assert.partialDeepStrictEqual(result.right, right);
  assert.deepEqual(compare(), result);
  assert.deepEqual(changes(), before);
  assert.deepEqual(store.listTasks(), tasks);
  assert.deepEqual([file, f.source].map(name => fs.readFileSync(name)), initial);
  const reopened = f.restart();
  reopened.database.exec("PRAGMA query_only=ON");
  assert.deepEqual(compareResearch(reopened, runs, pair), result);
  fs.appendFileSync(file, "改为满 72 小时提醒。\n");
  assert.throws(() => compareResearch(reopened, runs, pair));
  assert.equal(f.prompts(), 3);
});
