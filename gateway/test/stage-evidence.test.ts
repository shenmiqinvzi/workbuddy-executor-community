import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { lookupStage } from "../src/check-ledger.js";
import { AdmissionError } from "../src/collaboration.js";
import { desktopProjectId, resolveDesktopProject } from "../src/desktop-projects.js";
import { verifyStageSource } from "../src/stage-evidence.js";
import type { Stage } from "../src/stage-plan-validation.js";
import { reviewFixture } from "./support/review-fixture.js";

type Fixture = Awaited<ReturnType<typeof reviewFixture>>;
function project(workspace: string) {
  const resolved = resolveDesktopProject(workspace);
  assert.ok(resolved.ok);
  return { workspace, projectId: desktopProjectId(resolved.identity) };
}
function source(f: Fixture) {
  const saved = f.store.getContract("task");
  assert.ok(saved.state === "found");
  const { contract } = saved.record;
  const stage: Stage = { id: "implementation", role: contract.title, objective: contract.objective,
    dependencies: [], inputRefs: [], scope: contract.scope, deliverables: ["src/input.js"],
    requiredChecks: structuredClone(contract.requiredChecks).reverse(), deliveryConditions: ["Complete all checks"],
    timeoutSeconds: contract.timeoutSeconds, maxAttempts: contract.maxAttempts };
  for (const check of stage.requiredChecks) if (check.kind === "command") {
    const spec = JSON.parse(check.definition);
    spec.cwd = f.original;
    spec.inputs = ["src/input.js"];
    spec.args = spec.args.map((arg: string) => arg.replace(f.workspace, f.original));
    check.definition = JSON.stringify(spec);
  }
  const input = { taskId: "task", ...project(f.original), stage };
  return { stage, read: (patch: Partial<typeof input> = {}) => verifyStageSource(f.store, f.runs, { ...input, ...patch }) };
}
const denied = (error: unknown) => error instanceof AdmissionError && error.code === "STAGE_EVIDENCE" &&
  !/[/\\]|synthetic|worker|task_id/i.test(error.message);
const hash = (name: string) => createHash("sha256").update(fs.readFileSync(name)).digest("hex");

test("U8.3 binds a stopped report and independently accepted DSH review to the exact contract without writing", async t => {
  const f = await reviewFixture(t, "dsh", { semantic: true });
  const { stage, read } = source(f);
  assert.throws(() => read(), denied);
  await f.finish();
  const report = read();
  assert.deepEqual(report, { isolated: false, attemptId: f.current().attemptId, reportDigest: report.reportDigest,
    reviewId: null, reviewDigest: null, adoptionId: null, adoptedFiles: [], files: {} });
  assert.match(report.reportDigest, /^[a-f0-9]{64}$/);
  assert.throws(() => read({ taskId: "missing" }), denied);
  assert.throws(() => read(project(f.root)), denied);
  for (const patch of [{ role: "different" }, { objective: stage.objective + " stale" },
    { scope: { allowedChanges: ["other/**"], permittedMetadata: [] } }, { timeoutSeconds: 301 },
    { maxAttempts: 2 }, { requiredChecks: [] }]) assert.throws(() => read({ stage: { ...stage, ...patch } }), denied);
  const review = f.review();
  assert.deepEqual(read(), report);
  f.service.acceptReview({ ...f.op(), reviewId: review.reviewId });
  const changes = () => f.store.database.prepare("SELECT total_changes() AS n").get();
  const before = changes();
  const accepted = read();
  assert.equal(accepted.reviewId, review.reviewId);
  assert.match(accepted.reviewDigest!, /^[a-f0-9]{64}$/);
  assert.equal(accepted.reportDigest, report.reportDigest);
  assert.equal(accepted.adoptionId, null);
  assert.deepEqual(accepted.files, { "src/input.js": hash(f.source) });
  assert.deepEqual(changes(), before);
});

test("U8.3 a WorkBuddy self-report without a native stop cannot satisfy a report dependency", async t => {
  const f = await reviewFixture(t);
  await f.finish(false);
  assert.throws(() => source(f).read(), denied);
});

