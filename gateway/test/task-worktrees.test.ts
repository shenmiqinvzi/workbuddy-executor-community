import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";
import { TaskStore } from "../src/task-store.js";
import { reviewFixture } from "./support/review-fixture.js";

function git(root: string, ...args: string[]) {
  return execFileSync("git", ["--no-optional-locks", "-c", "user.name=Synthetic", "-c", "user.email=fixture@example.invalid",
    "-c", "commit.gpgsign=false", "-C", root, ...args], { encoding: "utf8", windowsHide: true, stdio: "pipe" });
}

function fixture(t: { after(fn: () => void): void }) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "wb-tree-test-")));
  const root = path.join(dir, "original 项目");
  fs.mkdirSync(root);
  git(root, "init", "-q");
  git(root, "config", "core.autocrlf", "false");
  fs.writeFileSync(path.join(root, ".gitignore"), "private.txt\n");
  fs.writeFileSync(path.join(root, "a.txt"), "base\n");
  fs.writeFileSync(path.join(root, "b.txt"), "second\n");
  git(root, "add", ".");
  git(root, "commit", "-qm", "base");
  const db = path.join(dir, "state.sqlite");
  const store = new TaskStore(db);
  t.after(() => { store.close(); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); });
  return { root, store, db, trees: store.worktrees };
}

test("discard after reconnect preserves staged, unstaged, untracked, ignored and binary source bytes", t => {
  const { root, db, trees, store } = fixture(t);
  fs.writeFileSync(path.join(root, "a.txt"), "staged\n");
  git(root, "add", "a.txt");
  fs.writeFileSync(path.join(root, "a.txt"), "local\n");
  fs.writeFileSync(path.join(root, "private.txt"), "ignored\n");
  fs.writeFileSync(path.join(root, "new.js"), Buffer.from([0, 97, 200]));
  const snapshot = () => [git(root, "rev-parse", "HEAD"), git(root, "status", "--porcelain=v1", "-z"),
    fs.readFileSync(path.join(root, ".git", "index")), ...["a.txt", "b.txt", "private.txt", "new.js"].map(name => fs.readFileSync(path.join(root, name)))];
  const baseline = snapshot();
  const created = trees.prepare("one", root);
  const { workspace } = created;
  assert.deepEqual(trees.prepare("one", root), created);
  assert.equal(fs.readFileSync(path.join(workspace, "a.txt"), "utf8"), "base\n");
  assert.equal(fs.existsSync(path.join(workspace, "private.txt")), false);
  assert.throws(() => trees.prepare("two", root), { code: "WORKTREE_BUSY" });
  assert.throws(() => store.createOrGet({ taskId: "one", workspace: root, state: "queued", messageId: "m", objective: "wrong" }), { code: "WORKTREE_BINDING" });
  assert.throws(() => store.createOrGet({ taskId: "another", workspace, state: "queued", messageId: "m", objective: "wrong" }), { code: "WORKTREE_BINDING" });
  fs.writeFileSync(path.join(workspace, "a.txt"), "from worker\n");
  fs.unlinkSync(path.join(workspace, "b.txt"));
  fs.writeFileSync(path.join(workspace, "new.js"), "candidate\n");
  const preview = trees.preview("one");
  assert.match(preview.diff, /\+from worker/);
  assert.match(preview.diff, /\+candidate/);
  assert.match(preview.diff, /-second/);
  assert.deepEqual(preview.conflicts, ["a.txt", "new.js"]);
  assert.equal(preview.canAdopt, false);
  assert.throws(() => trees.finish("one", "adopt", preview.previewId), { code: "WORKTREE_CONFLICT" });
  assert.deepEqual(snapshot(), baseline);
  const reopened = new TaskStore(db);
  try {
    const receipt = reopened.worktrees.finish("one", "discard", preview.previewId);
    assert.equal(receipt.decision, "discard");
    assert.deepEqual(trees.finish("one", "discard", preview.previewId), receipt);
    assert.equal(trees.status("one").stage, "closed");
    assert.equal(fs.existsSync(workspace), false);
    assert.equal(git(root, "worktree", "list", "--porcelain").match(/^worktree /gm)?.length, 1);
    assert.deepEqual(snapshot(), baseline);
  } finally { reopened.close(); }
});

