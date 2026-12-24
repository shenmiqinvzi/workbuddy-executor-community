import assert from "node:assert/strict";
import test, {type TestContext} from "node:test";
import { TaskStore } from "../src/task-store.js";
import { TaskCoordinator } from "../src/coordinator.js";
import { TaskApplicationService } from "../src/task-application-service.js";
import { DshTaskCoordinator } from "../src/dsh-coordinator.js";
import type { DshTransport,DshSelection } from "../src/dsh-client.js";
import { StagePlans,editStagePlan } from "../src/stage-plans.js";
import { stageHandoffs } from "../src/stage-handoffs.js";
import { StageQueueStore } from "../src/stage-queue-store.js";
import { StageQueue } from "../src/stage-queue.js";
import { workbenchStagePlans } from "../src/stage-queue-view.js";
import { reviewFixture } from "./support/review-fixture.js";
import { SelectedModelClient } from "./support/selected-model-client.js";

async function fixture(t:TestContext) {
  // Test hooks run in registration order. Release the peer handle before
  // the fixture removes its temporary database on Windows.
  let peer:TaskStore|undefined;
  t.after(()=>peer?.close());
  const f = await reviewFixture(t,"dsh",{semantic:true});
  await f.finish();
  const review = f.review();
  f.service.acceptReview({...f.op(),reviewId:review.reviewId});
  const {store,runs,workspace,config} = f;
  const other = new TaskStore(store.file);
  peer = other;
  const plans = new StagePlans(store.file,3);
  const stage = (id:string) => ({id,role:"调查",objective:"确认汇总",dependencies:[],inputRefs:[],
    scope:{allowedChanges:[],permittedMetadata:[]},requiredChecks:[{id:"proof",kind:"semantic" as const,definition:"确认输出"}],
    deliverables:["调查结果"],deliveryConditions:["复核报告"],timeoutSeconds:600,maxAttempts:1});
  const saved = plans.save({id:"flow",title:"驿站",objective:"核对规则",workspace,expectedRevision:null,
    stages:[stage("first"),stage("parallel"),{...stage("later"),inputRefs:["first"],dependencies:[{stageId:"first",requirement:"accepted"}]}]});
  assert(saved.ok,JSON.stringify(saved));
  const {plan} = saved;
  const id=plan.id;
  const execution = {executorId:"dsh" as const,connectionId:"host",providerId:"provider",modelId:"choice",reasoningEffort:"high" as const};
  const sessionId="stage-session";
  const calls = {prompts:0,prepares:0,observed:[] as string[],cancelled:0,rate:null as string|null};
  let selected:DshSelection|null = null;
  const client:DshTransport = {
    resolveHostId:()=>"host",health:async()=>({}),sessions:async()=>({sessions:[]}),create:async()=>{throw Error()},
    session:async()=>({sessionId,workspace,attached:true,busy:false,selectedModel:selected}),
    selectModel:async()=>{calls.prepares++;selected=execution;return {sessionId,workspace,attached:true,selectedModel:selected};},
    models:async()=>({pricingVerified:false,models:[{...execution,credits:null,reasoningEfforts:["high"]}]}),
    prompt:async input=>{calls.prompts++;return {requestId:input.requestId,accepted:true};},
    events:async input=>{calls.observed.push(input.requestId);return {events:[],cursor:input.afterSeq};},
    cancel:async()=>{calls.cancelled++;return {requested:true};},
  };
  const connection = (db:TaskStore) => {
    const dsh = new DshTaskCoordinator(db,client,runs);
    const wb = new TaskCoordinator(config,db,new SelectedModelClient(config));
    const service = new TaskApplicationService(wb,3,runs,dsh);
    const read = async()=>({models:[{execution,credits:calls.rate,pricingVerified:calls.rate!==null}],
      sessions:[{hostId:"host",sessionId,workspace,attached:true,busy:false}],policy:dsh.policy(),
      requiredFreeModel:null,dispatchEnabled:false,errors:[]});
    return {service,queue:new StageQueue(db,service,new StagePlans(store.file,3),runs,read)};
  };
  const a=connection(store),b=connection(other);
  a.service.registerWorkspace(plan.projectId,workspace,"临时项目");
  function request(taskId:string,stageId="first",authorize=true) {
    const ready = stageHandoffs(plans,store,runs).draft({id,stageId,revision:1});
    assert(ready.ok,JSON.stringify(ready));
    const {title,objective,timeoutSeconds,maxAttempts,scope,requiredChecks} = ready.draft;
    const proposal={schemaVersion:"workbuddy-executor/vnext-2",taskId,execution,title,objective,scope,requiredChecks,
      timeoutSeconds,maxAttempts,workspaceId:plan.projectId,collaboration:{planId:"pending",expectedPlanRevision:"pending"}};
    const manual=a.service.createCollaborationPlan(proposal,{mode:"manual",reason:"Synthetic user choice"});
    if (authorize) a.service.authorizeCollaborationPlan(manual.planId,manual.revision,"synthetic");
    const contract={...proposal,collaboration:{planId:manual.planId,expectedPlanRevision:manual.revision}};
    return {reference:ready.reference,taskId,operationId:"start-"+taskId,workspace,sessionId,contract};
  }
  return {a:a.queue,b:b.queue,request,store,other,plans,id,calls,plan,runs};
}

