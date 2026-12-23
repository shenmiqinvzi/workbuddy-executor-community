import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import type { CommandSpec } from "../src/bounded-command.js";
import { runGatewayStage } from "../src/check-stages.js";
import { readPanelTask } from "../src/workbench-panel.js";
import { openWorkbenchReadStore } from "../scripts/workbench-read-store.mjs";
import { reviewFixture } from "./support/review-fixture.js";

type Fixture = Awaited<ReturnType<typeof reviewFixture>>;
const taskId = "task", checkId = "test";

function detail(f: Fixture) {
  const snapshot = () => ({
    task: f.current(), attempts: f.store.listAttempts(taskId), prompts: f.prompts(),
    writes: f.store.database.prepare("SELECT total_changes() AS count").get(),
  });
  const original = snapshot();
  const direct = readPanelTask(f.store, f.runs, taskId);
  if (!direct.ok) assert.fail(JSON.stringify(direct));
  const reader = openWorkbenchReadStore(f.store.file);
  try {
    const read = () => {
      const panel = readPanelTask(reader, f.runs, taskId);
      if (!panel.ok) assert.fail(JSON.stringify(panel));
      return panel;
    };
    const panel = read();
    assert.deepEqual(panel.reworkDraft, direct.reworkDraft);
    assert.deepEqual(read().reworkDraft, panel.reworkDraft);
    assert.deepEqual(snapshot(), original);
    return panel;
  } finally { reader.close(); }
}

test("U6.3 immutable semantic feedback follows the current revision and superseded reviews disappear", async t => {
  const f = await reviewFixture(t, "workbuddy", { semantic: true });
  await f.finish(true);
  const first = f.review(f.checks(), "failed");
  const draft = detail(f).reworkDraft!;
  assert.equal(draft.status, "review", draft.reasons.join(", "));
  assert.equal(draft.items[0]?.kind, "semantic");
  assert.equal(draft.items[0]?.expected, "Preserve the requested behavior");
  assert.match(draft.feedback, /Independent original requirement inspection/);
  const snapshot = f.service.readProjection(taskId);
  if (!snapshot.ok) assert.fail(JSON.stringify(snapshot));
  assert.deepEqual(f.service.readReworkDraft(snapshot), draft);
  const limited = structuredClone(snapshot);
  limited.contract!.effectiveMaxAttempts = 1;
  assert.match(f.service.readReworkDraft(limited)!.reasons.join(), /轮次/);
  const outOfScope = structuredClone(snapshot);
  outOfScope.workspaceScope!.check!.status = "failed";
  assert.match(f.service.readReworkDraft(outOfScope)!.reasons.join(), /越界/);
  const current = f.review(f.checks(), "passed", first.reviewId);
  assert.notEqual(first.reviewId, current.reviewId);
  assert.equal(f.service.readReworkDraft(snapshot), null);
  assert.equal(detail(f).reworkDraft, null);
  assert.throws(() => f.service.acceptReview({ ...f.op(), reviewId: first.reviewId }), { code: "REVIEW_STALE" });
});

