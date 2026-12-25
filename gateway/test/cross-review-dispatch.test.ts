import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {DatabaseSync} from "node:sqlite";
import test, {type TestContext} from "node:test";
import {TaskCoordinator} from "../src/coordinator.js";
import {CrossReviewDrafts} from "../src/cross-review-drafts.js";
import {CrossReviewDispatch} from "../src/cross-review-dispatch.js";
import {CrossReviewInputs} from "../src/cross-review-inputs.js";
import type {DeepSeekEvent} from "../src/deepseek-client.js";
import {TaskApplicationService} from "../src/task-application-service.js";
import {WorkspaceWorkers} from "../src/workspace-workers.js";
import {reviewInputFixture} from "./support/cross-review-fixture.js";
import {reviewFixture} from "./support/review-fixture.js";
import {SelectedModelClient} from "./support/selected-model-client.js";

async function fixture(t:TestContext) {
  const {f,inputs,receipt,ref}=await reviewInputFixture(t);
  const {store,runs,service,dsh}=f;
  const taskId="independent-review",sessionId="independent-session",workspace=receipt.directory;
  const execution={executorId:"dsh" as const,connectionId:"host",providerId:"synthetic",modelId:"reviewer",reasoningEffort:null};
  const session={hostId:"host",sessionId,workspace,attached:true,busy:false};
  const catalog={models:[{execution,credits:null as string|null,pricingVerified:false}],sessions:[session],
    policy:dsh.policy(),requiredFreeModel:null,dispatchEnabled:false,errors:[]};
  let selected=false;
  dsh.client.session=async()=>({...session,selectedModel:selected?execution:null});
  dsh.client.models=async()=>({pricingVerified:false,models:[{...execution,credits:null,reasoningEfforts:[]}]});
  dsh.client.selectModel=async()=>{selected=true;return {...session,selectedModel:execution};};
  const drafts=new CrossReviewDrafts(inputs,store,service,async()=>structuredClone(catalog));
  const make=()=>new CrossReviewDispatch(store,service,inputs,drafts,runs);
  const draft=drafts.draft(ref);
  service.registerWorkspace(draft.terms.workspaceId,workspace,"Independent material");
  const proposal={schemaVersion:"workbuddy-executor/vnext-2",...draft.terms,taskId,execution,
    collaboration:{planId:"pending",expectedPlanRevision:"pending"}};
  const plan=service.createCollaborationPlan(proposal,{mode:"manual",reason:"Synthetic reviewer"});
  service.authorizeCollaborationPlan(plan.planId,plan.revision,"synthetic");
  const contract={...proposal,collaboration:{planId:plan.planId,expectedPlanRevision:plan.revision}};
  const request={...ref,taskId,sessionId,contract,expectedDigest:draft.draftDigest};
  const {reviewDigest}=await drafts.inspect(request);
  const input={...request,operationId:randomUUID(),reviewDigest};
  return {f,inputs,dispatch:make(),make,input,workspace,catalog,drafts};
}

