import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { TaskCoordinator } from "../src/coordinator.js";
import { CrossReviewDrafts } from "../src/cross-review-drafts.js";
import { CrossReviewInputs } from "../src/cross-review-inputs.js";
import type { ActiveReview } from "../src/cross-review-source.js";
import { TaskApplicationService } from "../src/task-application-service.js";
import { validateSupportedTaskContract } from "../src/task-contract.js";
import type { WorkBuddyClient } from "../src/workbuddy-client.js";
import { reviewFixture } from "./support/review-fixture.js";

const busy = {code:"CROSS_REVIEW_NOT_READY"};
const stale = {code:"CROSS_REVIEW_STALE"};

// Use both coordinators' original reservation order. Native reads and sends
// are synthetic, with real local Git, SQLite, review and directory checks.
async function fixture(t:TestContext,reviewer:"dsh"|"workbuddy") {
  const f = await reviewFixture(t,reviewer==="dsh"?"workbuddy":"dsh",{
    isolated:true,crossReview:true,semantic:true,
  });
  const {store,runs} = f;
  await f.finish(true,undefined,()=>fs.writeFileSync(path.join(f.workspace,"src","change.js"),
    "export const expired = hours => hours > 48;\n"));
  const {reviewId} = f.review();
  f.service.acceptReview({...f.op(),reviewId});
  const inputs = new CrossReviewInputs(store,runs);
  const selection = {taskId:"task",context:["README.md"]};
  const inputId = randomUUID();
  const receipt = inputs.prepare({...selection,inputId,expectedDigest:inputs.preview(selection).snapshotDigest});
  const drafts = new CrossReviewDrafts(inputs,store,f.service,async()=>{throw Error("Unexpected catalog access");});
  const draft = drafts.draft({inputId,requirementsPath:"README.md"});
  const {workspace,terms} = draft;
  const execution = {executorId:reviewer,modelId:"synthetic-review",
    providerId:reviewer==="dsh"?"test-provider":"workbuddy-native",
    connectionId:reviewer==="dsh"?"host":"local-workbuddy",reasoningEffort:reviewer==="dsh"?"high":null};
  const taskId = "review",sessionId = "review-session",operationId = randomUUID();
  f.service.registerWorkspace(terms.workspaceId,workspace,"Review workspace");
  const proposal = {schemaVersion:"workbuddy-executor/vnext-2",taskId,...terms,execution,
    collaboration:{planId:"pending",expectedPlanRevision:"pending"}};
  const plan = f.service.createCollaborationPlan(proposal,{mode:"manual",reason:"Local test"});
  f.service.authorizeCollaborationPlan(plan.planId,plan.revision,"synthetic");
  const contract = {...proposal,collaboration:{planId:plan.planId,expectedPlanRevision:plan.revision}};
  const validated = validateSupportedTaskContract(contract);
  assert.ok(validated.ok);
  const active = {taskId,operationId,contractHash:validated.contractHash};
  const read = (value:ActiveReview=active)=>inputs.get(inputId,value);
  const request = {taskId,operationId,contract,objective:terms.objective,workspace,sessionId,
    expectedRevision:null,expectedAttemptId:null};
  let prompts = 0;
  function sent() {
    prompts++;
    // Still effect_started, but the adapter has already been entered.
    assert.ok(store.operations.get(operationId)?.dispatchEnteredAt);
    assert.throws(()=>read(),busy);
  }
  const client = {
    async sendMessage() { sent(); return {messageId:"synthetic",raw:{}}; },
    runSnapshot() { return undefined; },
  } as unknown as WorkBuddyClient;
  const wb = new TaskCoordinator(f.config,store,client,async()=>({workspace,sessionId}),
    async (_,sessionId,modelId)=>({sessionId,modelId,selectedModel:modelId,credits:null,
      level:"selected",observedAt:new Date().toISOString()}));
  f.dsh.client.models = async()=>({pricingVerified:false,models:[{...execution,reasoningEfforts:["high"],credits:null}]});
  f.dsh.client.session = async()=>({workspace,sessionId,attached:true,busy:false,selectedModel:execution});
  f.dsh.client.prompt = async({requestId})=>{sent();return {requestId,accepted:true};};
  const service = new TaskApplicationService(wb,3,runs,f.dsh);
  return {store,service,inputs,selection,inputId,receipt,request,active,read,prompts:()=>prompts};
}

