import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { desktopProjectId, resolveDesktopProject } from "../src/desktop-projects.js";
import {
  instantiateTemplate, ProjectTemplateStore, templateContentHash, type FeedbackDecision,
} from "../src/project-template.js";

function fixture(t: TestContext) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "feedback-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const workspace = path.join(root, "项目");
  const file = path.join(root, "private", "templates.json");
  const target = path.join(workspace, "packages", "station");
  fs.mkdirSync(target, { recursive: true });
  const manifest = path.join(target, "package.json");
  const testFile = path.join(target, "orders.test.mjs");
  const source = path.join(target, "orders.mjs");
  fs.writeFileSync(manifest, "{}");
  fs.writeFileSync(testFile, "throw Error('must never execute');");
  fs.writeFileSync(source, "export const count = 1;");
  const project = resolveDesktopProject(workspace);
  assert.ok(project.ok);
  const projectId = desktopProjectId(project.identity);
  const spec = { executable: process.execPath, args: ["--test", "--test-reporter=tap", testFile],
    cwd: workspace, timeoutSeconds: 30, inputs: [testFile, source] };
  const checkId = "module-test";
  const example = {
    name: "订单修复", description: "测试模块", kind: "manual",
    project: { workspaceRoot: workspace, titleTemplate: "订单修复", objectiveTemplate: "修复数量汇总",
      scope: { allowedChanges: ["packages/station/orders.mjs"], permittedMetadata: [] },
      requiredChecks: [
        { id: checkId, kind: "command", definition: JSON.stringify(spec, null, 2) },
        { id: "review", kind: "semantic", definition: "复核订单边界" },
      ], timeoutSeconds: 60, maxAttempts: 2 },
    selectionSuggestion: { executorId: "dsh", connectionId: "old", providerId: "example", modelId: "chosen", reasoningEffort: "high" },
    policySuggestion: { maxAttempts: 2, timeoutSeconds: 100, note: "保留原限制" },
  };
  const reopen = () => new ProjectTemplateStore({ file });
  const store = reopen();
  const created = store.save(example);
  assert.ok(created.ok, JSON.stringify(created));
  const initial = created.template;
  const { templateId } = initial;
  const decision = (action: FeedbackDecision["action"]): FeedbackDecision => ({
    action, templateId, sourceVersion: 1, sourceDigest: templateContentHash(initial), checkId,
    projectId, from: ".", to: "packages/station", id: "a".repeat(64), evidenceDigest: "b".repeat(64),
    evidence: ["a".repeat(24), "b".repeat(24), "c".repeat(24)],
    resultVersion: null, resultDigest: null,
  });
  return { root, file, workspace, target, manifest, source, spec, example, reopen, store, initial, templateId, decision };
}

function rejected(result: ReturnType<ProjectTemplateStore["decideFeedback"]>, code?: string) {
  assert.ok(!result.ok, JSON.stringify(result));
  if (code) assert.equal(result.rejection.code, code);
}