test("preview is content-bound, ignored files cannot disappear on an old approval, and a task must be closed", t => {
  const { root, trees, store } = fixture(t);
  const { workspace } = trees.prepare("pending", root);
  fs.writeFileSync(path.join(workspace, "b.txt"), "candidate\n");
  const preview = trees.preview("pending");
  assert.equal(preview.adoptionBlocker, "WORKTREE_REVIEW_REQUIRED");
  assert.throws(() => trees.finish("pending", "adopt", preview.previewId), { code: "WORKTREE_REVIEW_REQUIRED" });
  fs.writeFileSync(path.join(workspace, "private.txt"), "new ignored data\n");
  assert.throws(() => trees.finish("pending", "discard", preview.previewId), { code: "WORKTREE_STALE" });
  assert.equal(fs.existsSync(path.join(workspace, "private.txt")), true);
  store.createOrGet({ taskId: "pending", state: "working", messageId: "test", workspace, objective: "synthetic" });
  const active = trees.preview("pending");
  assert.equal(active.canDiscard, false);
  assert.throws(() => trees.finish("pending", "discard", active.previewId), { code: "WORKTREE_ACTIVE" });
  assert.equal(fs.readFileSync(path.join(root, "b.txt"), "utf8"), "second\n");
});

test("replaced worktree or damaged binding can never redirect discard", t => {
  const { root, trees, store } = fixture(t);
  const { workspace } = trees.prepare("bound", root);
  const preview = trees.preview("bound");
  fs.renameSync(workspace, workspace + "-original");
  fs.mkdirSync(workspace);
  fs.writeFileSync(path.join(workspace, "keep.txt"), "keep");
  assert.throws(() => trees.finish("bound", "discard", preview.previewId), { code: "WORKTREE_IDENTITY" });
  store.database.prepare("UPDATE task_worktrees SET workspace=?").run(root);
  assert.throws(() => trees.finish("bound", "discard", preview.previewId), { code: "WORKTREE_IDENTITY" });
  assert.equal(fs.readFileSync(path.join(workspace, "keep.txt"), "utf8"), "keep");
  assert.equal(fs.readFileSync(path.join(root, "a.txt"), "utf8"), "base\n");
});

test("cleanup retry handles Git unregistering the worktree before Windows releases its empty directory", t => {
  const { root, trees, db } = fixture(t);
  const { workspace } = trees.prepare("interrupted", root);
  const { previewId } = trees.preview("interrupted");
  git(root, "worktree", "lock", workspace);
  const pending = trees.finish("interrupted", "discard", previewId);
  assert.equal(pending.cleanupPending, true);
  git(root, "worktree", "unlock", workspace);
  // Reproduce the partial removal without relying on OS-specific file locks.
  // Preserve the directory identity, and simulate Git releasing its records.
  const backup = workspace + "-backup";
  fs.mkdirSync(backup);
  for (const name of fs.readdirSync(workspace)) fs.renameSync(path.join(workspace, name), path.join(backup, name));
  const retry = () => trees.finish("interrupted", "discard", previewId);
  assert.equal(retry().cleanupCode, "WORKTREE_REGISTERED", "registration still present");
  fs.renameSync(workspace, workspace + "-old");
  git(root, "worktree", "prune", "--expire=now");
  fs.mkdirSync(workspace);
  assert.equal(retry().cleanupCode, "WORKTREE_IDENTITY", "different empty directory must survive");
  fs.renameSync(workspace, workspace + "-other");
  fs.renameSync(workspace + "-old", workspace);
  fs.writeFileSync(path.join(workspace, "keep.txt"), "new user content");
  assert.equal(retry().cleanupCode, "WORKTREE_STALE");
  assert.equal(trees.status("interrupted").receipt?.cleanupCode, "WORKTREE_STALE");
  assert.equal(fs.readFileSync(path.join(workspace, "keep.txt"), "utf8"), "new user content");
  fs.renameSync(path.join(workspace, "keep.txt"), path.join(backup, "keep.txt"));
  const reopened = new TaskStore(db);
  try {
    const done = reopened.worktrees.finish("interrupted", "discard", previewId);
    assert.equal(done.cleanupPending, false);
    assert.equal(done.cleanupCode, undefined);
    assert.equal(done.resolvedAt, pending.resolvedAt);
    assert.equal(fs.existsSync(workspace), false);
    assert.equal(fs.existsSync(workspace + "-other"), true);
    assert.deepEqual(retry(), done);
  } finally { reopened.close(); }
});

