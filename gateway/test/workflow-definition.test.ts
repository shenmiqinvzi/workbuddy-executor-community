import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { ProjectTemplateStore, templateContentHash } from "../src/project-template.js";
import { checkWorkflow, expandWorkflow, type WorkflowDefinition } from "../src/workflow-definition.js";

function example():WorkflowDefinition {
  return {
    schemaVersion:"workflow/1",title:"检查 {{feature}}",objective:"修复 {{source}}",
    parameters:[
      {name:"feature",kind:"text",label:"功能",defaultValue:"订单统计"},
      {name:"source",kind:"path",label:"文件",defaultValue:"src/total.mjs"},
    ],
    templates:[
      {id:"edit",version:1,objective:"先检查 {{source}}",allowedChanges:["{{source}}"],
        checks:[{id:"test",kind:"node_test",file:"test suite/total.test.mjs",inputs:["{{source}}","test suite/total.test.mjs"]}]},
      {id:"inspect",version:1,objective:"核对 {{feature}}",allowedChanges:[],
        checks:[{id:"audit",kind:"semantic",definition:"独立检查 {{source}}"}]},
    ],
    stages:[
      {id:"fix",role:"修复",templateId:"edit",templateVersion:1,dependencies:[],deliverables:["{{source}}"],
        deliveryConditions:["核对 {{feature}}"],timeoutSeconds:600,maxAttempts:3},
      {id:"verify",role:"复查",templateId:"inspect",templateVersion:1,
        dependencies:[{stageId:"fix",requirement:"accepted"}],deliverables:["结论"],deliveryConditions:["检查通过"],
        timeoutSeconds:30,maxAttempts:1},
    ],
  };
}
const noStore = {get:()=>{ throw Error("embedded template must not access old templates"); }};
test("workflow prose blocks adjacent external locations including normalized punctuation",()=>{
  for (const text of ["检查../outside.md","检查/tmp/outside.md","检查／tmp／notes","检查C:/other","请看「/tmp/result」"]) {
    const def = example();
    def.templates[0]!.objective=text;
    const check=checkWorkflow(def,noStore);
    assert.ok(!check.ok && check.issues[0]?.field==="templates[0].objective",text);
    def.templates[0]!.objective="核查 {{source}}";
    def.templates[1]!.checks[0]={kind:"semantic",id:"read",definition:text};
    const semantic=checkWorkflow(def,noStore);
    assert.ok(!semantic.ok && semantic.issues[0]?.field==="templates[1].checks[0].definition",text);
  }
  const def=example();
  def.parameters[1]!.defaultValue="页面/说明.md";
  assert.ok(checkWorkflow(def,noStore).ok);
});
const options = (workspace:string,planId="new-plan") => ({
  workspace,parameters:{feature:"待取包裹",source:"src/watch.mjs"},
  policy:{maxAttempts:2,maxTimeoutSeconds:100},planId,
});
function fixture(t:TestContext) {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(),"workflow-")));
  t.after(()=>fs.rmSync(home,{recursive:true,force:true,maxRetries:3}));
  const make = (name:string) => {
    const dir = path.join(home,name);
    fs.mkdirSync(path.join(dir,"test suite"),{recursive:true});
    fs.writeFileSync(path.join(dir,"test suite","total.test.mjs"),"throw Error('never run')");
    return dir;
  };
  return {home,a:make("订单 a"),b:make("订单 b")};
}
function rejected(result:ReturnType<typeof checkWorkflow>|ReturnType<typeof expandWorkflow>,field:string,code?:string) {
  assert.equal(result.ok,false,field);
  const issue = result.issues.find(e=>e.field===field);
  assert.ok(issue,JSON.stringify(result.issues));
  if (code) assert.equal(issue.code,code);
  return issue;
}

