import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { once } from "node:events";
import { TaskStore } from "../src/task-store.js";
import { buildIsolatedEnv } from "./support/isolated-env.js";

test("desktop host routes a single confirmed discard through its private channel only", { timeout: 90000 }, async t => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "wb-tree-host-")));
  const source = path.join(root, "source"), db = path.join(root, "tasks.sqlite");
  const store = new TaskStore(db);
  t.after(() => { store.close(); fs.rmSync(root, { force:true, recursive:true, maxRetries:3 }); });
  fs.mkdirSync(source);
  const git = (...args: string[]) => execFileSync("git", ["-C",source,"-c","user.name=Synthetic","-c","user.email=test@example.invalid",
    "-c","commit.gpgsign=false", ...args], { windowsHide: true, stdio: "pipe" });
  git("init", "-q");
  git("commit", "-qm", "initial", "--allow-empty");
  const {workspace} = store.worktrees.prepare("demo", source);
  fs.writeFileSync(path.join(workspace, "draft.txt"), "synthetic payload");
  const config = path.join(root,"config");
  fs.mkdirSync(config);
  const host = spawn(process.execPath, [path.resolve(import.meta.dirname,"../scripts/workbench-desktop-host.mjs")], {
    env: buildIsolatedEnv(root, { WORKBUDDY_DB_FILE: db, WORKBUDDY_CONFIG_DIR: config,
      WORKBUDDY_DESKTOP_DISPATCH_ENABLED:"1", WORKBUDDY_RUNS_DIR:path.join(root,"runs"),
      WORKBUDDY_DESKTOP_STATE_DIR:path.join(root,"state") }),
    windowsHide: true, stdio: ["pipe","pipe","pipe"]
  });
  const exit = once(host,"exit");
  const lines = createInterface({input:host.stdout})[Symbol.asyncIterator]();
  const read = async () => {
    const next = await lines.next();
    assert.equal(next.done, false, "desktop host ended before response");
    return JSON.parse(next.value!);
  };
  const send = async (method:string, parameters:object) => {
    const id = randomUUID();
    host.stdin.write(JSON.stringify({ id, method, parameters }) + "\n");
    for (;;) {
      const result = await read();
      if (result.id === id) return result;
      assert.equal(result.event, "desktop_notification");
      assert.doesNotMatch(JSON.stringify(result), /synthetic payload/);
    }
  };
  try {
    const ready = await read();
    assert.equal(ready.event, "desktop_host_ready");
    assert.equal(ready.worktrees, true);
    const url = "http://127.0.0.1:" + ready.port + "/workbench/";
    const panel = async () => (await (await fetch(url+"v1/panel/worktrees/demo")).json() as any).value;
    const {previewId} = await panel();
    const identity = {taskId:"demo", action:"discard", previewId};
    assert.equal((await fetch(url+"desktop/command", {method:"POST", body:JSON.stringify(identity)})).status,405);
    assert.equal((await send("worktree", identity)).ok, false);
    assert.equal((await send("worktree_commit", identity)).ok, false);
    const review = await send("worktree_review", identity);
    assert.equal(review.ok, true, JSON.stringify(review.error));
    assert.match(review.value.text,/draft.txt/);
    assert.ok(fs.existsSync(workspace));
    const commit = {...identity, confirmationId:review.value.confirmation.confirmationId};
    const result = await send("worktree_commit", commit);
    assert.equal(result.ok, true, JSON.stringify(result.error));
    assert.equal(result.value.stage,"closed");
    assert.doesNotMatch(JSON.stringify(result),/synthetic payload/);
    assert.equal((await send("worktree_commit",commit)).ok,false);
    assert.equal((await panel()).receipt.decision,"discard");
    assert.ok(!fs.existsSync(workspace));
    assert.ok(!fs.existsSync(path.join(source,"draft.txt")));
  } finally {
    host.stdin.end();
    const stop = setTimeout(() => host.kill(), 5000);
    await exit;
    clearTimeout(stop);
  }
});
