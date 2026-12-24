import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { compareChecks } from "../src/check-comparison.js";
import { runGatewayStage } from "../src/check-stages.js";
import type { DeepSeekEvent } from "../src/deepseek-client.js";
import { DesktopTemplateFeedback } from "../src/desktop-template-feedback.js";
import { ProjectTemplateStore, templateContentHash } from "../src/project-template.js";
import { stageHandoffs } from "../src/stage-handoffs.js";
import { editStagePlan, StagePlans } from "../src/stage-plans.js";
import { StageQueue } from "../src/stage-queue.js";
import { TASK_CONTRACT_V2_SCHEMA_VERSION } from "../src/task-contract.js";
import { templateEvidence } from "../src/template-feedback-evidence.js";
import { feedbackWindows } from "../src/template-feedback-rule.js";
import { reviewFixture } from "./support/review-fixture.js";
// @ts-expect-error The shipped desktop reader is ESM.
import { openWorkbenchReadStore, workbenchStageReadStore } from "../scripts/workbench-read-store.mjs";

// The DSH adapter is synthetic. Real local queue receipts, Node TAP checks,
// independent reviews and immutable workflow versions are used throughout.
async function sample(t:TestContext,fix:boolean) {
  const context = process.env.NODE_TEST_CONTEXT;
  delete process.env.NODE_TEST_CONTEXT;
  t.after(()=>{ if (context!==undefined) process.env.NODE_TEST_CONTEXT = context; });
  const f = await reviewFixture(t,"dsh",{semantic:true});
  const {store,workspace,service,dsh,runs} = f;
  const source = path.join(workspace,"README.md");
  await f.finish();
  const original = f.review();
  service.acceptReview({...f.op(),reviewId:original.reviewId});
  const plans = new StagePlans(store.file,3);
  const templates = new ProjectTemplateStore();
  const file = path.join(workspace,fix?"src/feedback.test.cjs":"app/test/cwd.test.mjs");
  const manifest = path.join(workspace,"app","package.json");
  if (!fix) {
    fs.mkdirSync(path.dirname(file),{recursive:true});
    fs.writeFileSync(manifest,'{"name":"fixture","private":true}\n');
  }
  fs.writeFileSync(file,(fix ? [
    "const test = require('node:test');",
    "const fs = require('node:fs');",
    "test('value fixed',()=>require('node:assert').match(fs.readFileSync('README.md','utf8'), /value = 3/));",
  ] : [
    "import test from 'node:test';",
    "import path from 'node:path';",
    "import assert from 'node:assert/strict';",
    "test('module cwd',()=>assert.equal(process.cwd(),path.resolve(import.meta.dirname,'..')));",
  ]).join("\n"));
  const spec = {executable:process.execPath,args:["--test","--test-reporter=tap",file],
    cwd:workspace,timeoutSeconds:30,inputs:[file,fix?source:manifest]};
  const checkId = "test";
  const project = {workspaceRoot:workspace,titleTemplate:"Verify",objectiveTemplate:"Check the value",
    scope:{allowedChanges:["README.md"],permittedMetadata:[]},maxAttempts:2,timeoutSeconds:180,
    requiredChecks:[{id:checkId,kind:"command",definition:JSON.stringify(spec)}]};
  const saved = templates.save({name:"Fixture",project});
  assert.ok(saved.ok,JSON.stringify(saved));
  const {template} = saved;
  const {templateId,templateVersion} = template;
  const stageId = "implement";
  const definition = {schemaVersion:"workflow/1",title:"Review fixture",objective:"Local verification",
    parameters:[],templates:[],stages:[{id:stageId,role:"Implementation",templateId,templateVersion,
      dependencies:[],deliverables:["Report"],deliveryConditions:["Tests pass"],maxAttempts:2,timeoutSeconds:180}]};
  const record = plans.workflows.change({id:null,expectedVersion:null,rollbackVersion:null,definition},templates,true);
  assert.ok(record.ok && "record" in record,JSON.stringify(record));
  const expansion = plans.workflows.expand({...record.record,workspace,parameters:{}},templates,
    "plan-"+randomUUID(),{maxAttempts:2,maxTimeoutSeconds:180});
  assert.ok(expansion.ok,JSON.stringify(expansion));
  const preview = plans.preview(expansion.input,expansion.origin);
  assert.ok(preview.ok);
  const committed = plans.save(expansion.input,preview.plan);
  assert.ok(committed.ok);
  const {plan} = committed;
  const {id,revision,projectId} = plan;
  const ready = stageHandoffs(plans,store,runs).draft({id,revision,stageId});
  assert.ok(ready.ok,JSON.stringify(ready));
  const {draft,reference} = ready;
  const {title,objective,scope,requiredChecks,timeoutSeconds,maxAttempts} = draft;
  const taskId = draft.taskId!;
  const execution = store.collaboration.getTaskAdmission("task")!.execution;
  const sessionId = "session";
  service.registerWorkspace(projectId,workspace,"Review fixture");
  const proposal = {schemaVersion:TASK_CONTRACT_V2_SCHEMA_VERSION,taskId,workspaceId:projectId,
    title,objective,scope,requiredChecks,timeoutSeconds,maxAttempts,execution,
    collaboration:{planId:"pending",expectedPlanRevision:"pending"}};
  const choice = service.createCollaborationPlan(proposal,{mode:"manual",reason:"Synthetic selection"});
  service.authorizeCollaborationPlan(choice.planId,choice.revision,"synthetic");
  const queue = new StageQueue(store,service,plans,runs,async()=>({
    models:[{execution,credits:null,pricingVerified:false}],
    sessions:[{hostId:"host",sessionId,workspace,attached:true,busy:false}],
    policy:dsh.policy(),requiredFreeModel:null,dispatchEnabled:false,errors:[],
  }));
  const input = {taskId,workspace,sessionId,reference,operationId:randomUUID(),
    contract:{...proposal,collaboration:{planId:choice.planId,expectedPlanRevision:choice.revision}}};
  const before = await runGatewayStage(store,runs,{
    taskId,stage:"before",operationId:randomUUID(),checkId,workspace,spec,
  },"copy");
  assert.equal(before.status,"failed",before.reason??"");
  const token = await queue.confirmFromTrustedAction(input,(await queue.review(input)).digest);
  assert.ok((await queue.start(input,token)).ok);
  if (fix) fs.writeFileSync(source,"Expected value = 3\n");
  const {requestId} = store.dshBindings.forTask(taskId)!;
  const events:DeepSeekEvent[] = [];
  const append = (type:DeepSeekEvent["type"],rawType:string,data?:unknown,text?:string) =>
    events.push({type,rawType,data,text,seq:events.length,timestamp:new Date().toISOString(),requestId,turnId:"turn"});
  append("started","turn/start");
  append("progress","request/header",{header:{config:{provider:execution.providerId,model:execution.modelId}}});
  append("completed","turn/end",undefined,"TASK_STATUS: completed\nSynthetic response");
  dsh.client.events = async input=>{
    const page = events.filter(e=>e.requestId===input.requestId && e.seq>input.afterSeq);
    return {events:page,cursor:page.at(-1)?.seq??input.afterSeq};
  };
  assert.equal((await service.sync(taskId)).state,"needs_review");
  const op = ()=>({taskId,operationId:randomUUID(),expectedRevision:store.get(taskId)!.revision!,
    expectedAttemptId:store.get(taskId)!.attemptId!});
  const command = await service.runReviewCommand({...op(),checkId});
  assert.equal(command.status,fix?"passed":"failed",command.reason??"");
  const checks = service.reviewChecks(op());
  const review = service.review({...op(),machineCheckIds:checks.machineCheckIds,note:"Reviewed local TAP",semanticChecks:[]});
  if (fix) service.acceptReview({...op(),reviewId:review.reviewId});
  return {store,plans,templates,plan,template,taskId,checkId,project,projectId,before,prompts:f.prompts};
}

