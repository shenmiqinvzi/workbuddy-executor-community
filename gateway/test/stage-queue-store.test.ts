import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { operationDigest } from "../src/operation-admission.js";
import { StageQueueStore, type StageTicket } from "../src/stage-queue-store.js";
import { TASK_CONTRACT_V2_SCHEMA_VERSION, validateSupportedTaskContract } from "../src/task-contract.js";
import { TaskStore } from "../src/task-store.js";

const start = 1_800_000_000_000;
const missing = { code: "CONFIRMATION_REQUIRED" };
const used = { code: "CONFIRMATION_ALREADY_USED" };
const conflict = { code: "STAGE_INTENT_CONFLICT" };
const unreserved = { code: "STAGE_RESERVATION_REQUIRED" };
const corrupt = { code: "STAGE_QUEUE_CORRUPT" };

function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "stage-queue-"));
  const stores = new Set<TaskStore>();
  let now = start;
  function open() {
    const store = new TaskStore(path.join(root, "tasks.sqlite"));
    stores.add(store);
    return {
      store, queue: new StageQueueStore(store, () => now),
      close() { store.close(); stores.delete(store); },
    };
  }
  t.after(() => {
    for (const store of stores) store.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 4 });
  });
  return { open, advance(ms: number) { now += ms; } };
}

function candidate(suffix = "a", executorId: "dsh" | "workbuddy" = "dsh") {
  const taskId = "task-" + suffix, collaborationId = "collaboration-" + suffix;
  const contract = {
    schemaVersion: TASK_CONTRACT_V2_SCHEMA_VERSION, taskId, workspaceId: "project", title: "检查",
    objective: "private contract text", timeoutSeconds: 180, maxAttempts: 1,
    scope: { allowedChanges: [], permittedMetadata: [] }, requiredChecks: [],
    execution: { executorId, connectionId: "local", providerId: "test", modelId: "selected",
      reasoningEffort: executorId === "dsh" ? "max" : null },
    collaboration: { planId: collaborationId, expectedPlanRevision: "first" },
  };
  const result = validateSupportedTaskContract(contract);
  assert(result.ok, JSON.stringify(result));
  const ticket: StageTicket = {
    reference: { id: "plan", revision: 1, stageId: "survey", draftId: "draft-1",
      inputDigest: operationDigest("inputs"), targetDigest: operationDigest("target") },
    taskId, operationId: "send:" + taskId, contractHash: result.contractHash, collaborationId,
    sessionId: executorId === "dsh" ? "session-" + suffix : null,
    quoteDigest: operationDigest("quote"), expiresAt: start + 10_000,
  };
  return { ticket, contract };
}

type Connection = ReturnType<ReturnType<typeof fixture>["open"]>;
type Candidate = ReturnType<typeof candidate>;

// Exercise the real operation transaction with an inert local effect.
function reserve({ store, queue }: Connection, { ticket, contract }: Candidate, token: string,
    effect: () => Promise<object> = async () => ({ ok: true }), after?: () => void) {
  const binding = { sessionId: ticket.sessionId, contract };
  return store.operations.run("send", ticket.taskId, contract.execution.executorId, binding,
    { operationId: ticket.operationId, expectedAttemptId: null, expectedRevision: null }, binding, effect,
    () => { queue.consume(ticket, token); after?.(); });
}

