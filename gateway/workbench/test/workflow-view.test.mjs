import assert from "node:assert/strict";
import test from "node:test";
import {installMiniDom} from "./support/mini-dom.mjs";
import {mountProductivity} from "../productivity.mjs";

const tick=()=>new Promise(resolve=>setImmediate(resolve));
const examples=["Java 后端修复","前端页面验收","只读审查"];
const initial = (title,i) => ({
  id:"example-"+i,version:1,builtin:true,digest:"built-"+i,
  definition:{schemaVersion:"workflow/1",title,objective:"验证 {{target}}",
    parameters:[{name:"target",kind:"path",label:"相对路径",defaultValue:"src/file.mjs"}],
    templates:[{id:"main",version:1,objective:"检查 {{target}}",allowedChanges:i===2?[]:["{{target}}"],
      checks:[{id:"verify",kind:"semantic",definition:"核对变化"}]}],
    stages:[{id:"work",role:"实施",templateId:"main",templateVersion:1,dependencies:[],
      deliverables:["修改说明"],deliveryConditions:["验证通过"],timeoutSeconds:300,maxAttempts:3}]},
});
function proposal(input,id="new-plan") {
  return {ok:true,requestId:id+"-request",digest:id+"-digest",confirmationId:"never-forward",
    plan:{id,revision:1,workspace:input.workspace,title:"新计划",objective:"测试目标",
      stages:[{...initial("标题",0).definition.stages[0],maxAttempts:1,objective:"核对修改",
        scope:{allowedChanges:[input.parameters.target]},requiredChecks:[{kind:"command",id:"test",
          definition:JSON.stringify({cwd:input.workspace,inputs:[input.parameters.target]})}]}],
      workflowOrigin:{id:input.id,version:input.version,digest:input.digest,adjustments:["轮次由 3 收紧到 1"],
        tasks:[{stageId:"work",taskId:id+"-task",templateId:"main",templateVersion:1,templateDigest:"template-digest"}]}}};
}

async function open(overrides={},available=true) {
  const {body}=installMiniDom();
  const records=examples.map(initial), calls=[], saved=[], pending=new Map();
  const desktop={available,async request(method,input) {
    calls.push({method,input:structuredClone(input)});
    if (overrides[method]) return overrides[method](input);
    if (method==="workflow_catalog")
      return {items:records.map(({definition,...rest})=>({...rest,title:definition.title}))};
    if (method==="workflow_detail") return structuredClone(records.find(r=>r.id===input.id&&r.version===input.version));
    if (method==="workflow_check") return {ok:true};
    if (method==="workflow_save") {
      const version=(input.expectedVersion??0)+1;
      const record={id:input.id??"custom",version,builtin:false,digest:"custom-"+version,definition:input.definition};
      records.push(structuredClone(record));
      return {ok:true,record};
    }
    if (method==="choose_workspace") return {directory:"C:/sample"};
    if (method==="workflow_preview") {
      const result=proposal(input,"new-plan-"+pending.size);
      pending.set(result.requestId,result);
      return result;
    }
    if (method==="stages_save") {
      const {plan}=pending.get(input.requestId);
      saved.push(structuredClone(plan));
      return {ok:true,plan};
    }
    throw Error("Unexpected desktop request");
  }};
  const view=mountProductivity({root:body,fetchJson:async()=>({}),desktop});
  const byId=id=>document.getElementById("workflow-"+id);
  const click=async id=>{assert.ok(byId(id),id);byId(id).click();await tick();};
  const type=(control,value)=>{
    control.value=value;
    control.dispatch(control.tagName==="SELECT"?"change":"input");
  };
  const select=async value=>{type(byId("version"),value);await tick();};
  const status=()=>byId("status").textContent;
  assert.equal(calls.length,0);
  await click("open");
  return {byId,click,type,select,status,calls,records,saved,desktop,view};
}

test("U14 browse and edit all examples without preparing any model or sending a task",async()=>{
  const ui=await open();
  for (const [index,title] of examples.entries()) {
    await ui.select("example-"+index+"@1");
    await ui.click("edit");
    assert.equal(ui.byId("title").value,title);
    ui.type(ui.byId("objective"),"新的模板目标");
    assert.equal(JSON.parse(ui.byId("json").value).objective,"新的模板目标");
    await ui.click("check");
    assert.equal(ui.calls.at(-1).input.id,null);
    await ui.click("cancel");
    await ui.click("choose");
    await ui.click("preview");
    assert.match(ui.byId("plan").textContent,/轮次由 3 收紧到 1/);
    assert.match(ui.byId("plan").textContent,/C:\/sample/);
    assert.match(ui.byId("plan").textContent,/new-plan-\d-task/);
    assert.equal(ui.records[index].definition.objective,"验证 {{target}}");
  }
  assert.ok(ui.calls.every(c=>["workflow_catalog","workflow_detail","workflow_check","choose_workspace","workflow_preview"].includes(c.method)));
});

