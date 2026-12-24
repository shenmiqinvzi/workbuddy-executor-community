import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { desktopProjectId, resolveDesktopProject } from "../src/desktop-projects.js";
import { validateStagePlan, type Stage, type StagePlanInput } from "../src/stage-plan-validation.js";

function stage(id: string, role: string, parents: string[] = [],
  requirement: Stage["dependencies"][number]["requirement"] = "report"): Stage {
  return {
    id, role, objective: "核对驿站超时提醒", dependencies: parents.map(stageId => ({ stageId, requirement })),
    inputRefs: [...parents], scope: { allowedChanges: [], permittedMetadata: [] },
    deliverables: [role + "记录"], requiredChecks: [{ id: "verify-" + id, kind: "semantic", definition: "核对时间边界和重复提醒" }],
    deliveryConditions: ["原有待取统计不变"], timeoutSeconds: 600, maxAttempts: 1,
  };
}
function fixture(t: TestContext) {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "station-plan-")));
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 3 }));
  const workspace = path.join(base, "project");
  fs.mkdirSync(path.join(workspace, "server"), { recursive: true });
  fs.writeFileSync(path.join(workspace, "server", "existing.mjs"), "unchanged");
  const stages = [stage("requirements", "需求澄清"), stage("survey", "只读调查", ["requirements"]),
    stage("backend", "后端实现", ["survey"], "accepted"), stage("frontend", "前端实现", ["backend"], "adopted"),
    stage("integration", "联调验证", ["backend", "frontend"], "adopted"), stage("review", "最终验收", ["integration"], "accepted")];
  const backend = stages[2]!;
  backend.scope.allowedChanges = ["server/reminders.mjs", "checks/reminders.test.mjs"];
  stages[3]!.scope.allowedChanges = ["client/overview.mjs", "checks/overview.test.mjs"];
  const plan: StagePlanInput = {
    id: "station", title: "驿站提醒", workspace, expectedRevision: null, objective: "未满 48 小时免提醒", stages,
  };
  const spec = { executable: process.execPath, args: ["--test", "checks/reminders.test.mjs"],
    cwd: workspace, timeoutSeconds: 30, inputs: [...backend.scope.allowedChanges] };
  return { base, workspace, plan, stages, backend, spec };
}
function rejected(input: unknown, field: string, code?: string) {
  const result = validateStagePlan(input, 3);
  if (result.ok) assert.fail("Invalid plan admitted for " + field);
  const issue = result.issues.find(entry => entry.field === field && (!code || entry.code === code));
  assert.ok(issue, JSON.stringify(result.issues));
  assert.match(issue.message, /[\u4e00-\u9fff]/);
  return issue;
}

test("U8.1 six stages preserve user order, all dependency kinds, read-only scope and future paths", t => {
  const { plan, stages, workspace, spec } = fixture(t);
  stages[2]!.requiredChecks.push({ id: "unit", kind: "command", definition: JSON.stringify(spec) });
  stages[4]!.inputRefs.reverse();
  stages.reverse(); // A dependency is not tied to the visible row index.
  const result = validateStagePlan(plan, 3);
  if (!result.ok) assert.fail(JSON.stringify(result.issues));
  const resolved = resolveDesktopProject(workspace);
  assert.ok(resolved.ok);
  assert.equal(result.projectId, desktopProjectId(resolved.identity));
  assert.deepEqual(result.input, plan);
  result.input.stages[0]!.role = "edited";
  assert.equal(stages[0]!.role, "最终验收");
  assert.deepEqual(fs.readdirSync(workspace), ["server"]);
  assert.equal(fs.readFileSync(path.join(workspace, "server", "existing.mjs"), "utf8"), "unchanged");
});

test("U8.1 a project alias resolves to the real identity and scope paths use forward slashes", t => {
  const { base, workspace, plan, backend } = fixture(t);
  const alias = path.join(base, "alias");
  fs.symlinkSync(workspace, alias, "junction");
  backend.scope.allowedChanges = ["server\\new.mjs", "future/**"];
  const original = validateStagePlan(plan, 3);
  const linked = validateStagePlan({ ...plan, workspace: alias, expectedRevision: 1 }, 3);
  assert.ok(original.ok && linked.ok);
  assert.equal(linked.input.workspace, workspace);
  assert.equal(linked.projectId, original.projectId);
  assert.deepEqual(linked.input.stages[2]!.scope.allowedChanges, ["server/new.mjs", "future/**"]);
  assert.equal(backend.scope.allowedChanges[0], "server\\new.mjs");
  rejected({ ...plan, workspace: "relative/project" }, "workspace");
  rejected({ ...plan, workspace: path.join(base, "missing") }, "workspace");
});