test("U9.1 reading an empty queue never initializes it, and confirmation survives a restart without plaintext", async t => {
  const { open } = fixture(t);
  const a = open(), c = candidate();
  const db = a.store.database;
  db.exec("PRAGMA query_only=ON");
  assert.deepEqual(a.queue.intents("plan"), []);
  assert.throws(() => a.queue.assertTicket(c.ticket, "a".repeat(43)), missing);
  assert.deepEqual(db.prepare("SELECT name FROM sqlite_schema WHERE name LIKE 'stage_queue_%'").all(), []);
  db.exec("PRAGMA query_only=OFF");
  const token = a.queue.issue(c.ticket);
  a.close();
  const b = open();
  b.store.database.exec("PRAGMA query_only=ON");
  b.queue.assertTicket(c.ticket, token);
  b.store.database.exec("PRAGMA query_only=OFF");
  await reserve(b, c, token);
  b.close();
  const fresh = open();
  fresh.store.database.exec("PRAGMA query_only=ON");
  assert.deepEqual(fresh.queue.intents("plan"), [{ ...c.ticket, reservedAt: start }]);
  assert.deepEqual(fresh.queue.intents("another-plan"), []);
  assert.throws(() => fresh.queue.assertTicket(c.ticket, token), used);
  for (const table of ["stage_queue_tickets", "stage_queue_intents"]) {
    const stored = JSON.stringify(fresh.store.database.prepare("SELECT * FROM " + table).all());
    assert(!stored.includes(token));
    assert(!stored.includes(c.contract.objective));
  }
});

test("U9.3 an original queue task can attest only to the matching handoff and vice versa", async t => {
  const db = fixture(t).open(), c = candidate();
  const { taskId, reference: { id, draftId, inputDigest } } = c.ticket;
  const check = (task: string, draft = draftId, digest = inputDigest) => db.queue.assertSource(id, draft, digest, task);
  check("legacy");
  await reserve(db, c, db.queue.issue(c.ticket));
  db.store.database.exec("PRAGMA query_only=ON");
  check(taskId);
  check("independent", "other");
  assert.throws(() => check("substitute"), conflict);
  assert.throws(() => check(taskId, "other"), conflict);
  assert.throws(() => check(taskId, draftId, operationDigest("revised")), conflict);
});

test("U9.1 wrong confirmation, changed terms, expired tickets and unreserved sends produce no intent", t => {
  const { open, advance } = fixture(t);
  const a = open(), { queue, store } = a, c = candidate(), { ticket } = c;
  const token = queue.issue(ticket), other = queue.issue(candidate("b").ticket);
  for (const wrong of [other, "", "not-a-ticket"]) assert.throws(() => reserve(a, c, wrong), missing);
  for (const change of [{ revision: 2 }, { id: "other" }, { stageId: "api" }, { draftId: "new" },
    { inputDigest: operationDigest(1) }, { targetDigest: operationDigest(2) }, { isolationId: ticket.taskId }])
    assert.throws(() => queue.assertTicket({ ...ticket, reference: { ...ticket.reference, ...change } }, token), missing);
  for (const change of [{ taskId: "other" }, { operationId: "new" }, { sessionId: null },
    { contractHash: operationDigest(3) }, { collaborationId: "other" }, { quoteDigest: operationDigest(4) },
    { expiresAt: ticket.expiresAt + 1 }, { rawContract: c.contract }])
    assert.throws(() => queue.assertTicket({ ...ticket, ...change }, token), missing);
  assert.throws(() => queue.consume(ticket, token), unreserved);
  assert.throws(() => reserve(a, { ...c, contract: { ...c.contract, title: "替换" } }, token), unreserved);
  const mismatch = { ...ticket, collaborationId: "other" };
  assert.throws(() => reserve(a, { ...c, ticket: mismatch }, queue.issue(mismatch)), unreserved);
  queue.assertTicket(ticket, token);
  advance(10_000);
  const expired = { code: "CONFIRMATION_EXPIRED" };
  assert.throws(() => queue.assertTicket(ticket, token), expired);
  assert.throws(() => reserve(a, c, token), expired);
  assert.throws(() => queue.issue(ticket), expired);
  assert.equal(store.operations.occupant(), null);
  assert.equal(store.operations.get(ticket.operationId), null);
  assert.deepEqual(queue.intents("plan"), []);
});

test("U9.1 outer rollback restores the ticket, operation and shared capacity together", async t => {
  const { open } = fixture(t);
  const a = open(), b = open(), c = candidate("native", "workbuddy");
  const token = a.queue.issue(c.ticket);
  let effects = 0;
  const effect = async () => { effects++; return { ok: true }; };
  assert.throws(() => reserve(a, c, token, effect, () => {
    assert.equal(a.queue.intents("plan").length, 1);
    assert.deepEqual(b.queue.intents("plan"), []);
    throw Error("rollback");
  }), /rollback/);
  assert.equal(effects, 0);
  assert.equal(b.store.operations.get(c.ticket.operationId), null);
  assert.equal(b.store.operations.occupant(), null);
  b.queue.assertTicket(c.ticket, token);
  await reserve(b, c, token, effect);
  assert.equal(effects, 1);
  assert.throws(() => a.queue.consume(c.ticket, token), used);
});

