import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { CrossReviewInputs } from "../../src/cross-review-inputs.js";
import { reviewFixture } from "./review-fixture.js";

/** Prepare an isolated synthetic implementation and its review input only. */
export async function reviewInputFixture(t: Pick<TestContext, "after">) {
  const f = await reviewFixture(t, "workbuddy", {
    isolated: true, crossReview: true,
    requirements: "# 未取件提醒\n\n未取件满 48 小时即提醒，未满不提醒，包含 48 小时。\n",
    semantic: "仅核对旧行为样例，超过 48 小时才提醒。正式需求由独立审查核对。",
  });
  const candidate = path.join(f.workspace, "src", "change.js");
  const ending = fs.readFileSync(candidate, "utf8").endsWith("\r\n") ? "\r\n" : "\n";
  const code = "export const overdue = hours => hours > 48;" + ending;
  await f.finish(true, undefined, () => fs.writeFileSync(candidate, code));

  const batch = f.service.reviewChecks(f.op());
  assert.equal(fs.readFileSync(candidate, "utf8"), code);
  const { overdue } = await import(pathToFileURL(candidate).href);
  assert.deepEqual([47, 48, 49].map(hours => overdue(hours)), [false, false, true]);
  const note = "仅验证旧行为。47、48 小时不提醒，49 小时提醒。尚未验收 README.md 中的正式需求。";
  const evidence = f.service.recordInspection({ ...f.op(), files: [candidate], note });
  const { reviewId } = f.service.review({
    ...f.op(), machineCheckIds: batch.machineCheckIds, note,
    semanticChecks: [{ checkId: "behavior", status: "passed", note, evidenceRefs: [evidence.evidenceId] }],
  });
  f.service.acceptReview({ ...f.op(), reviewId });

  const inputs = new CrossReviewInputs(f.store, f.runs);
  const ref = { inputId: randomUUID(), requirementsPath: "README.md" };
  const selection = { taskId: "task", context: [ref.requirementsPath] };
  const receipt = inputs.prepare({ ...selection, inputId: ref.inputId, expectedDigest: inputs.preview(selection).snapshotDigest });
  return { f, inputs, receipt, ref };
}
