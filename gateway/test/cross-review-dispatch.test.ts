import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test, {type TestContext} from "node:test";
import {CrossReviewDrafts} from "../src/cross-review-drafts.js";
import {CrossReviewDispatch} from "../src/cross-review-dispatch.js";
import type {DeepSeekEvent} from "../src/deepseek-client.js";
import {reviewInputFixture} from "./support/cross-review-fixture.js";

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
  return {f,inputs,dispatch:make(),make,input,workspace,catalog};
}

test("U10 reserved review survives replay without a second prompt, report requires acceptance and current material",async t=>{
  const {f,inputs,dispatch,make,input,workspace,catalog}=await fixture(t);
  const {store,dsh,service}=f;
  const {taskId,inputId,operationId}=input;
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
