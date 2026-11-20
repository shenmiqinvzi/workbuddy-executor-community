import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { AdmissionError } from "../src/collaboration.js";
import { automationFixture } from "./support/automation-fixture.js";

/**
 * P18: a pause is a real, reversible state of the installation's automation switch.
 *
 * It is not a policy change, not a revocation and not a grant: the saved policy keeps its
 * lifetime and limits, and nothing resumes by itself. These tests hold the two properties the
 * product promises 鈥?a paused installation dispatches nothing, and resuming does not require
 * recreating the policy.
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

interface SwitchView {
  schemaVersion: number;
  enabled: boolean;
  paused: boolean;
  limits: string[];
  layers: { installation: { enabled: boolean; paused: boolean; changeEntry: string } };
}

const view = (service: { describe(): Record<string, unknown> }) => service.describe() as unknown as SwitchView;

test("a paused installation dispatches nothing and keeps the saved policy intact", async (t) => {
  const fixture = automationFixture(t);
  const service = fixture.armed();
  service.setEnabled(true, operator);
  const saved = fixture.savePolicy(service);
  const before = service.listPolicies(10).find((record) => record.policy.policyId === saved.policy.policyId)!;

  assert.equal(view(service).paused, false, "a fresh installation is not paused");

  const decision = await service.decide({ proposal: fixture.proposal("pause-1"), policyId: saved.policy.policyId }, "codex");
  assert.equal(decision.status, "pending");

  const paused = service.setPaused(true, operator);
  assert.equal(paused.paused, true);
  assert.equal(view(service).paused, true);
  assert.equal(view(service).layers.installation.paused, true);
  assert.match(view(service).layers.installation.changeEntry, /pause\|resume/);
  assert.ok(
    view(service).limits.some((line) => line.includes("nothing resumes by itself")),
    "the switch states that it does not resume on its own",
  );
  assert.equal(service.audit(10).filter((entry) => entry.action === "paused").length, 1);

  await rejects(service.execute(decision.decisionId, { operationId: randomUUID() }), "AUTOMATION_PAUSED");

  const afterBlocked = service.getDecision(decision.decisionId);
  assert.equal(afterBlocked.status, "pending");
  assert.equal(afterBlocked.planId, null);
  assert.equal(afterBlocked.operationId, null);
  assert.equal(fixture.row<{ count: number }>("SELECT COUNT(*) AS count FROM collaboration_plans")!.count, 0);
  assert.equal(fixture.store.listTasks().length, 0);
  assert.equal(service.audit(20).filter((entry) => entry.action === "decision_dispatch_intent").length, 0);

  const stillSaved = service.listPolicies(10).find((record) => record.policy.policyId === saved.policy.policyId)!;
  assert.equal(stillSaved.status, before.status, "pausing does not revoke the policy");
  assert.equal(stillSaved.policy.expiresAt, before.policy.expiresAt, "pausing does not extend or shorten the lifetime");
  assert.equal(stillSaved.policy.revision, before.policy.revision, "pausing does not revise the policy");

  const resumed = service.setPaused(false, operator);
  assert.equal(resumed.paused, false);
  assert.equal(service.audit(10).filter((entry) => entry.action === "resumed").length, 1);

  const dispatched = await service.execute(decision.decisionId, { operationId: randomUUID(), actor: "synthetic-operator" }) as Record<string, unknown>;
  assert.equal(dispatched.status, "dispatched", "the same decision dispatches after an explicit resume");
  assert.equal(service.getDecision(decision.decisionId).status, "dispatched");
  fixture.close();
});

test("a pause that commits during the probe still stops the dispatch", async (t) => {
  const fixture = automationFixture(t);
  let hold = false;
  const other = fixture.automation();
  const service = fixture.armed({
    probe: () => {
      // Someone pauses after execute() read the switch and while the observation is in flight;
      // the pre-effect transaction must re-read it and refuse.
      if (hold) other.setPaused(true, operator);
      return fixture.probe();
    },
  });
  service.setEnabled(true, operator);
  const saved = fixture.savePolicy(service);
  const decision = await service.decide({ proposal: fixture.proposal("pause-2"), policyId: saved.policy.policyId }, "codex");
  assert.equal(decision.status, "pending");

  hold = true;
  await rejects(service.execute(decision.decisionId, { operationId: randomUUID() }), "AUTOMATION_PAUSED");

  assert.equal(service.getDecision(decision.decisionId).status, "pending");
  assert.equal(fixture.row<{ count: number }>("SELECT COUNT(*) AS count FROM collaboration_plans")!.count, 0);
  assert.equal(fixture.store.listTasks().length, 0);
  fixture.close();
});

test("a schema-1 automation table gains the pause switch without losing what it already had", async (t) => {
  const fixture = automationFixture(t);
  const service = fixture.armed();
  service.setEnabled(true, operator);

  // Rebuild the state a previously released build leaves behind: no pause column, schema 1.
  fixture.raw("ALTER TABLE automation_meta DROP COLUMN paused");
  fixture.raw("UPDATE automation_meta SET schema_version = 1 WHERE id = 1");

  const migrated = fixture.automation();
  const described = view(migrated);
  assert.equal(described.schemaVersion, 3);
  assert.equal(described.enabled, true, "an installation that was enabled stays enabled");
  assert.equal(described.paused, false, "an upgrade starts unpaused");
  assert.equal(fixture.row<{ paused: number }>("SELECT paused FROM automation_meta WHERE id = 1")!.paused, 0);

  const again = fixture.automation();
  assert.equal(view(again).schemaVersion, 3, "a second start does not migrate twice");
  fixture.close();
});