test("U15 a legacy file accepts defer, adoption and rollback as one history without changing any other term", t => {
  const { file, target, spec, initial, templateId, reopen, decision } = fixture(t);
  const before = fs.readFileSync(file);
  assert.equal("feedback" in JSON.parse(before.toString()), false);
  const store = reopen();
  assert.deepEqual(store.feedback(templateId), []);
  assert.deepEqual(fs.readFileSync(file), before);
  const deferred = store.decideFeedback(decision("defer"));
  assert.ok(deferred.ok, JSON.stringify(deferred));
  assert.deepEqual(deferred.record, decision("defer"));
  assert.deepEqual(store.versions(templateId), [initial]);
  rejected(store.decideFeedback(decision("defer")));
  const adopted = store.decideFeedback(decision("adopt"));
  assert.ok(adopted.ok, JSON.stringify(adopted));
  const expected = structuredClone(initial);
  expected.templateVersion = 2;
  expected.project.requiredChecks.find(c => c.id === "module-test")!.definition = JSON.stringify({ ...spec, cwd: target });
  assert.deepEqual(store.versions(templateId), [expected, initial]);
  assert.deepEqual(adopted.record, { ...decision("adopt"), resultVersion: 2, resultDigest: templateContentHash(expected) });
  rejected(store.decideFeedback(decision("adopt")));
  rejected(store.decideFeedback({ ...decision("rollback"), evidenceDigest: "c".repeat(64) }));
  rejected(store.decideFeedback({ ...decision("rollback"), evidence: decision("rollback").evidence.reverse() }));
  rejected(store.decideFeedback({ ...decision("rollback"), id: "c".repeat(64) }));
  const draft = instantiateTemplate(expected, { workspaceId: "project" });
  assert.ok(draft.ok);
  assert.equal(draft.draft.authorization, null);
  assert.deepEqual(draft.draft.contract.requiredChecks, expected.project.requiredChecks);
  assert.doesNotMatch(JSON.stringify(draft), /"(?:sourceDigest|evidenceDigest|evidence|feedback)":/);
  const fresh = reopen();
  const rollback = fresh.decideFeedback(decision("rollback"));
  assert.ok(rollback.ok, JSON.stringify(rollback));
  const restored = { ...initial, templateVersion: 3 };
  assert.deepEqual(rollback.record, { ...decision("rollback"), resultVersion: 3, resultDigest: templateContentHash(restored) });
  assert.deepEqual(reopen().versions(templateId), [restored, expected, initial]);
  assert.deepEqual(fresh.feedback(templateId), [deferred.record, adopted.record, rollback.record]);
  rejected(fresh.decideFeedback(decision("rollback")));
  rejected(fresh.decideFeedback(decision("adopt")));
  assert.deepEqual(fresh.feedback("unrelated"), []);
});

test("U15 ignoring the same evidence remains terminal after reopen, without minting a version", t => {
  const { store, initial, templateId, file, reopen, decision } = fixture(t);
  const ignored = store.decideFeedback(decision("ignore"));
  assert.ok(ignored.ok);
  ignored.record.action = "defer";
  store.feedback(templateId)[0]!.action = "defer";
  store.get(templateId)!.name = "replacement";
  store.list()[0]!.name = "replacement";
  store.versions(templateId)[0]!.name = "replacement";
  assert.deepEqual(store.feedback(templateId), [decision("ignore")]);
  assert.deepEqual(store.get(templateId), initial);
  const before = fs.readFileSync(file);
  const fresh = reopen();
  for (const action of ["ignore", "defer", "adopt", "rollback"] as const) rejected(fresh.decideFeedback(decision(action)));
  assert.deepEqual(fs.readFileSync(file), before);
  assert.deepEqual(fresh.versions(templateId), [initial]);
  assert.ok(fresh.decideFeedback({ ...decision("defer"), id: "c".repeat(64), evidenceDigest: "e".repeat(64) }).ok);
  assert.ok(fresh.save({ ...initial, name: "手工修订" }).ok);
  assert.equal(reopen().feedback(templateId).length, 2);
});

test("U15 exact shape excludes new scope, model, checks, result fields, accessors and path tricks", t => {
  const { file, store, decision } = fixture(t);
  const before = fs.readFileSync(file);
  const base = decision("adopt");
  for (const evidence of [[], base.evidence.slice(1), [...base.evidence, base.evidence[0]!], [...base.evidence, "A".repeat(24)],
    [...base.evidence, "project-file"], Array.from({ length: 11 }, (_, i) => i.toString(16).repeat(24))])
    rejected(store.decideFeedback({ ...base, evidence }));
  for (const field of ["scope", "selectionSuggestion", "requiredChecks", "policySuggestion", "authorization", "command"]) {
    rejected(store.decideFeedback({ ...base, ...{ [field]: {} } }), "unknown_field");
  }
  for (const change of [
    { resultVersion: 2 }, { resultDigest: "c".repeat(64) }, { sourceVersion: 2 }, { sourceDigest: "c".repeat(64) },
    { evidenceDigest: "ffff" }, { id: "A".repeat(64) }, { checkId: "review" }, { projectId: "project-" + "0".repeat(32) },
    { from: "packages" }, { from: ".." }, { to: "." }, { to: "packages/../packages/station" },
    { to: "packages\\station" }, { to: "packages//station" }, { to: ".git" }, { to: "/outside" }, { to: "C:/external" },
  ]) rejected(store.decideFeedback({ ...base, ...change }));
  let visited = false;
  const getter = Object.defineProperty({ ...base }, "to", { get() { visited = true; return base.to; } });
  rejected(store.decideFeedback(getter));
  assert.equal(visited, false);
  const hidden = Object.defineProperty({ ...base }, "model", { value: "other", enumerable: false });
  rejected(store.decideFeedback(hidden), "unknown_field");
  assert.deepEqual(fs.readFileSync(file), before);
});