test("U8.3 isolated review, command inputs and adopted receipt retain identity after workspace removal", async t => {
  const f = await reviewFixture(t, "workbuddy", { isolated: true, semantic: true,
    commandSpec: workspace => ({ executable: process.execPath, cwd: workspace, timeoutSeconds: 10,
      inputs: [path.join(workspace, "src", "input.js")],
      args: ["-e", "process.stdout.write('private output')", "--", "--source=" + path.join(workspace, "src", "input.js")] }) });
  const changed = path.join(f.workspace, "src", "change.js");
  const added = path.join(f.workspace, "src", "nested", "new.js");
  await f.finish(true, undefined, () => {
    fs.writeFileSync(changed, "approved\n");
    fs.mkdirSync(path.dirname(added));
    fs.writeFileSync(added, "added\n");
  });
  const { stage, read } = source(f);
  const report = read();
  assert.equal(report.isolated, true);
  assert.throws(() => read(project(f.workspace)), denied);
  const other = structuredClone(stage);
  const command = other.requiredChecks.find(check => check.kind === "command")!;
  command.definition = command.definition.replace("--source=", "--other=");
  assert.throws(() => read({ stage: other }), denied);
  const result = await f.service.runReviewCommand({ ...f.op(), checkId: "test" });
  assert.equal(result.status, "passed");
  const batch = f.checks();
  const evidence = f.service.recordInspection({ ...f.op(), note: "Checked the actual delivery", files: [changed, added] });
  const review = f.service.review({ ...f.op(), machineCheckIds: batch.machineCheckIds, note: "Inspected changed module",
    semanticChecks: [{ checkId: "behavior", status: "passed", note: "Checked requirement", evidenceRefs: [evidence.evidenceId] }] });
  f.service.acceptReview({ ...f.op(), reviewId: review.reviewId });
  const accepted = read();
  assert.equal(accepted.reportDigest, report.reportDigest);
  assert.equal(accepted.reviewId, review.reviewId);
  assert.equal(accepted.adoptionId, null);
  assert.deepEqual(accepted.adoptedFiles, []);
  assert.deepEqual(accepted.files, { "src/input.js": hash(f.source), "src/change.js": hash(changed), "src/nested/new.js": hash(added) });
  assert.doesNotMatch(JSON.stringify(accepted), /private output|worker|[\\]/);
  const preview = f.store.worktrees.preview("task");
  const receipt = f.store.worktrees.finish("task", "adopt", preview.previewId);
  assert.equal(fs.existsSync(f.workspace), false);
  assert.deepEqual(read(), { ...accepted, adoptionId: preview.previewId, adoptedFiles: ["src/change.js", "src/nested/new.js"] });
  assert.throws(() => read(project(f.root)), denied);
  const save = f.store.database.prepare("UPDATE task_worktrees SET receipt=? WHERE task_id='task'");
  for (const files of [["src/change.js"], ["src/change.js", "src/change.js"], ["src/change.js", "src/input.js"]]) {
    save.run(JSON.stringify({ ...receipt, files }));
    assert.throws(() => read(), denied);
  }
  save.run(JSON.stringify(receipt));
  assert.equal(read().adoptionId, preview.previewId);
  const after = lookupStage(f.store.database, "gateway", { taskId: "task", attemptId: accepted.attemptId, checkId: "test", stage: "after" });
  fs.appendFileSync(after!.evidenceRef!, "tampered");
  assert.throws(() => read(), denied);
});

test("U8.3 a deletion retains independent acceptance but cannot prove downstream file visibility", async t => {
  const f = await reviewFixture(t, "dsh", { isolated: true, semantic: true });
  await f.finish(true, undefined, () => fs.unlinkSync(path.join(f.workspace, "src", "remove.js")));
  const { read } = source(f);
  const review = f.review();
  f.service.acceptReview({ ...f.op(), reviewId: review.reviewId });
  const accepted = read();
  const preview = f.store.worktrees.preview("task");
  f.store.worktrees.finish("task", "adopt", preview.previewId);
  assert.deepEqual(read(), accepted);
  assert.equal(accepted.reviewId, review.reviewId);
  assert.equal(accepted.adoptionId, null);
  assert.deepEqual(accepted.adoptedFiles, []);
});