test("U14 expansions pin local versions, apply two policy ceilings and bind typed paths to each target", t => {
  const {a,b} = fixture(t);
  const wf = example(), original = structuredClone(wf);
  wf.templates.push({...wf.templates[0]!,version:2,objective:"新版目标"});
  const checked = checkWorkflow(wf,noStore);
  assert.ok(checked.ok);
  assert.deepEqual(checked.definition,wf);
  const first = expandWorkflow(wf,noStore,options(a,"run-a"));
  const next = expandWorkflow(wf,noStore,options(b,"run-b"));
  assert.ok(first.ok && next.ok);
  assert.notEqual(first.input.id,next.input.id);
  assert.deepEqual(first.templates,next.templates);
  for (const r of [first,next]) {
    const cwd: string = r === first ? a : b;
    const [stage,verify] = r.input.stages;
    assert.equal(r.input.workspace,cwd);
    assert.equal(r.input.expectedRevision,null);
    assert.equal(r.input.title,"检查 待取包裹");
    assert.equal(r.input.objective,"修复 src/watch.mjs");
    assert.equal(stage!.objective,"先检查 src/watch.mjs");
    assert.equal(stage!.timeoutSeconds,100);
    assert.equal(stage!.maxAttempts,2);
    assert.equal(r.adjustments.length,2);
    assert.deepEqual(stage!.scope,{allowedChanges:["src/watch.mjs"],permittedMetadata:[]});
    const file = path.join(cwd,"test suite","total.test.mjs");
    assert.deepEqual(JSON.parse(stage!.requiredChecks[0]!.definition),{
      executable:process.execPath,args:["--test","--test-reporter=tap",file],cwd,timeoutSeconds:100,
      inputs:[file,path.join(cwd,"src","watch.mjs")],
    });
    assert.deepEqual(verify!.inputRefs,["fix"]);
    assert.deepEqual(verify!.scope.allowedChanges,[]);
    assert.equal(verify!.maxAttempts,1);
    assert.equal(verify!.timeoutSeconds,30);
    assert.equal(r.templates[0]!.templateVersion,1);
    assert.match(r.templates[0]!.templateDigest,/^[0-9a-f]{64}$/);
    assert.deepEqual(fs.readdirSync(cwd),["test suite"]);
  }
  wf.templates.pop();
  assert.deepEqual(wf,original);
});

test("U14 save diagnostics identify actual dependency edges and exact template versions", () => {
  const w = example(), [a,b] = w.stages;
  a!.dependencies.push({stageId:"verify",requirement:"report"});
  const cyclic = checkWorkflow(w,noStore);
  assert.equal(rejected(cyclic,"stages[0].dependencies[0].stageId","DEPENDENCY_CYCLE").stageId,"fix");
  rejected(cyclic,"stages[1].dependencies[0].stageId","DEPENDENCY_CYCLE");
  a!.dependencies = [];
  b!.dependencies[0]!.stageId = "missing";
  rejected(checkWorkflow(w,noStore),"stages[1].dependencies[0].stageId","UNKNOWN_DEPENDENCY");
  b!.dependencies[0]!.stageId = "fix";
  a!.templateVersion = 2;
  rejected(checkWorkflow(w,noStore),"stages[0].templateVersion","WORKFLOW_TEMPLATE_NOT_FOUND");
  w.templates.push(w.templates[0]!);
  rejected(checkWorkflow(w,noStore),"templates[2].version","DUPLICATE_TEMPLATE");
});

test("U14 credentials, non-data fields, unknown commands and undeclared substitutions are rejected before saving", () => {
  for (const extra of ["execution","authorization","evidence","sessionId","taskId","result","modelId","confirmationId"]) {
    const w = example();
    w.parameters.push({name:extra,kind:"text",label:"配置",defaultValue:"previous"});
    rejected(checkWorkflow(w,noStore),"parameters[2].name");
    w.parameters.pop();
    Object.assign(w.templates[0]!,{[extra]:"previous"});
    rejected(checkWorkflow(w,noStore),"templates[0]","UNKNOWN_FIELD");
  }
  const w = example();
  Object.assign(w.templates[0]!.checks[0]!,{kind:"shell"});
  rejected(checkWorkflow(w,noStore),"templates[0].checks[0].kind","UNKNOWN_CHECK");
  let invoked = false;
  Object.defineProperty(w,"title",{get(){invoked=true;return "side effect";}});
  rejected(checkWorkflow(w,noStore),"workflow");
  assert.equal(invoked,false);
  const invalid = example();
  invalid.objective = "检查 {{missing}}";
  rejected(checkWorkflow(invalid,noStore),"objective","UNKNOWN_PARAMETER");
  invalid.objective = "Authorization: Bearer synthetic-value";
  const outcome = checkWorkflow(invalid,noStore);
  rejected(outcome,"objective");
  assert.doesNotMatch(JSON.stringify(outcome),/synthetic-value/);
  invalid.objective = "复查";
  invalid.templates[0]!.allowedChanges = ["{{feature}}"];
  rejected(checkWorkflow(invalid,noStore),"templates[0].allowedChanges[0]","PARAMETER_KIND");
});

test("U14 no path, flag, hidden command or credential can enter via a parameter", t => {
  const {a} = fixture(t), w = example();
  for (const source of ["../other","/foreign","C:/outside","ab/../x","%2e%2e/private","./here","folder\\x",
    "src/**","a:stream","logs/.. ","@file","--eval","src/CON.txt","config/.env.local","src/\u202etest",
    ".git/config","~/.aws/config","pkg／test","{{feature}}","input --import=file"]) {
    const result = expandWorkflow(w,noStore,{...options(a),parameters:{source}});
    rejected(result,"parameters.source");
  }
  for (const feature of ["cmd && do","$(echo)","file://localhost/sample","{{source}}","--import=something",
    "password=synthetic","value\nnext","secret:synthetic"]) {
    rejected(expandWorkflow(w,noStore,{...options(a),parameters:{feature}}),"parameters.feature");
  }
  rejected(expandWorkflow(w,noStore,{...options(a),parameters:{unknown:"x"}}),"parameters","UNKNOWN_PARAMETER");
  rejected(expandWorkflow(w,noStore,{...options(a),policy:{maxAttempts:0,maxTimeoutSeconds:60}}),"policy");
});

