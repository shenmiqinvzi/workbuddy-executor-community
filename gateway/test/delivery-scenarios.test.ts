import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { buildDeliveryExport, findUnlistedExportKey, saveDeliveryExport, type DeliveryExportStore } from "../src/delivery-export.js";
import { persistedTaskContract, validateSupportedTaskContract } from "../src/task-contract.js";
import type { ReviewRecord } from "../src/task-reviews.js";

const now = new Date("2026-12-01T00:00:00Z"), at = now.toISOString();
const taskId = "screen-test", attemptId = "attempt-2", checkId = "orders-error";
const script = "<script>alert('synthetic private value')</script>";
const token = ["sk", "fixture", "0".repeat(24)].join("-");
const definition = JSON.stringify({ executable: "C:/private/runner.exe", args: ["--payload", script, token] });
const sha = (text: string) => createHash("sha256").update(text).digest("hex");

function fixture() {
  const validated = validateSupportedTaskContract({
    schemaVersion: "workbuddy-executor/vnext-1", taskId, workspaceId: "project", model: "synthetic",
    timeoutSeconds: 600, maxAttempts: 2, title: "Ordinary title", objective: "Internal objective",
    scope: { allowedChanges: [], permittedMetadata: [] },
    requiredChecks: [{ id: checkId, kind: "command", definition }, { id: "unit", kind: "command", definition: "unit checks" }],
  });
  assert(validated.ok);
  const record = persistedTaskContract(validated.contract, validated.contractHash, at, { maxAttempts: 2 });
  const review: ReviewRecord = {
    taskId, attemptId, sessionId: "synthetic", reviewId: "review-a", createdAt: at, runtimeSource: "dsh",
    agreement: { hash: record.contractHash, version: record.agreementVersion }, basisRevision: "a", committedRevision: "b",
    bindingDigest: "x", reviewer: { actor: "independent_reviewer", channel: "trusted_local_coordinator" },
    supersedesReviewId: null, correction: null, note: "Reviewed", machineCheckIds: ["machine"],
    checks: [checkId, "unit"].map(id => ({ id, checkId: id, attemptId, actor: "program", kind: "command", status: "passed",
      note: id === "unit" ? "General note" : script, evidenceRefs: ["/local/result.png"],
      inputHashes: [], fileHashes: {}, checkerVersion: "t6-1", checkedAt: at })),
  };
  function stage(name: "before" | "after") {
    const status = name === "before" ? "passed" : "failed";
    return { stage: name, attemptId: name === "before" ? null : attemptId, status, reason: token,
      scenarios: [{ id: "customer-123", title: script, assertion: "sensitive assertion", caseId: "business-value",
        browser: "browser detail", masks: [{ x: 10, y: 10, width: 50, height: 60 }], status,
        dataVersion: "internal snapshot", imageId: sha(name), bytes: name === "before" ? 1200 : 1500,
        viewport: { width: 1024, height: 768 }, response: { token }, path: "/local/result.png",
        screenshot: "data:image/png;base64,AAAA", get html(): never { throw Error("unexpected field access"); } }],
    };
  }
  const check = { checkId, before: stage("before"), after: stage("after"), comparable: true, reason: token };
  const evidence = { taskId, attemptId, checks: [check] };
  const store: DeliveryExportStore = {
    get: () => ({ taskId, messageId: "m", objective: "internal", attemptId, createdAt: at, updatedAt: at, state: "needs_review" }),
    getContract: () => ({ state: "found", record }),
    listAttempts: () => [{ attemptId }], listTaskEvents: () => ({ events: [], nextEventId: 0 }),
    reviews: { list: () => [review], scenarioEvidence: () => evidence },
  };
  function build() {
    const result = buildDeliveryExport(store, taskId, { now });
    assert(result.ok);
    assert.equal(findUnlistedExportKey(result.document), null);
    return result;
  }
  return { store, evidence, check, build };
}

function privateFieldsAbsent(bytes: Buffer) {
  const text = bytes.toString("utf8");
  for (const value of [script, token, checkId, "customer-123", "business-value", "sensitive assertion", "browser detail",
    "internal snapshot", "runner.exe", "/local/", ".png", "data:image", "unexpected field access", sha("before"), sha("after")])
    assert(!text.includes(value), value);
}

