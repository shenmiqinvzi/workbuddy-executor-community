import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DesktopDispatchSession, type DesktopCatalogSource, type DesktopReceipt } from "../src/desktop-dispatch.js";
import { DesktopControlSession, type DesktopControlDraft, type DesktopControlReceipt, type DesktopControlSnapshot } from "../src/desktop-control.js";
import { ConfirmationLedger } from "../src/desktop-confirmation.js";
import { defaultModelPolicy } from "../src/collaboration.js";

const hasCode = (code: string) => (error: unknown) => !!error && typeof error === "object" && "code" in error && error.code === code;

function dispatchFixture(t: { after: (fn: () => void) => void }) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "desktop-confirmation-"))), project = path.join(dir, "project");
  fs.mkdirSync(project);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }));
  let now = Date.parse("2026-11-14T12:00:00.000Z"), enqueued = 0;
  const source: DesktopCatalogSource = { models: [{ execution: { executorId: "workbuddy", connectionId: "local-workbuddy", providerId: "workbuddy-native", modelId: "synthetic-model", reasoningEffort: null }, credits: null, pricingVerified: false }], sessions: [], policy: defaultModelPolicy(), requiredFreeModel: null, dispatchEnabled: true, errors: [] };
  const receipts = new Map<string, DesktopReceipt>();
  const session = new DesktopDispatchSession({ requireConfirmation: true, catalog: async () => structuredClone(source), now: () => now, receipt: id => receipts.get(id) ?? null,
    enqueue: async draft => { enqueued++; const receipt: DesktopReceipt = { requestId: draft.draftId, taskId: draft.taskId, operationId: draft.operationId, state: "launch_requested" }; receipts.set(draft.draftId, receipt); return receipt; } });
  const draft = async (override: Record<string, unknown> = {}) => {
    const catalog = await session.catalog();
    return session.preview({ catalogId: catalog.catalogId, modelKey: catalog.models[0]!.key, workspace: project, title: "Synthetic scoped task", objective: "Update the explicitly allowed file",
      allowedChanges: ["src/**"], permittedMetadata: [], checks: ["Independent check of the requested behavior"], maxAttempts: 1, timeoutSeconds: 600, sessionId: null, ...override });
  };
  return { session, draft, get enqueued() { return enqueued; }, advance: () => { now += 300_001; } };
}

function controlFixture(t: { after: (fn: () => void) => void }) {
  let enqueued = 0;
  const receipts = new Map<string, DesktopControlReceipt>();
  const snapshot: DesktopControlSnapshot = { taskId: "task-1", attemptId: "attempt-1", revision: "r1", title: "Synthetic", workspace: "C:/synthetic",
    allowedActions: ["rework"], remoteStopped: true, displayState: "needs_review", model: "synthetic-model", rate: null, attempt: 1, attemptLimit: 3,
    executorId: "workbuddy", connectionId: "local-workbuddy", providerId: "workbuddy-native", reasoningEffort: null, currentReviewId: null, requirements: [] };
  const session = new DesktopControlSession({ requireConfirmation: true, inspect: async () => structuredClone(snapshot), receipt: id => receipts.get(id) ?? null, forAttempt: () => [],
    enqueue: async (draft: DesktopControlDraft) => { enqueued++; const receipt: DesktopControlReceipt = { requestId: draft.requestId, taskId: draft.taskId, attemptId: draft.attemptId, state: "requested" } as DesktopControlReceipt; receipts.set(draft.requestId, receipt); return receipt; } });
  t.after(() => void 0);
  return { session, get enqueued() { return enqueued; } };
}

test("a dispatch needs the identity of the window that showed the agreement", async t => {
  const f = dispatchFixture(t), value = await f.draft();
  await assert.rejects(f.session.commit(value.draftId, value.digest), hasCode("CONFIRMATION_REQUIRED"));
  assert.equal(f.enqueued, 0, "an unconfirmed commit reaches no executor");
  assert.equal(f.session.confirmation("00000000-0000-4000-8000-000000000000"), null);

  const shown = f.session.review(value.draftId, value.digest);
  assert.equal(typeof shown.confirmationId, "string");
  const receipt = await f.session.commit(value.draftId, value.digest, shown.confirmationId);
  assert.equal(f.enqueued, 1);
  assert.equal(receipt.taskId, value.taskId);
  const spent = f.session.confirmation(shown.confirmationId);
  assert.ok(spent?.consumedAt, "the window is spent once it produced an action");
  // A retry of the same commit is the same request, not a second dispatch.
  assert.deepEqual(await f.session.commit(value.draftId, value.digest, shown.confirmationId), receipt);
  assert.equal(f.enqueued, 1);
});

