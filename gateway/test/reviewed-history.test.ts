import assert from "node:assert/strict";
import test from "node:test";
import { recommendTask, type RecommendationCatalog } from "../src/recommendation.js";
import { summarizeReviewedHistory, type ReviewedSample } from "../src/statistics-service.js";
import { taskCategory, HISTORY_WINDOW_MS, type ReviewedHistory } from "../src/statistics-contract.js";
import type { ExecutionSelection } from "../src/task-contract.js";

const now = Date.parse("2026-12-20T00:00:00.000Z");
const select = (modelId: string): ExecutionSelection => ({
  executorId: "dsh", connectionId:"local", providerId:"fixture", modelId, reasoningEffort:"high",
});
const a = select("a"), b = select("b");
const catalog = (): RecommendationCatalog => ({
  models: [b,a].map(execution => ({execution, pricingVerified:false, credits:null})),
  sources: [{sourceId:JSON.stringify(["dsh","local","fixture"]), executorId:"dsh",connectionId:"local",
    providerId:"fixture",label:"test",state:"online",stateReason:null,dispatchable:true}],
  policy:{selectionMode:"user_choice", allowed:[],requireFree:false}, dispatchEnabled:true,
  expiresAt:new Date(now+60000).toISOString(),
});
const intent = {objective:"修复业务结果", allowedChanges:["one","two","three","four","five"],checks:["independent"]};
const run = (history: ReviewedHistory, params: object = {intent}, snapshot = catalog()) =>
  recommendTask(params,snapshot,now,history);
function samples(selection:ExecutionSelection, first=7, rework=3, total=10): ReviewedSample[] {
  return Array.from({length:total},(_,i) => ({
    taskId:selection.modelId+"-"+i, selection, category:"fix", attribution:null,
    attemptIds:i>=total-rework ? ["one","two"] : ["one"],
    outcome:i<first ? "first_pass":"reviewed", reworked:i>=total-rework, durationMs:100*(i+1),
  }));
}

test("U13.1 ten conclusions, three independent exclusions and replayed history keep the task denominator",()=>{
  const rows = samples(a);
  for (const outcome of ["cancelled","blocked","checker_error"] as const)
    rows.push({...rows[0]!,taskId:outcome,outcome,durationMs:999999});
  const s = summarizeReviewedHistory(rows,now);
  assert.deepEqual(s,summarizeReviewedHistory([...rows,...structuredClone(rows)].reverse(),now));
  assert.equal(s.tasks,13);
  assert.deepEqual(s.groups[0]!.performance,{
    valid:10,firstPass:7,reworked:3,medianMs:550,coverage:{measured:10,total:13},
    excluded:{cancelled:1,blocked:1,checker_error:1,unknown:0,unfinished:0},
    costs:{status:"unknown",amounts:[],requests:0,coveredTasks:0},
  });
  assert.equal(Date.parse(s.to)-Date.parse(s.from),HISTORY_WINDOW_MS);
  const altered = summarizeReviewedHistory([...rows,{...rows[0]!,outcome:"reviewed"}],now);
  assert.equal(altered.incomplete,1);
  assert.equal(altered.groups[0]!.performance.valid,9);
  assert.equal(altered.unattributed,1);
});

test("U13.1 grouping preserves executor, connection, provider, model, effort and task type",()=>{
  const rows: ReviewedSample[] = [a,b,{...a,executorId:"workbuddy" as const},{...a,reasoningEffort:"max"},
    {...a,providerId:"other"},{...a,connectionId:"secondary"}].map((selection,i) =>
      ({...samples(selection)[0]!,taskId:String(i)}));
  rows.push({...rows[0]!,taskId:"review",category:"review"});
  assert.equal(summarizeReviewedHistory(rows,now).groups.length,7);
  const categories = ["审查变更","整理资料","修复导出","Java 后端","前端","Java 后端和前端",""].map(objective =>
    taskCategory({objective,allowedChanges:[]}));
  assert.deepEqual(categories,["review","research","fix","java_backend","frontend","unknown","unknown"]);
  assert.equal(taskCategory({objective:"修复",allowedChanges:["src/A.java"]}),"java_backend");
  assert.equal(taskCategory({objective:"修复",allowedChanges:["view.tsx"]}),"frontend");
});

