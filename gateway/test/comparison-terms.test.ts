import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { AdmissionError } from "../src/collaboration.js";
import type { ComparisonGroup, ComparisonMember, ComparisonSpec } from "../src/comparison-groups.js";
import { assertComparisonTerms, comparisonDraft, validateComparisonTerms } from "../src/comparison-terms.js";
import { desktopWorkspace } from "../src/desktop-dispatch.js";
import { desktopProjectId } from "../src/desktop-projects.js";
import { operationDigest } from "../src/operation-admission.js";
import { TASK_CONTRACT_SCHEMA_VERSION, TASK_CONTRACT_V2_SCHEMA_VERSION } from "../src/task-contract.js";

function fixture(t: TestContext) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "comparison-terms-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  function project(name: string) {
    const root = path.join(dir, name);
    fs.mkdirSync(path.join(root, "src"), { recursive: true });
    fs.writeFileSync(path.join(root, "src", "paid.mjs"), "export const paid = () => 0");
    fs.writeFileSync(path.join(root, "paid.test.mjs"), "throw new Error('checks must not run')");
    return root;
  }
  const source = project("original"), a = project("wb-tree-" + randomUUID()), b = project("wb-tree-" + randomUUID());
  const command = { executable: process.execPath, cwd: source, timeoutSeconds: 10,
    args: ["--test", path.join(source, "paid.test.mjs"), "--source=" + path.join(source, "src", "paid.mjs")],
    inputs: ["paid.test.mjs", path.join(source, "src", "paid.mjs")] };
  const spec: ComparisonSpec = {
    groupId: randomUUID(), source, taskA: "paid-A", taskB: "paid-B", objective: "仅累计已支付订单",
    strategyA: "先过滤再归约", strategyB: "单次循环累计",
    scope: { allowedChanges: ["src/paid.mjs"], permittedMetadata: [] },
    requiredChecks: [{ id: "sum", kind: "command", definition: JSON.stringify(command) },
      { id: "verify", kind: "semantic", definition: "检查旧订单不变" }], timeoutSeconds: 300,
  };
  const id = desktopWorkspace(source);
  const repo = { root: source, base: "a".repeat(40), branch: "main", gitDir: path.join(source, ".git"),
    rootId: id.device + ":" + id.inode, gitId: "1:2" };
  const group: ComparisonGroup = { version: 1, repo, spec,
    digest: operationDigest(["comparison-group/1", { version: 1, spec, repo }]) };
  const A: ComparisonMember = { group, slot: "A" }, B: ComparisonMember = { group, slot: "B" };
  return { dir, source, a, b, command, spec, group, A, B };
}

function rejects(fn: () => unknown) {
  assert.throws(fn, (err: unknown) => err instanceof AdmissionError && err.code === "COMPARISON_TERMS" &&
    !/comparison-terms-|wb-tree-|\.env|secret-text/i.test(err.message));
}

test("U11.1 drafts derive distinct isolated checks and strategies without choosing an executor or changing the group", t => {
  const { dir, source, a, b, spec, group, A, B } = fixture(t);
  const before = structuredClone(group);
  fs.writeFileSync(path.join(a, "only-A"), "private candidate data");
  const entries = fs.readdirSync(dir, { recursive: true }).sort();
  validateComparisonTerms(spec);
  for (const [member, workspace, other] of [[A, a, b], [B, b, a]] as const) {
    const isA = member.slot === "A";
    const draft = comparisonDraft(member, workspace);
    const { terms, ...binding } = draft;
    assert.deepEqual(binding, { taskId: isA ? spec.taskA : spec.taskB, groupId: spec.groupId,
      groupDigest: group.digest, slot: member.slot, base: group.repo.base, workspace });
    assert.equal(terms.workspaceId, desktopProjectId(desktopWorkspace(workspace)));
    assert.equal(terms.maxAttempts, 1);
    assert.equal(terms.timeoutSeconds, spec.timeoutSeconds);
    assert.deepEqual(terms.scope, spec.scope);
    assert.deepEqual(terms.requiredChecks[1], spec.requiredChecks[1]);
    assert.deepEqual(JSON.parse(terms.requiredChecks[0]!.definition), {
      executable: process.execPath, cwd: workspace, timeoutSeconds: 10,
      args: ["--test", path.join(workspace, "paid.test.mjs"), "--source=" + path.join(workspace, "src", "paid.mjs")],
      inputs: [path.join(workspace, "paid.test.mjs"), path.join(workspace, "src", "paid.mjs")],
    });
    for (const value of [spec.objective, group.digest, isA ? spec.strategyA : spec.strategyB])
      assert.ok(terms.objective.includes(value));
    for (const value of [isA ? spec.strategyB : spec.strategyA, path.basename(other), path.basename(source), "only-A"])
      assert.ok(!JSON.stringify(draft).includes(value));
    for (const key of ["execution", "model", "collaboration"]) assert.ok(!(key in terms));
    terms.scope.allowedChanges.push("other");
    terms.requiredChecks[1]!.definition = "other";
  }
  assert.deepEqual(group, before);
  assert.deepEqual(fs.readdirSync(dir, { recursive: true }).sort(), entries);
});