test("U10 reserved review survives replay without a second prompt, report requires acceptance and current material",async t=>{
  const {f,inputs,dispatch,make,input,workspace,catalog,drafts}=await fixture(t);
  const {store,dsh,service}=f;
  const {taskId,inputId,operationId}=input;
  const {sessionId:_,...missingSession}=input;
  await assert.rejects(drafts.inspect(missingSession),{code:"CROSS_REVIEW_PREFLIGHT"});
  await assert.rejects(dispatch.start(missingSession),{code:"CONFIRMATION_REQUIRED"});
  await assert.rejects(dispatch.start({...input,reviewDigest:"0".repeat(64)}),{code:"CROSS_REVIEW_STALE"});
  catalog.models[0]!.pricingVerified=true;catalog.models[0]!.credits="x2.00";
  await assert.rejects(dispatch.start(input),{code:"CROSS_REVIEW_STALE"});
  catalog.models[0]!.pricingVerified=false;catalog.models[0]!.credits=null;
  assert.equal(store.operations.get(operationId),null);
  assert.equal(f.prompts(),0);
  const result=await dispatch.start(input);
  assert.equal(result.operationState,"succeeded");
  assert.equal(f.prompts(),1);
  assert.throws(()=>inputs.get(inputId),{code:"CROSS_REVIEW_NOT_READY"});
  assert.deepEqual(await make().start(input),result);
  await assert.rejects(dispatch.start({...input,operationId:randomUUID()}),{code:"CROSS_REVIEW_CONFLICT"});
  assert.equal(dispatch.get(inputId).report,null);
  const events:DeepSeekEvent[]=[];
  const {requestId}=store.dshBindings.forTask(taskId)!;
  const append=(type:DeepSeekEvent["type"],rawType:string,data?:unknown,text?:string)=>
    events.push({type,rawType,data,text,seq:events.length,timestamp:new Date().toISOString(),requestId,turnId:"review"});
  append("started","turn/start");
  append("progress","request/header",{header:{config:{provider:"synthetic",model:"reviewer"}}});
  append("completed","turn/end",undefined,"TASK_STATUS: completed\nThe threshold at 48 hours is missed.");
  dsh.client.events=async({afterSeq})=>({events:events.filter(e=>e.seq>afterSeq),cursor:events.at(-1)!.seq});
  await service.sync(taskId);
  const op=()=>({taskId,operationId:randomUUID(),expectedRevision:store.get(taskId)!.revision,expectedAttemptId:store.get(taskId)!.attemptId});
  const batch=service.reviewChecks(op());
  const note="Independently verified the threshold against the supplied patch.";
  const files=["patch.diff","files/README.md","files/src/change.js"].map(file=>path.join(workspace,file));
  const inspection=service.recordInspection({...op(),files,note});
  const review=service.review({...op(),note,machineCheckIds:batch.machineCheckIds,
    semanticChecks:[{checkId:"findings",status:"passed",note,evidenceRefs:[inspection.evidenceId]}]});
  assert.equal(dispatch.get(inputId).report,null);
  service.acceptReview({...op(),reviewId:review.reviewId});
  const verified=make().get(inputId);
  assert.equal(verified.report?.reviewId,review.reviewId);
  assert.match(verified.report!.report,/48 hours/);
  assert.equal(verified.report!.implementation.taskId,"task");
  assert.equal(verified.adoptionAuthorized,false);
  assert.ok(store.worktrees.waitingCrossReview("task"));
  assert.equal(f.prompts(),1);
  assert.deepEqual(make().get(inputId),verified);
  // A pre-upgrade send may have no roster. Replaying its exact operation
  // must return the old receipt without a second admission or native prompt.
  store.database.exec("SAVEPOINT legacy; DROP TABLE cross_review_roster");
  try {
    const replay=await make().start(input);
    assert.equal(replay.operationId,operationId);
    assert.equal(replay.taskState,"accepted");
    assert.deepEqual(make().get(inputId),verified);
    assert.equal(f.prompts(),1);
  } finally {store.database.exec("ROLLBACK TO legacy; RELEASE legacy");}
  fs.appendFileSync(files[1]!,"changed");
  assert.throws(()=>dispatch.get(inputId));
  assert.ok(store.worktrees.waitingCrossReview("task"));
});

test("U10 rechecks the original files after native model preparation, no dispatch on a race",async t=>{
  const {f,dispatch,input,workspace}=await fixture(t);
  const select=f.dsh.client.selectModel;
  f.dsh.client.selectModel=async q=>{
    const selection=await select(q);
    fs.appendFileSync(path.join(workspace,"files","README.md"),"replaced");
    return selection;
  };
  await dispatch.start(input).catch(()=>undefined);
  assert.equal(f.prompts(),0);
  const receipt=dispatch.get(input.inputId);
  assert.equal(receipt.report,null);
  assert.equal(receipt.operationId,input.operationId);
  assert.equal((await dispatch.start(input)).operationId,input.operationId);
  assert.equal(f.prompts(),0);
  assert.ok(f.store.worktrees.waitingCrossReview("task"));
  const view=f.service.readOperationRecovery(input.operationId);
  assert.ok(view.available.includes("close"));
  assert.ok(!view.available.includes("reconcile"));
  const request={operationId:randomUUID(),targetOperationId:input.operationId,action:"close" as const,
    reason:"Inspected the pre-prompt rejection and verified no dispatch",
    expectedRevision:view.revision,expectedAttemptId:view.attemptId,expectedOperationToken:view.operationToken,
    expectedEvidenceToken:view.evidenceToken};
  const approval=f.service.authorizeOperationRecovery(request,"synthetic");
  assert.equal(f.service.resolveOperationRecovery(request,approval).proof,"not_dispatched");
  assert.ok(f.store.operations.isClosed(f.store.get(input.taskId)!));
  assert.equal(dispatch.get(input.inputId).report,null);
  assert.equal(f.prompts(),0);
});

test("U10 rejects a changed quote in the native model list before selecting a model",async t=>{
  const {f,dispatch,input}=await fixture(t);
  const {dsh}=f;
  let prepared=0;
  const select=dsh.client.selectModel;
  dsh.client.selectModel=async q=>{prepared++;return select(q);};
  dsh.client.models=async()=>({pricingVerified:true,
    models:[{...input.contract.execution,credits:"x2.00",reasoningEfforts:[]}]});
  await assert.rejects(dispatch.start(input),{code:"CROSS_REVIEW_STALE"});
  assert.equal(prepared,0);
  assert.equal(f.prompts(),0);
  assert.equal(dispatch.get(input.inputId).report,null);
  assert.ok(f.store.worktrees.waitingCrossReview("task"));
});

