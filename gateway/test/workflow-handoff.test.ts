import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import path from "node:path";
import test from "node:test";
import type { DeepSeekEvent } from "../src/deepseek-client.js";
import { DesktopStagePlans } from "../src/desktop-stage-plans.js";
import { stageHandoffs, type StageHandoffs } from "../src/stage-handoffs.js";
import { editStagePlan, StagePlans } from "../src/stage-plans.js";
import { StageQueue } from "../src/stage-queue.js";
import { StageQueueStore } from "../src/stage-queue-store.js";
import { TASK_CONTRACT_V2_SCHEMA_VERSION } from "../src/task-contract.js";
import { reviewFixture } from "./support/review-fixture.js";

type Ready = Extract<ReturnType<StageHandoffs["draft"]>,{ok:true}>;
const stale = {code:"STAGE_INPUT_STALE"};
function refused(value:ReturnType<StageHandoffs["draft"|"record"]>,code:string) {
  assert.ok(!value.ok,JSON.stringify(value));
  assert.equal(value.issues[0]!.code,code);
}

test("U14 workflow task IDs survive U9 dispatch and U8 handoff while ordinary plans allow caller IDs",async t=>{
  // All executor events stay in memory. The stage store, queue, task contracts
  // and independent review evidence go through the regular local services.
  const f = await reviewFixture(t,"dsh",{semantic:true});
  await f.finish();
  const {service,store,runs,dsh,workspace} = f;
  const prior = f.review();
  service.acceptReview({...f.op(),reviewId:prior.reviewId});
  const baseline = f.prompts();
  const plans = new StagePlans(store.file,3);
  const desk = new DesktopStagePlans(plans,true,Date.now,()=>({maxAttempts:2,maxTimeoutSeconds:300}));
  const source = plans.workflows.detail("wf-readonly",1);
  const preview = desk.workflow("workflow_preview",{
    id:source.id,version:source.version,digest:source.digest,workspace,parameters:{},
  },{get:()=>{throw Error("No legacy template in this example");}});
  assert.ok("requestId" in preview,JSON.stringify(preview));
  const {requestId,digest} = preview;
  const {confirmationId} = desk.review({requestId,digest});
  const saved = desk.commit({requestId,digest,confirmationId});
  assert.ok(saved.ok,JSON.stringify(saved));
  const {plan} = saved;
  const {id,revision,projectId} = plan;
  const [first,second] = plan.workflowOrigin!.tasks;
  assert.ok(first && second && first.taskId !== second.taskId);
  assert.equal(f.prompts(),baseline);
  assert.equal(store.get(first.taskId),undefined);
  assert.equal(store.get(second.taskId),undefined);
  const flow = stageHandoffs(plans,store,runs);
  const initial = {id,revision,stageId:first.stageId};
  const later = {id,revision,stageId:second.stageId};
  const simple = plans.draft(id,revision,first.stageId);
  assert.ok(simple.ok);
  assert.equal(simple.draft.taskId,first.taskId);
  refused(flow.draft(later),"STAGE_WAITING");
  refused(flow.draft({...initial,isolationId:second.taskId}),stale.code);
  const ready = flow.draft(initial);
  assert.ok(ready.ok,JSON.stringify(ready));
  assert.deepEqual(ready.draft,simple.draft);
  assert.ok(!("execution" in ready.draft));

  const execution = store.collaboration.getTaskAdmission("task")!.execution;
  const sessionId = "session";
  service.registerWorkspace(projectId,workspace,"临时审查项目");
  function submission({draft}:Ready,taskId:string) {
    const {title,objective,scope,requiredChecks,timeoutSeconds,maxAttempts} = draft;
    return {taskId,workspace,objective,contract:{schemaVersion:TASK_CONTRACT_V2_SCHEMA_VERSION,taskId,workspaceId:projectId,
      title,objective,scope,requiredChecks,timeoutSeconds,maxAttempts,execution,
      collaboration:{planId:"pending",expectedPlanRevision:"pending"}}};
  }
  const normal = plans.save({...editStagePlan(plan),id:"plain",expectedRevision:null});
  assert.ok(normal.ok && !normal.plan.workflowOrigin);
  const manual = flow.draft({...initial,id:normal.plan.id});
  assert.ok(manual.ok && !("taskId" in manual.draft));
  for (const chosen of ["manual-a","manual-b"])
    assert.equal(flow.assertSubmission(manual.reference,submission(manual,chosen)).taskId,chosen);

  const original = submission(ready,first.taskId);
  const forged = submission(ready,second.taskId);
  assert.equal(flow.assertSubmission(ready.reference,original).taskId,first.taskId);
  for (const replacement of [forged,{...original,taskId:second.taskId},{...forged,taskId:undefined}])
    assert.throws(()=>flow.assertSubmission(ready.reference,replacement),stale);
  const handoff = {...ready.reference,taskId:first.taskId,previousId:null,level:"accepted" as const,
    summary:"已核对文档中的步骤",files:["README.md"],unresolved:[]};
  refused(flow.record({...handoff,taskId:second.taskId}),stale.code);
  assert.deepEqual(plans.records(plan),[]);

  const queue = new StageQueue(store,service,plans,runs,async()=>({
    models:[{execution,credits:null,pricingVerified:false}],
    sessions:[{hostId:"host",sessionId,workspace,attached:true,busy:false}],
    policy:dsh.policy(),requiredFreeModel:null,dispatchEnabled:false,errors:[],
  }));
  const intents = ()=>new StageQueueStore(store).intents(id);
  assert.equal(queue.view(id).nextStageId,first.stageId);
  const choice = service.createCollaborationPlan(original.contract,{mode:"manual",reason:"Synthetic test selection"});
  const input = {...original,sessionId,reference:ready.reference,operationId:randomUUID(),
    contract:{...original.contract,collaboration:{planId:choice.planId,expectedPlanRevision:choice.revision}}};
  await assert.rejects(queue.review(input),{code:"CONFIRMATION_REQUIRED"});
  service.authorizeCollaborationPlan(choice.planId,choice.revision,"synthetic");
  const token = await queue.confirmFromTrustedAction(input,(await queue.review(input)).digest);
  await assert.rejects(queue.start({...input,taskId:second.taskId,contract:{...input.contract,taskId:second.taskId}},token),stale);
  assert.deepEqual(intents(),[]);
  assert.equal(f.prompts(),baseline);
  assert.ok((await queue.start(input,token)).ok);
  await assert.rejects(queue.start(input,token),{code:"STAGE_INTENT_CONFLICT"});
  assert.deepEqual(intents().map(row=>[row.taskId,row.operationId]),[[first.taskId,input.operationId]]);
  assert.equal(queue.view(id).active?.taskId,first.taskId);

  const {taskId} = first;
  const events:DeepSeekEvent[] = [];
  const {requestId:nativeRequest} = store.dshBindings.forTask(taskId)!;
  const append = (type:DeepSeekEvent["type"],rawType:string,data?:unknown,text?:string) =>
    events.push({type,rawType,data,text,seq:events.length,timestamp:new Date().toISOString(),requestId:nativeRequest,turnId:"turn"});
  append("started","turn/start");
  append("progress","request/header",{header:{config:{provider:execution.providerId,model:execution.modelId}}});
  append("completed","turn/end",undefined,"TASK_STATUS: completed\nReviewed README");
  dsh.client.events = async ({requestId,afterSeq})=>{
    const page = events.filter(e=>e.requestId===requestId && e.seq>afterSeq);
    return {events:page,cursor:page.at(-1)?.seq ?? afterSeq};
  };
  assert.equal((await service.sync(taskId)).state,"needs_review");
  const report = flow.record({...handoff,level:"report",files:[]});
  assert.ok(report.ok,JSON.stringify(report));
  refused(flow.draft(later),"STAGE_WAITING");
  const op = ()=>({taskId,operationId:randomUUID(),expectedAttemptId:store.get(taskId)!.attemptId!,
    expectedRevision:store.get(taskId)!.revision!});
  const checks = service.reviewChecks(op());
  const evidence = service.recordInspection({...op(),files:[path.join(workspace,"README.md")],note:"Reviewed the steps"});
  const review = service.review({...op(),machineCheckIds:checks.machineCheckIds,note:"Checked each finding",
    semanticChecks:[{checkId:ready.draft.requiredChecks[0]!.id,status:"passed",note:"Verified",evidenceRefs:[evidence.evidenceId]}]});
  service.acceptReview({...op(),reviewId:review.reviewId});
  const result = flow.record({...handoff,previousId:report.handoff.handoffId});
  assert.ok(result.ok,JSON.stringify(result));
  assert.equal(result.handoff.taskId,first.taskId);
  assert.equal(queue.view(id).nextStageId,second.stageId);
  const reopened = stageHandoffs(new StagePlans(store.file,3),store,runs);
  const next = reopened.draft(later);
  assert.ok(next.ok,JSON.stringify(next));
  assert.deepEqual(next.handoffs,[result.handoff]);
  assert.equal(next.draft.taskId,second.taskId);
  assert.ok(next.draft.objective.includes(result.handoff.handoffId));
  assert.throws(()=>reopened.assertSubmission(next.reference,submission(next,first.taskId)),stale);
  const nextInput = submission(next,second.taskId);
  assert.equal(reopened.assertSubmission(next.reference,nextInput).taskId,second.taskId);
  await assert.rejects(queue.start({...input,...nextInput,reference:next.reference,operationId:randomUUID(),
    contract:{...nextInput.contract,collaboration:input.contract.collaboration}},token),{code:"CONFIRMATION_REQUIRED"});
  assert.equal(store.get(second.taskId),undefined);
  assert.equal(f.prompts(),baseline+1);
});