test("U9.1 two independent windows compete for the same queue head and only one request starts",async t=>{
  const {a,b,request,store,other,id,calls,runs}=await fixture(t);
  const left=request("left"),right=request("right");
  assert.equal(a.view(id).nextStageId,"first");
  assert.equal(a.view(id).stages[2]!.status,"waiting_dependency");
  const la=await a.review(left),rb=await b.review(right);
  assert.equal(la.quote.pricingVerified,false);
  const one=await a.confirmFromTrustedAction(left,la.digest);
  const two=await b.confirmFromTrustedAction(right,rb.digest);
  assert.equal(calls.prepares,0);
  await assert.rejects(a.start(left,two),{code:"CONFIRMATION_REQUIRED"});
  const results=await Promise.allSettled([a.start(left,one),b.start(right,two)]);
  assert.equal(results.filter(r=>r.status==="fulfilled").length,1,JSON.stringify(results));
  assert.equal(calls.prompts,1);
  assert.equal(calls.prepares,1);
  const history=new StageQueueStore(other).intents(id);
  assert.equal(history.length,1);
  const winner=history[0]!;
  assert.equal(store.operations.occupant()?.operationId,winner.operationId);
  assert.equal(store.listAttempts(winner.taskId).length,1);
  assert.equal(store.listTasks().length,2);
  assert.equal(a.view(id).nextStageId,null);
  assert.equal(b.view(id).stages[0]!.status,"running");
  assert.equal(workbenchStagePlans(other,runs,3).detail(id)?.plan.id,id);
  for(const [input,key] of [[left,one],[right,two]] as const) await assert.rejects(b.start(input,key));
  assert.equal(calls.prompts,1);
  assert(!JSON.stringify(a.view(id)).includes(one));
});

test("U9.1 missing or reused authority, quote drift, order and stale versions cause no new dispatch",async t=>{
  const {a,b,request,store,plans,id,calls,plan}=await fixture(t);
  const req=request("original"),foreign=request("other","parallel");
  await assert.rejects(a.review(request("unsigned","first",false)),{code:"CONFIRMATION_REQUIRED"});
  await assert.rejects(a.review(foreign),{code:"STAGE_OUT_OF_ORDER"});
  await assert.rejects(a.start(req,""),{code:"CONFIRMATION_REQUIRED"});
  await assert.rejects(a.review({...req,contract:{...req.contract,execution:undefined}}));
  await assert.rejects(a.review({...req,taskId:"replacement",contract:{...req.contract,taskId:"replacement"}}));
  const preview=await a.review(req);
  const token=await a.confirmFromTrustedAction(req,preview.digest);
  await assert.rejects(b.start({...req,reference:foreign.reference},token),{code:"STAGE_OUT_OF_ORDER"});
  await assert.rejects(b.start({...req,operationId:"changed"},token),{code:"CONFIRMATION_REQUIRED"});
  calls.rate="x1.00";
  await assert.rejects(a.start(req,token),{code:"CONFIRMATION_REQUIRED"});
  calls.rate=null;
  const edit=editStagePlan(plan);
  edit.stages[0]!.objective="重新核对";
  assert(plans.save(edit).ok);
  await assert.rejects(a.start(req,token),{code:"STAGE_REVISION_CONFLICT"});
  assert.equal(store.listTasks().length,1);
  assert.equal(store.operations.get(req.operationId),null);
  assert.deepEqual(new StageQueueStore(store).intents(id),[]);
  assert.equal(calls.prepares+calls.prompts,0);
});

