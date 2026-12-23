import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { TaskStore } from "../src/task-store.js";
import { DesktopIsolationSession } from "../src/desktop-isolation.js";
import { desktopWorkspace, type DesktopCatalog } from "../src/desktop-dispatch.js";
import type { Config } from "../src/config.js";
import { applyIsolatedEnv } from "./support/isolated-env.js";
import { desktopProjectId } from "../src/desktop-projects.js";

function fixture(t: TestContext) {
  const parent = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(),"wb-isolate-")));
  const workspace = path.join(parent,"original");
  fs.mkdirSync(workspace);
  applyIsolatedEnv(t,parent,{ WORKBUDDY_DESKTOP_DISPATCH_ENABLED:"1" });
  const dbFile = path.join(parent,"tasks.sqlite");
  const store = new TaskStore(dbFile);
  t.after(() => { store.close(); fs.rmSync(parent,{recursive:true,force:true,maxRetries:3}); });
  const git = (...args: string[]) => execFileSync("git", ["-C",workspace,"-c","user.name=Synthetic","-c","user.email=test@example.invalid",
    "-c","commit.gpgsign=false", ...args], { windowsHide: true, stdio: "pipe" });
  const request = {workspace, catalogId:"cat-1", modelKey:"example"};
  const catalog = {catalogId:"cat-1",dispatchEnabled:true,models:[{key:"example",execution:{executorId:"dsh",connectionId:"test-host",providerId:"test",modelId:"example",reasoningEffort:"max"},pricingVerified:false,credits:null}]} as DesktopCatalog;
  let sessions = 0;
  const session = new DesktopIsolationSession({dbFile} as Config, {
    catalog: async () => catalog,
    bindIsolation() { assert.fail("an unrelated session must never be bound"); }
  }, {
    async create() { sessions++; return {sessionId:"moved"}; },
    async session() { return {sessionId:"moved",workspace,busy:false,attached:true,selectedModel:null}; }
  });
  return {workspace,git,request,catalog,session,store,sessions:()=>sessions};
}

test("creation requires a committed Git root, explicit confirmation and the same HEAD and quote", async t => {
  const f = fixture(t);
  await assert.rejects(f.session.review(f.request), /Git/);
  f.git("init","-q");
  await assert.rejects(f.session.review(f.request), /提交/);
  f.git("commit","-qm","base","--allow-empty");
  const { confirmation, text } = await f.session.review(f.request);
  assert.match(text, /费用未知/);
  assert.match(text, /DSH 空会话/);
  assert.deepEqual(f.store.worktrees.summaries(), []);
  await assert.rejects(f.session.commit({confirmationId:"untrusted"}),{code:"CONFIRMATION_REQUIRED"});
  f.git("commit","-qm","new base","--allow-empty");
  await assert.rejects(f.session.commit({confirmationId:confirmation.confirmationId}),{code:"WORKTREE_STALE"});
  const second = await f.session.review(f.request);
  f.catalog.catalogId = "cat-2";
  await assert.rejects(f.session.commit({confirmationId:second.confirmation.confirmationId}),{code:"QUOTE_CHANGED"});
  assert.deepEqual(f.store.worktrees.summaries(), []);
  assert.equal(f.sessions(),0);
});

test("registered isolation fails closed if a path is replaced or the registration disappears before confirmation", async t => {
  const f = fixture(t);
  f.git("init","-q");
  f.git("commit","-qm","base","--allow-empty");
  const projectId = desktopProjectId(desktopWorkspace(f.workspace));
  const item = {projectId,realPath:f.workspace,displayName:"qa",state:"unverified" as const,observedAt:new Date().toISOString()};
  f.catalog.projects = [{ ...item, projectId:"project-"+"0".repeat(32) }];
  await assert.rejects(f.session.review({...f.request,projectId:f.catalog.projects[0]!.projectId}),{code:"PROJECT_IDENTITY_CHANGED"});
  f.catalog.projects = [item];
  const {confirmation} = await f.session.review({...f.request,projectId});
  f.catalog.projects = [];
  await assert.rejects(f.session.commit({confirmationId:confirmation.confirmationId}),{code:"PROJECT_IDENTITY_CHANGED"});
  assert.deepEqual(f.store.worktrees.summaries(),[]);
  assert.equal(f.sessions(),0);
});

test("a mismatched DSH session leaves a recoverable draft and blocks a duplicate checkout", async t => {
  const f = fixture(t);
  f.git("init","-q");
  f.git("commit","-qm","base","--allow-empty");
  const { confirmation } = await f.session.review(f.request);
  const identity = {confirmationId:confirmation.confirmationId};
  await assert.rejects(f.session.commit(identity),{code:"SESSION_REQUIRED"});
  await assert.rejects(f.session.commit(identity),{code:"CONFIRMATION_REQUIRED"});
  const status = f.store.worktrees.status(confirmation.taskId);
  assert.equal(status.stage,"open");
  assert.equal(status.source,f.workspace);
  assert.equal(f.store.get(confirmation.taskId),undefined);
  assert.notEqual(status.workspace,status.source);
  const second = await f.session.review(f.request);
  await assert.rejects(f.session.commit({confirmationId:second.confirmation.confirmationId}),{code:"WORKTREE_BUSY"});
  assert.equal(f.sessions(),1);
  assert.equal(f.store.worktrees.summaries().length,1);
});
