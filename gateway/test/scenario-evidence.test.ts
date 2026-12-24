import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { runGatewayStage } from "../src/check-stages.js";
import { TaskApplicationService } from "../src/task-application-service.js";
import { WorkbenchHttpServer } from "../src/workbench-http.js";
import { openWorkbenchReadStore } from "../scripts/workbench-read-store.mjs";
import { reviewFixture } from "./support/review-fixture.js";

const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4//8/AAX+Av4N70a4AAAAAElFTkSuQmCC";
const script = "src/screen.test.cjs", data = "src/display.json";
const suite = [
  "const fs = require('node:fs'), path = require('node:path');",
  "const assert = require('node:assert/strict');",
  "const display = require('./display.json');",
  "const dir = process.env.WORKBUDDY_SCENARIO_DIR;",
  "const assertion = 'show retry action';",
  "require('node:test').test(assertion, () => {",
  "  assert.ok(dir && !dir.startsWith(process.cwd()));",
  "  if (display.capture) {",
  "    const screen = {id:'error',title:'错误提示',assertion,status:display.fixed?'passed':'failed',png:'error.png',",
  "      viewport:{width:1,height:1},masks:[],browser:'chromium-1',dataVersion:'fixed'};",
  "    fs.writeFileSync(path.join(dir,'error.png'),Buffer.from('" + png + "','base64'));",
  "    fs.writeFileSync(path.join(dir,'scenarios.json'),JSON.stringify({version:1,scenarios:[screen]}));",
  "  }",
  "  assert.ok(display.fixed);",
  "});",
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
      assert.equal(seen.screens?.bundle.scenarios[0]?.status,"failed");
    }
  });
  await f.finish(true,undefined,()=>fs.writeFileSync(path.join(f.workspace,data),JSON.stringify({fixed:true,capture})));
  const check = await f.service.runReviewCommand({...f.op(),checkId:"test"});
  return {f,check};
}

test("U12.1 two independent screenshots are scoped to the active task, case, stage and attempt",async t => {
  const {f,check} = await run(t);
  assert.equal(check.status,"passed",check.reason ?? undefined);
  const index = f.store.reviews.scenarioEvidence("task")!;
  assert.equal(index.attemptId,f.current().attemptId);
  const {before,after,comparable} = index.checks[0]!;
  assert.ok(comparable && before && after);
  assert.equal(before.attemptId,null);
  assert.equal(after.attemptId,index.attemptId);
  const [first,last] = [before.scenarios[0]!,after.scenarios[0]!] as const;
  assert.equal(first.status,"failed"); assert.equal(last.status,"passed");
  assert.equal(first.caseId,last.caseId);
  assert.notEqual(first.imageId,last.imageId);
  assert(!JSON.stringify(index).includes("error.png"));
  assert(!JSON.stringify(index).includes(f.runs));
  const reader = openWorkbenchReadStore(f.store.file);
  const service = new TaskApplicationService({store:reader} as never,3,f.runs);
  const http = new WorkbenchHttpServer({service,health:()=>{throw Error("no probe");}});
  const port = await http.listen(0);
  try {
    const panel = service.readPanelTask("task");
    if (!panel.ok) assert.fail("Missing task");
    assert.deepEqual(panel.scenarioEvidence,index);
    const endpoint = "http://127.0.0.1:"+port+"/workbench/v1/panel/scenarios/"+last.imageId;
    const url = endpoint+"?taskId=task";
    const image = await fetch(url);
    assert.equal(image.headers.get("content-type"),"image/png");
    assert.equal(image.headers.get("cache-control"),"no-store");
    assert.equal(image.headers.get("x-content-type-options"),"nosniff");
    assert.deepEqual(Buffer.from(await image.arrayBuffer()),Buffer.from(png,"base64"));
    assert.equal((await fetch(endpoint+"?taskId=other")).status,404);
    assert.equal((await fetch(url+"&taskId=other")).status,400);
    assert.equal((await fetch(url,{method:"POST"})).status,405);
    assert.equal((await fetch(url,{headers:{origin:"https://untrusted.invalid"}})).status,403);
    const batch = f.checks(), review = f.review(batch);
    const hashes = batch.checks.find(c => c.checkId === "test")!.fileHashes;
    const names = Object.keys(hashes).filter(name => name.endsWith("error.png"));
    assert.equal(names.length,2);
    fs.writeFileSync(names[1]!,"<script>alert('unsafe')</script>");
    const unavailable = await fetch(url);
    assert.equal(unavailable.status,404);
    assert.doesNotMatch(await unavailable.text(),/unsafe|\.png|scenarios\.json/);
    const changed = f.store.reviews.scenarioEvidence("task")!.checks[0]!;
    assert(!changed.comparable);
    assert.equal(changed.after?.status,"checker_error");
    assert.deepEqual(changed.after?.scenarios,[]);
    assert.throws(()=>f.service.acceptReview({...f.op(),reviewId:review.reviewId}),{code:"REVIEW_STALE"});
  } finally { await http.close(); reader.close(); }
});

test("U12.1 a green command cannot silently drop a baseline screenshot",async t => {
  const {f,check} = await run(t,false);
  assert.equal(check.status,"unknown");
  const evidence = f.store.reviews.scenarioEvidence("task")!.checks[0]!;
  assert.equal(evidence.comparable,false);
  assert.equal(evidence.after?.scenarios.length,0);
  assert.match(evidence.after?.reason ?? "",/截图/);
  const review = f.review();
  assert.throws(()=>f.service.acceptReview({...f.op(),reviewId:review.reviewId}),{code:"CHECKS_REQUIRED"});
});