test("U9.1 another connection cannot attach a ticket after an ordinary send committed its reservation", async t => {
  const { open } = fixture(t);
  const a = open(), b = open(), { ticket, contract } = candidate();
  const token = a.queue.issue(ticket);
  const binding = { sessionId: ticket.sessionId, contract };
  const pending = a.store.operations.run("send", ticket.taskId, contract.execution.executorId, binding,
    { operationId: ticket.operationId, expectedAttemptId: null, expectedRevision: null }, binding,
    async () => ({ ok: true }));
  assert.equal(b.store.operations.get(ticket.operationId)?.state, "reserved");
  assert.throws(() => b.queue.consume(ticket, token), unreserved);
  await pending;
  assert.deepEqual(a.queue.intents("plan"), []);
});

test("U9.1 competing connections get one effect even with different identities or a replay", async t => {
  const { open } = fixture(t);
  const a = open(), b = open(), first = candidate(), second = candidate("b", "workbuddy");
  const one = a.queue.issue(first.ticket), two = b.queue.issue(second.ticket);
  let release!: () => void, effects = 0;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const effect = async () => { effects++; await gate; return { ok: true }; };
  const pending = reserve(a, first, one, effect);
  try {
    assert.throws(() => reserve(b, second, two, effect), { code: "CAPACITY_OCCUPIED" });
    assert.throws(() => reserve(b, first, one, effect), { code: "OUTCOME_UNKNOWN" });
    assert.throws(() => b.queue.assertTicket(second.ticket, two), conflict);
    assert.throws(() => b.queue.assertTicket(first.ticket, one), used);
  } finally { release(); }
  const receipt = await pending;
  assert.deepEqual(await reserve(b, first, one, effect), receipt);
  assert.equal(effects, 1);
  assert.equal(b.store.operations.get(second.ticket.operationId), null);
  assert.deepEqual(b.queue.intents("plan"), [{ ...first.ticket, reservedAt: start }]);
});

test("U9.1 every identity remains bound after capacity is released, while revised inputs keep history", async t => {
  const { open, advance } = fixture(t);
  const a = open(), b = open(), first = candidate(), next = candidate("new");
  const one = a.queue.issue(first.ticket), two = b.queue.issue(next.ticket);
  await assert.rejects(reserve(a, first, one, async () => { throw Error("refused before preparation"); }), /refused/);
  assert.equal(b.store.operations.occupant(), null);
  assert.throws(() => reserve(b, next, two), conflict);
  assert.equal(b.store.operations.get(next.ticket.operationId), null);
  next.ticket.reference.inputDigest = operationDigest("revised");
  for (const key of ["taskId", "operationId", "collaborationId"] as const)
    assert.throws(() => b.queue.issue({ ...next.ticket, [key]: first.ticket[key] }), conflict);
  advance(1);
  await reserve(b, next, b.queue.issue(next.ticket));
  assert.deepEqual(a.queue.intents("plan"), [
    { ...first.ticket, reservedAt: start }, { ...next.ticket, reservedAt: start + 1 },
  ]);
});

test("U9.1 altered ticket and history digests fail closed", async t => {
  const { open } = fixture(t);
  const a = open(), { queue, store } = a, c = candidate();
  const token = queue.issue(c.ticket);
  store.database.exec("UPDATE stage_queue_tickets SET ticket_digest='broken'");
  assert.throws(() => reserve(a, c, token), missing);
  assert.deepEqual(queue.intents("plan"), []);
  await reserve(a, c, queue.issue(c.ticket));
  store.database.exec("UPDATE stage_queue_intents SET digest='broken'");
  assert.throws(() => queue.intents("plan"), corrupt);
});