test("U14 copy, revise, compare and roll back by creating a version while keeping the saved draft pinned",async()=>{
  const ui=await open();
  await ui.click("edit");
  ui.type(ui.byId("title"),"副本 <script>example</script>");
  await ui.click("save");
  assert.equal(ui.byId("version").value,"custom@1");
  assert.equal(document.querySelector("script"),null);
  await ui.click("choose");
  await ui.click("preview");
  ui.byId("instantiate").click();
  await ui.click("instantiate");
  assert.deepEqual(ui.calls.filter(c=>c.method==="stages_save"),[
    {method:"stages_save",input:{requestId:"new-plan-0-request",digest:"new-plan-0-digest"}},
  ]);
  await ui.click("edit");
  ui.type(ui.byId("title"),"第 2 版");
  await ui.click("save");
  assert.equal(ui.byId("version").value,"custom@2");
  await ui.select("custom@1");
  await ui.click("compare");
  assert.match(ui.byId("diff").textContent,/title.*副本.*第 2 版/);
  await ui.click("rollback");
  assert.equal(ui.byId("version").value,"custom@3");
  const updates=ui.calls.filter(c=>c.method==="workflow_save").map(c=>c.input);
  assert.deepEqual(updates.map(v=>[v.id,v.expectedVersion,v.rollbackVersion]),[[null,null,null],["custom",1,null],["custom",2,1]]);
  assert.deepEqual(updates[0].definition,updates[2].definition);
  assert.equal(ui.saved[0].workflowOrigin.version,1);
  ui.type(ui.byId("workspace"),"C:/other");
  await ui.click("preview");
  assert.match(ui.byId("plan").textContent,/C:\/other/);
  assert.doesNotMatch(ui.byId("plan").textContent,/C:\/sample/);
  await ui.click("instantiate");
  assert.equal(ui.saved[1].workflowOrigin.version,3);
  assert.notEqual(ui.saved[0].id,ui.saved[1].id);
  assert.notEqual(ui.saved[0].workflowOrigin.tasks[0].taskId,ui.saved[1].workflowOrigin.tasks[0].taskId);
  assert.doesNotMatch(JSON.stringify(ui.calls),/confirmationId|sessionId|modelId|dispatch/);
});

test("U14 reject stale workspace, parameter and mismatched origin responses before confirmation",async()=>{
  const waiting=Promise.withResolvers();
  let mode=0;
  const ui=await open({workflow_preview:args=>{
    if (mode++===0) return waiting.promise;
    return proposal(mode===2 ? {...args,digest:"wrong"}:args);
  }});
  await ui.click("choose");
  await ui.click("preview");
  ui.type(ui.byId("workspace"),"C:/new");
  waiting.resolve(proposal(ui.calls.at(-1).input));
  await tick();
  assert.equal(ui.byId("instantiate"),null);
  await ui.click("preview");
  assert.match(ui.status(),/来源/);
  assert.equal(ui.byId("instantiate"),null);
  await ui.click("preview");
  const stale=ui.byId("instantiate");
  const field=document.body.descendants().find(node=>node.getAttribute("data-parameter")==="target");
  ui.type(field,"other.mjs");
  assert.equal(ui.byId("instantiate"),null);
  await ui.click("preview");
  stale.click();await tick();
  assert.equal(ui.saved.length,0);
  assert.equal(ui.calls.at(-1).input.parameters.target,"other.mjs");
  ui.desktop.available=false;
  await ui.click("instantiate");
  assert.equal(ui.saved.length,0);
  assert.match(ui.status(),/只读/);
});

