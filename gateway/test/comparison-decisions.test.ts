import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { completeChoice, readChoice, reserveChoice, type ChoiceRequest } from "../src/comparison-decisions.js";
import { operationDigest } from "../src/operation-admission.js";
import { TaskStore } from "../src/task-store.js";

const conflict = { code: "COMPARISON_CONFLICT" };
const decided = { code: "COMPARISON_DECIDED" };
const corrupt = { code: "COMPARISON_CORRUPT" };

function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "comparison-decisions-"));
  const file = path.join(root, "db.sqlite");
  const store = new TaskStore(file), other = new TaskStore(file);
  t.after(() => { other.close(); store.close(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }); });
  const request: ChoiceRequest = { groupId: randomUUID(), requestId: randomUUID(), groupDigest: "a".repeat(64),
    choiceId: "b".repeat(64), choice: "A", decisionVersion: 0 };
  const db = store.database;
  const schema = () => db.prepare("SELECT name FROM sqlite_schema WHERE name='comparison_decisions'").get();
  return { store, other, db, file, request, schema };
}

test("U11.2 read-only access and rejected requests cannot create a decision table", t => {
  const { store, db, request, schema } = fixture(t);
  db.exec("PRAGMA query_only=ON");
  assert.equal(readChoice(store, request.groupId), undefined);
  db.exec("PRAGMA query_only=OFF");
  assert.throws(() => reserveChoice(store, request), conflict);
  assert.throws(() => completeChoice(store, request), conflict);
  assert.throws(() => store.atomic(() => completeChoice(store, request)), conflict);
  assert.throws(() => readChoice(store, "missing"), conflict);
  for (const change of [
    { groupId: "A48C527D-82A3-466D-8362-44AC87FC92AC" }, { requestId: "a48c527d-82a3-166d-8362-44ac87fc92ac" },
    { requestId: "a48c527d-82a3-466d-0362-44ac87fc92ac" }, { groupDigest: "f".repeat(63) },
    { choiceId: "A".repeat(64) }, { choice: "both" }, { decisionVersion: 1 }, { extra: "not allowed" },
  ]) {
    const input = { ...request, ...change } as ChoiceRequest;
    assert.throws(() => store.atomic(() => reserveChoice(store, input)), conflict);
  }
  const hidden = Object.defineProperty({ ...request }, "extra", { value: true });
  assert.throws(() => store.atomic(() => reserveChoice(store, hidden)), conflict);
  assert.equal(schema(), undefined);
});

test("U11.2 reservation and completion follow the caller's commit and rollback boundaries", t => {
  const { store, other, request, schema, file } = fixture(t);
  const { groupId } = request;
  assert.throws(() => store.atomic(() => {
    const saved = reserveChoice(store, request);
    assert.deepEqual(readChoice(store, groupId), saved);
    assert.equal(readChoice(other, groupId), undefined);
    throw Error("second tree changed");
  }), /second tree changed/);
  assert.equal(schema(), undefined);
  const pending = store.atomic(() => reserveChoice(store, request));
  assert.deepEqual(pending.request, request);
  assert.equal(pending.state, "pending");
  assert.equal(pending.decisionVersion, 1);
  assert.equal(pending.decidedAt, null);
  assert.deepEqual(readChoice(other, groupId), pending);
  assert.throws(() => other.atomic(() => {
    const result = completeChoice(other, request);
    assert.equal(result.state, "decided");
    assert.deepEqual(readChoice(store, groupId), pending);
    throw Error("receipt interrupted");
  }), /receipt interrupted/);
  const reopened = new TaskStore(file);
  try {
    assert.deepEqual(readChoice(reopened, groupId), pending);
    assert.throws(() => reopened.atomic(() => reserveChoice(reopened, request)), decided);
    const final = reopened.atomic(() => completeChoice(reopened, request));
    assert.deepEqual(final, { ...pending, state: "decided", decidedAt: final.decidedAt });
    assert.ok(final.decidedAt && final.decidedAt >= pending.reservedAt);
    assert.throws(() => other.atomic(() => completeChoice(other, request)), decided);
    reopened.database.exec("PRAGMA query_only=ON");
    assert.deepEqual(readChoice(reopened, groupId), final);
    assert.deepEqual(readChoice(store, groupId), final);
  } finally { reopened.close(); }
});

test("U11.2 two windows cannot replace a pending winner, change the request or reuse its identity in another group", t => {
  const { store, other, request } = fixture(t);
  const { groupId } = request;
  assert.equal(readChoice(store, groupId), undefined);
  assert.equal(readChoice(other, groupId), undefined);
  const pending = store.atomic(() => reserveChoice(store, request));
  for (const choice of ["A", "B", "discard"] as const) {
    const rival = { ...request, choice, requestId: randomUUID() };
    assert.throws(() => other.atomic(() => reserveChoice(other, rival)), decided);
    assert.throws(() => other.atomic(() => completeChoice(other, rival)), conflict);
  }
  for (const change of [{ choice: "B" as const }, { choiceId: "c".repeat(64) }, { groupDigest: "d".repeat(64) }])
    assert.throws(() => other.atomic(() => completeChoice(other, { ...request, ...change })), conflict);
  const duplicate = { ...request, groupId: randomUUID() };
  assert.throws(() => other.atomic(() => reserveChoice(other, duplicate)), conflict);
  assert.deepEqual(readChoice(store, groupId), pending);
  const complete = store.atomic(() => completeChoice(store, request));
  assert.throws(() => other.atomic(() => reserveChoice(other, duplicate)), conflict);
  assert.deepEqual(readChoice(other, groupId), complete);
  assert.equal(readChoice(store, duplicate.groupId), undefined);
  const discard = { ...duplicate, requestId: randomUUID(), choice: "discard" as const };
  other.atomic(() => { reserveChoice(other, discard); completeChoice(other, discard); });
  assert.equal(readChoice(store, discard.groupId)?.state, "decided");
});

test("U11.2 altered lookup keys, malformed states and digest changes cannot free a reserved group", t => {
  const { db, store, request } = fixture(t);
  const pending = store.atomic(() => reserveChoice(store, request));
  const check = (tamper: () => void) => {
    assert.throws(() => store.atomic(() => {
      tamper();
      assert.throws(() => readChoice(store, request.groupId), corrupt);
      assert.throws(() => reserveChoice(store, request), corrupt);
      assert.throws(() => completeChoice(store, request), corrupt);
      throw Error("restore fixture");
    }), /restore fixture/);
    assert.deepEqual(readChoice(store, request.groupId), pending);
  };
  for (const column of ["group_id", "request_id", "digest", "body"])
    check(() => db.prepare("UPDATE comparison_decisions SET " + column + "=?").run(randomUUID()));
  for (const change of [
    { request: { ...request, choice: "both" } }, { decisionVersion: 2 }, { state: "decided" },
    { reservedAt: "today" }, { decidedAt: pending.reservedAt }, { extra: true },
    { state: "decided", decidedAt: "2000-01-01T00:00:00.000Z" },
  ]) check(() => {
    const record = { ...pending, ...change };
    db.prepare("UPDATE comparison_decisions SET body=?,digest=?")
      .run(JSON.stringify(record), operationDigest(["comparison-decision/1", record]));
  });
});