test("U8.2 cycle diagnostics identify only the involved edges, including self references", t => {
  const { plan, stages } = fixture(t);
  stages[0] = stage("requirements", "需求澄清", ["backend"]);
  const result = validateStagePlan(plan, 3);
  assert.ok(!result.ok);
  assert.deepEqual(result.issues.filter(i => i.code === "DEPENDENCY_CYCLE").map(i => i.stageId),
    ["requirements", "survey", "backend"]);
  stages[0] = stage("requirements", "需求澄清", ["requirements"]);
  assert.equal(rejected(plan, "stages[0].dependencies[0].stageId", "DEPENDENCY_CYCLE").stageId, "requirements");
});

test("U8.2 duplicate, unknown and inconsistent input references are tied to the offending stage", t => {
  const { plan, stages, backend } = fixture(t);
  stages.push(structuredClone(backend));
  assert.equal(rejected(plan, "stages[6].id", "DUPLICATE_STAGE").stageId, "backend");
  stages.pop();
  backend.dependencies[0]!.stageId = "missing";
  assert.equal(rejected(plan, "stages[2].dependencies[0].stageId", "UNKNOWN_DEPENDENCY").stageId, "backend");
  backend.dependencies[0]!.stageId = "survey";
  backend.dependencies.push({ stageId: "survey", requirement: "report" });
  rejected(plan, "stages[2].dependencies[1].stageId", "DUPLICATE_DEPENDENCY");
  backend.dependencies.pop();
  backend.inputRefs = [];
  rejected(plan, "stages[2].inputRefs", "INPUT_REFS");
  backend.inputRefs = ["survey", "survey"];
  rejected(plan, "stages[2].inputRefs[1]", "INPUT_REFS");
  backend.inputRefs = ["requirements"];
  rejected(plan, "stages[2].inputRefs[0]", "INPUT_REFS");
  Object.assign(backend.dependencies[0]!, { requirement: "automatic" });
  rejected(plan, "stages[2].dependencies[0].requirement", "INVALID_REQUIREMENT");
});

test("U8.2 limits, missing acceptance terms and malformed checks are rejected at their own fields", t => {
  const { plan, stages, backend } = fixture(t);
  for (const revision of [0, -1, 1.2, "1"]) rejected({ ...plan, expectedRevision: revision }, "expectedRevision");
  const { expectedRevision: _revision, ...missingRevision } = plan;
  rejected(missingRevision, "expectedRevision", "MISSING_FIELD");
  for (const id of ["", " space", "_prefix", "a/b", "a".repeat(65)]) rejected({ ...plan, id }, "id");
  rejected({ ...plan, stages: [] }, "stages");
  const many = Array.from({ length: 32 }, (_, i) => stage("s" + i, "分工"));
  assert.ok(validateStagePlan({ ...plan, stages: many }, 3).ok);
  rejected({ ...plan, stages: [...many, backend] }, "stages", "STAGE_COUNT");
  const cases: Array<[object, string]> = [
    [{ id: "!bad" }, "id"], [{ objective: " " }, "objective"], [{ role: "" }, "role"],
    [{ maxAttempts: 0 }, "maxAttempts"], [{ maxAttempts: 4 }, "maxAttempts"], [{ timeoutSeconds: 86401 }, "timeoutSeconds"],
    [{ timeoutSeconds: 0 }, "timeoutSeconds"], [{ requiredChecks: [] }, "requiredChecks"],
    [{ deliverables: [] }, "deliverables"], [{ deliveryConditions: [] }, "deliveryConditions"],
    [{ deliveryConditions: [" "] }, "deliveryConditions[0]"],
    [{ requiredChecks: [...backend.requiredChecks, ...backend.requiredChecks] }, "requiredChecks[1].id"],
    [{ requiredChecks: [{ ...backend.requiredChecks[0], definition: "" }] }, "requiredChecks[0].definition"],
  ];
  for (const [patch, field] of cases) {
    const copy = structuredClone(stages);
    Object.assign(copy[2]!, patch);
    rejected({ ...plan, stages: copy }, "stages[2]." + field);
  }
  backend.timeoutSeconds = 86400;
  backend.maxAttempts = 3;
  assert.ok(validateStagePlan(plan, 3).ok);
  assert.ok(!validateStagePlan(plan, 2).ok);
});