test("U14 advanced edits reject credentials and unknown commands, and report exact validation issues",async()=>{
  const fail={ok:false,issues:[{stageId:"work",field:"dependencies[0]",code:"CYCLE",message:"循环依赖"}]};
  const ui=await open({workflow_check:()=>fail,workflow_preview:()=>fail});
  await ui.click("choose");await ui.click("preview");
  assert.match(ui.status(),/work.*dependencies\[0\].*CYCLE.*循环依赖/);
  assert.equal(ui.byId("instantiate"),null);
  await ui.click("edit");
  const body=JSON.parse(ui.byId("json").value);
  ui.type(ui.byId("json"),JSON.stringify({...body,sessionId:"must-not-leave"}));
  await ui.click("apply-json");
  assert.match(ui.status(),/字段/);
  body.templates[0].checks[0].kind="shell";
  ui.type(ui.byId("json"),JSON.stringify(body));await ui.click("apply-json");
  assert.match(ui.status(),/命令类型/);
  assert.ok(ui.calls.every(c=>c.method!=="workflow_check"));
  await ui.click("reset-json");
  await ui.click("save");
  assert.match(ui.status(),/循环依赖/);
  assert.ok(ui.calls.every(c=>c.method!=="workflow_save"&&c.method!=="stages_save"));
});

test("U14 advanced JSON reports duplicate names before validation and retains the text for correction",async()=>{
  const ui=await open();
  await ui.click("edit");
  const json=ui.byId("json"), body=JSON.parse(json.value);
  const source=JSON.stringify(body);
  for (const duplicate of [
    source.replace('"title":','"title":"重复名称",\n  "title":'),
    source.replace('"maxAttempts":3','"maxAttempts":1,\n  "maxAttempts":3'),
    source.replace('"maxAttempts":3','"maxAttempts":1,\n  "max\\u0041ttempts" : 3'),
  ]) {
    ui.type(json,duplicate);
    await ui.click("apply-json");
    assert.match(ui.status(),/第 2 行第 3 列.*重复字段/);
    assert.equal(json.value,duplicate);
    assert.equal(ui.byId("title").value,body.title);
    await ui.click("save");
    assert.match(ui.status(),/应用 JSON/);
  }
  ui.type(json,source.slice(1));
  await ui.click("apply-json");
  assert.match(ui.status(),/JSON 格式错误/);
  assert.deepEqual(ui.calls.map(c=>c.method),["workflow_catalog","workflow_detail"]);

  body.objective='检查 {"title":"原文","title":"副本"}';
  body.stages.push({...body.stages[0],id:"review"});
  ui.type(json,JSON.stringify(body));
  await ui.click("apply-json");
  assert.equal(ui.calls.at(-1).method,"workflow_check");
  assert.deepEqual(ui.calls.at(-1).input.definition,body);
});

test("U14 unavailable or older desktop still exposes existing single task templates",async()=>{
  const ui=await open({workflow_catalog:()=>{throw Error("Unsupported desktop command.");}});
  assert.match(ui.status(),/单任务模板仍可使用/);
  assert.ok(document.getElementById("productivity-template-body"));
  const readonly=await open({},false);
  assert.deepEqual(readonly.calls,[]);
  assert.ok(document.getElementById("productivity-template-body"));
});

test("U14 applying advanced template references updates the form, then requires an explicit save",async()=>{
  const ui=await open();
  await ui.click("edit");
  const input=JSON.parse(ui.byId("json").value);
  input.title="验收新页面";
  input.stages[0].templateVersion=2;
  input.templates[0].version=2;
  input.templates[0].checks=[{id:"verify",kind:"node_test",file:"test/main.mjs",inputs:["{{target}}"]}];
  ui.type(ui.byId("json"),JSON.stringify(input));
  await ui.click("save");
  assert.match(ui.status(),/应用 JSON/);
  await ui.click("apply-json");
  assert.equal(ui.byId("title").value,input.title);
  assert.deepEqual(ui.calls.map(c=>c.method),["workflow_catalog","workflow_detail","workflow_check"]);
  await ui.click("save");
  assert.deepEqual(ui.calls.at(-1).input.definition,input);
  assert.match(document.getElementById("workflows").textContent,/test\/main\.mjs/);
});

test("U14 late checks cannot trigger save after changing data source or disposing the panel",async()=>{
  for (const disconnect of [ui=>{ui.desktop.available=false;},ui=>ui.view.dispose()]) {
    const pending=Promise.withResolvers();
    const ui=await open({workflow_check:()=>pending.promise});
    await ui.click("edit");await ui.click("save");
    assert.equal(ui.calls.at(-1).method,"workflow_check");
    disconnect(ui);
    pending.resolve({ok:true});
    await tick();
    assert.ok(!ui.calls.some(c=>c.method==="workflow_save"));
  }
});