test("U10 checks the final quote after native preparation without sending a changed rate",async t=>{
  const {f,dispatch,input,catalog}=await fixture(t);
  const select=f.dsh.client.selectModel;
  let prepared=0;
  f.dsh.client.selectModel=async q=>{
    const result=await select(q);
    prepared++;
    catalog.models[0]!.pricingVerified=true;
    catalog.models[0]!.credits="x2.00";
    return result;
  };
  await dispatch.start(input).catch(()=>undefined);
  assert.equal(prepared,1);
  assert.equal(f.prompts(),0);
  assert.equal(dispatch.get(input.inputId).report,null);
  assert.ok(f.store.worktrees.waitingCrossReview("task"));
});

async function workbuddyReviewer(t:TestContext,wrongSession=false) {
  const f=await reviewFixture(t,"dsh",{isolated:true,crossReview:true,semantic:true});
  const {store,runs,config}=f;
  await f.finish(true,undefined,()=>fs.writeFileSync(path.join(f.workspace,"src","change.js"),"export const overdue = h => h > 48;\n"));
  const {reviewId}=f.review();
  f.service.acceptReview({...f.op(),reviewId});
  const inputs=new CrossReviewInputs(store,runs);
  const ref={inputId:randomUUID(),requirementsPath:"README.md"};
  const selection={taskId:"task",context:[ref.requirementsPath]};
  const {directory:workspace}=inputs.prepare({...selection,inputId:ref.inputId,expectedDigest:inputs.preview(selection).snapshotDigest});
  const taskId="workbuddy-review",operationId=randomUUID();
  const execution={executorId:"workbuddy" as const,connectionId:"local-workbuddy",providerId:"workbuddy-native",
    modelId:"synthetic-user-choice",reasoningEffort:null};
  const created:string[]=[];
  // Exercise real task-scoped reservations. Only native creation, selection
  // and readback are synthetic, all held inside the fixture's temp directory.
  const wb=new TaskCoordinator(config,store,new SelectedModelClient(config),async (_,input)=>{
    assert.equal(input.workerKey,taskId);
    assert.equal(input.sessionId,undefined);
    assert.equal(input.admissionOperationId,operationId);
    assert.equal(input.admissionTaskId,taskId);
    const route=store.operations.get(operationId)!.preparationBinding!;
    store.operations.preparationBoundary(operationId,route,undefined,true);
    const workers=new WorkspaceWorkers(config);
    try {
      const {worker}=await workers.ensure(input,{
        async createWorker(cwd,sessionId) {
          store.operations.preparationBoundary(operationId,route,sessionId);
          const desktop=new DatabaseSync(path.join(f.root,"workbuddy.db"));
          try {desktop.prepare("INSERT INTO sessions VALUES(?,?,0,NULL)").run(sessionId,cwd);}
          finally {desktop.close();}
          created.push(sessionId);
          return {workspace:cwd,sessionId};
        },
        async setModel(sessionId,model) {
          store.operations.preparationBoundary(operationId,route,sessionId);
          return {sessionId,model};
        },
      },{onReserved:id=>store.operations.preparationIdentity(operationId,id)});
      return {workspace:worker.workspace,sessionId:wrongSession?"foreign-session":worker.sessionId};
    } finally {workers.close();}
  },async (_,sessionId,model)=>({sessionId,modelId:model,selectedModel:model,credits:null,observedAt:new Date().toISOString(),level:"selected"}));
  const service=new TaskApplicationService(wb,3,runs,f.dsh);
  const drafts=new CrossReviewDrafts(inputs,store,service,async()=>({
    models:[{execution,credits:null,pricingVerified:false}],sessions:[],policy:wb.modelPolicy(),
    requiredFreeModel:null,dispatchEnabled:false,errors:[],
  }));
  const draft=drafts.draft(ref);
  assert.equal(draft.requiredExecutor,"workbuddy");
  service.registerWorkspace(draft.terms.workspaceId,workspace,"Independent materials");
  const proposal={schemaVersion:"workbuddy-executor/vnext-2",...draft.terms,taskId,execution,
    collaboration:{planId:"pending",expectedPlanRevision:"pending"}};
  const {planId,revision}=service.createCollaborationPlan(proposal,{mode:"manual",reason:"Synthetic reviewer"});
  service.authorizeCollaborationPlan(planId,revision,"synthetic");
  const contract={...proposal,collaboration:{planId,expectedPlanRevision:revision}};
  const request={...ref,taskId,contract,expectedDigest:draft.draftDigest};
  const quote=await drafts.inspect(request);
  assert.equal(quote.sessionId,null);
  assert.equal(quote.dispatchAuthorized,false);
  assert.equal(service.getCollaborationPlan(planId).consumedBy,null);
  assert.equal(store.get(taskId),undefined);
  assert.equal(created.length,0);
  const make=()=>new CrossReviewDispatch(store,service,inputs,drafts,runs);
  const input={...request,operationId,reviewDigest:quote.reviewDigest};
  return {f,service,drafts,make,input,workspace,created};
}

