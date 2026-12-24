import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { registerReviewDecision, registerReviewInput, registerReviewSend, reviewRoster } from "../src/cross-review-roster.js";
import { operationDigest as digest } from "../src/operation-admission.js";
import type { TaskStore } from "../src/task-store.js";

const stale = { code: "CROSS_REVIEW_STALE" };

// Exercise the real registration and read paths with only the three source ledgers.
function ledger(t: TestContext) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const store = { database: db } as TaskStore;
  db.exec(`CREATE TABLE cross_review_inputs(input_id TEXT PRIMARY KEY, request_digest TEXT, state TEXT, body TEXT, digest TEXT);
    CREATE TABLE cross_review_sends(input_id TEXT PRIMARY KEY, task_id TEXT UNIQUE, operation_id TEXT UNIQUE, body TEXT, digest TEXT);
    CREATE TABLE cross_review_decisions(input_id TEXT PRIMARY KEY, request_id TEXT UNIQUE, body TEXT, checksum TEXT);
    BEGIN`);
  let sequence = 999999999999; // Force insertion order to differ from input order.
  function input(taskId: string, mode: "ready" | "preparing" | "legacy" = "ready") {
    const inputId = "00000000-0000-4000-8000-" + sequence--;
    const context = ["request.md"], snapshotDigest = digest(inputId);
    const request = digest(["review-request/1", inputId, taskId, context, snapshotDigest]);
    db.prepare("INSERT INTO cross_review_inputs VALUES(?,?,'preparing',NULL,NULL)").run(inputId, request);
    if (mode !== "legacy") registerReviewInput(store, taskId, inputId, request);
    if (mode === "preparing") return inputId;
    const body = JSON.stringify({ inputId, taskId, binding: { taskId }, context, snapshotDigest });
    db.prepare("UPDATE cross_review_inputs SET state='ready', body=?, digest=? WHERE input_id=?")
      .run(body, digest([inputId, request, body]), inputId);
    return inputId;
  }
  function review(taskId: string, mode: "decided" | "pending" | "legacy" = "decided") {
    const inputId = input(taskId, mode === "legacy" ? mode : "ready"), implementation = { taskId };
    const send = { inputId, taskId: randomUUID(), operationId: randomUUID(), implementation };
    const sendDigest = digest(["cross-review-send/1", send]);
    db.prepare("INSERT INTO cross_review_sends VALUES(?,?,?,?,?)")
      .run(inputId, send.taskId, send.operationId, JSON.stringify(send), sendDigest);
    if (mode !== "legacy") registerReviewSend(store, taskId, inputId, sendDigest);
    if (mode === "pending") return { inputId, sendDigest, decisionChecksum: null };
    const request = { inputId, requestId: randomUUID() };
    const body = JSON.stringify({ request, decision: { ...request, evidence: { implementation } } });
    const decisionChecksum = digest([inputId, request.requestId, body]);
    db.prepare("INSERT INTO cross_review_decisions VALUES(?,?,?,?)").run(inputId, request.requestId, body, decisionChecksum);
    registerReviewDecision(store, taskId, inputId, decisionChecksum);
    return { inputId, sendDigest, decisionChecksum };
  }
  return { db, input, review, read: (id: string) => reviewRoster(store, id) };
}

test("U10 counts every review of one implementation, ignoring complete unsent inputs", t => {
  const { input, review, read } = ledger(t);
  const first = review("a"), second = review("a"), other = review("b", "pending");
  input("a");
  assert.deepEqual(read("a"), [second, first]);
  assert.deepEqual(read("b"), [other]);
  input("b", "preparing");
  assert.throws(() => read("b"), stale);
  assert.deepEqual(read("a"), [second, first]);
});

test("U10 a later review cannot hide displaced keys, a lost decision or the entire lost earlier chain", t => {
  const { db, review, read } = ledger(t);
  const { inputId } = review("a");
  review("a");
  const tables = ["cross_review_inputs", "cross_review_sends", "cross_review_decisions"];
  for (const table of tables) {
    db.exec("SAVEPOINT displaced");
    db.prepare("UPDATE " + table + " SET input_id=? WHERE input_id=?").run(randomUUID(), inputId);
    assert.throws(() => read("a"), stale);
    db.exec("ROLLBACK TO displaced; RELEASE displaced");
  }
  db.prepare("DELETE FROM cross_review_decisions WHERE input_id=?").run(inputId);
  assert.throws(() => read("a"), stale);
  db.prepare("DELETE FROM cross_review_sends WHERE input_id=?").run(inputId);
  db.prepare("DELETE FROM cross_review_inputs WHERE input_id=?").run(inputId);
  assert.throws(() => read("a"), stale);
});

test("U10 recording a legacy decision cannot enroll an unregistered review", t => {
  const { db, review, read } = ledger(t);
  review("a");
  const { inputId } = review("a", "legacy");
  assert.equal(db.prepare("SELECT 1 FROM cross_review_roster WHERE input_id=?").get(inputId), undefined);
  assert.throws(() => read("a"), stale);
});

test("U10 the eight-review read limit never silently truncates the roster", t => {
  const { review, read } = ledger(t);
  for (let i = 0; i < 8; i++) review("a");
  assert.equal(read("a").length, 8);
  review("a");
  assert.throws(() => read("a"), stale);
});
