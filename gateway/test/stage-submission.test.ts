import assert from "node:assert/strict";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { TaskCoordinator } from "../src/coordinator.js";
import { operationDigest } from "../src/operation-admission.js";
import { verifyStageSource } from "../src/stage-evidence.js";
import { stageHandoffs, stageSubmission } from "../src/stage-handoffs.js";
import type { Stage } from "../src/stage-plan-validation.js";
import { StagePlans } from "../src/stage-plans.js";
import { TaskApplicationService } from "../src/task-application-service.js";
import { reviewFixture } from "./support/review-fixture.js";
import { SelectedModelClient } from "./support/selected-model-client.js";

const stale = {code:"STAGE_INPUT_STALE"};
const unverified = {code:"STAGE_EVIDENCE"};

// Exercise both native adapters locally. An accepted fixture report feeds a
// separate queue session on a real temporary worktree and operation ledger.
async function prepare(t:TestContext) {
  const f = await reviewFixture(t,"dsh",{semantic:true});
  const {store,runs,original} = f;
  await f.finish();
  const review = f.review();
  f.service.acceptReview({...f.op(),reviewId:review.reviewId});
  const first = store.getContract("task");
  assert(first.state === "found");
  const {title,objective,requiredChecks,scope,timeoutSeconds,maxAttempts} = first.record.contract;
  const survey:Stage = {id:"survey",role:title,objective,requiredChecks,scope,timeoutSeconds,maxAttempts,
    inputRefs:[],dependencies:[],deliverables:["调查报告"],deliveryConditions:["核对报告"]};
  const next:Stage = {...survey,id:"implementation",role:"实现",objective:"核对提醒边界",
    inputRefs:[survey.id],dependencies:[{stageId:survey.id,requirement:"accepted"}]};
  const plans = new StagePlans(store.file,3);
  const saved = plans.save({id:"handoffs",title:"提醒",objective:"核对提醒",workspace:original,expectedRevision:null,stages:[survey,next]});
  assert(saved.ok,JSON.stringify(saved));
  const {id,revision,projectId} = saved.plan;
  const flow = stageHandoffs(plans,store,runs);
  const surveyDraft = flow.draft({id,revision,stageId:survey.id});
  assert(surveyDraft.ok,JSON.stringify(surveyDraft));
  const handoff = flow.record({...surveyDraft.reference,taskId:"task",previousId:null,level:"accepted",
    summary:"提醒边界已核对",files:[],unresolved:[]});
  assert(handoff.ok,JSON.stringify(handoff));

  const taskId = "implementation-task", sessionId = "local-queue", operationId = "send:implementation";
  const tree = store.worktrees.prepare(taskId,original);
  const request = {id,revision,stageId:next.id,isolationId:taskId};
  const pending = flow.draft(request);
  assert(pending.ok,JSON.stringify(pending));
  const {draft,reference} = pending;
  assert.equal(draft.workspace,tree.workspace);
  const native = new DatabaseSync(path.join(f.root,"workbuddy.db"));
  try { native.prepare("INSERT INTO sessions VALUES(?,?,0,NULL)").run(sessionId,tree.workspace); }
  finally { native.close(); }
  const coordinator = new TaskCoordinator(f.config,store,new SelectedModelClient(f.config),
    async () => ({workspace:tree.workspace,sessionId}),
    async (_config,sessionId,model) => ({sessionId,modelId:model,selectedModel:model,credits:null,
      level:"selected",observedAt:new Date().toISOString()}));
  const service = new TaskApplicationService(coordinator,3,runs);
  store.collaboration.registerWorkspace(draft.projectId,draft.workspace,"Synthetic stage workspace");
  const proposal = {schemaVersion:"workbuddy-executor/vnext-2",taskId,workspaceId:draft.projectId,
    title:draft.title,objective:draft.objective,scope:draft.scope,requiredChecks:draft.requiredChecks,
    timeoutSeconds:draft.timeoutSeconds,maxAttempts:draft.maxAttempts,
    execution:{executorId:"workbuddy",connectionId:"local-workbuddy",providerId:"workbuddy-native",
      modelId:"synthetic-user-choice",reasoningEffort:null},collaboration:{planId:"pending",expectedPlanRevision:"pending"}};
  const choice = service.createCollaborationPlan(proposal,{mode:"manual",reason:"Synthetic test"});
  service.authorizeCollaborationPlan(choice.planId,choice.revision,"synthetic-user");
  const contract = {...proposal,collaboration:{planId:choice.planId,expectedPlanRevision:choice.revision}};
  const input = {taskId,sessionId,operationId,expectedRevision:null,expectedAttemptId:null,
    workspace:draft.workspace,objective:draft.objective,contract};
  const source = {taskId,workspace:original,projectId,stage:{...next,objective:draft.objective},
    draftId:reference.draftId,inputDigest:reference.inputDigest};
  const read = (changes:Partial<typeof source> = {}) => verifyStageSource(store,runs,{...source,...changes});
  async function finish() {
    const claim = await f.queue.claim(sessionId,0);
    assert(claim.status === "task");
    f.queue.report({...claim,status:"completed",text:"TASK_STATUS: completed\nTEST_RESULT: fixture only",artifacts:[]});
    f.queue.observeNative(claim.attemptId,{state:"idle",workspace:tree.workspace});
    await service.sync(taskId);
    assert.equal(store.get(taskId)?.state,"needs_review");
  }
  return {store,service,flow,request,reference,input,read,finish,source};
}