test("U6.3 the gateway drafts current TAP failures without dispatching or borrowing an older attempt", async t => {
  // The child must use its requested TAP reporter instead of the parent test process's IPC.
  const context = process.env.NODE_TEST_CONTEXT;
  delete process.env.NODE_TEST_CONTEXT;
  t.after(() => { if (context !== undefined) process.env.NODE_TEST_CONTEXT = context; });
  const script = "src/suite.test.cjs", data = "src/outcomes.json";
  const f = await reviewFixture(t, "dsh", {
    commandSpec(workspace) {
      fs.writeFileSync(path.join(workspace, script), [
        "const { test } = require('node:test');",
        "const assert = require('node:assert/strict');",
        "for (const [name, ok] of Object.entries(require('./outcomes.json'))) test(name, () => assert.equal(ok, true));",
      ].join("\n"));
      fs.writeFileSync(path.join(workspace, data), JSON.stringify({ priorFailure: false, newRegression: true }));
      const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Synthetic Review",
        "-c", "user.email=review@example.invalid", "-c", "commit.gpgsign=false", ...args],
        { cwd: workspace, stdio: "pipe", windowsHide: true });
      git("add", "--", script, data);
      git("commit", "-qm", "Track the agreed checks and their inputs");
      return { executable: process.execPath, args: ["--test", "--test-reporter=tap", script],
        cwd: workspace, timeoutSeconds: 30, inputs: [script, data] };
    },
    async beforeSend(store, workspace, spec, runs) {
      const before = await runGatewayStage(store, runs, {
        taskId, checkId, workspace, spec, stage: "before", operationId: randomUUID(),
      }, "copy");
      assert.equal(before.status, "failed", before.reason ?? undefined);
    },
  });
  await f.finish(true, undefined, () => {
    fs.writeFileSync(path.join(f.workspace, data), JSON.stringify({ priorFailure: false, newRegression: false }));
  });
  const result = await f.service.runReviewCommand({ ...f.op(), checkId });
  assert.equal(result.status, "failed");
  const previous = f.review();
  const first = f.current(), panel = detail(f);
  const changes = panel.checkComparisons?.find(row => row.checkId === checkId)?.changes;
  assert.ok(changes?.comparable);
  assert.deepEqual(Object.fromEntries(changes.cases.map(c => [c.name, c.change])),
    { priorFailure: "persistent_failure", newRegression: "regression" });
  const draft = panel.reworkDraft;
  assert.ok(draft);
  assert.equal(draft.schemaVersion, 1);
  assert.equal(draft.kind, "rework");
  assert.equal(draft.taskId, taskId);
  assert.equal(draft.attemptId, first.attemptId);
  assert.equal(draft.revision, first.revision);
  assert.deepEqual(draft.scope, ["src/**"]);
  assert.ok(draft.recheck.some(entry => entry.includes(checkId)));
  const item = draft.items.find(entry => entry.checkId === checkId);
  assert.ok(item && item.kind === "command" && item.status === "failed");
  assert.ok(item.expected.trim() && item.reproduce.trim());
  for (const name of ["priorFailure", "newRegression"]) {
    assert.ok(item.actual.includes(name));
    assert.ok(draft.feedback.includes(name));
  }
  assert.equal(f.prompts(), 1);
  assert.equal(f.current().attempt, 1);

  // Only a separate, explicit continuation may create the next synthetic turn.
  await f.service.continue({ taskId, feedback: draft.feedback });
  await f.finish();
  const second = f.current();
  assert.equal(second.attempt, 2);
  assert.equal(second.sessionId, first.sessionId);
  assert.notEqual(second.attemptId, first.attemptId);
  assert.equal(f.prompts(), 2);
  const next = detail(f);
  assert.equal(next.checkComparisons?.find(row => row.checkId === checkId)?.after, null);
  assert.equal(next.reworkDraft, null);
  assert.throws(() => f.service.acceptReview({ ...f.op(), reviewId: previous.reviewId }), { code: "REVIEW_STALE" });
});

test("U6.3 an incomparable retest after adoption only drafts a paused follow-up for the closed task", async t => {
  const file = "src/change.js";
  let spec!: CommandSpec;
  const f = await reviewFixture(t, "workbuddy", {
    isolated: true,
    commandSpec(workspace) {
      spec = { executable: process.execPath, cwd: workspace, inputs: [path.join(workspace, file)], timeoutSeconds: 30,
        args: ["-e", "if (!require('node:fs').readFileSync('src/change.js','utf8').trim()) process.exit(1)"] };
      return spec;
    },
  });
  await f.finish(true, undefined, () => fs.writeFileSync(path.join(f.workspace, file), "approved\n"));
  const result = await f.service.runReviewCommand({ ...f.op(), checkId });
  assert.equal(result.status, "passed");
  const review = f.review();
  f.service.acceptReview({ ...f.op(), reviewId: review.reviewId });
  const preview = f.store.worktrees.preview(taskId);
  assert.ok(preview.canAdopt, preview.adoptionBlocker ?? undefined);
  const receipt = f.store.worktrees.finish(taskId, "adopt", preview.previewId);
  assert.equal(receipt.cleanupPending, false);
  const accepted = f.current();
  assert.equal(accepted.state, "accepted");
  assert.equal(detail(f).reworkDraft, null);
  const timezone = process.env.TZ;
  try {
    process.env.TZ = timezone === "UTC" ? "Asia/Shanghai" : "UTC";
    const retest = await runGatewayStage(f.store, f.runs, {
      taskId, checkId, spec, workspace: f.original, stage: "adopted", operationId: randomUUID(),
      attemptId: accepted.attemptId!, previewId: receipt.previewId,
    }, "copy");
    assert.equal(retest.status, "passed", retest.reason ?? undefined);
  } finally {
    if (timezone === undefined) delete process.env.TZ;
    else process.env.TZ = timezone;
  }
  const panel = detail(f);
  assert.equal(panel.checkComparisons?.[0]?.postChanges?.comparable, false);
  const draft = panel.reworkDraft;
  assert.ok(draft);
  assert.equal(draft.kind, "follow_up");
  assert.equal(draft.status, "paused");
  assert.equal(draft.attemptId, accepted.attemptId);
  assert.ok(draft.reasons.some(reason => reason.trim()));
  assert.ok(draft.items.some(item => item.checkId === checkId && item.kind === "command"));
  assert.ok(draft.feedback.trim());
  assert.ok(!f.service.statusView(accepted).allowedActions.includes("rework"));
  assert.deepEqual(f.current(), accepted);
  assert.deepEqual(f.store.worktrees.status(taskId).receipt, receipt);
  assert.match(fs.readFileSync(path.join(f.original, file), "utf8"), /^approved\r?\n$/);
});
