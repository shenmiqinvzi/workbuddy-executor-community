import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DesktopStagePlans } from "../src/desktop-stage-plans.js";
import { editStagePlan, StagePlans } from "../src/stage-plans.js";
import type { WorkflowDefinition } from "../src/workflow-definition.js";

const empty = {get:()=>null};
const create = (definition:WorkflowDefinition)=>({id:null,expectedVersion:null,rollbackVersion:null,definition});
function fixture(t:TestContext) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(),"wf-")));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const targets = ["first","second"].map(key=>{
    const dir = path.join(root,key);
    fs.mkdirSync(dir);
    return dir;
  });
  const db = path.join(root,"state","local.sqlite");
  const limits = {maxAttempts:2,maxTimeoutSeconds:600};
  const plans = new StagePlans(db,3), versions=plans.workflows;
  const shell = new DesktopStagePlans(plans,true,Date.now,()=>limits);
  function invoke(method:string,input:unknown,host=shell) {
    return host.workflow("workflow_"+method,input,empty);
  }
  function save(input:Record<string,unknown>) {
    const result = versions.change(input,empty,true);
    assert.ok(result.ok && "record" in result && result.record,JSON.stringify(result));
    return result.record;
  }
  function preview({id,version,digest}:ReturnType<typeof save>,workspace=targets[0]!,parameters={}) {
    const result = invoke("preview",{id,version,digest,workspace,parameters});
    assert.ok("plan" in result,JSON.stringify(result));
    const {requestId,digest:hash,plan} = result;
    const {confirmationId,description} = shell.review({requestId,digest:hash});
    assert.ok(description.includes(plan.workflowOrigin!.tasks[0]!.taskId));
    return {plan,commit:()=>shell.commit({requestId,digest:hash,confirmationId})};
  }
  return {targets,plans,db,versions,limits,shell,invoke,save,preview};
}