test("a completed Git removal is reconciled after a crash before the final database update", t => {
  const { root, trees } = fixture(t);
  const { workspace } = trees.prepare("gone", root);
  const { previewId } = trees.preview("gone");
  git(root, "worktree", "lock", workspace);
  assert.equal(trees.finish("gone", "discard", previewId).cleanupPending, true);
  git(root, "worktree", "unlock", workspace);
  git(root, "worktree", "remove", workspace);
  assert.equal(trees.finish("gone", "discard", previewId).cleanupPending, false);
  assert.equal(trees.status("gone").stage, "closed");
});

test("accepted WorkBuddy delta requires explicit adoption and preserves unrelated index and work files", async t => {
  const f = await reviewFixture(t, "workbuddy", { isolated: true });
  const { worktrees } = f.store;
  const output = path.join(f.workspace, "src", "结果.js");
  const destination = path.join(f.original, "src", "结果.js");
  const existing = path.join(f.original, "src", "input.js");
  const old = fs.readFileSync(existing);
  git(f.original, "add", "src/input.js");
  const index = fs.readFileSync(path.join(f.original, ".git", "index"));
  await f.finish(true, undefined, () => {
    fs.writeFileSync(output, "export const result = 42;\n");
    fs.writeFileSync(path.join(f.workspace, "src", "change.js"), "changed\n");
    fs.unlinkSync(path.join(f.workspace, "src", "remove.js"));
  });
  const review = f.review();
  f.service.acceptReview({ ...f.op(), reviewId: review.reviewId });
  assert.equal(fs.existsSync(destination), false);
  const preview = worktrees.preview("task");
  assert.equal(preview.canAdopt, true, JSON.stringify(preview));
  assert.match(preview.diff, /\+export const result = 42/);
  assert.equal(preview.changes.length, 3);
  git(f.original, "worktree", "lock", f.workspace);
  const pending = worktrees.finish("task", "adopt", preview.previewId);
  assert.equal(pending.cleanupPending, true);
  assert.equal(worktrees.status("task").stage, "cleanup");
  assert.equal(fs.existsSync(path.join(f.original, "src", "remove.js")), false);
  assert.match(fs.readFileSync(path.join(f.original, "src", "change.js"), "utf8"), /^changed/);
  fs.writeFileSync(path.join(f.original, "src", "change.js"), "user edited after adoption\n");
  git(f.original, "worktree", "unlock", f.workspace);
  const resumed = f.restart().worktrees;
  const receipt = resumed.finish("task", "adopt", preview.previewId);
  assert.equal(receipt.cleanupPending, false);
  assert.equal(receipt.resolvedAt, pending.resolvedAt);
  assert.match(fs.readFileSync(path.join(f.original, "src", "change.js"), "utf8"), /user edited after adoption/);
  assert.deepEqual(resumed.finish("task", "adopt", preview.previewId), receipt);
  assert.equal(fs.existsSync(f.workspace), false);
  assert.match(fs.readFileSync(destination, "utf8"), /result = 42/);
  assert.deepEqual(fs.readFileSync(existing), old);
  assert.deepEqual(fs.readFileSync(path.join(f.original, ".git", "index")), index);
  assert.throws(() => resumed.finish("task", "discard", preview.previewId), { code: "WORKTREE_NOT_OPEN" });
});

test("DSH cannot overwrite new source changes or import edits made after independent review", async t => {
  const f = await reviewFixture(t, "dsh", { isolated: true });
  const { worktrees } = f.store;
  const target = path.join(f.original, "src", "output.js"), candidate = path.join(f.workspace, "src", "output.js");
  fs.writeFileSync(candidate, "result = 42\n");
  await f.finish();
  const review = f.review();
  f.service.acceptReview({ ...f.op(), reviewId: review.reviewId });
  const preview = worktrees.preview("task");
  assert.equal(preview.canAdopt, true, JSON.stringify(preview));
  fs.writeFileSync(target, "user started editing\n");
  assert.throws(() => worktrees.finish("task", "adopt", preview.previewId), { code: "WORKTREE_STALE" });
  assert.deepEqual(worktrees.preview("task").conflicts, ["src/output.js"]);
  fs.renameSync(target, target + ".saved");
  fs.writeFileSync(candidate, "unreviewed\n");
  const stale = worktrees.preview("task");
  assert.equal(stale.adoptionBlocker, "SCOPE_EVIDENCE_STALE");
  assert.throws(() => worktrees.finish("task", "adopt", stale.previewId), { code: "SCOPE_EVIDENCE_STALE" });
  worktrees.finish("task", "discard", stale.previewId);
  assert.equal(fs.readFileSync(target + ".saved", "utf8"), "user started editing\n");
  assert.equal(fs.existsSync(target), false);
});

