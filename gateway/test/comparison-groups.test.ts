import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { comparisonMember, findComparison, saveComparison, type ComparisonSpec } from "../src/comparison-groups.js";
import { TaskStore } from "../src/task-store.js";

const invalid = { code: "COMPARISON_INVALID" };
const conflict = { code: "COMPARISON_CONFLICT" };
const corrupt = { code: "COMPARISON_CORRUPT" };

function fixture(t: TestContext) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "comparison-groups-")));
  const file = path.join(root, "tasks.sqlite"), source = path.join(root, "source");
  const store = new TaskStore(file), second = new TaskStore(file);
  t.after(() => { second.close(); store.close(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 4 }); });
  // The checkout layer owns live Git verification. Storage only sees its immutable identity.
  const repo = { root: source, gitDir: path.join(source, ".git"), base: "a".repeat(40),
    branch: "main", rootId: "1:2", gitId: "1:3" };
  const spec: ComparisonSpec = { groupId: randomUUID(), taskA: "candidate-A", taskB: "candidate-B", source,
    objective: "包裹满四十八小时提醒", strategyA: "按时间戳比较", strategyB: "按到期日比较", timeoutSeconds: 600,
    scope: { allowedChanges: ["src/due.mjs"], permittedMetadata: [] },
    requiredChecks: [{ id: "due", kind: "semantic", definition: "到期时刻也必须提醒" }] };
  const db = store.database;
  const schema = () => db.prepare("SELECT name FROM sqlite_schema WHERE name IN ('comparison_groups','comparison_members')").all();
  return { store, second, db, repo, spec, schema };
}

test("U11.1 absent groups require no migration, and both candidates roll back with the first reservation", t => {
  const { store, second, spec, repo, db, schema } = fixture(t);
  db.exec("PRAGMA query_only=ON");
  assert.equal(findComparison(store, spec.groupId), undefined);
  assert.equal(comparisonMember(store, spec.taskA), undefined);
  assert.deepEqual(schema(), []);
  db.exec("PRAGMA query_only=OFF");
  assert.throws(() => store.atomic(() => {
    const group = saveComparison(store, spec, repo);
    assert.deepEqual(comparisonMember(store, spec.taskB), { group, slot: "B" });
    assert.equal(findComparison(second, spec.groupId), undefined);
    throw Error("checkout refused");
  }), /checkout refused/);
  assert.deepEqual(schema(), []);
  assert.equal(store.operations.occupant(), null);
  assert.deepEqual(store.listTasks(), []);
});

test("U11.1 both members survive restart and exact retries, including an earlier metadata-only collaboration plan", t => {
  const { store, second, db, spec, repo } = fixture(t);
  store.operations.metadata("plan_create", spec.taskA, {}, { operationId: "proposal" }, () => ({ ok: true }));
  const group = saveComparison(store, spec, repo);
  assert.match(group.digest, /^[a-f0-9]{64}$/);
  assert.deepEqual(group, { version: 1, spec, repo, digest: group.digest });
  db.prepare("INSERT INTO task_worktrees(task_id,source,workspace,stage) VALUES(?,?,?,'creating')")
    .run(spec.taskA, spec.source, path.join(spec.source, "..", "first"));
  assert.deepEqual(saveComparison(second, spec, repo), group);
  assert.equal(second.operations.occupant(), null);
  assert.deepEqual(store.operations.forTask(spec.taskA).map(op => op.kind), ["plan_create"]);
  assert.deepEqual(store.operations.forTask(spec.taskB), []);
  const original = structuredClone(group);
  group.spec.scope.allowedChanges.length = 0;
  spec.strategyA = "changed";
  repo.branch = "changed";
  const reopened = new TaskStore(store.file);
  try {
    reopened.database.exec("PRAGMA query_only=ON");
    assert.deepEqual(findComparison(reopened, spec.groupId), original);
    assert.deepEqual(comparisonMember(reopened, spec.taskA), { group: original, slot: "A" });
    assert.deepEqual(comparisonMember(reopened, spec.taskB), { group: original, slot: "B" });
    assert.equal(comparisonMember(reopened, "ordinary"), undefined);
  } finally { reopened.close(); }
});

