// P14: the six situations the recommendation must answer without guessing.
//
// Every case below is a whole recommendation request against a catalog the test
// builds itself; the assertions are the codes the shipped code returns, so a
// change in behaviour shows up here rather than in a screenshot.
import { test } from "node:test";
import assert from "node:assert/strict";
import { recommendTask } from "../src/recommendation.js";

const NOW = Date.parse("2026-11-16T06:00:00.000Z");

function model(modelId: string, credits: string | null, extra: Record<string, unknown> = {}) {
  return {
    execution: { executorId: "workbuddy", connectionId: "local-workbuddy", providerId: "workbuddy-native", modelId, reasoningEffort: null },
    credits,
    pricingVerified: credits !== null,
    ...extra,
  };
}

function catalog(overrides: Record<string, unknown> = {}) {
  const listed = model("probe-model", "x0.40");
  return {
    catalogId: "cat-probe",
    observedAt: "2026-11-16T05:59:00.000Z",
    expiresAt: "2026-11-16T06:04:00.000Z",
    models: [listed],
    sources: [{
      sourceId: JSON.stringify(["workbuddy", "local-workbuddy", "workbuddy-native"]),
      executorId: "workbuddy",
      connectionId: "local-workbuddy",
      providerId: "workbuddy-native",
      label: "本机 WorkBuddy",
      state: "online",
      stateReason: null,
      dispatchable: true,
    }],
    policy: { version: "policy-1", maxAttempts: 2, maxTimeoutSeconds: 3600, selectionMode: "user_choice" },
    dispatchEnabled: true,
    errors: [],
    ...overrides,
  };
}

function intent(overrides: Record<string, unknown> = {}) {
  return {
    title: "六态",
    objective: "read only probe",
    allowedChanges: ["a.txt", "b.txt", "c.txt", "d.txt"],
    permittedMetadata: [],
    checks: ["the file changes", "the build passes", "the tests pass", "the export parses"],
    maxAttempts: 2,
    timeoutSeconds: 1800,
    sessionId: null,
    ...overrides,
  };
}

test("an explicit selection wins and is never swapped for another source", () => {
  const result = recommendTask(
    { intent: intent(), constraints: { selection: model("probe-model", "x0.40").execution } },
    catalog(),
    NOW,
  );
  assert.equal(result.decision, "delegate");
  assert.equal(result.decisionReason.code, "user_selection_wins");
  assert.deepEqual(result.userSelection?.status, "available");
  assert.equal(result.recommended?.selection.modelId, "probe-model");
  assert.equal(result.authorization.state, "none");
  assert.deepEqual(result.authorization.requires, ["preview", "confirmation"]);
  assert.equal(result.attempt, null);
});

test("an unavailable explicit selection waits instead of falling back", () => {
  const disabled = catalog({
    sources: [{
      sourceId: JSON.stringify(["workbuddy", "local-workbuddy", "workbuddy-native"]),
      executorId: "workbuddy",
      connectionId: "local-workbuddy",
      providerId: "workbuddy-native",
      label: "本机 WorkBuddy",
      state: "disabled",
      stateReason: "执行器会话未连接。",
      dispatchable: false,
    }],
  });
  const result = recommendTask(
    { intent: intent(), constraints: { selection: model("probe-model", "x0.40").execution } },
    disabled,
    NOW,
  );
  assert.equal(result.decision, "wait");
  assert.equal(result.decisionReason.code, "user_selection_unavailable");
  assert.equal(result.userSelection?.status, "unavailable");
  assert.equal(result.recommended, null);
});

test("no statistics sample is stated as missing, not treated as zero", () => {
  const result = recommendTask({ intent: intent(), statistics: null }, catalog(), NOW);
  assert.equal(result.history.status, "unavailable");
  assert.equal(result.history.sampleSize, null);
  assert.deepEqual(result.history.claims, { savings: null, superiority: null });
  assert.ok(result.missing.some((entry) => entry.code === "no_statistics_sample"));
  assert.equal(result.recommended?.selection.modelId, "probe-model");
});

test("an unverified rate is reported as unknown cost, not as free", () => {
  const unknown = catalog({ models: [model("probe-model", null)] });
  const result = recommendTask({ intent: intent() }, unknown, NOW);
  assert.equal(result.decision, "delegate");
  const reasons = result.recommended?.reasons.map((entry) => entry.code) ?? [];
  assert.ok(reasons.includes("cost_unknown"));
  assert.equal(result.recommended?.cost.known, false);
  assert.equal(result.recommended?.cost.zero, false);
});

test("a free-only constraint refuses a paid model instead of ranking it", () => {
  const result = recommendTask({ intent: intent(), constraints: { freeOnly: true } }, catalog(), NOW);
  assert.equal(result.decision, "wait");
  assert.deepEqual(result.excluded.map((entry) => entry.code), ["free_only_not_verified"]);
  assert.equal(result.constraints.freeOnly, true);
});

test("a requested hard cost cap is refused, because nothing reserves spend", () => {
  const result = recommendTask(
    { intent: intent(), constraints: { hardCostCap: { credits: "x1.00" } } },
    catalog(),
    NOW,
  );
  assert.equal(result.decision, "wait");
  assert.equal(result.decisionReason.code, "hard_cost_cap_unsupported");
  assert.equal(result.constraints.hardCostCap.status, "unsupported");
  assert.equal(result.constraints.hardCostCap.requested, "x1.00");
});

test("an expired catalog waits and says the snapshot must be refreshed", () => {
  const stale = catalog({ expiresAt: "2026-11-16T05:00:00.000Z" });
  const result = recommendTask({ intent: intent() }, stale, NOW);
  assert.equal(result.decision, "wait");
  assert.equal(result.catalog.fresh, false);
  assert.deepEqual(result.excluded.map((entry) => entry.code), ["catalog_expired"]);
});

test("an outdated recommendation is flagged as drift when it is resubmitted", () => {
  const first = recommendTask({ intent: intent() }, catalog(), NOW);
  const resubmitted = recommendTask(
    {
      intent: intent(),
      previous: { digest: "0".repeat(64), catalogId: "cat-probe", policyVersion: "policy-1", selection: null },
    },
    catalog(),
    NOW,
  );
  assert.equal(resubmitted.decision, "delegate");
  assert.ok(resubmitted.drift, "a changed digest must be reported as drift");
  assert.deepEqual(resubmitted.drift!.codes, ["snapshot_changed"]);
  assert.equal(resubmitted.drift!.blockedForDispatch, true);
  assert.notEqual(first.digest, "0".repeat(64));
});
