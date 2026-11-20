/**
 * P14: the recommendation that ships is the recommendation that is tested.
 *
 * The panel reaches the engine through the desktop transport, which imports the built
 * module. That is easy to get wrong in two ways: a stale build, or a second copy of the
 * ranking hidden in the transport. Both would leave the tested engine unused while the
 * product behaved differently. These cases compare the shipped path against the source.
 */
import assert from "node:assert/strict";
import test from "node:test";

import { recommendTask } from "../src/recommendation.js";
// @ts-expect-error — the transport is plain ESM without type declarations.
import { desktopCommandHandler } from "../scripts/workbench-desktop-commands.mjs";

/** The transport reads the clock itself, so the snapshot has to be fresh against the real one. */
const AT = (offsetMs: number) => new Date(Date.now() + offsetMs).toISOString();

const execution = { executorId: "dsh" as const, connectionId: "host-1", providerId: "provider-1", modelId: "model-a", reasoningEffort: null as string | null };
const model = { execution, credits: "x0.00", pricingVerified: true, blockedReason: null };
const source = {
  sourceId: JSON.stringify(["dsh", "host-1", "provider-1"]),
  executorId: "dsh", connectionId: "host-1", providerId: "provider-1",
  label: "dsh · provider-1 · host-1", state: "online", stateReason: null,
  dispatchable: true, stoppable: "unknown" as const, models: [model],
};
const catalog = {
  catalogId: "catalog-1", observedAt: AT(-60_000), expiresAt: AT(240_000),
  models: [model], sources: [source],
  policy: { version: "policy-1", maxAttempts: 2, maxTimeoutSeconds: 600, requireFree: false, selectionMode: "user_choice", allowed: [] },
  requiredFreeModel: null, dispatchEnabled: true, errors: [],
};
/** The request shape the desktop transport forwards: an intent plus optional constraints. */
const intent = {
  intent: {
    objective: "重构统计页的聚合逻辑并补齐缺口用例",
    allowedChanges: [
      "src/statistics-service.ts",
      "src/statistics-http.ts",
      "src/workbench-panel.ts",
      "test/statistics.test.ts",
      "workbench/statistics.mjs",
    ],
    checks: ["聚合结果与手工计算一致", "缺口用例失败时能看出差在哪"],
    maxAttempts: 1, timeoutSeconds: 300,
  },
};

/** One clock reading is the only thing the shipped path adds; drop it before comparing. */
function withoutClock(value: Record<string, unknown>): Record<string, unknown> {
  const copy: Record<string, unknown> = { ...value };
  delete copy.generatedAt;
  return copy;
}

test("P14 the desktop transport reaches the engine that was built from the tested source", async () => {
  const handler = desktopCommandHandler({ catalog: async () => catalog });
  const shipped = await handler("recommend", intent);
  const engine = recommendTask(intent, catalog, Date.now());

  assert.deepEqual(withoutClock(shipped), withoutClock(engine as unknown as Record<string, unknown>));
  assert.equal(shipped.readOnly, true, "a recommendation reads and never writes");
  assert.equal(shipped.mode, "recommend");
  assert.equal(shipped.attempt, null, "recommending must not create an attempt");
  assert.equal(shipped.nativeAttempt, "none");
  assert.equal(shipped.authorization.state, "none", "a recommendation authorizes nothing");
  assert.deepEqual(shipped.authorization.requires, ["preview", "confirmation"]);
});

test("P14 the shipped decision can be delegated without ever claiming authorization", async () => {
  const handler = desktopCommandHandler({ catalog: async () => catalog });
  const shipped = await handler("recommend", intent);
  assert.equal(shipped.decision, "delegate", `a wide scope is delegated, not called a small change (got ${shipped.decisionReason.code}: ${shipped.decisionReason.message})`);
  assert.equal(shipped.readOnly, true);
  assert.equal(shipped.authorization.state, "none");
  assert.equal(typeof shipped.decisionReason.code, "string");
});

test("P14 the build carries the same runtime surface as the source", async () => {
  const built = (await import("../dist/recommendation.js")) as Record<string, unknown>;
  const source = (await import("../src/recommendation.js")) as Record<string, unknown>;
  const keys = (value: Record<string, unknown>) => Object.keys(value).sort();
  assert.deepEqual(keys(built), keys(source), "a stale or incomplete build would show a different surface");
  assert.equal(typeof built.recommendTask, "function");
  assert.equal(built.RECOMMENDATION_SCHEMA, "workbuddy-executor/recommendation-1");
});