test("U15 verified DSH fix is bound to the original project, pinned template and consumed revision",async t=>{
  const {store,plans,templates,plan,template,taskId,checkId,project,projectId,before,prompts} = await sample(t,true);
  const read = ()=>templateEvidence(store,plans,template);
  const [first,...rest] = read();
  assert.ok(first);
  assert.equal(rest.length,0);
  const {before:old,after,...identity} = first;
  assert.deepEqual(old,before);
  assert.deepEqual(identity,{taskId,checkId,projectId,createdAt:store.get(taskId)!.createdAt,
    templateId:template.templateId,templateVersion:1,templateDigest:templateContentHash(template),
    commandHash:after.fingerprint!.commandHash});
  assert.equal(compareChecks(old,after).cases[0]?.change,"fixed");

  const next = templates.save({templateId:template.templateId,project,name:"New version"});
  assert.ok(next.ok);
  const revised = plans.save({...editStagePlan(plan),title:"Edited after dispatch"});
  assert.ok(revised.ok && revised.plan.workflowOrigin?.edited);
  assert.deepEqual(templateEvidence(store,plans,next.template),[]);
  assert.deepEqual(templateEvidence(store,plans,{...template,name:"Different digest"}),[]);
  const count = prompts();
  const reader = openWorkbenchReadStore(store.file);
  try {
    const stage = workbenchStageReadStore(reader);
    assert.deepEqual(templateEvidence(stage,new StagePlans(store.file,3),template),[first]);
    const replay = {...stage,listTaskEvents:(...args:unknown[])=>{
      const page = stage.listTaskEvents(...args);
      return {...page,events:[...page.events,...page.events]};
    }};
    assert.deepEqual(templateEvidence(replay,plans,template),[first]);
    const incomplete = {...stage,listTaskEvents:()=>({events:[],nextEventId:0})};
    assert.deepEqual(templateEvidence(incomplete,plans,template),[]);
    const pending = {...stage,operations:{...stage.operations,pendingForWorktree:()=>true}};
    assert.deepEqual(templateEvidence(pending,plans,template),[]);
  } finally {reader.close();}
  assert.equal(prompts(),count);
  const root = project.workspaceRoot;
  fs.renameSync(root,root+"-old");
  fs.mkdirSync(root);
  try { assert.deepEqual(read(),[]); }
  finally { fs.rmdirSync(root); fs.renameSync(root+"-old",root); }
  assert.deepEqual(read(),[first]);
  fs.appendFileSync(first.after.evidenceRef!,"changed");
  assert.deepEqual(read(),[]);
});