test("U15 unsupported commands, relative operands and inputs outside the target cannot be rewritten", t => {
  const { store, example, decision, spec, source, workspace } = fixture(t);
  const oldFile = path.join(workspace, "outer.js");
  fs.writeFileSync(oldFile, "throw Error()");
  for (const command of [
    { ...spec, executable: source }, { ...spec, args: ["-e", "code"] }, { ...spec, args: [...spec.args, "--extra"] },
    { ...spec, args: [...spec.args.slice(0, 2), "packages/station/orders.test.mjs"] },
    { ...spec, inputs: [source] }, { ...spec, inputs: [...spec.inputs, oldFile] },
    { ...spec, inputs: [...spec.inputs, "packages/station/orders.mjs"] },
    { ...spec, inputs: [...spec.inputs, path.join(workspace, "packages", "station", "missing.js")] },
  ]) {
    const value = structuredClone(example);
    value.project.requiredChecks[0]!.definition = JSON.stringify(command);
    const saved = store.save(value);
    assert.ok(saved.ok, JSON.stringify(saved));
    rejected(store.decideFeedback({ ...decision("adopt"), templateId: saved.template.templateId,
      sourceDigest: templateContentHash(saved.template) }));
    assert.deepEqual(store.versions(saved.template.templateId), [saved.template]);
  }
});

test("U15 two windows and a late edit cannot publish a second or half-adopted version", t => {
  const { store, file, reopen, templateId, decision } = fixture(t);
  const peer = reopen();
  assert.deepEqual(peer.feedback(templateId), []);
  const sync = fs.fsyncSync;
  let competed = false;
  const race = t.mock.method(fs, "fsyncSync", (fd: number) => {
    sync(fd);
    if (competed) return;
    competed = true;
    rejected(peer.decideFeedback(decision("adopt")), "template_store_busy");
    assert.equal(reopen().get(templateId)!.templateVersion, 1);
    assert.deepEqual(reopen().feedback(templateId), []);
  });
  assert.ok(store.decideFeedback(decision("adopt")).ok);
  race.mock.restore();
  assert.ok(competed);
  rejected(peer.decideFeedback(decision("adopt")), "template_store_changed");
  assert.deepEqual(peer.versions(templateId).map(t => t.templateVersion), [2, 1]);
  assert.equal(peer.feedback(templateId).length, 1);
  const external = Buffer.concat([fs.readFileSync(file), Buffer.from("\n")]);
  const late = t.mock.method(fs, "fsyncSync", (fd: number) => {
    sync(fd);
    fs.writeFileSync(file, external);
  });
  rejected(store.decideFeedback(decision("rollback")), "template_store_changed");
  late.mock.restore();
  assert.deepEqual(fs.readFileSync(file), external);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), [path.basename(file)]);
  const fresh = reopen();
  assert.equal(fresh.get(templateId)!.templateVersion, 2);
  assert.equal(fresh.feedback(templateId).length, 1);
  assert.ok(fresh.save({ ...fresh.get(templateId), name: "手工修订" }).ok);
  rejected(fresh.decideFeedback(decision("rollback")), "template_store_changed");
  assert.equal(fresh.get(templateId)!.name, "手工修订");
});

