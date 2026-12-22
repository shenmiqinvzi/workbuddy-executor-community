import test from "node:test";import assert from "node:assert/strict";import fs from "node:fs";import os from "node:os";import path from "node:path";import { DatabaseSync } from "node:sqlite";
import type { Config } from "../src/config.js";import { TaskStore } from "../src/task-store.js";import { TaskCoordinator } from "../src/coordinator.js";import { WorkBuddyClient } from "../src/workbuddy-client.js";import { TaskApplicationService } from "../src/task-application-service.js";import { WorkbenchHttpServer,workbenchHealth } from "../src/workbench-http.js";import { operationDigest } from "../src/operation-admission.js";import { DesktopDispatchJournal } from "../src/desktop-dispatch-journal.js";import type { DesktopDraft } from "../src/desktop-dispatch.js";
test("T7B capability discovery over HTTP stays non-privileged and native command writes are unavailable",async t=>{const f=await fixture(t);const before=f.db.prepare("PRAGMA data_version").get();const response=await fetch(f.base+"/workbench/desktop/capabilities");assert.equal(response.status,200);assert.equal(((await response.json()) as any).value.available,false);for(const route of ["/workbench/desktop/capabilities","/workbench/desktop/command"]){assert.equal((await fetch(f.base+route,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({action:"dispatch",parameters:{}})})).status,405);}for(const route of ["/workbench/dispatch.mjs","/workbench/dispatch.css"])assert.equal((await fetch(f.base+route)).status,200);assert.deepEqual(f.db.prepare("PRAGMA data_version").get(),before);});
async function fixture(t:{after:(fn:()=>unknown)=>void}){
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),"wb-panel-")),config={backend:"desktop-queue",dbFile:path.join(dir,"tasks.sqlite"),runsDir:path.join(dir,"runs"),apiBaseUrl:"http://127.0.0.1:1",requestTimeoutMs:1000,workbuddyConfigDir:path.join(dir,"no-native"),serviceConfigFile:path.join(dir,"no-service.json")} as Config;
 const store=new TaskStore(config.dbFile),client=new WorkBuddyClient(config),coordinator=new TaskCoordinator(config,store,client),service=new TaskApplicationService(coordinator,1,config.runsDir!,undefined,taskId=>new DesktopDispatchJournal(path.join(dir,"dispatch","requests.sqlite")).leaseByTask(taskId));
 const fixtureDir=dir;
 Object.assign(coordinator,{sync:()=>{throw Error("Read must not sync")},send:()=>{throw Error("Read must not dispatch")},executionStatus:()=>{throw Error("Read must not probe native state")}});
 store.createOrGet({taskId:"panel-task",messageId:"synthetic",objective:"<img src=x onerror=alert(1)>",state:"queued",createdAt:"2026-10-29T00:00:00Z",workspace:"synthetic/workspace"});
 const server=new WorkbenchHttpServer({service,health:()=>workbenchHealth({runtime:{release:"synthetic",packageVersion:"0.0.0",startedAt:"2026-10-29T00:00:00Z"}})}),port=await server.listen(0),db=new DatabaseSync(config.dbFile);
 t.after(async()=>{db.close();await server.close();store.close();fs.rmSync(dir,{recursive:true,force:true})});return{store,db,service,dir:fixtureDir,base:`http://127.0.0.1:${port}`};
}
test("T7A real HTTP panel reads stored facts without writes, sync or title invention",async t=>{const f=await fixture(t),before=f.store.get("panel-task"),version=f.db.prepare("PRAGMA data_version").get();for(let i=0;i<2;i++){const list=await fetch(f.base+"/workbench/v1/panel/tasks?limit=1").then(r=>r.json()) as any;assert.equal(list.schemaVersion,"workbuddy-executor/panel-1");assert.equal(list.tasks.length,1);assert.equal(list.tasks[0].presentation.title,null);assert.equal(list.tasks[0].view.title,null);const detail=await fetch(f.base+"/workbench/v1/panel/tasks/panel-task").then(r=>r.json()) as any;assert.equal(detail.presentation.objective,"<img src=x onerror=alert(1)>");assert.deepEqual(detail.reviews,[]);assert.equal(detail.reviewMeaning,"stored_acceptance_snapshot")}assert.deepEqual(f.store.get("panel-task"),before);assert.deepEqual(f.db.prepare("PRAGMA data_version").get(),version)});
test("T7A saved review mapping is read-only and limits file evidence to counts",async t=>{const f=await fixture(t),review={reviewId:"synthetic-review",taskId:"panel-task",attemptId:"historical",createdAt:"2026-10-29T00:00:00Z",basisRevision:"a",committedRevision:"b",runtimeSource:"desktop_queue",note:"Synthetic review fixture",supersedesReviewId:null,correction:null,checks:[{id:"synthetic-check",checkId:"$scope",kind:"scope",status:"unknown",actor:"program",checkedAt:"2026-10-29T00:00:00Z",note:"Missing data",evidenceRefs:[],fileHashes:{"private/account/path":"synthetic"}}]};f.db.prepare("INSERT INTO task_review_records VALUES(?,?,?,?,?)").run(review.reviewId,"panel-task","review",operationDigest(review),JSON.stringify(review));const version=f.db.prepare("PRAGMA data_version").get(),response=await fetch(f.base+"/workbench/v1/panel/tasks/panel-task"),body=await response.json() as any;assert.equal(response.status,200);assert.equal(body.reviews[0].checks[0].checkedFileCount,1);assert.equal(JSON.stringify(body).includes("private/account/path"),false);assert.equal(body.reviews[0].checks[0].status,"unknown");assert.deepEqual(f.db.prepare("PRAGMA data_version").get(),version)});
test("T7A review corruption remains unavailable and a concurrent revision is rejected",async t=>{const f=await fixture(t);f.db.prepare("INSERT INTO task_review_records VALUES(?,?,?,?,?)").run("bad-review","panel-task","review","incorrect","{}");assert.equal((await fetch(f.base+"/workbench/v1/panel/tasks/panel-task")).status,503);f.store.reviews.list=()=>{f.store.update("panel-task",{blockingReason:"concurrent change"});return[]};const response=await fetch(f.base+"/workbench/v1/panel/tasks/panel-task");assert.equal(response.status,503);assert.equal(((await response.json()) as any).error.code,"READ_CONFLICT")});
test("T7A static allowlist, CSP, loopback and GET-only access keep writes closed",async t=>{const f=await fixture(t);const page=await fetch(f.base+"/workbench/");assert.equal(page.status,200);assert.match(page.headers.get("content-security-policy")!,/connect-src 'self'/);assert.match(page.headers.get("content-security-policy")!,/frame-ancestors 'none'/);assert.match(await page.text(),/lang="zh-CN"/);for(const route of ["/workbench/v1/panel/tasks","/workbench/v1/panel/tasks/panel-task","/workbench/app.mjs","/workbench/"]){assert.equal((await fetch(f.base+route,{method:"POST"})).status,405)}assert.equal((await fetch(f.base+"/workbench/v1/panel/tasks",{headers:{origin:"https://untrusted.example"}})).status,403);assert.equal((await fetch(f.base+"/workbench/fonts/plex-sans.woff2")).status,200);assert.equal((await fetch(f.base+"/workbench/../package.json")).status,404);assert.equal((await fetch(f.base+"/workbench/v1/panel/tasks/no-such-task")).status,404);assert.equal((await fetch(f.base+"/workbench/v1/panel/tasks?limit=101")).status,400);assert.equal((await fetch(f.base+"/workbench/v1/panel/tasks/%E0%A4%A")).status,400);assert.equal((await fetch(f.base+"/workbench/",{method:"HEAD"})).status,200);assert.equal(await (await fetch(f.base+"/workbench/",{method:"HEAD"})).text(),"")});
test("R12 dispatch-lease evidence reaches the panel view and derivation flags orphans",async t=>{
 const f=await fixture(t),journalFile=path.join(f.dir,"dispatch","requests.sqlite"),journal=new DesktopDispatchJournal(journalFile);
 // A dead owner (ESRCH pid) with a dispatching row is the R12 orphan shape.
 const draft:DesktopDraft={draftId:"f1e2d3c4-b5a6-4c7d-8e9f-0a1b2c3d4e5f",taskId:"panel-task",operationId:"panel-op-0000-0000",contract:{title:"Panel lease fixture",objective:"fixture",model:"synthetic-model",scope:{allowedChanges:[],permittedMetadata:[]},execution:{executorId:"workbuddy",connectionId:"fixture",providerId:"fixture",modelId:"synthetic-model",reasoningEffort:null},checks:[],maxAttempts:1,timeoutSeconds:600} as never,workspace:"synthetic/workspace",quote:{credits:null,pricingVerified:false},expiresAt:new Date(Date.now()+60000).toISOString(),policyVersion:"synthetic"};
 journal.enqueue(draft);
 assert.equal(journal.leaseByTask("panel-task")!.state,"launch_requested");
 journal.claim(draft.draftId,{pid:-1,startedAt:new Date().toISOString()});
 journal.finish(draft.draftId,"outcome_unknown","OUTCOME_UNKNOWN","Owner process exited");
 const detail=await fetch(f.base+"/workbench/v1/panel/tasks/panel-task").then(r=>r.json()) as any;
 // outcome_unknown is no longer a pending state, so the settlement reads
 // lease_unavailable rather than abandoned; runOrphaned stays undefined.
 assert.equal(detail.view.dispatchLease.settlement,"lease_unavailable");
 assert.equal(detail.view.dispatchLease.ownerPid,-1);
 assert.equal(detail.view.runOrphaned,false);
 // Keep the row in a pending state to exercise the true orphan derivation:
 // reset to launch_requested so the second claim re-enters dispatching.
 const raw=new DatabaseSync(journalFile);raw.prepare("UPDATE desktop_dispatch_requests SET state='launch_requested',owner_pid=NULL,owner_started_at=NULL,claimed_at=NULL,heartbeat_at=NULL WHERE request_id=?").run(draft.draftId);raw.close();
 journal.claim(draft.draftId,{pid:-1,startedAt:new Date().toISOString()});
 const orphaned=await fetch(f.base+"/workbench/v1/panel/tasks/panel-task").then(r=>r.json()) as any;
 assert.equal(orphaned.view.dispatchLease.settlement,"abandoned");
 assert.equal(orphaned.view.dispatchLease.reason,"owner_exited");
 assert.equal(orphaned.view.runOrphaned,true);
 // The list view carries the same evidence without reading reviews.
 const list=await fetch(f.base+"/workbench/v1/panel/tasks?limit=5").then(r=>r.json()) as any;
 const entry=list.tasks.find((task:any)=>task.taskId==="panel-task");
 assert.equal(entry.view.runOrphaned,true);
});

test("recent panel route returns recorded tasks and serves the refresh module", async t => {
 const f = await fixture(t), before = f.db.prepare("PRAGMA data_version").get();
 const response = await fetch(f.base + "/workbench/v1/panel/tasks?limit=50&recent=1");
 const body = await response.json() as any;
 assert.equal(response.status, 200); assert.equal(body.tasks.at(-1).taskId, "panel-task");
 assert.equal((await fetch(f.base + "/workbench/auto-refresh.mjs")).status, 200);
 assert.deepEqual(f.db.prepare("PRAGMA data_version").get(), before);
});