test("U14 existing input junction and hardlink invalidate the target only, with a stage check location", t => {
  const {a,b} = fixture(t);
  const w = example();
  fs.symlinkSync(b,path.join(a,"src"),process.platform === "win32" ? "junction" : "dir");
  assert.ok(checkWorkflow(w,noStore).ok);
  const bad = expandWorkflow(w,noStore,options(a));
  rejected(bad,"stages[0].scope.allowedChanges[0]");
  assert.ok(expandWorkflow(w,noStore,options(b)).ok);
  const file = path.join(b,"test suite","total.test.mjs");
  fs.linkSync(file,path.join(b,"alias.mjs"));
  const shared = expandWorkflow(w,noStore,options(b));
  rejected(shared,"stages[0].requiredChecks[0].definition.inputs[0]","COMMAND_SPEC_PATH");
  w.stages.shift();
  w.stages[0]!.dependencies = [];
  rejected(expandWorkflow(w,noStore,{...options(a),parameters:{}}),"parameters.source","WORKFLOW_PATH");
  rejected(expandWorkflow(w,noStore,{...options(b),parameters:{source:"alias.mjs"}}),"parameters.source","WORKFLOW_PATH");
});

test("U14 exact saved template version rebinds the old directory, strips selection and refuses opaque commands", t => {
  const {a,b} = fixture(t);
  const store = new ProjectTemplateStore();
  const cwd = path.join(a,"test suite"), file = path.join(cwd,"total.test.mjs");
  const spec = {executable:process.execPath,args:["--test","--test-reporter=tap",file],
    cwd,timeoutSeconds:90,inputs:["total.test.mjs"]};
  const project = { workspaceRoot:a,titleTemplate:"标题",objectiveTemplate:"测试旧版",scope:{allowedChanges:[],permittedMetadata:[]},
    timeoutSeconds:70,maxAttempts:1,requiredChecks:[{id:"test",kind:"command",definition:JSON.stringify(spec)}]};
  const saved = store.save({name:"版本一",project,selectionSuggestion:{executorId:"dsh",modelId:"previous-model",connectionId:"previous-host"}});
  assert.ok(saved.ok);
  const {templateId} = saved.template;
  const changed = store.save({templateId,name:"版本二",project:{...project,objectiveTemplate:"新版"}});
  assert.ok(changed.ok);
  const w = example(), stage = w.stages[0]!;
  stage.templateId = templateId;
  fs.renameSync(a,a+"-moved");
  assert.ok(checkWorkflow(w,store).ok);
  const result = expandWorkflow(w,store,options(b));
  assert.ok(result.ok);
  const first = result.input.stages[0]!;
  assert.equal(first.objective,"测试旧版");
  assert.equal(first.maxAttempts,1);
  assert.equal(first.timeoutSeconds,70);
  assert.equal(result.templates[0]!.templateDigest,templateContentHash(saved.template));
  const destination = path.join(b,"test suite");
  const newFile = path.join(destination,"total.test.mjs");
  assert.deepEqual(JSON.parse(first.requiredChecks[0]!.definition),{...spec,timeoutSeconds:70,
    cwd:destination,args:["--test","--test-reporter=tap",newFile],inputs:[newFile]});
  assert.doesNotMatch(JSON.stringify(result),/previous-model|previous-host|selectionSuggestion|sessionId|authorization/);
  stage.templateVersion = 3;
  rejected(checkWorkflow(w,store),"stages[0].templateVersion","WORKFLOW_TEMPLATE_NOT_FOUND");
  stage.templateVersion = 1;
  for (const override of [{executable:file},{args:["-e","code"]},{args:["--test","--test-reporter=tap","@file"]},
    {args:["--test","--test-reporter=tap","--import=./outside.js"]},{args:[...spec.args,"--other"]},
    {args:["--test","--test-reporter=tap","../outside.js"]},{args:["--test","--test-reporter=tap",path.join(b,"outside.mjs")]},
    {cwd:b}, {inputs:[".git/config"]}, {inputs:["file:///outside"]}]) {
    const bad = structuredClone(saved.template);
    bad.project.requiredChecks[0]!.definition = JSON.stringify({...spec,...override});
    const check = checkWorkflow(w,{get:()=>bad});
    assert.equal(check.ok,false);
    assert.ok(check.issues[0]!.field.startsWith("stages[0].template.checks[0].definition"));
  }
});
