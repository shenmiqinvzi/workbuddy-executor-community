import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import { StagePlans, editStagePlan } from "../src/stage-plans.js";
import { StageQueueControl } from "../src/stage-queue-control.js";
import { TaskStore } from "../src/task-store.js";

const initial = { paused: false, version: 0 };
const pause = { id: "flow", revision: 1, expectedVersion: 0, paused: true };
const resume = { ...pause, expectedVersion: 1, paused: false };
const conflict = { code: "STAGE_CONTROL_CONFLICT" };
const stale = { code: "STAGE_REVISION_CONFLICT" };
const invalid = { code: "STAGE_CONTROL_INVALID" };
const corrupt = { code: "STAGE_QUEUE_CORRUPT" };

function fixture(t: TestContext) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "stage-control-")));
  const file = path.join(root, "tasks.sqlite"), workspace = path.join(root, "project");
  fs.mkdirSync(workspace);
  const stores = new Set<TaskStore>();
  t.after(() => {
    for (const store of stores) store.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 4 });
  });
  function open() {
    const store = new TaskStore(file), plans = new StagePlans(file, 3);
    stores.add(store);
    return { store, plans, control: new StageQueueControl(store, plans),
      close() { store.close(); stores.delete(store); } };
  }
  const plans = new StagePlans(file, 3);
  for (const id of ["flow", "other"]) {
    const saved = plans.save({ id, title: "串行计划", objective: "核对规则", workspace, expectedRevision: null,
      stages: [{ id: "survey", role: "调查", objective: "核对规则", dependencies: [], inputRefs: [],
        scope: { allowedChanges: [], permittedMetadata: [] },
        requiredChecks: [{ id: "proof", kind: "semantic", definition: "核对输出" }],
        deliverables: ["调查结果"], deliveryConditions: ["复核报告"], timeoutSeconds: 600, maxAttempts: 1 }] });
    assert(saved.ok, JSON.stringify(saved));
  }
  function edit() {
    const change = editStagePlan(plans.get("flow")!);
    const result = plans.save({ ...change, title: "更新后的计划" });
    assert(result.ok, JSON.stringify(result));
  }
  return { file, open, edit };
}

test("U9.2 initial views are read-only and invalid transitions leave no control tables", t => {
  const { store, control } = fixture(t).open();
  const db = store.database;
  db.exec("PRAGMA query_only=ON");
  assert.deepEqual(control.view("flow"), initial);
  assert.throws(() => control.view("../flow"), invalid);
  db.exec("PRAGMA query_only=OFF");
  for (const change of [{ id: "" }, { revision: "1" }, { revision: 0 }, { expectedVersion: -1 },
    { expectedVersion: 1.5 }, { expectedVersion: Number.MAX_SAFE_INTEGER }, { paused: 1 }, { paused: "true" },
    { paused: undefined }, { extra: true }])
    assert.throws(() => control.set({ ...pause, ...change } as typeof pause), invalid);
  assert.throws(() => control.set({ ...pause, id: "missing" }), stale);
  assert.throws(() => control.set({ ...pause, revision: 2 }), stale);
  assert.throws(() => control.set({ ...pause, paused: false }), conflict);
  assert.throws(() => control.set({ ...pause, expectedVersion: 1 }), conflict);
  assert.deepEqual(db.prepare("SELECT name FROM sqlite_schema WHERE name LIKE 'stage_queue_control%'").all(), []);
});