test("U15 a real Node TAP module cwd failure counts once and cannot survive conflicting dispatch evidence",async t=>{
  const {store,plans,template,templates,taskId,prompts} = await sample(t,false);
  const read = ()=>templateEvidence(store,plans,template);
  const rows = read();
  assert.equal(rows.length,1);
  assert.equal(compareChecks(rows[0]!.before,rows[0]!.after).cases[0]?.change,"persistent_failure");
  const [window] = feedbackWindows(template,[...rows,...rows]);
  assert.equal(window?.samples,1);
  assert.equal(window.hits,1);
  assert.equal(window.from,".");
  assert.equal(window.to,"app");
  assert.equal(window.evidence.length,1);
  const count = prompts();
  const desktop = new DesktopTemplateFeedback(templates,source=>templateEvidence(store,plans,source));
  const list = desktop.list({templateId:template.templateId});
  assert.deepEqual(list.items,[]);
  assert.match(list.observation,/1\s*\/\s*10/);
  assert.equal(prompts(),count);
  const db = store.database;
  function conflict(sql:string,check:()=>void) {
    db.exec("BEGIN");
    try { db.prepare(sql).run(taskId); check(); }
    finally { db.exec("ROLLBACK"); }
  }
  conflict("UPDATE stage_dispatches SET digest='incorrect' WHERE task_id=?",()=>assert.deepEqual(read(),[]));
  conflict("DELETE FROM stage_dispatches WHERE task_id=?",()=>assert.deepEqual(read(),[]));
  conflict("UPDATE stage_queue_intents SET digest='incorrect' WHERE task_id=?",
    ()=>assert.throws(read,{code:"STAGE_QUEUE_CORRUPT"}));
  conflict("DELETE FROM stage_queue_intents WHERE task_id=?",()=>assert.deepEqual(read(),[]));
  conflict("UPDATE tasks SET state='cancelled' WHERE task_id=?",()=>assert.deepEqual(read(),[]));
  assert.deepEqual(read(),rows);
  fs.appendFileSync(rows[0]!.before.evidenceRef!,"changed");
  assert.deepEqual(read(),[]);
});