test("U11.1 invalid shared terms and unsafe operands are rejected before creating a candidate", t => {
  const { spec, command, source, a } = fixture(t);
  const semantic = spec.requiredChecks[1]!;
  const bad = (change: Partial<ComparisonSpec>) => rejects(() => validateComparisonTerms({ ...spec, ...change }));
  for (const change of [
    { objective: " " }, { strategyA: "\0" }, { strategyB: " " }, { strategyB: spec.strategyA + " " },
    { strategyA: "x".repeat(100_000) }, { objective: "read " + a }, { taskB: spec.taskA },
    { timeoutSeconds: 0 }, { timeoutSeconds: 1.5 }, { timeoutSeconds: 86_401 },
    { requiredChecks: [] }, { requiredChecks: [semantic] }, { requiredChecks: [spec.requiredChecks[0]!, spec.requiredChecks[0]!] },
  ]) bad(change);
  for (const allowedChanges of [[], ["../outside"], [".git/config"], [".env"], ["src"]])
    bad({ scope: { allowedChanges, permittedMetadata: [] } });
  bad({ scope: { ...spec.scope, permittedMetadata: [".codex/config.toml"] } });
  fs.writeFileSync(path.join(source, ".env"), "secret-text");
  const commandCheck = spec.requiredChecks[0]!;
  for (const definition of ["node --test", ...[
    { inputs: [] }, { inputs: ["missing"] }, { inputs: [".env"] }, { cwd: a },
    { args: ["--file=../outside"] }, { args: ["--file=.env"] }, { args: [path.dirname(source)] },
    { args: ["--file=" + path.join(a, "src", "paid.mjs")] }, { executable: "node" }, { shell: true },
  ].map(change => JSON.stringify({ ...command, ...change }))])
    bad({ requiredChecks: [{ ...commandCheck, definition }] });
  validateComparisonTerms(spec);
});

test("U11.1 vnext-2 admission binds every derived term and rechecks the target files", t => {
  const { A, a, B, b, source } = fixture(t);
  const draft = comparisonDraft(B, b);
  const other = comparisonDraft(A, a);
  const collaboration = { planId: "plan", expectedPlanRevision: "rev" };
  const execution = { executorId: "dsh", connectionId: "host", providerId: "provider", modelId: "selected", reasoningEffort: "max" };
  const contract = { schemaVersion: TASK_CONTRACT_V2_SCHEMA_VERSION, taskId: draft.taskId, ...draft.terms,
    execution, collaboration };
  assertComparisonTerms(B, b, contract);
  assertComparisonTerms(B, b, { ...contract, execution: { ...execution, executorId: "workbuddy", reasoningEffort: null } });
  for (const change of [
    { taskId: other.taskId }, { title: "other" }, { objective: other.terms.objective },
    { workspaceId: other.terms.workspaceId }, { requiredChecks: other.terms.requiredChecks },
    { scope: { ...draft.terms.scope, allowedChanges: ["src/**"] } }, { timeoutSeconds: 301 }, { maxAttempts: 2 },
    { collaboration: undefined }, { execution: undefined }, { extra: true },
  ]) rejects(() => assertComparisonTerms(B, b, { ...contract, ...change }));
  rejects(() => assertComparisonTerms(B, b, { schemaVersion: TASK_CONTRACT_SCHEMA_VERSION,
    taskId: draft.taskId, ...draft.terms, model: "legacy" }));
  rejects(() => assertComparisonTerms(A, a, contract));
  rejects(() => comparisonDraft(B, source));
  rejects(() => comparisonDraft(B, path.join(source, "src")));
  fs.unlinkSync(path.join(b, "paid.test.mjs"));
  rejects(() => assertComparisonTerms(B, b, contract));
  comparisonDraft(A, a);
});
