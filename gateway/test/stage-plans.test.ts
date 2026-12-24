import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { execFileSync } from "node:child_process";
import test, {type TestContext} from "node:test";
import { editStagePlan, StagePlans, type PlanResult } from "../src/stage-plans.js";
import type {Stage,StagePlanInput} from "../src/stage-plan-validation.js";
import { DesktopStagePlans } from "../src/desktop-stage-plans.js";
import { WorkbenchHttpServer } from "../src/workbench-http.js";
import { listMasters, masterFile, saveMaster } from "../src/master-tasks.js";

function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(),"stage-store-"));
  t.after(() => fs.rmSync(root,{recursive:true,force:true}));
  const workspace = path.join(root,"station"), dbFile = path.join(root,"tasks.db");
  fs.mkdirSync(workspace);
  const input:StagePlanInput = {id:"reminders",workspace,expectedRevision:null,title:"驿站提醒",objective:"核对超时和重复提醒",stages:[]};
  const roles = ["需求澄清","只读调查","后端实现","前端实现","联调验证","最终验收"];
  for (const [i,role] of roles.entries()) {
    const id = "s" + (i+1);
    const inputRefs = i === 0 ? [] : i === 4 ? ["s3","s4"] : ["s" + i];
    const target = i === 2 ? "server" : i === 3 ? "client" : "";
    const stage:Stage = {
      id, role, objective:role + "的详细目标", inputRefs,
      dependencies:inputRefs.map(stageId => ({stageId,requirement:i === 1 ? "report" : i === 3 || i === 4 ? "adopted" : "accepted"})),
      scope:{allowedChanges:target ? [target + "/**"] : [], permittedMetadata:[]},
      requiredChecks:[{id:"evidence",kind:"semantic",definition:"确认产物符合本阶段约定"}],
      deliverables:[role + "的证据"],deliveryConditions:["核对依据"],timeoutSeconds:600,maxAttempts:1,
    };
    input.stages.push(stage);
  }
  return {input,plans:new StagePlans(dbFile,3),dbFile,workspace};
}
function unwrap(result:PlanResult) {
  assert.equal(result.ok,true,JSON.stringify(result));
  return result.plan;
}

test("U8.1 six editable stages survive restart beside an unchanged pair without creating the gateway database", t => {
  const {input,plans,dbFile,workspace} = fixture(t);
  const pair = saveMaster(masterFile(dbFile),{id:input.id,title:input.title,objective:input.objective,
    subtasks:[{taskId:"a",role:"调查"},{taskId:"b",role:"复核"}]});
  assert.deepEqual(plans.list(),[]);
  const proposal = unwrap(plans.preview(input));
  assert.equal(proposal.revision,1);
  assert(!fs.existsSync(plans.file));
  const first = unwrap(plans.save(input));
  assert.deepEqual(first.stages,input.stages);
  assert.deepEqual(first.bindings,proposal.bindings);
  assert(first.bindings.every(b => b.draftId && b.taskId === null));
  const reopened = new StagePlans(dbFile,3);
  assert.deepEqual(reopened.get(first.id),first);
  const edit = editStagePlan(first);
  edit.stages.reverse();
  edit.title = "更新说明";
  const second = unwrap(reopened.save(edit));
  assert.equal(second.revision,2);
  assert.deepEqual(first.bindings.slice().reverse(),second.bindings);
  assert.deepEqual(plans.get(first.id),second);
  assert.deepEqual(plans.get(first.id,1),first);
  assert.equal(plans.list()[0]!.stageCount,6);
  assert.equal(plans.get(first.id,3),null);
  assert.deepEqual(listMasters(masterFile(dbFile)),[pair]);
  assert.throws(() => saveMaster(masterFile(dbFile),{id:first.id,subtasks:[...pair.subtasks,{taskId:"c",role:"第三项"}]}));
  assert.deepEqual(listMasters(masterFile(dbFile)),[pair]);
  assert.deepEqual(fs.readdirSync(workspace),[]);
  assert(!fs.existsSync(dbFile));
});