test("U9.2 pause survives plan edits and restart, resume preserves history and never dispatches", t => {
  const { open, edit } = fixture(t);
  const a = open(), b = open();
  assert.deepEqual(b.control.view("flow"), initial);
  assert.deepEqual(a.control.set(pause), { paused: true, version: 1 });
  assert.throws(() => b.control.set(pause), conflict);
  assert.throws(() => b.control.set({ ...pause, expectedVersion: 1 }), conflict);
  assert.throws(() => b.control.set({ ...resume, expectedVersion: 0 }), conflict);
  edit();
  assert.throws(() => b.control.set(resume), stale);
  a.close();
  b.close();
  const { control, store } = open();
  store.database.exec("PRAGMA query_only=ON");
  assert.deepEqual(control.view("flow"), { paused: true, version: 1 });
  assert.deepEqual(control.view("other"), initial);
  store.database.exec("PRAGMA query_only=OFF");
  assert.deepEqual(control.set({ ...resume, revision: 2 }), { paused: false, version: 2 });
  assert.throws(() => control.set({ ...resume, revision: 2, expectedVersion: 2 }), conflict);
  assert.throws(() => control.set({ ...pause, revision: 2 }), conflict);
  assert.deepEqual(control.set({ ...pause, id: "other" }), { paused: true, version: 1 });
  assert.deepEqual(open().control.view("flow"), { paused: false, version: 2 });
  const rows = store.database.prepare(`SELECT version,revision,paused FROM stage_queue_control_history
    WHERE plan_id='flow' ORDER BY version`).all();
  assert.deepEqual(rows.map(r => [r.version, r.revision, r.paused]), [[1, 1, 1], [2, 2, 0]]);
  assert.equal(store.operations.occupant(), null);
  assert.deepEqual(store.database.prepare("SELECT * FROM task_operations").all(), []);
  assert.deepEqual(store.database.prepare("SELECT * FROM tasks").all(), []);
});

test("U9.2 two processes starting from the same control version commit exactly one pause", async t => {
  const { file, open } = fixture(t);
  const { control } = open();
  const program = `
    import { TaskStore } from "./src/task-store.ts";
    import { StagePlans } from "./src/stage-plans.ts";
    import { StageQueueControl } from "./src/stage-queue-control.ts";
    const store = new TaskStore(process.argv[1]);
    try {
      const control = new StageQueueControl(store, new StagePlans(store.file, 3));
      console.log(control.set({id:"flow", revision:1, expectedVersion:0, paused:true}).version);
    } catch (error) { console.log(error.code); }
    finally { store.close(); }`;
  const submit = async () => {
    const result = await promisify(execFile)(process.execPath,
      ["--import", "tsx", "--input-type=module", "-e", program, file],
      { cwd: path.resolve(import.meta.dirname, ".."), windowsHide: true, timeout: 60_000 });
    return result.stdout.trim();
  };
  const results = await Promise.all([submit(), submit()]);
  assert.deepEqual(results.sort(), ["1", conflict.code]);
  assert.deepEqual(control.view("flow"), { paused: true, version: 1 });
});

test("U9.2 uncommitted changes stay invisible and a concurrent plan edit rolls back the transition", t => {
  const { open, edit } = fixture(t);
  const a = open(), b = open();
  assert.throws(() => a.store.atomic(() => {
    a.control.set(pause);
    assert.deepEqual(a.control.view("flow"), { paused: true, version: 1 });
    assert.deepEqual(b.control.view("flow"), initial);
    throw Error("rollback");
  }), /rollback/);
  assert.deepEqual(a.control.view("flow"), initial);
  const read = a.plans.get.bind(a.plans);
  t.mock.method(a.plans, "get", (id: string) => {
    const plan = read(id);
    edit();
    return plan;
  }, { times: 1 });
  assert.throws(() => a.control.set(pause), stale);
  assert.deepEqual(b.control.view("flow"), initial);
  assert.deepEqual(b.control.set({ ...pause, revision: 2 }), { paused: true, version: 1 });
});

test("U9.2 corrupt control fields, partial tables or missing history block reads and writes", t => {
  const { store, control } = fixture(t).open();
  control.set(pause);
  control.set(resume);
  for (const change of [
    "UPDATE stage_queue_control SET paused=2",
    "UPDATE stage_queue_control SET version=3",
    "UPDATE stage_queue_control SET digest='broken'",
    "UPDATE stage_queue_control_history SET revision=2 WHERE version=1",
    "UPDATE stage_queue_control_history SET paused=0 WHERE version=1",
    "UPDATE stage_queue_control_history SET digest='broken' WHERE version=1",
    "DELETE FROM stage_queue_control_history WHERE version=1",
    "DELETE FROM stage_queue_control_history WHERE version=2",
    "DELETE FROM stage_queue_control",
    "DROP TABLE stage_queue_control_history",
    "DROP TABLE stage_queue_control",
  ]) {
    assert.throws(() => store.atomic(() => {
      store.database.exec(change);
      assert.throws(() => control.view("flow"), corrupt);
      assert.throws(() => control.set({ ...pause, expectedVersion: 2 }), corrupt);
      throw Error("undo test mutation");
    }), /undo test mutation/);
    assert.deepEqual(control.view("flow"), { paused: false, version: 2 });
  }
});
