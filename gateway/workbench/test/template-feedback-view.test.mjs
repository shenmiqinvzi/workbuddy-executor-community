import assert from "node:assert/strict";
import test from "node:test";
import {installMiniDom} from "./support/mini-dom.mjs";
import {mountProductivity} from "../productivity.mjs";

const tick=()=>new Promise(resolve=>setImmediate(resolve));
const templates="/workbench/v1/templates";
const observation="样本不足，继续观察。";
const example=(templateId="tmpl-a",changes={})=>({
  templateId,id:"suggestion-"+templateId,evidenceDigest:"a".repeat(64),sourceVersion:3,
  projectId:"project-one",checkId:"checkout-test",from:".",to:"packages/cart",
  hits:3,samples:10,evidence:["run-1","run-2","<run-3>"],state:"proposed",
  resultVersion:null,recurrence:null,canRollback:false,...changes,
});
const proposal=templateId=>({items:[example(templateId)],observation});

async function setup({list=proposal,decide,available=true}={}) {
  const {body}=installMiniDom();
  const calls=[],reads=[];
  const desktop={available,async request(method,input) {
    calls.push({method,input:structuredClone(input)});
    if (method==="feedback_list") return list(input.templateId);
    if (method==="feedback_decide" && decide) return decide(input);
    throw Error("Unexpected action");
  }};
  const view=mountProductivity({root:body,desktop,async fetchJson(url) {
    reads.push(url);
    if (url===templates) return {templates:["tmpl-a","tmpl-b"].map(templateId=>({templateId,name:templateId,templateVersion:3}))};
    if (url.startsWith(templates+"/")) return {versions:[{templateVersion:3}]};
    return {};
  }});
  const open=async (which=0)=>{ body.querySelectorAll(".feedback-open")[which].click();await tick(); };
  const panel=body.querySelector("#template-feedback");
  const action=name=>panel.querySelectorAll("button").find(b=>b.getAttribute("data-feedback-action")===name);
  await tick();
  assert.deepEqual(calls,[]);
  return {body,panel,action,calls,reads,open,view,desktop};
}

test("U15 suggestions are opt-in and display evidence, identity, cwd diff and observations as text",async()=>{
  const ui=await setup();
  ui.body.querySelector(".productivity-link").click();
  await tick();
  assert.deepEqual(ui.calls,[]);
  await ui.open();
  assert.deepEqual(ui.calls,[{method:"feedback_list",input:{templateId:"tmpl-a"}}]);
  assert.match(ui.panel.textContent,/checkout-test.*源模板 v3.*命中 3 \/ 10.*project-one/);
  assert.equal(ui.panel.querySelector(".feedback-from").textContent,".");
  assert.equal(ui.panel.querySelector(".feedback-to").textContent,"packages/cart");
  assert.match(ui.panel.querySelector(".feedback-evidence").textContent,/run-1.*run-2.*<run-3>/);
  assert.equal(ui.panel.querySelector("run-3"),null);
  assert.equal(ui.panel.querySelector("#feedback-observation").textContent,observation);
  assert.ok(ui.action("adopt") && ui.action("ignore") && ui.action("defer"));
  assert.ok(!ui.action("rollback"));
  const readonly=await setup({available:false});
  assert.equal(readonly.body.querySelector(".feedback-open"),null);
  assert.ok(readonly.body.querySelector("#productivity-template-body"));
});

test("U15 a decision sends only the exact reference and refreshes versions and advice without editing a draft",async()=>{
  let item=example("tmpl-a",{extra:"do not forward"});
  const ui=await setup({
    list:()=>({items:[{...item}],observation}),
    decide:({action})=>{
      if (action==="defer") item.state="deferred";
      if (action==="adopt") Object.assign(item,{state:"adopted",resultVersion:4,canRollback:true,recurrence:{hits:1,samples:6}});
      if (action==="rollback") Object.assign(item,{state:"rolled_back",resultVersion:5,canRollback:false});
      return {ok:true};
    },
  });
  const draft=ui.body.querySelector("#productivity-template-body"), id=ui.body.querySelector("#productivity-template-id");
  draft.value="未保存的另一份编辑";id.value="tmpl-b";
  await ui.open();
  for (const action of ["defer","adopt","rollback"]) {
    const button=ui.action(action);
    button.click();button.click();
    await tick();
    const {templateId,id,evidenceDigest,sourceVersion}=item;
    assert.deepEqual(ui.calls.slice(-2),[
      {method:"feedback_decide",input:{templateId,id,evidenceDigest,sourceVersion,action}},
      {method:"feedback_list",input:{templateId}},
    ]);
    if (action==="defer") assert.equal(ui.action("defer"),undefined);
    if (action==="adopt") {
      assert.match(ui.panel.textContent,/已采纳.*结果 v4.*复发 1 \/ 6.*回退/);
      assert.ok(!ui.action("adopt"));
    }
  }
  assert.deepEqual(ui.calls.map(c=>c.method),["feedback_list",...Array(3).fill(["feedback_decide","feedback_list"]).flat()]);
  assert.equal(ui.reads.filter(url=>url===templates).length,4);
  assert.equal(ui.reads.filter(url=>url===templates+"/tmpl-a").length,4);
  assert.equal(draft.value,"未保存的另一份编辑");
  assert.equal(id.value,"tmpl-b");
  assert.match(ui.panel.textContent,/已回退.*结果 v5/);
  assert.ok(!ui.action("rollback"));
});