test("U9.2 a paused queue persists across clients, expires older tickets and never starts on resume",async t=>{
  const {a,b,request,store,id,calls,other,runs}=await fixture(t);
  const item=request("before-pause");
  const preview=await a.review(item);
  const old=await a.confirmFromTrustedAction(item,preview.digest);
  assert.deepEqual(b.pause({id,revision:1,expectedVersion:0}),{paused:true,version:1});
  const paused=a.view(id);
  assert.equal(paused.nextStageId,null);
  assert.equal(paused.stages[0]!.status,"paused");
  assert.equal(paused.stages[2]!.status,"waiting_dependency");
  const detail=workbenchStagePlans(other,runs,3).detail(id);
  assert(detail && "queue" in detail);
  assert.deepEqual(detail.queue,paused);
  await assert.rejects(a.start(item,old),{code:"STAGE_PAUSED"});
  assert.throws(()=>b.pause({id,revision:1,expectedVersion:0}),{code:"STAGE_CONTROL_CONFLICT"});
  const resume={id,revision:1,expectedVersion:1,expectedActive:null};
  assert.deepEqual(await a.resume(resume),{control:{paused:false,version:2},observed:false,original:null});
  await assert.rejects(b.resume(resume),{code:"STAGE_CONTROL_CONFLICT"});
  await assert.rejects(b.start(item,old),{code:"CONFIRMATION_REQUIRED"});
  await assert.rejects(b.confirmFromTrustedAction(item,preview.digest),{code:"CONFIRMATION_REQUIRED"});
  assert.equal(store.get(item.taskId),undefined);
  assert.equal(store.operations.get(item.operationId),null);
  assert.equal(calls.prompts+calls.prepares+calls.cancelled+calls.observed.length,0);
});

test("U9.2 resume observes one bound attempt and keeps unproven native work occupied",async t=>{
  const {a,b,request,store,id,calls,plans,plan}=await fixture(t);
  const input=request("active");
  const key=await a.confirmFromTrustedAction(input,(await a.review(input)).digest);
  await a.start(input,key);
  const {taskId,operationId}=input;
  const binding=store.dshBindings.forTask(taskId)!;
  const attemptId=binding.attemptId;
  const control=b.pause({id,revision:1,expectedVersion:0});
  assert.equal(calls.observed.length,0);
  const edit=editStagePlan(plan);
  edit.stages[0]!.objective="修订版";
  assert(plans.save(edit).ok);
  const current=b.view(id);
  assert.deepEqual(current.control,control);
  assert.equal(current.active?.taskId,taskId);
  assert.equal(current.currentAttemptId,attemptId);
  assert.equal(current.nextStageId,null);
  const match={taskId,operationId,attemptId};
  const requestResume={id,revision:2,expectedVersion:control.version,expectedActive:match};
  for (const expectedActive of [null,{...match,attemptId:"different"},{...match,operationId:"other"}])
    await assert.rejects(b.resume({...requestResume,expectedActive}),{code:"STAGE_ACTIVE_CHANGED"});
  assert.equal(calls.observed.length,0);
  assert.deepEqual((await b.resume(requestResume)).original,match);
  assert.deepEqual(calls.observed,[binding.requestId]);
  assert.equal(calls.prompts,1);
  assert.equal(calls.prepares,1);
  assert.equal(calls.cancelled,0);
  assert.equal(store.listAttempts(taskId).length,1);
  assert.equal(store.operations.occupant()?.taskId,taskId);
  assert.equal(store.dshBindings.forTask(taskId)?.runOpen,true);
  assert.equal(a.view(id).nextStageId,null);
  await assert.rejects(a.resume(requestResume),{code:"STAGE_CONTROL_CONFLICT"});
  assert.deepEqual(calls.observed,[binding.requestId]);
});