test("three editable examples, fresh plan and task ids, no implicit tasks or copied settings",t=>{
  const {targets,plans,db,versions,invoke,save,preview} = fixture(t);
  const builtins = versions.catalog().items;
  assert.equal(builtins.length,3);
  const ids = new Set<string>();
  for (const item of builtins) {
    const {id,version} = item;
    const record = versions.detail(id,version);
    assert.ok(record.builtin);
    record.definition.title+=" - copy";
    assert.notEqual(versions.detail(id,version).definition.title,record.definition.title);
    assert.deepEqual(invoke("check",create(record.definition)),{ok:true});
    if (!ids.size) assert.equal(fs.existsSync(path.dirname(db)),false);
    const copy = save(create(record.definition));
    assert.equal(copy.builtin,false);
    for (const workspace of targets) {
      const {plan,commit} = preview(copy,workspace);
      const origin = plan.workflowOrigin!;
      assert.equal(origin.tasks.length,2);
      assert.ok(origin.adjustments.length>=2);
      for (const key of [plan.id,...origin.tasks.map(v=>v.taskId)]) {
        assert.ok(!ids.has(key));
        ids.add(key);
      }
      assert.ok(plan.stages.every(s=>s.maxAttempts===2 && s.timeoutSeconds===600));
      assert.ok(plan.bindings.every(b=>!b.taskId));
      if (id==="wf-page") {
        const spec = JSON.parse(plan.stages[0]!.requiredChecks[0]!.definition);
        assert.equal(spec.cwd,workspace);
        assert.deepEqual(spec.inputs,[path.join(workspace,"test/station.test.mjs"),path.join(workspace,"src/server.mjs")]);
      }
      const saved = commit();
      assert.ok(saved.ok);
      assert.deepEqual(saved.plan.workflowOrigin,origin);
      assert.throws(commit);
      const first = plans.draft(plan.id,1,plan.stages[0]!.id);
      assert.ok(first.ok);
      assert.equal(first.draft.taskId,origin.tasks[0]!.taskId);
      assert.ok(!plans.draft(plan.id,1,plan.stages[1]!.id).ok);
    }
  }
  assert.equal(plans.list().length,6);
  assert.equal(fs.existsSync(db),false);
  for (const workspace of targets) assert.deepEqual(fs.readdirSync(workspace),[]);
});
test("immutable copies, two editors, exact rollback, original plan unchanged across restarts",t=>{
  const {plans,db,versions,save,preview,invoke} = fixture(t);
  const original = save(create(versions.detail("wf-page",1).definition));
  const {id,definition} = original;
  const first = preview(original).commit();
  assert.ok(first.ok);
  const edit = {id,definition:{...definition,title:"New"},expectedVersion:1,rollbackVersion:null};
  const second = new StagePlans(db,3);
  assert.deepEqual(second.workflows.change(edit,empty,false),{ok:true});
  const v2 = save(edit);
  assert.equal(v2.version,2);
  assert.equal(second.workflows.change(edit,empty,true).ok,false);
  const undo = {...edit,expectedVersion:2,rollbackVersion:1};
  assert.equal(versions.change(undo,empty,true).ok,false);
  const v3 = save({...undo,definition});
  assert.equal(v3.version,3);
  assert.notEqual(v3.digest,original.digest);
  assert.deepEqual(v3.definition,original.definition);
  assert.equal(preview(v3).plan.workflowOrigin?.version,3);
  assert.deepEqual(second.workflows.detail(id,1),original);
  assert.deepEqual(second.get(first.plan.id),first.plan);
  assert.ok(!plans.preview({...editStagePlan(first.plan),workflowOrigin:v2}).ok);
  const edited = plans.save({...editStagePlan(first.plan),title:"Manual change"});
  assert.ok(edited.ok && edited.plan.workflowOrigin?.edited);
  assert.deepEqual(second.get(first.plan.id,1),first.plan);
  assert.throws(()=>invoke("detail",{id,version:1,authorization:true}));
  assert.equal(versions.change({...edit,id:"wf-page"},empty,true).ok,false);
});
test("strict workflow preview, trusted content and recheck budget after native confirmation",t=>{
  const {plans,shell,limits,versions,preview,invoke,targets} = fixture(t);
  const item = versions.detail("wf-page",1);
  const {id,digest,version}=item;
  const input = {id,version,digest,workspace:targets[0],parameters:{}};
  assert.throws(()=>invoke("preview",input,new DesktopStagePlans(plans,false)));
  assert.throws(()=>invoke("preview",{...input,taskId:"other"}));
  for (const v of [{...input,digest:"0".repeat(64)},{...input,parameters:{source:"../secret"}}]) {
    const r=invoke("preview",v);
    assert.ok("issues" in r && r.issues.length);
  }
  const stale = preview(item);
  limits.maxAttempts=1;
  assert.throws(stale.commit,{code:"STAGE_PREVIEW_STALE"});
  assert.throws(stale.commit);
  assert.deepEqual(plans.list(),[]);
  const approved = preview(item);
  approved.plan.workflowOrigin!.version=6;
  const result = approved.commit();
  assert.ok(result.ok && result.plan.workflowOrigin?.version===1);
  assert.equal(result.plan.stages[0]!.maxAttempts,1);
  assert.equal(plans.list().length,1);
  assert.ok(!shell.preview({...editStagePlan(result.plan),workflowOrigin:approved.plan.workflowOrigin}).ok);
});
test("old plan stores work without migration, corrupted history is never expanded",t=>{
  const {versions,plans,preview,save} = fixture(t);
  const item = versions.detail("wf-page",1);
  const old = {...editStagePlan(preview(item).plan),expectedRevision:null};
  assert.ok(plans.save(old).ok);
  assert.equal(versions.catalog().items.length,3);
  const copy = save(create(item.definition));
  assert.equal(plans.get(old.id)?.workflowOrigin,undefined);
  const db = new DatabaseSync(plans.file);
  try { db.exec("UPDATE workflow_versions SET digest='changed'"); } finally { db.close(); }
  assert.throws(()=>preview(copy));
  assert.throws(()=>versions.catalog());
  assert.equal(plans.list().length,1);
});
