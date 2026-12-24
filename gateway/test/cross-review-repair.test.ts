import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { CrossReviewDecisions } from "../src/cross-review-decisions.js";
import { CrossReviewExport } from "../src/cross-review-export.js";
import { CrossReviewRepair } from "../src/cross-review-repair.js";
import { operationDigest } from "../src/operation-admission.js";
import type { TaskStore } from "../src/task-store.js";
import { acceptedReviewFixture } from "./support/cross-review-accepted.js";

function ledger(store: TaskStore) {
  const tasks = store.listTasks();
  return {
    changes: store.database.prepare("SELECT total_changes() AS n").get()!.n,
    otherWrites: store.database.prepare("PRAGMA data_version").get()!.data_version,
    tasks,
    sends: tasks.flatMap(task => store.operations.forTask(task.taskId).filter(op => op.kind === "send")),
    trees: store.database.prepare("SELECT task_id, stage, receipt FROM task_worktrees ORDER BY task_id").all(),
    owner: store.operations.occupant(),
  };
}

async function decisionFixture(t: TestContext) {
  const fixture = await acceptedReviewFixture(t);
  const { f, dispatch, inputs, ref, evidence, workspace } = fixture;
  const { store } = f;
  const { inputId } = ref;
  const decisions = new CrossReviewDecisions(store, inputs, dispatch);
  const repair = new CrossReviewRepair(store, inputs, decisions);
  const b1 = {
    kind: "finding", first: 2, last: 2, decision: "confirmed", severity: "blocking",
    steps: "Evaluate overdue(48)", expected: "true", actual: "false", impact: "Missed reminder",
    reason: "The strict comparison excludes the inclusive threshold.",
    requirement: { first: 3, last: 3 }, target: { file: "files/src/change.js", first: 1, last: 1 },
  };
  const b2 = {
    ...b1, first: 3, last: 3, decision: "dismissed", steps: "Evaluate overdue(47)",
    expected: "false", actual: "false", impact: "No early reminder", reason: "The claimed early reminder does not reproduce.",
  };
  const request = {
    inputId, requestId: randomUUID(), expectedEvidenceDigest: evidence.evidenceDigest,
    findings: { coverage: "reviewed_findings", limits: "Only the 47 and 48 hour boundary cases were verified.", segments: [
      { kind: "context", first: 1, last: 1, reason: "Report header" }, b1, b2,
      { kind: "context", first: 4, last: 4, reason: "Report scope" },
    ] },
  };

  const materials = () => [
    path.join(f.original, "src", "change.js"), path.join(f.original, "src", "input.js"),
    path.join(f.workspace, "src", "change.js"), path.join(workspace, "patch.diff"),
    path.join(workspace, "files", "README.md"), path.join(workspace, "files", "src", "change.js"),
  ].map(file => fs.readFileSync(file));
  const bytes = materials();
  const preview = decisions.preview(request);
  const query = { inputId, expectedDecisionDigest: preview.decisionDigest };
  const record = () => decisions.recordFromLocalCoordinator({ ...request, expectedDecisionDigest: preview.decisionDigest });
  return { ...fixture, inputId, decisions, repair, materials, bytes, query, record };
}

