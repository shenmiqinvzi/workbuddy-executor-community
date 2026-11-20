import test from "node:test";
import assert from "node:assert/strict";
import {
  TaskConvergence,
  convergenceIntervalFromEnv,
  IN_FLIGHT_STATES,
  REVIEW_STATES,
  type ConvergenceCandidate,
} from "../src/task-convergence.js";

// The defect these tests pin down: the gateway only folded a run journal into the
// task store while an external reader asked (workbuddy_get_task / wait /
// get_messages). A10 therefore showed a native result at 11:07:27Z and the same
// event in the task stream at 11:17:34Z — 607 seconds later, exactly when a wait
// call arrived. The pump below is the missing unattended caller, so these tests
// assert the two properties that matter: it reads the same sync seam, and it
// cannot turn into a second dispatcher or an unbounded loop.

function candidate(taskId: string, state: string, updatedAt: string, attemptId: string | null = `attempt-${taskId}`): ConvergenceCandidate {
  return { taskId, state, updatedAt, attemptId };
}

test("one pass syncs every eligible candidate and reports the ones that converged", async () => {
  const pages: Record<string, ConvergenceCandidate[]> = {
    "queued,working": [candidate("task-b", "working", "2026-11-14T11:05:00.000Z"), candidate("task-a", "queued", "2026-11-14T11:00:00.000Z")],
    "needs_review,blocked": [],
  };
  const seen: string[] = [];
  const pump = new TaskConvergence(
    async (taskId) => { seen.push(taskId); },
    ({ states }) => pages[(states as readonly string[]).join(",")] ?? [],
  );
  const result = await pump.pumpOnce();
  assert.deepEqual(seen, ["task-a", "task-b"], "oldest record first, so a stalled task is never starved");
  assert.deepEqual(result.converged, ["task-a", "task-b"]);
  assert.equal(result.scanned, 2);
  assert.deepEqual(result.failed, []);
});

test("a task with no attempt id is skipped, because it has no journal to read", async () => {
  const seen: string[] = [];
  const pump = new TaskConvergence(
    async (taskId) => { seen.push(taskId); },
    ({ states }) => ((states as readonly string[])[0] === "queued"
      ? [candidate("no-attempt", "queued", "2026-11-14T11:00:00.000Z", null), candidate("with-attempt", "queued", "2026-11-14T11:01:00.000Z")]
      : []),
  );
  const result = await pump.pumpOnce();
  assert.deepEqual(seen, ["with-attempt"]);
  assert.equal(result.scanned, 1);
  assert.equal(result.skipped, 1);
});

test("one unreadable task does not freeze the others and is reported per task", async () => {
  const errors: unknown[] = [];
  const seen: string[] = [];
  const pump = new TaskConvergence(
    async (taskId) => { seen.push(taskId); if (taskId === "broken") throw new Error("journal unreadable"); },
    ({ states }) => ((states as readonly string[])[0] === "queued"
      ? [candidate("broken", "working", "2026-11-14T11:00:00.000Z"), candidate("healthy", "working", "2026-11-14T11:01:00.000Z")]
      : []),
    { onError: (error) => errors.push(error) },
  );
  const result = await pump.pumpOnce();
  assert.deepEqual(seen, ["broken", "healthy"], "the failing task is visited first and the pass continues");
  assert.deepEqual(result.converged, ["healthy"]);
  assert.deepEqual(result.failed.map((entry) => entry.taskId), ["broken"]);
  assert.match(result.failed[0]!.message, /journal unreadable/);
  assert.equal(errors.length, 1);
});

test("a pass never overlaps itself", async () => {
  let release: (() => void) | undefined;
  let syncs = 0;
  const pump = new TaskConvergence(
    async () => { syncs++; await new Promise<void>((resolve) => { release = resolve; }); },
    ({ states }) => ((states as readonly string[])[0] === "queued" ? [candidate("task-a", "working", "2026-11-14T11:00:00.000Z")] : []),
  );
  const first = pump.pumpOnce();
  const second = await pump.pumpOnce();
  assert.deepEqual(second, { scanned: 0, converged: [], skipped: 0, failed: [] }, "the reentrant pass does nothing");
  assert.equal(syncs, 1);
  release!();
  await first;
});

