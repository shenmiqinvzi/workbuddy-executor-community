import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { AdmissionError } from "../src/collaboration.js";
import { desktopProjectId, resolveDesktopProject } from "../src/desktop-projects.js";
import { verifyStageVisibility } from "../src/stage-visibility.js";
import { TaskStore } from "../src/task-store.js";
import { reviewFixture } from "./support/review-fixture.js";

const sha = (value: string) => createHash("sha256").update(value).digest("hex");
function identity(directory: string) {
  const result = resolveDesktopProject(directory);
  assert(result.ok);
  return desktopProjectId(result.identity);
}
function git(directory: string, ...args: string[]) {
  return execFileSync("git", ["--no-optional-locks","-C",directory,
    "-c","user.name=Fixture","-c","user.email=fixture@example.invalid","-c","commit.gpgsign=false",
    "-c","core.hooksPath=/dev/null","-c","core.autocrlf=false",...args],
    {encoding:"utf8",windowsHide:true,stdio:"pipe"}).trimEnd();
}
function setup(t: TestContext) {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(),"stage-visibility-")));
  const workspace = path.join(home,"project");
  fs.mkdirSync(workspace);
  const store = new TaskStore(path.join(home,"tasks.sqlite"));
  t.after(() => { store.close(); fs.rmSync(home,{recursive:true,force:true,maxRetries:3}); });
  fs.writeFileSync(path.join(workspace,"input.txt"),"input");
  return { home,workspace,store,projectId:identity(workspace),files:{"input.txt":sha("input")} };
}

test("U8.4 adopted changes are visible for direct inspection, and only a new committed baseline unlocks isolation", async t => {
  const f = await reviewFixture(t,"dsh",{isolated:true});
  const name = "src/reminder.js", content = "export const threshold = 48;";
  const input = {workspace:f.original,projectId:identity(f.original),files:{[name]:sha(content)}};
  const verify = (isolationId?: string) => verifyStageVisibility(f.store,{...input,isolationId});
  const before = git(f.original,"rev-parse","HEAD");
  const existing = fs.readFileSync(path.join(f.original,"src/input.js"));
  await f.finish(true,undefined,()=>fs.writeFileSync(path.join(f.workspace,name),content));
  const review = f.review();
  f.service.acceptReview({...f.op(),reviewId:review.reviewId});
  assert.throws(()=>verify(),{code:"STAGE_FILES_PENDING"});
  assert.throws(()=>verify("task"),{code:"STAGE_TARGET_INVALID"});
  const receipt = f.store.worktrees.finish("task","adopt",f.store.worktrees.preview("task").previewId);
  assert.equal(receipt.cleanupPending,false);
  assert.deepEqual(verify(),{workspace:f.original,identity:input.projectId,base:null});
  assert.equal(git(f.original,"rev-parse","HEAD"),before);

  const old = f.store.worktrees.prepare("frontend-before",f.original);
  assert.throws(()=>verify(old.taskId),{code:"STAGE_BASELINE_PENDING"});
  fs.writeFileSync(path.join(old.workspace,name),content);
  assert.throws(()=>verify(old.taskId),{code:"STAGE_BASELINE_PENDING"});
  git(old.workspace,"add","--",name);
  assert.throws(()=>verify(old.taskId),{code:"STAGE_BASELINE_PENDING"});
  assert.equal(git(f.original,"rev-parse","HEAD"),before);
  const discard = f.store.worktrees.preview(old.taskId);
  f.store.worktrees.finish(old.taskId,"discard",discard.previewId);
  assert.throws(()=>verify(old.taskId),{code:"STAGE_TARGET_INVALID"});

  // Only the test fixture prepares a new baseline. Visibility never stages or commits.
  git(f.original,"add","--",name);
  git(f.original,"commit","-qm","Include adopted reminder");
  const after = git(f.original,"rev-parse","HEAD");
  assert.notEqual(after,before);
  const fresh = f.store.worktrees.prepare("frontend-after",f.original);
  const snapshot = () => [
    f.store.database.prepare("SELECT total_changes() AS n").get(), f.store.worktrees.status(fresh.taskId),
    git(f.original,"rev-parse","HEAD"),git(f.original,"status","--porcelain"),
    git(fresh.workspace,"status","--porcelain"),fs.readFileSync(path.join(f.original,".git/index")),
    fs.readFileSync(path.join(fresh.workspace,name)),f.current(),
  ];
  const original = snapshot();
  assert.deepEqual(verify(fresh.taskId),{workspace:fresh.workspace,identity:identity(fresh.workspace),base:after});
  assert.deepEqual(snapshot(),original);
  assert.deepEqual(fs.readFileSync(path.join(f.original,"src/input.js")),existing);
  fs.writeFileSync(path.join(fresh.workspace,name),"changed after checkout");
  assert.throws(()=>verify(fresh.taskId),{code:"STAGE_FILES_PENDING"});
  fs.unlinkSync(path.join(fresh.workspace,name));
  assert.throws(()=>verify(fresh.taskId),{code:"STAGE_FILES_PENDING"});
});

