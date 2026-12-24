import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, {type TestContext} from "node:test";
import {captureCheckFingerprint} from "../src/check-fingerprint.js";
import type {CheckStage} from "../src/check-comparison.js";
import {desktopProjectId,resolveDesktopProject} from "../src/desktop-projects.js";
import {DesktopTemplateFeedback} from "../src/desktop-template-feedback.js";
import {ProjectTemplateStore,templateContentHash,type ProjectTemplate} from "../src/project-template.js";
import type {FeedbackEvidence} from "../src/template-feedback-evidence.js";

// Controlled evidence for window boundaries. The separate U9 integration
// suite obtains genuine Node TAP through the gateway's copy runner.
function fixture(t:TestContext) {
  const dir=fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(),"suggest-")));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true,maxRetries:4}));
  const root=path.join(dir,"source"),target=path.join(root,"app"),file=path.join(target,"cwd.test.mjs");
  fs.mkdirSync(target,{recursive:true});
  fs.writeFileSync(path.join(target,"package.json"),"{}");
  fs.writeFileSync(file,"throw Error('preview must never execute');");
  const spec={executable:process.execPath,args:["--test","--test-reporter=tap",file],
    inputs:[file],cwd:root,timeoutSeconds:30};
  const templates=new ProjectTemplateStore({file:path.join(dir,"templates.json")});
  const shape={name:"Module",kind:"manual",project:{workspaceRoot:root,titleTemplate:"test",objectiveTemplate:"test",
    scope:{allowedChanges:[],permittedMetadata:[]},requiredChecks:[{id:"cwd",kind:"command",definition:JSON.stringify(spec)}],
    timeoutSeconds:60,maxAttempts:1}};
  const save=templates.save(shape);
  assert.ok(save.ok);
  const original=save.template,templateId=original.templateId;
  const project=resolveDesktopProject(root);
  assert.ok(project.ok);
  const projectId=desktopProjectId(project.identity);
  const evidence:FeedbackEvidence[]=[];
  const api=new DesktopTemplateFeedback(templates,()=>evidence);
  const list=()=>api.list({templateId});
  const params=(action:string,first=list().items[0]!)=>{
    const {id,sourceVersion,evidenceDigest}=first;
    return {action,templateId,id,sourceVersion,evidenceDigest};
  };
  const decide=(action:string)=>{
    const request=params(action),{digest}=api.preview(request);
    return api.commit({request,digest});
  };
  function sample(index:number,hit:boolean,template:ProjectTemplate=original):FeedbackEvidence {
    const taskId="sample-"+index;
    const cwd=template.templateVersion===2 ? target : root;
    const expected=cwd===target ? root : target;
    const fingerprint=captureCheckFingerprint({...spec,cwd},root);
    const checkedAt=new Date(1700000000000+index).toISOString();
    const status=hit?"failed":"passed";
    const quote=(s:string)=>"'"+s.replaceAll("\\","\\\\")+"'";
    const tap=["not ok 1 - working directory","  ---","  failureType: 'testCodeFailure'","  code: 'ERR_ASSERTION'",
      "  name: 'AssertionError'","  expected: "+quote(expected),"  actual: "+quote(cwd),"  operator: 'strictEqual'","  ..."].join("\n");
    function stage(stage:"before"|"after"):CheckStage {
      const id=taskId+"-"+stage;
      const stdout=path.join(dir,id+".tap"),record=path.join(dir,id+".json");
      const bytes=JSON.stringify({...spec,cwd,stdout});
      fs.writeFileSync(stdout,tap);fs.writeFileSync(record,bytes);
      return {taskId,checkId:"cwd",attemptId:stage==="before"?null:"attempt",stage,id,checkedAt,status,reason:null,
        fingerprint,exitCode:hit?1:0,report:{format:"tap",issue:null,cases:[{id:"case",name:"working directory",status}]},
        evidenceRef:record,hashes:{[record]:createHash("sha256").update(bytes).digest("hex"),
          [stdout]:createHash("sha256").update(tap).digest("hex")}};
    }
    return {taskId,createdAt:checkedAt,projectId,templateId,templateVersion:template.templateVersion,
      templateDigest:templateContentHash(template),checkId:"cwd",commandHash:fingerprint.commandHash,before:stage("before"),after:stage("after")};
  }
  const fill=(hits=3)=>{for(let i=0;i<10;i++) evidence.push(sample(i,i<hits));};
  return {api,templates,evidence,params,decide,list,templateId,sample,fill,shape,root,target};
}
test("feedback window excludes replay, foreign templates, other projects, stale commands and dropped samples",t=>{
  const {list,fill,evidence,sample,root}=fixture(t);
  fill(2);
  const first=evidence[0]!;
  evidence.push(first,structuredClone(first),{...first,taskId:"x",projectId:"elsewhere"},
    {...first,taskId:"y",templateVersion:2},{...first,taskId:"z",commandHash:"unrelated"});
  assert.equal(list().items.length,0);
  evidence[2]=sample(2,true);
  const [one]=list().items;
  assert.ok(one && one.samples===10 && one.hits===3 && one.evidence.length===3);
  assert.equal(list().items.length,1);
  assert.ok(!JSON.stringify(list()).includes(root));
  evidence.reverse();
  assert.equal(list().items[0]!.id,one.id);
  evidence.push(sample(10,false));
  assert.equal(list().items.length,0);
});
test("feedback requires full comparable window and independently verified directory diagnostics",t=>{
  const {list,fill,evidence,sample}=fixture(t);
  fill();evidence.pop();
  assert.match(list().observation,/样本不足/);
  assert.equal(list().items.length,0);
  const missing=sample(12,false);
  missing.after.status="checker_error";
  evidence.push(missing);
  assert.equal(list().items.length,0);
  evidence.push(sample(14,false));
  assert.equal(list().items.length,1);
  fs.appendFileSync(evidence[1]!.before.evidenceRef!," ");
  assert.equal(list().items.length,0);
});
test("decision is re-evaluated at commit and never carries editable terms",t=>{
  const {api,params,templates,templateId,fill,sample,evidence}=fixture(t);
  fill();
  const request=params("adopt");
  const proof=api.preview(request);
  for(const extra of [{allowedChanges:["**"]},{requiredChecks:[]},{selectionSuggestion:{}},{to:"other"},{command:"malformed"}]) {
    assert.throws(()=>api.preview({...request,...extra}));
    assert.throws(()=>api.commit({request:{...request,...extra},digest:proof.digest}));
    assert.throws(()=>api.commit({request,digest:proof.digest,...extra}));
  }
  assert.throws(()=>api.commit({request,digest:"f".repeat(64)}));
  evidence.push(sample(11,true));
  assert.throws(()=>api.commit({request,digest:proof.digest}));
  assert.equal(templates.get(templateId)?.templateVersion,1);
});
test("defer, adopt, observe fresh version only and append exact rollback",t=>{
  const {list,templates,templateId,decide,fill,evidence,sample}=fixture(t);
  fill();
  const before=templates.get(templateId)!;
  decide("defer");assert.equal(list().items[0]!.state,"deferred");
  decide("adopt");const next=templates.get(templateId)!;
  assert.equal(next.templateVersion,2);
  assert.deepEqual(list().items[0]!.recurrence,{samples:0,hits:0});
  evidence.push(sample(15,false,next),sample(16,true,next));
  assert.deepEqual(list().items[0]!.recurrence,{samples:2,hits:1});
  decide("rollback");
  assert.deepEqual(templates.get(templateId)?.project,before.project);
  assert.equal(list().items[0]!.state,"rolled_back");
  assert.equal(list().items[0]!.canRollback,false);
});
test("ignore suppresses only the same evidence and stale templates invalidate previews",t=>{
  const {list,api,params,templates,templateId,shape,decide,evidence,fill,sample}=fixture(t);
  fill();decide("ignore");
  assert.equal(list().items.length,0);
  evidence.push(sample(18,true));
  const request=params("adopt"),{digest}=api.preview(request);
  assert.ok(templates.save({...shape,templateId,name:"later"}).ok);
  assert.throws(()=>api.commit({request,digest}));
  assert.equal(templates.get(templateId)?.name,"later");
});