test("U10 repair draft requires a recorded current decision and keeps only confirmed findings without dispatch or adoption", async t => {
  const { f, evidence, workspace, reopen, inputId, decisions, repair, materials, bytes, query, record } = await decisionFixture(t);
  const { store } = f;
  assert.equal(decisions.get(inputId).status, "absent");
  const pending = ledger(store);
  assert.throws(() => repair.draft(query));
  assert.deepEqual(ledger(store), pending);
  const recorded = record();
  assert.deepEqual(recorded.counts, { confirmed: 1, dismissed: 1, unresolved: 0, confirmedBlocking: 1 });
  const confirmed = recorded.findings.segments[1]!;
  assert.ok(confirmed.kind === "finding" && confirmed.decision === "confirmed");
  const implementation = store.getContract(evidence.implementation.taskId);
  assert.ok(implementation.state === "found");
  assert.deepEqual(implementation.record.contract.scope.allowedChanges, ["src/**"]);

  const before = ledger(store);
  assert.equal(before.tasks.length, 2);
  assert.equal(before.sends.length, 2);
  assert.equal(f.prompts(), 1);
  assert.throws(() => repair.draft({ inputId, expectedDecisionDigest: evidence.evidenceDigest }));
  const draft = repair.draft(query);
  assert.equal(draft.version, "review-repair/1");
  assert.equal(draft.inputId, inputId);
  assert.equal(draft.decisionRequestId, recorded.requestId);
  assert.equal(draft.decisionDigest, recorded.decisionDigest);
  assert.deepEqual(draft.evidence, recorded.evidence);
  assert.deepEqual(draft.findings, [confirmed]);
  assert.equal(draft.dismissedCount, 1);
  assert.equal(draft.unresolvedCount, 0);
  assert.deepEqual(draft.scope, { allowedChanges: ["src/change.js"], permittedMetadata: [] });
  assert.deepEqual(draft.changes, [{ file: "src/change.js", kind: "modified" }]);
  assert.deepEqual(draft.checks, [{
    id: "behavior", kind: "semantic",
    definitionDigest: operationDigest(implementation.record.contract.requiredChecks[0]!.definition),
  }]);
  assert.equal(draft.requiresNewWorktree, true);
  assert.equal(draft.requiresFreshReview, true);
  assert.equal(draft.requiresNewAuthorization, true);
  assert.equal(draft.dispatchAuthorized, false);
  assert.equal(draft.adoptionAuthorized, false);
  const { draftDigest, ...body } = draft;
  assert.equal(draftDigest, operationDigest(["review-repair-draft/1", body]));
  assert.deepEqual(ledger(store), before);
  assert.deepEqual(materials(), bytes);

  const peer = reopen();
  peer.store.database.exec("PRAGMA query_only=ON");
  const otherDecisions = new CrossReviewDecisions(peer.store, peer.inputs, peer.dispatch);
  const other = new CrossReviewRepair(peer.store, peer.inputs, otherDecisions);
  const reopened = ledger(peer.store);
  assert.deepEqual(other.draft(query), draft);
  assert.deepEqual(ledger(peer.store), reopened);
  assert.deepEqual(materials(), bytes);
  const { taskId } = evidence.implementation;
  const gate = store.worktrees.preview(taskId);
  assert.equal(gate.canAdopt, false);
  assert.equal(gate.adoptionBlocker, "WORKTREE_CROSS_REVIEW_REQUIRED");
  assert.throws(() => store.worktrees.finish(taskId, "adopt", gate.previewId));
  assert.deepEqual(materials(), bytes);

  // A saved history remains available for audit, but no longer supports a draft.
  fs.appendFileSync(path.join(workspace, "files", "README.md"), "Changed after review\n");
  assert.equal(otherDecisions.get(inputId).status, "history_only");
  const changed = ledger(peer.store);
  assert.throws(() => other.draft(query));
  assert.throws(() => repair.draft(query));
  assert.deepEqual(ledger(peer.store), changed);
  assert.deepEqual(changed.tasks, before.tasks);
  assert.deepEqual(changed.sends, before.sends);
  assert.deepEqual(changed.trees, before.trees);
  assert.ok(store.worktrees.waitingCrossReview(taskId));
  assert.equal(f.prompts(), 1);
});