test("U8.4 replacing an older tracked file in a worktree cannot satisfy a new digest", t => {
  const {workspace,store,projectId,files,home} = setup(t);
  git(workspace,"init","-q"); git(workspace,"add","input.txt"); git(workspace,"commit","-qm","Initial");
  const tree = store.worktrees.prepare("isolate",workspace);
  const input = {workspace,projectId,files,isolationId:tree.taskId};
  const other = path.join(home,"other");
  fs.mkdirSync(other);
  assert.throws(()=>verifyStageVisibility(store,{...input,workspace:other,projectId:identity(other)}),{code:"STAGE_TARGET_INVALID"});
  assert.throws(()=>verifyStageVisibility(store,{workspace:tree.workspace,projectId:identity(tree.workspace),files}),{code:"STAGE_TARGET_INVALID"});
  fs.writeFileSync(path.join(tree.workspace,"input.txt"),"new");
  assert.throws(()=>verifyStageVisibility(store,{...input,files:{"input.txt":sha("new")}}),{code:"STAGE_BASELINE_PENDING"});
  fs.writeFileSync(path.join(tree.workspace,"input.txt"),"input");
  git(workspace,"commit","--allow-empty","-qm","New source baseline");
  assert.throws(()=>verifyStageVisibility(store,input),{code:"STAGE_BASELINE_PENDING"});
  store.database.prepare("UPDATE task_worktrees SET checksum=? WHERE task_id=?").run("bad",tree.taskId);
  assert.throws(()=>verifyStageVisibility(store,input),{code:"STAGE_TARGET_INVALID"});
});

test("U8.4 direct reads require a verified identity and ordinary, bounded, project-relative files", t => {
  const {home,workspace,store,projectId,files} = setup(t);
  const input = {workspace,projectId,files};
  const other = path.join(home,"other"); fs.mkdirSync(other);
  const note = path.join(other,"private.txt"); fs.writeFileSync(note,"input");
  fs.symlinkSync(other,path.join(workspace,"link"),process.platform==="win32" ? "junction" : "dir");
  fs.linkSync(note,path.join(workspace,"hard"));
  fs.writeFileSync(path.join(workspace,".env"),"input");
  assert.throws(()=>verifyStageVisibility(store,{...input,projectId:identity(other)}),{code:"STAGE_TARGET_INVALID"});
  assert.throws(()=>verifyStageVisibility(store,{...input,isolationId:""}),{code:"STAGE_TARGET_INVALID"});
  assert.throws(()=>verifyStageVisibility(store,{...input,isolationId:"missing"}),{code:"STAGE_TARGET_INVALID"});
  const bad = (files:Record<string,string>) => assert.throws(()=>verifyStageVisibility(store,{...input,files}),
    (error:unknown) => error instanceof AdmissionError && error.code==="STAGE_TARGET_INVALID" &&
      !error.message.includes(workspace) && !error.message.includes("private.txt"));
  for (const key of [note,"../other/private.txt","link/private.txt","hard",".env",".git/config","./input.txt","input.txt:ads"])
    bad({[key]:sha("input")});
  bad({"input.txt":"malformed"});
  bad({"input.txt":sha("input"),"INPUT.TXT":sha("input")});
  let accessed = false;
  bad(Object.defineProperty({},"input.txt",{get(){ accessed = true; return sha("input"); },enumerable:true}));
  assert.equal(accessed,false);
  assert.throws(()=>verifyStageVisibility(store,{...input,files:{"missing.txt":sha("input")}}),{code:"STAGE_FILES_PENDING"});
  assert.equal(fs.readFileSync(note,"utf8"),"input");
});