test("a changed original branch, binary or staged isolation cannot silently enter the source", t => {
  const { root, trees } = fixture(t);
  const { workspace } = trees.prepare("conflict", root);
  git(root, "switch", "-qc", "another");
  fs.writeFileSync(path.join(workspace, "binary.dat"), Buffer.from([0, 64, 250]));
  git(workspace, "add", "binary.dat");
  const preview = trees.preview("conflict");
  assert.deepEqual(preview.conflicts, ["SOURCE_HEAD_CHANGED", "ISOLATED_INDEX_CHANGED", "INCOMPLETE_TEXT_DIFF"]);
  assert.equal(preview.canAdopt, false);
  assert.equal(preview.diff, "");
  assert.equal(trees.finish("conflict", "discard", preview.previewId).cleanupPending, false);
  assert.equal(git(root, "branch", "--show-current").trim(), "another");
  assert.equal(fs.existsSync(path.join(root, "binary.dat")), false);
});

test("public MCP tools survive reconnect and require the exact preview without preparing a model", { timeout: 120_000 }, async t => {
  const { root, db } = fixture(t);
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { StdioClientTransport } = await import("@modelcontextprotocol/sdk/client/stdio.js");
  const gateway = path.resolve(import.meta.dirname, ".."), dir = path.dirname(db);
  const profile = path.join(dir, "absent-profile");
  const env = Object.fromEntries(Object.entries(process.env).filter(([k, v]) => v && !/^(WORKBUDDY|DSH)_/.test(k))) as Record<string,string>;
  Object.assign(env, { WORKBUDDY_BACKEND: "desktop-queue", WORKBUDDY_DB_FILE: db, WORKBUDDY_RUNS_DIR: path.join(dir, "runs"),
    WORKBUDDY_CONFIG_DIR: profile, WORKBUDDY_SERVICE_CONFIG: path.join(dir, "absent-service.json"), WORKBUDDY_DSH_ENABLED: "0" });
  const taskId = "mcp-no-dispatch";
  let previewId = "", isolated = "";
  for (const round of [1, 2]) {
    const client = new Client({ name: "p2-worktree-test", version: "1" });
    try {
      await client.connect(new StdioClientTransport({ command: process.execPath, args: [path.join(gateway, "dist/server.js")], cwd: dir, env, stderr: "pipe" }));
      const call = async (action: string, data: Record<string, string> = {}) => {
        const result = await client.callTool({ name: "workbuddy_" + action + "_worktree", arguments: { taskId, ...data } });
        const block = result.content.find(b => b.type === "text");
        assert.ok(block && block.type === "text");
        return JSON.parse(block.text);
      };
      if (round === 1) {
        const prepared = await call("prepare", { source: root });
        assert.equal(prepared.stage, "open");
        isolated = prepared.workspace;
        fs.writeFileSync(path.join(isolated, "a.txt"), "isolated\n");
        const info = await call("preview");
        assert.match(info.diff, /\+isolated/);
        assert.equal(info.canAdopt, false);
        previewId = info.previewId;
      } else {
        assert.equal((await call("get")).workspace, isolated);
        assert.equal((await call("finish", { decision: "discard", previewId: "0".repeat(64) })).code, "WORKTREE_STALE");
        assert.equal((await call("finish", { decision: "discard", previewId })).receipt.cleanupPending, false);
        assert.equal((await call("get")).stage, "closed");
      }
    } finally { await client.close(); }
  }
  assert.equal(fs.existsSync(profile), false);
  assert.equal(fs.existsSync(isolated), false);
  assert.equal(fs.readFileSync(path.join(root, "a.txt"), "utf8"), "base\n");
});