test("U12 screenshot export links stages with hashes and never forwards image handles, command text or business fields", () => {
  const { build } = fixture();
  const { bytes, document } = build();
  privateFieldsAbsent(bytes);
  assert.equal(document.task.title, "Ordinary title");
  assert(document.contract.present);
  const { scenarioIndex: index, reviews } = document.evidence;
  assert(index);
  assert.equal(index.status, "available");
  assert.deepEqual(index.entries.map(r => [r.kind, r.stage, r.status, r.bytes]), [
    ["screenshot", "before", "passed", 1200], ["screenshot", "after", "failed", 1500],
  ]);
  const before = index.entries[0]!, after = index.entries[1]!;
  assert.equal(before.scenarioHash, after.scenarioHash);
  assert.equal(before.checkHash, after.checkHash);
  assert.notEqual(before.imageHash, after.imageHash);
  for (const hash of [before.checkHash, before.scenarioHash, before.imageHash]) assert.match(hash, /^[a-f0-9]{64}$/);
  assert.equal(document.contract.requiredChecks.find(c => c.id === before.checkHash)?.definition, "sha256:" + sha(definition));
  assert.equal(document.contract.requiredChecks.find(c => c.id === "unit")?.definition, "unit checks");
  assert.equal(reviews[0]!.checks[0]!.checkId, before.checkHash);
  assert.equal(reviews[0]!.checks[1]!.note, "General note");
  for (const field of ["title", "definition", "note", "png", "response", "path", "imageId"]) {
    const extra: unknown = { ...index, entries: [{ ...before, [field]: script }] };
    assert.equal(findUnlistedExportKey({ evidence: { scenarioIndex: extra } }), field);
  }
});

test("U12 absent scenario support and a confirmed absence give the same ordinary document, bytes and digest", () => {
  const { store, build } = fixture();
  delete store.reviews.scenarioEvidence;
  const original = build();
  store.reviews.scenarioEvidence = () => null;
  assert.deepEqual(build(), original);
  assert(!("scenarioIndex" in original.document.evidence));
  assert(!original.document.evidence.evidenceTypes.includes("scenario_index"));
  assert(original.document.contract.present && original.document.contract.requiredChecks.some(c => c.id === checkId));
});

test("U12 malformed identities, oversized images and unavailable readers never expose a command or a fake entry", () => {
  for (const corrupt of [
    (f: ReturnType<typeof fixture>) => { f.evidence.taskId = "other"; },
    (f: ReturnType<typeof fixture>) => { f.evidence.attemptId = "old"; },
    (f: ReturnType<typeof fixture>) => { f.check.before.attemptId = attemptId; },
    (f: ReturnType<typeof fixture>) => { f.check.after.attemptId = "old"; },
    (f: ReturnType<typeof fixture>) => { f.check.after.stage = "before"; },
    (f: ReturnType<typeof fixture>) => { f.check.checkId = "missing"; },
    (f: ReturnType<typeof fixture>) => { f.evidence.checks.push(f.check); },
    (f: ReturnType<typeof fixture>) => { f.check.after.scenarios[0]!.imageId = token; },
    (f: ReturnType<typeof fixture>) => { f.check.after.scenarios[0]!.id = "../unsafe"; },
    (f: ReturnType<typeof fixture>) => { f.check.after.scenarios[0]!.status = script; },
    (f: ReturnType<typeof fixture>) => { f.check.after.scenarios[0]!.bytes = 4 * 1024 * 1024 + 1; },
    (f: ReturnType<typeof fixture>) => { f.check.after.scenarios[0]!.bytes = Number.NaN; },
    (f: ReturnType<typeof fixture>) => { f.check.after.scenarios.push(f.check.after.scenarios[0]!); },
    (f: ReturnType<typeof fixture>) => { f.store.reviews.scenarioEvidence = () => { throw Error(script + token); }; },
  ]) {
    const f = fixture();
    corrupt(f);
    const { bytes, document } = f.build();
    privateFieldsAbsent(bytes);
    assert.deepEqual(document.evidence.scenarioIndex, { status: "unavailable", entries: [] });
  }
});

test("U12 image count and byte budgets are enforced before an index is published", () => {
  for (const [length, bytes] of [[13, 1200], [5, 4 * 1024 * 1024]] as const) {
    const { check, build } = fixture();
    check.after.scenarios = Array.from({ length }, (_, i) =>
      Object.assign(fixture().check.after.scenarios[0]!, { id: "item-" + i, imageId: sha("item-" + i), bytes }));
    assert.deepEqual(build().document.evidence.scenarioIndex, { status: "unavailable", entries: [] });
  }
});

test("U12 a missing or invalid stage is never shown as passed and stale previews cannot save", t => {
  const { store, evidence, check, build } = fixture();
  const preview = build();
  check.after.scenarios[0]!.imageId = sha("replacement");
  assert.notEqual(build().digest, preview.digest);
  check.after.scenarios[0]!.imageId = sha("after");
  check.after.status = "checker_error";
  const partial = build();
  assert.notEqual(partial.digest, preview.digest);
  privateFieldsAbsent(partial.bytes);
  assert.equal(partial.document.evidence.scenarioIndex?.status, "partial");
  assert.deepEqual(partial.document.evidence.scenarioIndex?.entries.map(r => r.stage), ["before"]);
  store.reviews.scenarioEvidence = () => ({ ...evidence, checks: [{ ...check, before: null }] });
  assert.deepEqual(build().document.evidence.scenarioIndex, { status: "unavailable", entries: [] });
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "delivery-scenario-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const saved = saveDeliveryExport(store, { directory, taskId, expectedDigest: preview.digest }, { now });
  assert(!saved.ok);
  assert.equal(saved.code, "export_stale");
  assert.deepEqual(fs.readdirSync(directory), []);
});