test("review rows only take the budget the in-flight attempts left over", async () => {
  const calls: string[][] = [];
  const pump = new TaskConvergence(
    async () => {},
    ({ states, limit }) => {
      calls.push([...(states as readonly string[])]);
      if ((states as readonly string[])[0] === "queued") {
        return [candidate("live-1", "queued", "2026-11-14T11:00:00.000Z"), candidate("live-2", "working", "2026-11-14T11:01:00.000Z")].slice(0, limit);
      }
      return [candidate("old-review", "needs_review", "2026-11-01T00:00:00.000Z")].slice(0, limit);
    },
    { batchLimit: 2 },
  );
  await pump.pumpOnce();
  assert.deepEqual(calls, [["queued", "working"]], "a full in-flight page leaves no budget, so old review rows cannot starve it");
  assert.deepEqual([...IN_FLIGHT_STATES], ["queued", "working"]);
  assert.deepEqual([...REVIEW_STATES], ["needs_review", "blocked"]);

  const spare: string[] = [];
  const withSpare = new TaskConvergence(
    async (taskId) => { spare.push(taskId); },
    ({ states, limit }) => ((states as readonly string[])[0] === "queued"
      ? [candidate("live-1", "queued", "2026-11-14T11:00:00.000Z")].slice(0, limit)
      : [candidate("old-review", "needs_review", "2026-11-01T00:00:00.000Z")].slice(0, limit)),
    { batchLimit: 2 },
  );
  await withSpare.pumpOnce();
  assert.deepEqual(spare, ["live-1", "old-review"], "the leftover slot still lets an older review row catch up");
});

test("the interval comes from the environment, and zero means disabled", () => {
  assert.equal(convergenceIntervalFromEnv({}), 3000);
  assert.equal(convergenceIntervalFromEnv({ WORKBUDDY_CONVERGENCE_INTERVAL_MS: "1500" }), 1500);
  assert.equal(convergenceIntervalFromEnv({ WORKBUDDY_CONVERGENCE_INTERVAL_MS: "0" }), 0);
  assert.equal(convergenceIntervalFromEnv({ WORKBUDDY_CONVERGENCE_INTERVAL_MS: "" }), 3000);
  assert.equal(convergenceIntervalFromEnv({ WORKBUDDY_CONVERGENCE_INTERVAL_MS: "soon" }), 3000, "an unparseable value keeps the default instead of disabling the pump");
  assert.equal(convergenceIntervalFromEnv({ WORKBUDDY_CONVERGENCE_INTERVAL_MS: "-1" }), 3000);
});

test("a disabled pump schedules nothing", () => {
  let scheduled = 0;
  const pump = new TaskConvergence(async () => {}, () => [], { intervalMs: 0, schedule: () => { scheduled++; return { cancel: () => {} }; } });
  assert.equal(pump.start(), false);
  assert.equal(scheduled, 0);
});

test("the timer drives passes until stop, and stop waits for the pass in flight", async () => {
  let tick: (() => void) | undefined;
  let cancelled = 0;
  let syncs = 0;
  let release: (() => void) | undefined;
  const pump = new TaskConvergence(
    async () => { syncs++; await new Promise<void>((resolve) => { release = resolve; }); },
    ({ states }) => ((states as readonly string[])[0] === "queued" ? [candidate("task-a", "working", "2026-11-14T11:00:00.000Z")] : []),
    { intervalMs: 3000, schedule: (callback) => { tick = callback; return { cancel: () => { cancelled++; } }; } },
  );
  assert.equal(pump.start(), true);
  tick!();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(syncs, 1);
  const stopping = pump.stop();
  assert.equal(cancelled, 1);
  release!();
  await stopping;
  assert.equal(syncs, 1, "no pass starts after stop");
});