test("U8.2 competing clients cannot overwrite, duplicate, revive or launch an old proposal", t => {
  const {input,plans,dbFile} = fixture(t);
  const first = unwrap(plans.save(input));
  const other = new StagePlans(dbFile,3);
  assert(!other.save(input).ok);
  const a = editStagePlan(first), b = editStagePlan(other.get(first.id)!);
  a.stages[2]!.deliverables = ["新接口"];
  const pending = unwrap(other.preview(b));
  const second = unwrap(plans.save(a));
  const stale = other.save(b,pending);
  assert(!stale.ok);
  assert.equal(stale.issues[0]!.code,"STAGE_REVISION_CONFLICT");
  assert.deepEqual(other.get(first.id),second);
  assert(!plans.draft(first.id,1,"s1").ok);
  assert(!plans.draft(first.id,2,"unknown").ok);
  assert(!plans.draft(first.id,2,"s4").ok);
  const root = plans.draft(first.id,2,"s1");
  assert(root.ok);
  assert(!("execution" in root.draft));
  assert.deepEqual(root.draft.scope,input.stages[0]!.scope);
  for (const [i,binding] of first.bindings.entries())
    assert.equal(second.bindings[i]!.draftId === binding.draftId, i < 2);
  const reverted = unwrap(plans.save({...input,expectedRevision:2}));
  assert.notEqual(reverted.bindings[2]!.draftId,first.bindings[2]!.draftId);
  const corrupted = editStagePlan(reverted);
  corrupted.stages[0]!.scope.allowedChanges = ["../outside"];
  assert(!plans.save(corrupted).ok);
  assert.deepEqual(plans.get(first.id),reverted);
});

test("U8.2 the native confirmation is single use, scoped to the exact proposal and its original directory", t => {
  const {input,plans,workspace} = fixture(t);
  let now = Date.now();
  const session = new DesktopStagePlans(plans,true,()=>now);
  const preview = session.preview(input);
  assert(preview.ok);
  const key = {requestId:preview.requestId,digest:preview.digest};
  preview.plan.stages[0]!.objective = "tampered";
  const window = session.review(key);
  assert(!window.description.includes("tampered"));
  for (const stage of input.stages) assert(window.description.includes(stage.role));
  assert.throws(() => session.commit({...key,confirmationId:"forged"}),{code:"CONFIRMATION_REQUIRED"});
  assert(!fs.existsSync(plans.file));
  const answer = {...key,confirmationId:window.confirmationId};
  const first = unwrap(session.commit(answer));
  assert.deepEqual(first.stages,input.stages);
  assert.throws(() => session.commit(answer));
  assert.throws(() => new DesktopStagePlans(plans,false).preview(input),{code:"STAGE_READ_ONLY"});
  const next = session.preview(editStagePlan(first));
  assert(next.ok);
  const fields = {requestId:next.requestId,digest:next.digest};
  const receipt = session.review(fields);
  fs.renameSync(workspace,workspace + "-old");
  fs.mkdirSync(workspace);
  const invalid = session.commit({...fields,confirmationId:receipt.confirmationId});
  assert(!invalid.ok && invalid.issues[0]!.code === "STAGE_PROJECT_CHANGED");
  assert(!plans.draft(first.id,1,"s1").ok);
  assert.deepEqual(plans.get(first.id),first);
  const temp = session.preview({...input,id:"other"});
  assert(temp.ok);
  now += 300_000;
  assert.throws(() => session.review({requestId:temp.requestId,digest:temp.digest}),{code:"STAGE_PREVIEW_STALE"});
});

