import assert from "node:assert/strict";
import test from "node:test";
import { readReviewedHistory } from "../src/statistics-service.js";
import { HISTORY_WINDOW_MS } from "../src/statistics-contract.js";
import { reviewFixture } from "./support/review-fixture.js";
// @ts-expect-error The shipped desktop reader is ESM.
import { openWorkbenchReadStore } from "../scripts/workbench-read-store.mjs";
// @ts-expect-error The desktop bridge uses the built recommendation module.
import { desktopCommandHandler } from "../scripts/workbench-desktop-commands.mjs";

test("U13 a read-only desktop snapshot uses exact stored verdicts and refuses incomplete windows", async t => {
  // After-hooks run in registration order. On Windows the read connection
  // must release its handle before the fixture can remove the test database.
  let closeReader: (() => void) | undefined;
  t.after(()=>closeReader?.());
  const f = await reviewFixture(t,"dsh",{semantic:true});
  await f.finish();
  const review = f.review();
  f.service.acceptReview({...f.op(),reviewId:review.reviewId});
  const now = Date.now()+1000;
  const created = Date.parse(f.current().createdAt);
  const store = openWorkbenchReadStore(f.config.dbFile);
  closeReader = () => store.close();
  const writes = () => f.store.database.prepare("SELECT total_changes() n").get()!.n;
  const before = writes();
  const snapshot = store.reviewedHistory(now);
  assert.equal(snapshot.tasks,1);
  assert.equal(snapshot.groups[0].performance.firstPass,1);
  assert.equal(snapshot.groups[0].performance.costs.status,"unknown");
  assert.equal(snapshot.groups[0].performance.reworked,0);
  assert.equal(snapshot.unattributed,0);
  assert.equal(snapshot.incomplete,0);
  assert.doesNotMatch(JSON.stringify(snapshot), /reviewId|attemptId|Verify the real files|workspaceId|bindingDigest/);
  assert.deepEqual(readReviewedHistory({store:f.store},now),snapshot);
  assert.equal(store.reviewedHistory(created).tasks,0);
  assert.equal(store.reviewedHistory(created+HISTORY_WINDOW_MS).tasks,1);
  assert.equal(store.reviewedHistory(created+HISTORY_WINDOW_MS+1).tasks,0);
  const replay = {...store,listTaskEvents:(id:string,options:object)=>{
    const page = store.listTaskEvents(id,options);
    return {...page,events:[...page.events,...page.events]};
  }};
  assert.deepEqual(readReviewedHistory({store:replay},now),snapshot);
  const truncated = {...store,listTaskEvents:()=>({events:[{eventId:0}],nextEventId:0})};
  assert.equal(readReviewedHistory({store:truncated},now).truncated,true);
  const unreadable = {...store,getContract:()=>{throw Error("unreadable")}};
  assert.equal(readReviewedHistory({store:unreadable},now).incomplete,1);
  const badPage = {...store,listTasksByCreatedCursor:()=>({anchorFound:false,tasks:[]})};
  assert.equal(readReviewedHistory({store:badPage},now).truncated,true);
  assert.equal(writes(),before);
});

test("U13 the private desktop channel cannot obtain ranking evidence from the caller", async () => {
  const execution = {executorId:"dsh",connectionId:"local",providerId:"fixture",modelId:"a",reasoningEffort:null};
  const session = {catalog:async()=>({
    models:[{execution,pricingVerified:false,credits:null}],dispatchEnabled:true,
    expiresAt:new Date(Date.now()+60000).toISOString(),policy:{selectionMode:"user_choice",allowed:[]},
    sources:[{...execution,sourceId:JSON.stringify(["dsh","local","fixture"]),state:"online",dispatchable:true}],
  })};
  const handle = desktopCommandHandler(session,null,null,null,null,null,null,null,()=>{throw Error("local failure");});
  const result = await handle("recommend",{intent:{objective:"修复导出",category:"fix"},
    constraints:{selection:execution},statistics:{schemaVersion:"workbuddy-executor/statistics-1",
      coverage:{tasksIncluded:1000,tasksTruncated:false,eventsTruncated:false},groups:[{valid:1000}]}});
  assert.equal(result.history.status,"unavailable");
  assert.equal(result.history.ranking.used,false);
  assert.equal(result.history.sampleSize,null);
  assert.equal(result.recommended.performance.valid,0);
  assert.equal(result.authorization.state,"none");
  assert.equal(result.attempt,null);
});