test("U11.1 reject invalid identities before storage and never reinterpret an existing group or swap its slots", t => {
  const { store, second, spec, repo, schema } = fixture(t);
  for (const patch of [{groupId:"invalid"},{groupId:"AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA"},{taskA:""},{taskB:"../B"},
    {taskB:spec.taskA},{taskB:"a".repeat(201)},{source:"relative"},{source:path.dirname(spec.source)},{strategyA:"   "}])
    assert.throws(() => saveComparison(store, { ...spec, ...patch }, repo), invalid);
  assert.throws(() => saveComparison(store, spec, { ...repo, base: "bad" }), invalid);
  assert.deepEqual(schema(), []);
  const group = saveComparison(store, spec, repo);
  for (const patch of [{strategyA:"new"}, {timeoutSeconds:300}, {requiredChecks:[]}, {taskB:"new"},
    {groupId:randomUUID(),taskA:spec.taskB,taskB:"other"}, {groupId:randomUUID(),taskA:"other",taskB:spec.taskA}])
    assert.throws(() => saveComparison(second, { ...spec, ...patch }, repo), conflict);
  assert.throws(() => saveComparison(second, spec, { ...repo, base:"f".repeat(40) }), conflict);
  assert.deepEqual(findComparison(store, spec.groupId), group);
  assert.equal(comparisonMember(store, "other"), undefined);
});

test("U11.1 an old task, closed tree, recovery, dispatch refusal or existing scope still owns its ID", t => {
  const { store, spec, repo, db, schema } = fixture(t);
  store.createOrGet({ taskId: "old", state: "queued", messageId: "m", objective: "existing" });
  db.exec(`INSERT INTO task_worktrees(task_id,source,workspace,stage) VALUES('tree','src','work','closed');
    INSERT INTO operation_recoveries VALUES('recovery','target','recovered','close','{}');
    INSERT INTO task_operations VALUES('send','refused','send','rejected','{}');
    INSERT INTO workspace_scope_baselines VALUES('baseline','hash','{}')`);
  for (const id of ["old", "tree", "recovered", "refused", "baseline"])
    for (const slot of ["taskA", "taskB"])
      assert.throws(() => saveComparison(store, { ...spec, [slot]: id }, repo), conflict);
  assert.deepEqual(schema(), []);
});

test("U11.1 a damaged group, changed source, missing member or partial schema fails closed for either task", t => {
  const { store, db, spec, repo } = fixture(t);
  const group = saveComparison(store, spec, repo);
  for (const sql of [
    "UPDATE comparison_groups SET digest='bad'",
    "UPDATE comparison_groups SET body=json_set(body,'$.version',2)",
    "UPDATE comparison_groups SET body=json_set(body,'$.spec.source','different')",
    "UPDATE comparison_groups SET body=json_set(body,'$.repo.rootId','4:5')",
    "UPDATE comparison_members SET task_id='substitute' WHERE slot='B'",
    "DELETE FROM comparison_members WHERE slot='A'",
    "DELETE FROM comparison_members",
    "DROP TABLE comparison_members",
  ]) {
    const rollback = new Error("restore");
    assert.throws(() => store.atomic(() => {
      db.exec(sql);
      assert.throws(() => findComparison(store, spec.groupId), corrupt);
      for (const id of [spec.taskA, spec.taskB]) assert.throws(() => comparisonMember(store, id), corrupt);
      assert.throws(() => saveComparison(store, spec, repo), corrupt);
      throw rollback;
    }), error => error === rollback);
    assert.deepEqual(findComparison(store, spec.groupId), group);
  }
});
