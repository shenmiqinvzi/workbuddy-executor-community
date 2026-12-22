import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { AdmissionError } from "../src/collaboration.js";
import { automationFixture } from "./support/automation-fixture.js";

/**
 * P16: a saved policy narrows what may run; it is not the authorization for a task.
 *
 * With `requirePerTaskConfirmation` (the shipped CLI default), `decide` prints a one-shot ticket
 * bound to that decision and its contract digest, and `execute` refuses to create a plan without
 * it. These tests hold the boundary the ADR cares about: a policy that lasts a year can never
 * stand in for a confirmation nobody gave.
 */

const code = (error: unknown) => (error instanceof AdmissionError ? error.code : String(error));

async function rejects(promise: Promise<unknown>, expected: string) {
  try {
    await promise;
  } catch (error) {
    assert.equal(code(error), expected, `expected ${expected}, got ${code(error)}: ${(error as Error).message}`);
    return;
  }
  assert.fail(`expected ${expected}, but the call succeeded`);
}

const operator = { actor: "synthetic-operator", source: "user:synthetic-operator" };

function guarded(t: { after(fn: () => void): void }) {
  const fixture = automationFixture(t);
  const service = fixture.armed({ requirePerTaskConfirmation: true });
  service.setEnabled(true, operator);
  const saved = fixture.savePolicy(service);
  return { fixture, service, saved };
}

test("a pending decision cannot dispatch without the ticket decide printed", async (t) => {
  const { fixture, service, saved } = guarded(t);
  const decision = await service.decide({ proposal: fixture.proposal("p16-1"), policyId: saved.policy.policyId }, "codex");
  assert.equal(decision.status, "pending");
  assert.match(String((service.describe() as Record<string, unknown>).perTaskConfirmation), /true/);

  const ticket = service.confirmationFor(decision.decisionId);
  assert.ok(ticket, "decide hands out a ticket for a dispatchable decision");

  await rejects(service.execute(decision.decisionId, { operationId: randomUUID() }), "CONFIRMATION_REQUIRED");
  assert.equal(fixture.row<{ count: number }>("SELECT COUNT(*) AS count FROM collaboration_plans")!.count, 0);
  assert.equal(fixture.store.listTasks().length, 0);

  const dispatched = await service.execute(decision.decisionId, { operationId: randomUUID(), confirmationId: ticket! }) as Record<string, unknown>;
  assert.equal(dispatched.status, "dispatched");
  assert.equal(fixture.store.listTasks().length, 1);

  // The saving is spent, but a replay of the same operation is still the same outcome.
  const replay = await service.execute(decision.decisionId, { operationId: dispatched.operationId as string }) as Record<string, unknown>;
  assert.equal(replay.replay, true);
  fixture.close();
});

test("a ticket belongs to one decision, not to the policy that proposed it", async (t) => {
  const fixture = automationFixture(t);
  const service = fixture.armed({ requirePerTaskConfirmation: true });
  service.setEnabled(true, operator);
  const saved = fixture.savePolicy(service, { maxTasksPerWindow: 2 });

  const first = await service.decide({ proposal: fixture.proposal("p16-a"), policyId: saved.policy.policyId }, "codex");
  const second = await service.decide({ proposal: fixture.proposal("p16-b"), policyId: saved.policy.policyId }, "codex");
  const ticket = service.confirmationFor(first.decisionId)!;

  await rejects(service.execute(second.decisionId, { operationId: randomUUID(), confirmationId: ticket }), "CONFIRMATION_REQUIRED");
  assert.equal(fixture.store.listTasks().length, 0, "someone else's ticket never dispatches this task");

  const ok = await service.execute(first.decisionId, { operationId: randomUUID(), confirmationId: ticket }) as Record<string, unknown>;
  assert.equal(ok.status, "dispatched");
  assert.equal(fixture.store.listTasks().length, 1);
  fixture.close();
});

test("a blocked decision hands out no ticket at all", async (t) => {
  const { fixture, service, saved } = guarded(t);
  const decision = await service.decide(
    { proposal: fixture.proposal("p16-blocked", { scope: { allowedChanges: ["lib/**"], permittedMetadata: [] } }), policyId: saved.policy.policyId },
    "codex",
  );
  assert.equal(decision.status, "blocked");
  assert.equal(service.confirmationFor(decision.decisionId), null);
  await rejects(service.execute(decision.decisionId, { operationId: randomUUID() }), decision.blockedCode ?? "AUTOMATION_BLOCKED");
  fixture.close();
});

test("the ticket survives the process that printed it, and an old decision has none", async (t) => {
  const { fixture, service, saved } = guarded(t);
  const decision = await service.decide({ proposal: fixture.proposal("p16-cross"), policyId: saved.policy.policyId }, "codex");
  const ticket = service.confirmationFor(decision.decisionId)!;

  // A second service instance on the same database stands in for the second CLI invocation.
  const later = fixture.armed({ requirePerTaskConfirmation: true });
  const dispatched = await later.execute(decision.decisionId, { operationId: randomUUID(), confirmationId: ticket }) as Record<string, unknown>;
  assert.equal(dispatched.status, "dispatched");
  assert.equal(fixture.store.listTasks().length, 1);

  // A decision recorded before the switch existed has no ticket, so nothing can be prepared for it.
  fixture.raw("DELETE FROM automation_tickets WHERE decision_id = ?", decision.decisionId);
  assert.equal(later.confirmationFor(decision.decisionId), null);
  fixture.close();
});
