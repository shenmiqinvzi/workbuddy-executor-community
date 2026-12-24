import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { CrossReviewInputs } from "../src/cross-review-inputs.js";
import { repairScope } from "../src/cross-review-repair-scope.js";
import { operationDigest } from "../src/operation-admission.js";
import { reviewFixture } from "./support/review-fixture.js";

const invalid = { code: "CROSS_REVIEW_REPAIR_SCOPE" };

function accepted(f: Awaited<ReturnType<typeof reviewFixture>>) {
  const { reviewId } = f.review();
  f.service.acceptReview({ ...f.op(), reviewId });
  const inputs = new CrossReviewInputs(f.store, f.runs);
  const selection = { taskId: "task", context: ["README.md", "src/input.js"] };
  const inputId = randomUUID();
  inputs.prepare({ ...selection, inputId, expectedDigest: inputs.preview(selection).snapshotDigest });
  return inputs.get(inputId);
}

test("U10 repair scope expands a move and narrows a broad implementation to literal deliverables without writes", async t => {
  const f = await reviewFixture(t, "workbuddy", { isolated: true, crossReview: true, semantic: true, command: true });
  const added = Array.from({ length: 50 }, (_, i) => "src/bucket-" + i + "/example.js");
  await f.finish(true, undefined, () => {
    fs.writeFileSync(path.join(f.workspace, "src", "change.js"), "export const overdue = hours => hours > 48;\n");
    for (const name of added) {
      const file = path.join(f.workspace, name);
      fs.mkdirSync(path.dirname(file));
      fs.writeFileSync(file, "export const sample = true;\n");
    }
    fs.renameSync(path.join(f.workspace, "src", "remove.js"), path.join(f.workspace, "src", "moved.js"));
  });
  await f.service.runReviewCommand({ ...f.op(), checkId: "test" });
  const input = accepted(f);
  const { store } = f, { taskId, attemptId } = input.binding;
  const view = store.workspaceProtection.readView(taskId, attemptId);
  assert.equal(view.changesTruncated, true);
  assert.deepEqual(view.scope?.allowedChanges, ["src/**"]);
  assert.ok(store.workspaceProtection.latest(taskId, attemptId)!.changes.some(c => c.kind === "renamed"));
  const contract = store.getContract(taskId);
  assert.ok(contract.state === "found");
  const original = store.worktrees.status(taskId), task = store.get(taskId);
  const writes = () => store.database.prepare("SELECT total_changes() AS n").get()!.n;
  const before = writes();
  store.database.exec("PRAGMA query_only=ON");
  const result = repairScope(store, input);
  const names = [...added, "src/change.js", "src/moved.js", "src/remove.js"].sort();
  assert.deepEqual(result.scope, { allowedChanges: names, permittedMetadata: [] });
  assert.deepEqual(result.changes, names.map(file => ({ file, kind: file === "src/change.js" ? "modified" :
    file === "src/remove.js" ? "deleted" : "added" })));
  assert.deepEqual(result.checks, contract.record.contract.requiredChecks.map(({ id, kind, definition }) =>
    ({ id, kind, definitionDigest: operationDigest(definition) })));
  assert.ok(result.checks.some(check => check.kind === "command"));
  assert.equal(JSON.stringify(result).includes("independent verification"), false);
  assert.deepEqual(store.worktrees.status(taskId), original);
  assert.equal(store.worktrees.waitingCrossReview(taskId), true);
  assert.deepEqual(store.get(taskId), task);
  assert.equal(writes(), before);
  assert.match(fs.readFileSync(path.join(f.original, "src", "input.js"), "utf8"), /existing user change/);
  assert.ok(fs.existsSync(path.join(f.original, "src", "remove.js")));
});

test("U10 repair scope retains deletions and refuses mismatched bindings, path claims, patch and task state", async t => {
  const f = await reviewFixture(t, "dsh", { isolated: true, crossReview: true, semantic: true });
  await f.finish(true, undefined, () => fs.unlinkSync(path.join(f.workspace, "src", "remove.js")));
  const input = accepted(f), { taskId } = input;
  const store = f.restart();
  const read = () => repairScope(store, input);
  const initial = read();
  assert.deepEqual(initial.scope, { allowedChanges: ["src/remove.js"], permittedMetadata: [] });
  assert.deepEqual(initial.changes, [{ file: "src/remove.js", kind: "deleted" }]);
  const latest = store.workspaceProtection.latest(taskId, input.binding.attemptId)!;
  const preview = store.worktrees.preview(taskId);
  const previewMock = t.mock.method(store.worktrees, "preview", () => preview);
  for (const field of ["taskId", "attemptId", "contractHash", "reviewId", "patchDigest", "workspaceDigest"]) {
    assert.throws(() => repairScope(store, { ...input, binding: { ...input.binding, [field]: "stale" } }), invalid);
  }
  assert.throws(() => repairScope(store, { ...input, context: [...input.context, "src/remove.js"] }), invalid);
  assert.throws(() => repairScope(store, { ...input, diff: { ...input.diff, bytes: 1 } }), invalid);

  for (const changes of [
    [], [{ path: "src/remove.js", kind: "deleted" as const, category: "metadata" as const }],
    [{ path: "src/**", kind: "deleted" as const, category: "deliverable" as const }],
    [{ path: "src/remove.js", kind: "modified" as const, category: "deliverable" as const }],
    [...latest.changes, { path: "src/extra.js", kind: "added" as const, category: "deliverable" as const }],
  ]) {
    const mock = t.mock.method(store.workspaceProtection, "latest", () => ({ ...latest, changes }));
    assert.throws(read, invalid);
    mock.mock.restore();
  }
  previewMock.mock.restore();
  fs.writeFileSync(path.join(f.workspace, "src", "remove.js"), "different contents\n");
  assert.throws(read, invalid);
  fs.unlinkSync(path.join(f.workspace, "src", "remove.js"));
  const current = store.worktrees.preview(taskId);
  store.worktrees.finish(taskId, "discard", current.previewId);
  assert.throws(read, invalid);
  assert.equal(f.prompts(), 1);
});