test("U15 project files and links remain untouched when a package disappears or the store points into the project", t => {
  const { store, file, decision, workspace, source, manifest, target, root } = fixture(t);
  const before = fs.readFileSync(file);
  const inside = path.join(workspace, "templates.json");
  fs.writeFileSync(inside, before);
  const alias = path.join(root, "alias");
  fs.symlinkSync(workspace, alias, process.platform === "win32" ? "junction" : "dir");
  const open = fs.openSync;
  let locks = 0;
  const spy = t.mock.method(fs, "openSync", (...args: Parameters<typeof open>) => {
    if (args[1] === "wx") locks++;
    return open(...args);
  });
  for (const location of [inside, path.join(alias, "templates.json")])
    rejected(new ProjectTemplateStore({ file: location }).decideFeedback(decision("adopt")));
  spy.mock.restore();
  assert.equal(locks, 0);
  assert.deepEqual(fs.readFileSync(inside), before);
  const sync = fs.fsyncSync;
  const late = t.mock.method(fs, "fsyncSync", (fd: number) => {
    sync(fd);
    fs.renameSync(manifest, manifest + ".moved");
  });
  rejected(store.decideFeedback(decision("adopt")), "template_store_changed");
  late.mock.restore();
  rejected(store.decideFeedback(decision("adopt")));
  fs.renameSync(manifest + ".moved", manifest);
  const copy = path.join(root, "alias.js");
  fs.linkSync(source, copy);
  rejected(store.decideFeedback(decision("adopt")));
  fs.unlinkSync(copy);
  const moved = path.join(root, "external");
  fs.renameSync(target, moved);
  fs.symlinkSync(moved, target, process.platform === "win32" ? "junction" : "dir");
  rejected(store.decideFeedback(decision("adopt")));
  assert.deepEqual(fs.readFileSync(file), before);
});

test("U15 damaged feedback preserves readable templates and cannot silently enable a replay", t => {
  const { file, store, decision, templateId, initial, reopen } = fixture(t);
  assert.ok(store.decideFeedback(decision("ignore")).ok);
  const body = JSON.parse(fs.readFileSync(file, "utf8"));
  body.feedback[0].scope = {};
  fs.writeFileSync(file, JSON.stringify(body));
  const before = fs.readFileSync(file);
  const fresh = reopen();
  assert.deepEqual(fresh.get(templateId), initial);
  assert.ok(fresh.issues().length);
  rejected(fresh.decideFeedback(decision("adopt")), "template_store_unavailable");
  assert.equal(fresh.save({ ...initial, name: "不能覆盖" }).ok, false);
  assert.deepEqual(fs.readFileSync(file), before);
});

test("U15 an external same-version replacement invalidates adoption and rollback even in a fresh window", t => {
  const { file, initial, reopen, decision } = fixture(t);
  const original = fs.readFileSync(file);
  const rewrite = (version: number) => {
    const body = JSON.parse(fs.readFileSync(file, "utf8"));
    body.templates[version - 1].project.scope.allowedChanges = ["src/**"];
    fs.writeFileSync(file, JSON.stringify(body));
    return fs.readFileSync(file);
  };
  const changed = rewrite(1);
  rejected(reopen().decideFeedback(decision("adopt")), "template_store_changed");
  assert.deepEqual(fs.readFileSync(file), changed);
  fs.writeFileSync(file, original);
  assert.ok(reopen().decideFeedback(decision("adopt")).ok);
  const adopted = fs.readFileSync(file);
  for (const version of [1, 2]) {
    const amended = rewrite(version);
    rejected(reopen().decideFeedback(decision("rollback")), "template_store_changed");
    assert.deepEqual(fs.readFileSync(file), amended);
    fs.writeFileSync(file, adopted);
  }
  const store = reopen();
  assert.ok(store.decideFeedback(decision("rollback")).ok);
  assert.deepEqual(store.get(initial.templateId), { ...initial, templateVersion: 3 });
});

test("U15 decision history follows the retained source version, including nested working directories", t => {
  const { store, file, initial, workspace, spec, decision, reopen, templateId } = fixture(t);
  const nested = structuredClone(initial);
  nested.project.requiredChecks.find(c => c.id === "module-test")!.definition =
    JSON.stringify({ ...spec, cwd: path.join(workspace, "packages") });
  const saved = store.save(nested);
  assert.ok(saved.ok);
  const move = { ...decision("adopt"), sourceVersion: 2, sourceDigest: templateContentHash(saved.template), from: "packages" };
  assert.ok(store.decideFeedback(move).ok);
  for (let v = 4; v <= 21; v++) assert.ok(store.save({ ...nested, name: "修订版 " + v }).ok);
  assert.equal(reopen().versions(templateId).length, 20);
  assert.equal(reopen().feedback(templateId).length, 1);
  assert.ok(store.save(nested).ok);
  assert.equal(reopen().versions(templateId).at(-1)!.templateVersion, 3);
  assert.deepEqual(reopen().feedback(templateId), []);
  assert.equal("feedback" in JSON.parse(fs.readFileSync(file, "utf8")), false);
});