test("U13.2 the entire tier needs ten recent, complete measured verdicts and a full window",()=>{
  const full = summarizeReviewedHistory([...samples(a),...samples(b,9,1)],now);
  const short = summarizeReviewedHistory([...samples(a,7,2,9),...samples(b,9,1)],now);
  const old = summarizeReviewedHistory([...samples(a),...samples(b,9,1)],now-901000);
  const missing = samples(a);
  missing[0]!.durationMs=null;
  const gap = summarizeReviewedHistory([...missing,...samples(b,9,1)],now);
  assert.equal(gap.groups[0]!.performance.medianMs,600);
  for (const [history,reason] of [[short,/不足 10/],[old,/过期/],[{...full,truncated:true},/截断/],
       [{...full,incomplete:1},/不完整/],[gap,/不完整/],[{...full,from:full.to},/窗口/]] as const) {
    const reply = run(history);
    assert.equal(reply.history.ranking?.used,false);
    assert.match(reply.history.ranking!.message,reason);
    assert.deepEqual(reply.candidates.map(c => c.selection.modelId),["a","b"]);
  }
  const reply = run(full);
  assert.deepEqual(reply,run(structuredClone(full)));
  assert.equal(reply.explanationVersion,2);
  assert.equal(reply.history.ranking?.used,true);
  assert.equal(reply.candidates[0]!.selection.modelId,"b");
  assert.equal(reply.candidates[0]!.performance?.costs.status,"unknown");
  assert.equal(reply.candidates[0]!.cost.zero,false);
  assert.deepEqual(reply.history.claims,{savings:null,superiority:null});
  assert.equal(run(full,{intent:{...intent,category:"review"}}).history.ranking?.used,false);
  assert.throws(()=>run(full,{intent:{...intent,category:"all"}}),/category/);
});

test("U13.2 ties use lower rework, median time, then stable id, never comparing across tiers",()=>{
  const first = (other:ReviewedSample[]) => run(summarizeReviewedHistory([...samples(a),...other],now)).candidates[0]!.selection.modelId;
  assert.equal(first(samples(b,7,1)),"b");
  assert.equal(first(samples(b).map(row=>({...row,durationMs:500}))),"b");
  assert.equal(first(samples(b)),"a");
  assert.equal(first(samples(b,10,7,17)),"a"); // Ten first passes out of 17 is worse than 7/10.
  const cap = catalog();
  Object.assign(cap.models[1]!,{credits:"x0.00",pricingVerified:true});
  const full = summarizeReviewedHistory([...samples(a),...samples(b,10,0)],now);
  assert.equal(run(full,{intent},cap).candidates[0]!.selection.modelId,"a");
});

test("U13.3 user intent and source/allowlist/cost gates precede any history",()=>{
  const full = summarizeReviewedHistory([...samples(a),...samples(b,10,0)],now);
  const chooseB = {intent,constraints:{selection:b}};
  const chosen = run(full,{intent,constraints:{selection:a}});
  assert.deepEqual(chosen.recommended?.selection,a);
  assert.equal(chosen.authorization.state,"none");
  for (const change of ["policy","disabled","free","effort","unverified","cap"]) {
    const cap = catalog();
    if (change==="policy") cap.policy = {selectionMode:"allowlist",allowed:[a]};
    if (change==="disabled") cap.sources![0]!.state="disabled";
    if (change==="unverified") cap.sources![0]!.dispatchable=false;
    if (change==="free") cap.policy!.requireFree = true;
    if (change==="effort") cap.policy!.allowed=[{...b,reasoningEffort:"low"}];
    const result = run(full,change==="cap"?{intent,constraints:{hardCostCap:{credits:"x1.00"}}}:chooseB,cap);
    assert.equal(result.decision,"wait",change);
    assert.equal(result.recommended,null);
    assert.equal(result.attempt,null);
    if (change!=="cap") assert.equal(result.userSelection?.status,"unavailable");
  }
  const injected = {intent,statistics:full};
  assert.deepEqual(recommendTask(injected,catalog(),now).candidates.map(c=>c.selection.modelId),["a","b"]);
  assert.equal(run(full,{intent,statistics:{...full,truncated:true}}).history.ranking?.used,true);
  assert.throws(()=>run(full,{intent,history:full}),/unsupported/);
});