test("U8.2 Windows path aliases reopen the same external plan without allowing state inside the project", {skip:process.platform !== "win32"}, t => {
  const {input,dbFile,workspace} = fixture(t);
  const root = fs.realpathSync.native(path.dirname(dbFile));
  const shortPath = (dir: string) => {
    const command = "(New-Object -ComObject Scripting.FileSystemObject).GetFolder('" + dir.replaceAll("'","''") + "').ShortPath | ConvertTo-Json -Compress";
    return JSON.parse(execFileSync("powershell.exe",["-NoProfile","-NonInteractive","-Command",command],
      {encoding:"utf8",windowsHide:true,timeout:15000}).trim()) as string;
  };
  const ordinary = new StagePlans(path.join(root,"external","tasks.db"),3);
  const alias = new StagePlans(path.join(root.toUpperCase(),"external","tasks.db"),3);
  const preview = unwrap(alias.preview(input));
  assert(!fs.existsSync(path.join(root,"external")));
  const saved = unwrap(alias.save(input,preview));
  assert.deepEqual(ordinary.get(input.id),saved);
  assert.deepEqual(new StagePlans(path.join(shortPath(root),"external","tasks.db"),3).get(input.id),saved);
  const internal = new StagePlans(path.join(shortPath(workspace),"data","tasks.db"),3);
  assert(!internal.preview(input).ok);
  assert(!internal.save(input).ok);
  assert.deepEqual(fs.readdirSync(workspace),[]);
});

test("U8.2 direct and redirected state under the selected project is rejected before opening SQLite", t => {
  const {input,dbFile,workspace} = fixture(t);
  const local = new StagePlans(path.join(workspace,"data","tasks.db"),3);
  assert(!local.preview(input).ok);
  assert(!local.save(input).ok);
  const parent = path.join(path.dirname(dbFile),"state");
  const redirect = new StagePlans(path.join(parent,"deeper","tasks.db"),3);
  const proposal = unwrap(redirect.preview(input));
  fs.symlinkSync(workspace,parent,process.platform === "win32" ? "junction" : "dir");
  assert(!redirect.save(input,proposal).ok);
  fs.mkdirSync(path.join(workspace,"deeper"));
  assert(!redirect.preview(input).ok);
  assert(!redirect.save(input,proposal).ok);
  assert.deepEqual(fs.readdirSync(path.join(workspace,"deeper")),[]);
  const direct = new StagePlans(dbFile,3);
  const approved = unwrap(direct.preview(input));
  const other = path.join(workspace,"notes.txt");
  fs.writeFileSync(other,"preserve");
  fs.linkSync(other,direct.file+"-journal");
  assert(!direct.save(input,approved).ok);
  assert(!fs.existsSync(direct.file));
  assert.deepEqual(fs.readdirSync(workspace).sort(),["deeper","notes.txt"]);
  assert.equal(fs.readFileSync(other,"utf8"),"preserve");
});

test("U8.1 history is read-only through HTTP and refuses ambiguous or damaged records", async t => {
  const {input,plans} = fixture(t);
  const first = unwrap(plans.save(input));
  const second = unwrap(plans.save({...editStagePlan(first),title:"updated"}));
  const server = new WorkbenchHttpServer({service:{} as never,health:()=>assert.fail("unrelated"),stagePlans:plans});
  const port = await server.listen(0);
  const url = "http://127.0.0.1:" + port + "/workbench/v1/stage-plans";
  try {
    assert.deepEqual((await (await fetch(url)).json()).plans,plans.list());
    assert.deepEqual((await (await fetch(url+"?id=reminders")).json()).plan,second);
    assert.deepEqual((await (await fetch(url+"?id=reminders&revision=1")).json()).plan,first);
    assert.equal((await fetch(url,{method:"POST"})).status,405);
    for (const query of ["id=a&id=b","revision=1","id=a&revision=0","id=../x","id=a&save=true"])
      assert.equal((await fetch(url+"?"+query)).status,400);
    assert.equal((await fetch(url+"?id=missing")).status,404);
    const db = new DatabaseSync(plans.file);
    try { db.exec("UPDATE stage_plans SET body='{}' WHERE revision=2"); } finally { db.close(); }
    assert.equal((await fetch(url+"?id=reminders")).status,503);
    assert.throws(()=>plans.save(editStagePlan(second)),{code:"STAGE_STORE_UNAVAILABLE"});
    assert.deepEqual(plans.get(first.id,1),first);
  } finally {await server.close();}
});