test("U10 an automatic WorkBuddy review owns one session through dispatch, acceptance and replay",async t=>{
  const {f,service,drafts,make,input,workspace,created}=await workbuddyReviewer(t);
  const {store,queue}=f;
  const {taskId,operationId,inputId}=input;
  const explicit={...input,sessionId:"session"};
  await assert.rejects(drafts.inspect(explicit),{code:"CROSS_REVIEW_PREFLIGHT"});
  await assert.rejects(make().start(explicit),{code:"CONFIRMATION_REQUIRED"});
  assert.equal(store.operations.get(operationId),null);
  assert.equal(created.length,0);
  const sent=await make().start(input);
  assert.equal(sent.operationState,"succeeded");
  assert.deepEqual(await make().start(input),sent);
  assert.equal(created.length,1);
  const sessionId=created[0]!;
  const send=store.operations.get(operationId)!;
  assert.equal(send.preparationBinding?.workerKey,taskId);
  assert.equal(send.preparationBinding?.sessionId,null);
  assert.equal(send.preparationSessionId,sessionId);
  assert.equal(send.resolvedBinding?.sessionId,sessionId);
  assert.equal(store.get(taskId)!.sessionId,sessionId);
  const row=store.database.prepare("SELECT body FROM cross_review_sends WHERE input_id=?").get(inputId)!;
  assert.equal(JSON.parse(String(row.body)).sessionId,null);
  const claim=await queue.claim(sessionId,0);
  assert.ok(claim.status==="task"&&claim.taskId===taskId);
  const text="TASK_STATUS: completed\nReviewed the threshold in files/src/change.js.";
  queue.report({...claim,status:"completed",text,artifacts:[]});
  queue.observeNative(claim.attemptId,{state:"idle",workspace});
  assert.equal((await service.sync(taskId)).state,"needs_review");
  const op=()=>({taskId,operationId:randomUUID(),expectedRevision:store.get(taskId)!.revision!,expectedAttemptId:claim.attemptId});
  const batch=service.reviewChecks(op());
  const files=["patch.diff","files/README.md","files/src/change.js"].map(file=>path.join(workspace,file));
  const note="Verified review scope and the reported threshold against the patch";
  const evidence=service.recordInspection({...op(),files,note});
  const review=service.review({...op(),machineCheckIds:batch.machineCheckIds,note,
    semanticChecks:[{checkId:"findings",status:"passed",note,evidenceRefs:[evidence.evidenceId]}]});
  service.acceptReview({...op(),reviewId:review.reviewId});
  const verified=make().get(inputId);
  assert.equal(verified.report?.reviewId,review.reviewId);
  assert.equal(verified.adoptionAuthorized,false);
  assert.equal((await make().start(input)).taskState,"accepted");
  assert.equal(created.length,1);
  // The task and queue still match. A different preparation owner alone must
  // invalidate evidence, even after the independent review was accepted.
  for (const changed of [{...send,preparationSessionId:"foreign-session"},
    {...send,preparationBinding:{...send.preparationBinding,workerKey:"other-task"}}]) {
    store.database.exec("SAVEPOINT owner");
    try {
      store.database.prepare("UPDATE task_operations SET body_json=? WHERE operation_id=?").run(JSON.stringify(changed),operationId);
      assert.throws(()=>make().get(inputId),{code:"CROSS_REVIEW_STALE"});
    } finally {store.database.exec("ROLLBACK TO owner; RELEASE owner");}
  }
  assert.deepEqual(make().get(inputId),verified);
});

test("U10 a WorkBuddy session different from the reservation cannot reach the queue",async t=>{
  const {f,make,input,created}=await workbuddyReviewer(t,true);
  await assert.rejects(make().start(input),{code:"CROSS_REVIEW_NOT_READY"});
  assert.equal(created.length,1);
  assert.equal(f.store.get(input.taskId)?.state,"blocked");
  assert.equal(f.store.get(input.taskId)?.attemptId??null,null);
  assert.equal(f.store.operations.forTask(input.taskId).some(op=>op.kind==="queue"),false);
  assert.equal(make().get(input.inputId).report,null);
  assert.equal((await make().start(input)).operationId,input.operationId);
  assert.equal(created.length,1);
});