for (const executor of ["dsh","workbuddy"] as const) {
  test("U10 only the exact "+executor+" review send may recheck input before the native boundary",async t=>{
    const {store,service,inputs,selection,inputId,receipt,request,active,read,prompts} = await fixture(t,executor);
    const {operationId,taskId} = active;
    const db = store.database;
    const phases:string[] = [];
    const writes = ()=>db.prepare("SELECT total_changes() AS n").get()!.n;
    function rejectChange(sql:string) {
      db.exec("SAVEPOINT invalid_state");
      try {
        db.exec(sql);
        assert.throws(()=>read(),busy);
      } finally {db.exec("ROLLBACK TO invalid_state; RELEASE invalid_state");}
    }
    function recheck() {
      const before = writes();
      const op = store.operations.get(operationId)!;
      assert.deepEqual(read(),receipt);
      assert.throws(()=>inputs.get(inputId),busy);
      assert.throws(()=>inputs.preview(selection),busy);
      assert.throws(()=>read({...active,taskId:"task"}),busy);
      assert.throws(()=>read({...active,operationId:"other"}),busy);
      assert.throws(()=>read({...active,contractHash:"0".repeat(64)}),busy);
      assert.equal(writes(),before);
      const task = store.get(taskId);
      const native = store.dshBindings.forTask(taskId);
      phases.push([op.state,task?.state??"absent",native?.dispatch??"none"].join("/"));
      if (task) {
        rejectChange("UPDATE tasks SET session_id='other' WHERE task_id='review'");
        rejectChange("UPDATE tasks SET submission_hash='other' WHERE task_id='review'");
      }
      if (native) {
        rejectChange("DELETE FROM dsh_attempt_bindings WHERE task_id='review'");
        rejectChange("UPDATE tasks SET attempt_id='wrong' WHERE task_id='review'");
      }
    }
    assert.deepEqual(inputs.get(inputId),receipt);
    assert.throws(()=>read(),busy);
    const result = await service.send(request,recheck,()=>{
      recheck();
      rejectChange("UPDATE workflow_capacity SET operation_id='other'");
      rejectChange("UPDATE workflow_capacity SET executor='other'");
      rejectChange("INSERT INTO task_operations VALUES('other','other','send','reserved','" +
        JSON.stringify({operationId:"other",taskId:"other",kind:"send",state:"reserved"})+"')");
      rejectChange("INSERT INTO dsh_attempt_bindings VALUES('foreign','other',1,'{}','')");
      rejectChange("INSERT INTO tasks(task_id,message_id,objective,state,created_at,updated_at,last_message_id) "+
        "VALUES('unclosed','test','unexpected','queued','now','now','test')");
    });
    assert.equal(result.ok,true);
    assert.deepEqual(phases,["reserved/absent/none","reserved/absent/none",...(executor==="dsh" ?
      ["reserved/queued/preparing","effect_started/queued/reserved"] :
      ["reserved/queued/none","effect_started/queued/none","effect_started/queued/none"])]);
    assert.equal(prompts(),1);
    assert.throws(()=>read(),busy);
    assert.throws(()=>inputs.get(inputId),busy);
    assert.equal(store.worktrees.waitingCrossReview("task"),true);
  });
}

test("U10 a changed copy aborts the capacity transaction and never reaches the reviewer",async t=>{
  const {store,service,receipt,request,read,prompts} = await fixture(t,"dsh");
  const owner = store.operations.occupant();
  await assert.rejects(service.send(request,undefined,()=>{
    fs.appendFileSync(path.join(receipt.directory,"patch.diff"),"changed");
    read();
  }),stale);
  assert.deepEqual(store.operations.occupant(),owner);
  assert.equal(store.operations.get(request.operationId),null);
  assert.equal(store.get(request.taskId),undefined);
  assert.equal(service.getCollaborationPlan(request.contract.collaboration.planId).consumedBy,null);
  assert.equal(prompts(),0);
});
