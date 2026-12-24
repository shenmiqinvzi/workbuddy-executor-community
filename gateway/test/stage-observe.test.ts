import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { TaskCoordinator } from "../src/coordinator.js";
import { DesktopQueue } from "../src/desktop-queue.js";
import { TaskApplicationService } from "../src/task-application-service.js";
import { WorkBuddyClient } from "../src/workbuddy-client.js";
import { reviewFixture } from "./support/review-fixture.js";

for (const claimed of [false, true]) {
  test("U9.2 explicit WorkBuddy recovery preserves an expired " + (claimed ? "running" : "unclaimed") + " attempt", async t => {
    const f = await reviewFixture(t, "workbuddy", { semantic: true });
    if (claimed) {
      const lease = await f.queue.claim("session", 0);
      assert.equal(lease.status, "task");
      f.queue.progress({ ...lease, text: "Evidence available before the restart" });
    }
    const journal = f.journal(), { attemptId } = journal;
    const snapshot = journal.snapshot()!;
    const when = Date.parse((claimed ? snapshot.deadline : snapshot.claimDeadline) ?? "");
    assert.ok(Number.isFinite(when));
    const store = f.restart();
    const send = store.operations.forTask("task").find(op => op.kind === "send")!;
    const owner = store.operations.occupant();
    assert.equal(send.attemptId, attemptId);
    const before = store.get("task")!;
    const files = () => fs.readdirSync(journal.dir).sort().map(name =>
      [name, fs.readFileSync(path.join(journal.dir, name))]);
    const original = files();

    let effects = 0;
    const forbidden = (): never => { effects++; throw Error("Recovery entered the native adapter"); };
    const client = new WorkBuddyClient(f.config);
    t.mock.method(client, "sendMessage", forbidden);
    t.mock.method(client, "cancel", forbidden);
    t.mock.method(DesktopQueue.prototype, "start", forbidden);
    t.mock.method(DesktopQueue.prototype, "prepare", forbidden);
    const coordinator = new TaskCoordinator(f.config, store, client, forbidden, forbidden);
    const service = new TaskApplicationService(coordinator, 3, f.runs);
    t.mock.method(Date, "now", () => when + 1000);

    await assert.rejects(coordinator.observeRecovery("task", "other-attempt"), { code: "STALE_ATTEMPT" });
    assert.deepEqual(store.get("task"), before);
    for (let i = 0; i < 2; i++) {
      const observed = await service.observeOperationRecovery(send.operationId);
      assert.equal(observed.attemptId, attemptId);
      assert.equal(observed.operation.operationId, send.operationId);
      assert.equal(observed.proof.close, null);
      assert.deepEqual(files(), original);
      assert.equal(journal.cancellationRequested(), false);
      assert.deepEqual(store.operations.occupant(), owner);
      assert.equal(store.operations.isClosed(store.get("task")!), false);
      assert.equal(store.listAttempts("task").length, 1);
      assert.equal(effects, 0);
    }
    if (claimed) assert.equal(store.get("task")!.state, "working");
    assert.notEqual(store.get("task")!.lastMessageId, before.lastMessageId);

    // Ordinary supervision still enforces the original deadline. It requests
    // cancellation only for a worker which already claimed the task.
    await service.sync("task");
    assert.equal(journal.snapshot()!.status, "blocked");
    assert.equal(journal.cancellationRequested(), claimed);
    assert.equal(effects, 0);
  });
}
