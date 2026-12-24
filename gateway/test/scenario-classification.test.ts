import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { runGatewayStage } from "../src/check-stages.js";
import { TaskApplicationService } from "../src/task-application-service.js";
import { buildDeliveryExport } from "../src/delivery-export.js";
import { openWorkbenchReadStore } from "../scripts/workbench-read-store.mjs";
import { reviewFixture } from "./support/review-fixture.js";

const script = "src/api.test.cjs", data = "src/display.json";
const suite = [
  "const fs = require('node:fs'), path = require('node:path');",
  "const {test,after} = require('node:test');",
  "const assert = require('node:assert/strict');",
  "const {fixed,capture} = require('./display.json');",
  "const dir = process.env.WORKBUDDY_SCENARIO_DIR;",
  "const status = fixed ? 200 : 500;",
  "const observations = [{kind:'api',id:'empty',title:'无待取包裹',step:1,assertion:'returns empty list',",
  "  method:'GET',expected:200,actual:status,response:{body:'<script>void 0</script>',sample:'hidden-value'}}];",
  "const columns = [{name:'code',type:'text',nullable:false}];",
  "if (fixed) columns.push({name:'pickup_hint',type:'text',nullable:true});",
  "if (capture) observations.push({kind:'schema',id:'fields',title:'测试结构',step:2,assertion:'returns pickup field',",
  "  tables:[{name:'parcels',columns}]});",
  "test('returns empty list',()=>assert.equal(status,200));",
  "test('returns pickup field',()=>assert.equal(columns.length,2));",
  "after(()=>fs.writeFileSync(path.join(dir,'observations.json'),JSON.stringify({version:1,observations})));",
].join("\n");

async function run(t: TestContext, capture = true) {
  const context = process.env.NODE_TEST_CONTEXT;
  delete process.env.NODE_TEST_CONTEXT;
  t.after(() => { if (context !== undefined) process.env.NODE_TEST_CONTEXT = context; });
  const f = await reviewFixture(t,"dsh",{
    commandSpec(workspace) {
      fs.writeFileSync(path.join(workspace,script),suite);
      fs.writeFileSync(path.join(workspace,data),JSON.stringify({fixed:false,capture:true}));
      const git = (...args:string[]) => execFileSync("git",["-c","user.name=Fixture","-c","user.email=fixture@localhost",
        "-c","commit.gpgsign=false",...args],{cwd:workspace,stdio:"pipe",windowsHide:true});
      git("add","--",script,data);
      git("commit","-qm","Keep the scene and check as committed inputs");
      return {executable:process.execPath,cwd:workspace,args:["--test","--test-reporter=tap",script],
        inputs:[script,data],timeoutSeconds:30};
    },
    async beforeSend(store,workspace,spec,runs) {
      const seen = await runGatewayStage(store,runs,{taskId:"task",checkId:"test",workspace,spec,stage:"before",operationId:randomUUID()},"copy");
      assert.equal(seen.status,"failed",seen.reason ?? undefined);
      assert.equal(seen.observations?.bundle.observations[0]?.status,"failed");
    }
  });
  await f.finish(true,undefined,()=>fs.writeFileSync(path.join(f.workspace,data),JSON.stringify({fixed:true,capture})));
  const check = await f.service.runReviewCommand({...f.op(),checkId:"test"});
  return {f,check};
}

test("U12.2 API and schema evidence survives restart, discards raw responses and cannot be replaced",async t => {
  const {f,check} = await run(t);
  assert.equal(check.status,"passed");
  const reader = openWorkbenchReadStore(f.store.file);
  try {
    const svc = new TaskApplicationService({store:reader} as never,3,f.runs);
    const panel = svc.readPanelTask("task");
    if (!panel.ok) assert.fail("Missing task");
    const report = panel.scenarioEvidence!.checks[0]!;
    assert(report.comparable);
    const first = report.before!.observations, last = report.after!.observations;
    assert.deepEqual(first.map(v => v.status),["failed","failed"]);
    assert.deepEqual(last.map(v => v.status),["passed","passed"]);
    assert(first[0]?.kind === "api" && first[0].actual === 500);
    assert(last[0]?.kind === "api" && last[0].actual === 200);
    assert(last[1]?.kind === "schema" && last[1].tables[0]?.columns[1]?.nullable === true);
    assert.doesNotMatch(JSON.stringify(report),/script>|hidden-value/);
    const exported = buildDeliveryExport(f.store,"task");
    assert(exported.ok);
    assert.equal(exported.document.evidence.scenarioIndex?.entries.length,4);
    assert.doesNotMatch(exported.bytes.toString(),/script>|hidden-value|pickup_hint|api\.test\.cjs/);
  } finally { reader.close(); }
  const batch = f.checks(), review = f.review(batch);
  const hashes = batch.checks.find(c => c.checkId === "test")!.fileHashes;
  const names = Object.keys(hashes).filter(name => name.endsWith("observations.json"));
  assert.equal(names.length,2);
  fs.appendFileSync(names[1]!," ");
  const invalid = f.store.reviews.scenarioEvidence("task")!.checks[0]!;
  assert.equal(invalid.after?.status,"checker_error");
  assert.deepEqual(invalid.after?.observations,[]);
  assert.equal(invalid.comparable,false);
  assert.throws(()=>f.service.acceptReview({...f.op(),reviewId:review.reviewId}),{code:"REVIEW_STALE"});
});

test("U12.2 a passing suite without the previously recorded structure is inconclusive",async t => {
  const {f,check} = await run(t,false);
  assert.equal(check.status,"unknown");
  assert.equal(check.reason,"exit");
  const observed = f.store.reviews.scenarioEvidence("task")!.checks[0]!;
  assert.match(observed.after?.reason ?? "",/步骤/);
  assert.equal(observed.comparable,false);
  const review = f.review();
  assert.throws(()=>f.service.acceptReview({...f.op(),reviewId:review.reviewId}),{code:"CHECKS_REQUIRED"});
});
