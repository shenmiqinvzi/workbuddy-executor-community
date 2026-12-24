import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { CrossReviewDrafts } from "../src/cross-review-drafts.js";
import { CrossReviewInputs } from "../src/cross-review-inputs.js";
import { TASK_CONTRACT_V2_SCHEMA_VERSION, type ExecutionSelection } from "../src/task-contract.js";
import { reviewFixture } from "./support/review-fixture.js";

const stale = { code: "CROSS_REVIEW_STALE" };
const requirements = { code: "CROSS_REVIEW_REQUIREMENTS" };
const terms = { code: "CROSS_REVIEW_TERMS" };
const unconfirmed = { code: "CONFIRMATION_REQUIRED" };

function execution(executorId: ExecutionSelection["executorId"]): ExecutionSelection {
  return { executorId, connectionId: "review-connection", providerId: "review-provider",
    modelId: "different-model", reasoningEffort: executorId === "dsh" ? "high" : null };
}

function inventory(root: string) {
  return fs.readdirSync(root, { recursive: true, encoding: "utf8" }).sort().map(name => {
    const file = path.join(root, name);
    return [name, fs.lstatSync(file).isFile() ? createHash("sha256").update(fs.readFileSync(file)).digest("hex") : null];
  });
}

for (const executor of ["workbuddy", "dsh"] as const) {
  test("U10 " + executor + " review drafts require the other executor, exact read-only terms and fresh authority", async t => {
    const f = await reviewFixture(t, executor, { isolated: true, crossReview: true, semantic: true });
    const changed = path.join(f.workspace, "src", "change.js");
    await f.finish(true, undefined, () => fs.writeFileSync(changed, "export const expired = age => age > 48;\n"));
    const { reviewId } = f.review();
    f.service.acceptReview({ ...f.op(), reviewId });
    const inputs = new CrossReviewInputs(f.store, f.runs);
    const source = { taskId: "task", context: ["README.md"] };
    const inputId = randomUUID(), expectedDigest = inputs.preview(source).snapshotDigest;
    const receipt = inputs.prepare({ ...source, inputId, expectedDigest });
    let catalogCalls = 0;
    const drafts = new CrossReviewDrafts(inputs, f.store, f.service, async () => {
      catalogCalls++;
      throw Error("No reviewed proposal should reach the catalog in this test");
    });
    const selection = { inputId, requirementsPath: "README.md" };
    const db = f.store.database;
    const state = () => ({
      writes: db.prepare("SELECT total_changes() AS writes").get(), external: db.prepare("PRAGMA data_version").get(),
      tasks: f.store.listTasks(), slot: f.store.operations.occupant(), prompts: f.prompts(), catalogCalls,
      files: [f.original, f.workspace, receipt.directory].map(inventory),
    });
    const initial = state();
    db.exec("PRAGMA query_only=ON");
    const draft = drafts.draft(selection);
    const opposite = executor === "workbuddy" ? "dsh" : "workbuddy";
    assert.equal(draft.inputId, inputId);
    assert.equal(draft.requiredExecutor, opposite);
    assert.equal(draft.workspace, receipt.directory);
    assert.notEqual(draft.workspace, f.workspace);
    assert.notEqual(draft.workspace, f.original);
    assert.deepEqual(draft.binding, receipt.binding);
    assert.equal(draft.binding.reviewId, reviewId);
    assert.equal(draft.requirements, "files/README.md");
    assert.deepEqual(draft.files.slice().sort(), ["files/README.md", "files/src/change.js", "patch.diff"]);
    assert.match(draft.draftDigest, /^[a-f0-9]{64}$/);
    assert.deepEqual(draft.terms.scope, { allowedChanges: [], permittedMetadata: [] });
    assert.deepEqual(draft.terms.requiredChecks.map(check => check.kind), ["semantic"]);
    assert.equal(draft.terms.maxAttempts, 1);
    assert(!("execution" in draft.terms) && !("collaboration" in draft.terms));
    assert(draft.terms.objective.includes(draft.requirements) && draft.terms.objective.includes(expectedDigest));
    for (const value of [f.original, f.workspace, "export const expired", "Protected fixture", "synthetic-user-choice"])
      assert(!JSON.stringify(draft.terms).includes(JSON.stringify(value).slice(1, -1)));
    // A delivered file can be nonempty and readable without being a requirement.
    const wrong = executor === "workbuddy" ? "src/change.js" : "";
    assert.throws(() => drafts.draft({ ...selection, requirementsPath: wrong }), requirements);
    assert.deepEqual(state(), initial);

    const taskId = "review-" + executor;
    const contract = { schemaVersion: TASK_CONTRACT_V2_SCHEMA_VERSION, ...draft.terms, taskId,
      execution: execution(opposite), collaboration: { planId: "pending", expectedPlanRevision: "pending" } };
    const request = { ...selection, expectedDigest: draft.draftDigest, taskId, contract, sessionId: "review-session" };
    const sameSide = { ...contract, execution: execution(executor) };
    await assert.rejects(drafts.inspect({ ...request, contract: sameSide }), { code: "CROSS_REVIEW_EXECUTOR" });
    if (executor === "workbuddy") {
      const old = (draft.draftDigest[0] === "0" ? "1" : "0") + draft.draftDigest.slice(1);
      await assert.rejects(drafts.inspect({ ...request, expectedDigest: old, contract: sameSide }), stale);
      const scope = { ...contract.scope, allowedChanges: ["files/**"] };
      await assert.rejects(drafts.inspect({ ...request, contract: { ...contract, scope } }), terms);
      await assert.rejects(drafts.inspect({ ...request, taskId: source.taskId,
        contract: { ...contract, taskId: source.taskId } }), { code: "CROSS_REVIEW_TASK" });
    } else {
      const scope = { ...contract.scope, permittedMetadata: ["result.md"] };
      await assert.rejects(drafts.inspect({ ...request, contract: { ...contract, scope } }), terms);
      await assert.rejects(drafts.inspect({ ...request, contract: { ...contract, requiredChecks: [] } }), terms);
      const saved = f.store.getContract(source.taskId);
      assert(saved.state === "found" && "collaboration" in saved.record.contract);
      await assert.rejects(drafts.inspect({ ...request,
        contract: { ...contract, collaboration: saved.record.contract.collaboration } }), unconfirmed);
    }
    assert.deepEqual(state(), initial);

    // Register only the proposed reviewer. No authorization is granted here.
    db.exec("PRAGMA query_only=OFF");
    f.service.registerWorkspace(draft.terms.workspaceId, draft.workspace, "Synthetic review materials");
    const plan = f.service.createCollaborationPlan(contract, { mode: "manual", reason: "Unsigned review proposal" });
    const unsigned = { ...request, contract: { ...contract,
      collaboration: { planId: plan.planId, expectedPlanRevision: plan.revision } } };
    const before = state();
    db.exec("PRAGMA query_only=ON");
    await assert.rejects(drafts.inspect(unsigned), unconfirmed);
    const file = path.join(draft.workspace, executor === "workbuddy" ? "patch.diff" : draft.requirements);
    const bytes = fs.readFileSync(file);
    try {
      fs.appendFileSync(file, "replacement\n");
      if (executor === "workbuddy") assert.throws(() => drafts.draft(selection), stale);
      else await assert.rejects(drafts.inspect(unsigned), stale);
    } finally { fs.writeFileSync(file, bytes); }
    assert.equal(f.service.getCollaborationPlan(plan.planId).consumedBy, null);
    assert.equal(f.store.get(taskId), undefined);
    assert.equal(catalogCalls, 0);
    assert.deepEqual(state(), before);
    assert.deepEqual(before.files, initial.files);
  });
}