test("a confirmation belongs to one agreement and one action", async t => {
  const f = dispatchFixture(t);
  const first = await f.draft(), second = await f.draft({ objective: "Update only the other allowed file" });
  assert.notEqual(first.taskId, second.taskId);
  const shown = f.session.review(first.draftId, first.digest);
  await assert.rejects(f.session.commit(second.draftId, second.digest, shown.confirmationId), hasCode("CONFIRMATION_REQUIRED"));
  assert.equal(f.enqueued, 0, "a window shown for one agreement cannot dispatch another");

  const control = controlFixture(t);
  const preview = await control.session.preview({ kind: "rework", taskId: "task-1", attemptId: "attempt-1", revision: "r1", feedback: "Do the narrower thing", reviewId: null, inspectionFiles: null, semanticChecks: null });
  await assert.rejects(control.session.commit(preview.draft.requestId, preview.digest, shown.confirmationId), hasCode("CONFIRMATION_REQUIRED"));
  assert.equal(control.enqueued, 0, "a dispatch window cannot authorize a task control");
});

test("a control needs the identity of the window that showed it", async t => {
  const control = controlFixture(t);
  const preview = await control.session.preview({ kind: "rework", taskId: "task-1", attemptId: "attempt-1", revision: "r1", feedback: "Do the narrower thing", reviewId: null, inspectionFiles: null, semanticChecks: null });
  await assert.rejects(control.session.commit(preview.draft.requestId, preview.digest), hasCode("CONFIRMATION_REQUIRED"));
  assert.equal(control.enqueued, 0);
  const shown = control.session.review(preview.draft.requestId, preview.digest);
  const receipt = await control.session.commit(preview.draft.requestId, preview.digest, shown.confirmationId);
  assert.equal(control.enqueued, 1);
  assert.equal(receipt.requestId, preview.draft.requestId);
  assert.ok(control.session.confirmation(shown.confirmationId)?.consumedAt);
});

test("the ledger refuses a spent, forged or unmatched identity and keeps its bound", () => {
  let now = 0;
  const ledger = new ConfirmationLedger(() => now);
  const issued = ledger.issue({ action: "dispatch", subject: "draft-1", digest: "a".repeat(64), taskId: "task-1", revision: "1" });
  assert.equal(ledger.claim(undefined, { action: "dispatch", subject: "draft-1", digest: "a".repeat(64), required: false }), null, "a session without the requirement still records nothing");
  assert.throws(() => ledger.claim("not-an-identity", { action: "dispatch", subject: "draft-1", digest: "a".repeat(64), required: true }), hasCode("CONFIRMATION_REQUIRED"));
  assert.throws(() => ledger.claim(issued.confirmationId, { action: "dispatch", subject: "draft-1", digest: "b".repeat(64), required: true }), hasCode("CONFIRMATION_REQUIRED"));
  assert.throws(() => ledger.claim(issued.confirmationId, { action: "control", subject: "draft-1", digest: "a".repeat(64), required: true }), hasCode("CONFIRMATION_REQUIRED"));
  now = 5;
  ledger.consume("draft-1");
  assert.throws(() => ledger.claim(issued.confirmationId, { action: "dispatch", subject: "draft-1", digest: "a".repeat(64), required: true }), hasCode("CONFIRMATION_ALREADY_USED"));
  // The identities a window displayed do not accumulate without bound.
  for (let index = 0; index < 200; index++) ledger.issue({ action: "dispatch", subject: "draft-" + index, digest: "c".repeat(64), taskId: "task-" + index, revision: "1" });
  assert.equal(ledger.read(issued.confirmationId), null);
});