test("U8.3 only the owning send can recheck the reserved tree and persist a verifiable stage dispatch", async t => {
  const {store,service,flow,request,reference,input,read,finish} = await prepare(t);
  const {taskId,operationId} = input, db = store.database;
  const guard = stageSubmission(store,flow,reference,input);
  const other = stageSubmission(store,flow,reference,{...input,operationId:"send:other"});
  assert.throws(guard,stale);
  const observed = new Set<string>();
  const result = await service.send(input,() => {
    const op = store.operations.get(operationId)!;
    observed.add(op.state);
    assert.throws(other,stale);
    guard();
    if (!store.get(taskId)) {
      assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name='stage_dispatches'").get(),undefined);
      assert.equal(flow.draft(request).ok,false);
      assert.equal(flow.draft(request,"send:other").ok,false);
    }
  });
  assert(result.ok);
  assert(observed.has("reserved") && observed.has("effect_started"));
  assert.equal(store.operations.get(operationId)?.state,"succeeded");
  assert.throws(guard,stale);
  for (const activeId of [undefined,operationId]) {
    const reused = flow.draft(request,activeId);
    assert(!reused.ok);
    assert.equal(reused.issues[0]!.code,"STAGE_TARGET_INVALID");
  }
  const proof = db.prepare("SELECT * FROM stage_dispatches WHERE task_id=?").get(taskId)!;
  assert.equal(proof.operation_id,operationId);
  assert.equal(proof.target_digest,reference.targetDigest);
  const saved = store.getContract(taskId);
  assert(saved.state === "found");
  const {draftId,inputDigest,targetDigest} = reference;
  const digest = (op:string) => operationDigest([taskId,op,saved.record.contractHash,draftId,inputDigest,targetDigest]);
  assert.equal(proof.digest,digest(operationId));
  await finish();
  const report = read();
  assert.equal(report.attemptId,store.get(taskId)?.attemptId);
  assert.equal(report.isolated,true);
  for (const change of [{draftId:"other"},{inputDigest:"changed"}])
    assert.throws(()=>read(change),unverified);
  const update = db.prepare("UPDATE stage_dispatches SET operation_id=?,target_digest=?,digest=? WHERE task_id=?");
  update.run(operationId,"altered",digest(operationId),taskId);
  assert.throws(()=>read(),unverified);
  const foreign = store.operations.forTask("task").find(op=>op.kind==="send")!;
  update.run(foreign.operationId,targetDigest,digest(foreign.operationId),taskId);
  assert.throws(()=>read(),unverified);
  update.run(operationId,targetDigest,digest(operationId),taskId);
  assert.deepEqual(read(),report);
  db.prepare("DELETE FROM stage_dispatches WHERE task_id=?").run(taskId);
  assert.throws(()=>read(),unverified);
});

test("U8.3 a matching legacy report without stage dispatch proof cannot acquire a dependency retroactively", async t => {
  const {store,service,flow,reference,input,source,read,finish} = await prepare(t);
  assert((await service.send(input)).ok);
  await finish();
  const ordinary = read({stage:{...source.stage,dependencies:[],inputRefs:[]}});
  assert.equal(ordinary.attemptId,store.get(input.taskId)?.attemptId);
  assert.throws(()=>read(),unverified);
  const result = flow.record({...reference,taskId:input.taskId,level:"report",previousId:null,files:[],
    summary:"提醒边界已验证",unresolved:[]});
  assert(!result.ok);
  assert.equal(result.issues[0]!.code,"STAGE_EVIDENCE");
  assert.throws(()=>stageSubmission(store,flow,reference,input),stale);
});