test("U15 ignoring removes the evidence and cancellation keeps the original choices",async()=>{
  let ignored=false;
  const ui=await setup({
    list:id=>ignored?{items:[],observation}:proposal(id),
    decide:({action})=>{
      if (action!=="ignore") throw Object.assign(Error(),{code:"CONFIRMATION_CANCELLED"});
      ignored=true;
      return {ok:true};
    },
  });
  await ui.open();
  ui.action("adopt").click();await tick();
  assert.match(ui.panel.textContent,/取消/);
  assert.equal(ui.calls.length,2);
  assert.equal(ui.action("ignore").disabled,false);
  ui.action("ignore").click();await tick();
  assert.match(ui.panel.textContent,/已忽略.*没有可显示的建议.*样本不足/);
  assert.equal(ui.panel.querySelector(".feedback-item"),null);
});

test("U15 stale evidence, unexpected responses and archived versions cannot be silently applied",async()=>{
  let item=example("tmpl-b");
  const ui=await setup({list:()=>({items:[item],observation}),decide:()=>{throw Error("版本已变化，需要重算。");}});
  await ui.open();
  assert.match(ui.panel.textContent,/不匹配/);
  assert.ok(!ui.action("adopt"));
  item=example("tmpl-a",{state:"adopted",resultVersion:4});
  ui.panel.querySelector("#feedback-refresh").click();await tick();
  assert.ok(!ui.action("rollback"));
  assert.match(ui.panel.textContent,/复发情况尚无统计/);
  item=example();
  ui.panel.querySelector("#feedback-refresh").click();await tick();
  ui.action("adopt").click();await tick();
  assert.match(ui.panel.textContent,/需要重算.*请刷新/);
  assert.ok(!ui.action("adopt"));
  assert.equal(ui.calls.filter(r=>r.method==="feedback_decide").length,1);
});

test("U15 late suggestions and confirmations do not replace another template or reactivate detached buttons",async()=>{
  const first=Promise.withResolvers(), confirmation=Promise.withResolvers();
  let slow=true;
  const ui=await setup({list:id=>id==="tmpl-a"&&slow?first.promise:proposal(id),decide:()=>confirmation.promise});
  await ui.open();await ui.open(1);
  first.resolve(proposal("tmpl-a"));await tick();
  assert.match(ui.panel.textContent,/tmpl-b/);
  assert.doesNotMatch(ui.panel.textContent,/tmpl-a/);
  slow=false;
  const stale=ui.action("adopt");
  await ui.open();
  stale.click();
  assert.equal(ui.calls.length,3);
  ui.action("adopt").click();
  await ui.open(1);
  confirmation.resolve({ok:true});await tick();
  assert.match(ui.panel.textContent,/tmpl-b/);
  assert.equal(ui.calls.length,5);
  ui.view.reload();await tick();
  assert.equal(ui.panel.textContent,"");
});

test("U15 losing the desktop connection or disposing suppresses evidence and writes",async()=>{
  const ui=await setup();
  await ui.open();
  ui.desktop.available=false;
  ui.action("adopt").click();await tick();
  assert.match(ui.panel.textContent,/当前连接/);
  assert.ok(!ui.action("adopt"));
  assert.equal(ui.calls.length,1);
  const pending=Promise.withResolvers();
  const second=await setup({list:()=>pending.promise});
  await second.open();
  second.view.dispose();
  pending.resolve(proposal("tmpl-a"));await tick();
  assert.equal(second.panel.querySelector(".feedback-item"),null);
});