test("U8.2 only declared fields are accepted and diagnostics do not reflect untrusted contents", t => {
  const { plan } = fixture(t);
  const canary = "secret.not.for.diagnostics";
  for (const inject of [
    (p: StagePlanInput) => Object.assign(p, { taskId: canary }),
    (p: StagePlanInput) => Object.assign(p.stages[2]!, { execution: canary }),
    (p: StagePlanInput) => Object.assign(p.stages[2]!, { id: "sk-" + canary, requiredChecks: [] }),
    (p: StagePlanInput) => Object.assign(p.stages[2]!.dependencies[0]!, { [canary]: true }),
    (p: StagePlanInput) => Object.assign(p.stages[2]!.scope, { [canary]: true }),
    (p: StagePlanInput) => Object.assign(p.stages[2]!.requiredChecks[0]!, { passed: true, note: canary }),
    (p: StagePlanInput) => Object.assign(p.stages[2]!.requiredChecks[0]!, { kind: "command", definition: JSON.stringify({ [canary]: true }) }),
    (p: StagePlanInput) => p.stages[2]!.scope.allowedChanges.push("../" + canary),
  ]) {
    const copy = structuredClone(plan);
    inject(copy);
    const result = validateStagePlan(copy, 3);
    assert.ok(!result.ok);
    assert.ok(!JSON.stringify(result.issues).includes(canary));
  }
});

test("U8.2 both scope lists reject traversal, private directories, links and incorrect file types", t => {
  const { base, workspace, plan, backend } = fixture(t);
  fs.symlinkSync(path.join(workspace, "server"), path.join(workspace, "alias"), "junction");
  fs.linkSync(path.join(workspace, "server", "existing.mjs"), path.join(base, "other"));
  for (const list of ["allowedChanges", "permittedMetadata"] as const) {
    for (const entry of ["../file", "server/../../file", "C:\\private", ".git/config", ".workbuddy/**",
      "server/.codex/settings", ".env.local", "server/**/x", "alias/new.mjs", "server", "server/existing.mjs",
      "server/new:stream", "NUL.txt", "server/missing."]) {
      backend.scope[list] = [entry];
      assert.equal(rejected(plan, "stages[2].scope." + list + "[0]", "SCOPE_PATH_INVALID").stageId, "backend");
    }
    backend.scope[list] = [];
  }
});

test("U8.2 command checks enforce the five-field spec and workspace boundary without running them", t => {
  const { workspace, base, plan, backend, spec } = fixture(t);
  fs.symlinkSync(path.join(workspace, "server"), path.join(workspace, "alias"), "junction");
  const field = "stages[2].requiredChecks[0].definition";
  const cases: Array<[string | object, string]> = [
    ["npm test", ""], [{ ...spec, shell: true }, ""], [{ ...spec, cwd: base }, ".cwd"],
    [{ ...spec, executable: "node" }, ".executable"], [{ ...spec, inputs: [] }, ".inputs"],
    [{ ...spec, inputs: [".git/config"] }, ".inputs[0]"], [{ ...spec, inputs: ["alias/new"] }, ".inputs[0]"],
    [{ ...spec, args: ["--source=../outside"] }, ".args[0]"], [{ ...spec, args: ["--file=.env"] }, ".args[0]"],
    [{ ...spec, args: ["--input=alias"] }, ".args[0]"], [{ ...spec, args: ["../outside#name"] }, ".args[0]"],
    [{ ...spec, args: [path.join(base, "elsewhere")] }, ".args[0]"],
  ];
  for (const [value, suffix] of cases) {
    backend.requiredChecks[0] = { id: "command", kind: "command", definition: typeof value === "string" ? value : JSON.stringify(value) };
    assert.equal(rejected(plan, field + suffix).stageId, "backend");
  }
  const definition = JSON.stringify({ ...spec, args: ["-e", "require('fs').writeFileSync('unexpected','bad')"] });
  backend.requiredChecks[0] = { id: "command", kind: "command", definition };
  assert.ok(validateStagePlan(plan, 3).ok);
  assert.ok(!fs.existsSync(path.join(workspace, "unexpected")));
});

test("U8.2 the 48 KiB ceiling counts UTF-8 bytes and malformed values never execute accessors", t => {
  const { plan } = fixture(t);
  const bytes = Buffer.byteLength(JSON.stringify(plan));
  plan.objective += "x".repeat(48 * 1024 - bytes);
  assert.ok(validateStagePlan(plan, 3).ok);
  plan.objective = plan.objective.slice(0, -1) + "测";
  rejected(plan, "plan", "PLAN_TOO_LARGE");
  const cyclic: Record<string, unknown> = {};
  cyclic.self = cyclic;
  let touched = false;
  const accessor = { get stages() { touched = true; return []; } };
  for (const value of [null, 1n, cyclic, accessor, new Date(), { stages: new Array(3) }]) assert.ok(!validateStagePlan(value, 3).ok);
  assert.equal(touched, false);
});