test("U10 controlled repair export requires explicit consent and survives separate disposal of the source", async t => {
  const { f, inputs, evidence, workspace, reopen, repair, materials, bytes, query, record } = await decisionFixture(t);
  const { store } = f;
  const { taskId } = evidence.implementation;
  record();
  const draft = repair.draft(query);
  const request = { ...query, expectedDraftDigest: draft.draftDigest };
  const exporter = new CrossReviewExport(store, inputs, repair);
  const original = inputs.get(query.inputId);
  const inventory = (root: string) => fs.readdirSync(root, { recursive: true, encoding: "utf8" }).sort();
  const tree = () => inventory(path.dirname(store.file));
  const before = ledger(store), entries = tree();
  const preview = exporter.preview(request);
  const { exportDigest, ...details } = preview;
  assert.equal(exportDigest, operationDigest(["repair-export-preview/1", details]));
  assert.deepEqual(preview.findingIds, draft.findings.map(item => item.findingId));
  assert.deepEqual(preview.changes, [{ file: "src/change.js", kind: "modified" }]);
  assert.deepEqual(preview.files, original.files.filter(file => file.path === "src/change.js"));
  assert.deepEqual(preview.diff, original.diff);
  assert.equal(preview.adoptionAuthorized, false);
  assert.equal(preview.discardAuthorized, false);
  assert.equal(preview.dispatchAuthorized, false);
  const exportId = randomUUID();
  const unconfirmed = { ...request, exportId, expectedExportDigest: preview.exportDigest };
  const approved = { ...unconfirmed, action: "save_repair_input" as const };
  assert.throws(() => exporter.saveFromLocalCoordinator(unconfirmed), { code: "CROSS_REVIEW_EXPORT_INVALID" });
  assert.throws(() => exporter.saveFromLocalCoordinator({ ...approved, expectedExportDigest: draft.draftDigest }),
    { code: "CROSS_REVIEW_EXPORT_STALE" });
  assert.throws(() => exporter.get(exportId), { code: "CROSS_REVIEW_EXPORT_UNKNOWN" });
  assert.deepEqual(ledger(store), before);
  assert.deepEqual(tree(), entries);
  assert.deepEqual(materials(), bytes);

  const cli = spawnSync(process.execPath, ["--no-warnings", "--import",
    new URL("./support/typescript-loader.mjs", import.meta.url).href,
    fileURLToPath(new URL("../src/cross-review-decision-cli.ts", import.meta.url)), "--save-repair-input"], {
    cwd: f.root, input: JSON.stringify(approved), encoding: "utf8", windowsHide: true, timeout: 180_000,
    env: { ...process.env, WORKBUDDY_DB_FILE: store.file, WORKBUDDY_RUNS_DIR: f.runs },
  });
  assert.equal(cli.status, 0, cli.error?.message ?? cli.stderr.slice(-200));
  assert.equal(cli.stderr, "");
  const saved = exporter.get(exportId);
  assert.deepEqual(JSON.parse(cli.stdout), {
    ok: true, exportId, receiptDigest: saved.receiptDigest,
    adoptionAuthorized: false, discardAuthorized: false, dispatchAuthorized: false,
  });
  assert.equal(saved.exportId, exportId);
  assert.deepEqual(saved.preview, preview);
  assert.equal(saved.adoptionAuthorized, false);
  assert.equal(saved.discardAuthorized, false);
  assert.equal(saved.dispatchAuthorized, false);
  assert.match(saved.receiptDigest, /^[a-f0-9]{64}$/);
  assert.match(saved.directoryDigest, /^[a-f0-9]{64}$/);
  assert.notEqual(saved.directory, workspace);
  assert.equal(path.dirname(saved.directory), path.dirname(store.file));
  assert.deepEqual(inventory(saved.directory), ["files", path.join("files", "src"),
    path.join("files", "src", "change.js"), "patch.diff"].sort());
  const candidate = path.join(saved.directory, "files", "src", "change.js");
  const patch = path.join(saved.directory, "patch.diff");
  assert.deepEqual(fs.readFileSync(candidate), fs.readFileSync(path.join(f.workspace, "src", "change.js")));
  assert.deepEqual(fs.readFileSync(patch), fs.readFileSync(path.join(workspace, "patch.diff")));
  const after = ledger(store), exported = tree();
  assert.deepEqual(after.tasks, before.tasks);
  assert.deepEqual(after.sends, before.sends);
  assert.deepEqual(after.trees, before.trees);
  assert.deepEqual(exporter.get(exportId), saved);
  assert.deepEqual(exporter.saveFromLocalCoordinator(approved), saved);
  for (const change of [{ expectedDraftDigest: preview.exportDigest }, { exportId: randomUUID() }])
    assert.throws(() => exporter.saveFromLocalCoordinator({ ...approved, ...change }), { code: "CROSS_REVIEW_EXPORT_CONFLICT" });
  assert.deepEqual(ledger(store), after);
  assert.deepEqual(tree(), exported);
  assert.deepEqual(materials(), bytes);
  const gate = store.worktrees.preview(taskId);
  assert.equal(gate.previewId, preview.previewId);
  assert.equal(gate.canAdopt, false);
  assert.equal(gate.adoptionBlocker, "WORKTREE_CROSS_REVIEW_REQUIRED");
  assert.throws(() => store.worktrees.finish(taskId, "adopt", gate.previewId), { code: "WORKTREE_CROSS_REVIEW_REQUIRED" });

  const peer = reopen();
  peer.store.database.exec("PRAGMA query_only=ON");
  const decisions = new CrossReviewDecisions(peer.store, peer.inputs, peer.dispatch);
  const reader = new CrossReviewExport(peer.store, peer.inputs, new CrossReviewRepair(peer.store, peer.inputs, decisions));
  assert.deepEqual(reader.get(exportId), saved);
  // A separate decision on the temporary implementation cannot erase the exported snapshot.
  const discarded = store.worktrees.finish(taskId, "discard", gate.previewId);
  assert.equal(discarded.decision, "discard");
  assert.equal(discarded.cleanupPending, false);
  assert.equal(fs.existsSync(f.workspace), false);
  assert.throws(() => exporter.preview(request));
  assert.deepEqual(reader.get(exportId), saved);
  fs.appendFileSync(path.join(f.original, "src", "change.js"), "changed after disposal\n");
  fs.appendFileSync(path.join(workspace, "files", "README.md"), "changed context\n");
  assert.deepEqual(reader.get(exportId), saved);
  assert.deepEqual(reader.saveFromLocalCoordinator(approved), saved);
  // A byte-identical replacement is a different file and must invalidate the receipt.
  const copy = path.join(f.root, "former-candidate.js");
  fs.renameSync(candidate, copy);
  fs.copyFileSync(copy, candidate);
  assert.deepEqual(fs.readFileSync(candidate), fs.readFileSync(copy));
  assert.throws(() => reader.get(exportId), { code: "CROSS_REVIEW_EXPORT_STALE" });
  assert.throws(() => exporter.saveFromLocalCoordinator(approved), { code: "CROSS_REVIEW_EXPORT_STALE" });
  assert.equal(f.prompts(), 1);
});
