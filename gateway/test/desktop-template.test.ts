import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { defaultModelPolicy } from "../src/collaboration.js";
import { DesktopDispatchSession, type DesktopDraft } from "../src/desktop-dispatch.js";
import { checkDesktopDraft } from "../src/desktop-isolation-checks.js";
import { loadDesktopTemplate } from "../src/desktop-template.js";
import { ProjectTemplateStore } from "../src/project-template.js";

const policy = { ...defaultModelPolicy(), maxAttempts: 2, maxTimeoutSeconds: 600 };

function fixture(t: TestContext) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "wb-template-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  const source = path.join(dir, "旧项目"), workspace = path.join(dir, "新项目");
  const file = path.join(dir, "templates.json");
  const templates = new ProjectTemplateStore({ file });
  for (const root of [source, workspace]) {
    fs.mkdirSync(path.join(root, "test suite"), { recursive: true });
    fs.writeFileSync(path.join(root, "test suite", "run.cjs"), "require('node:fs').writeFileSync('ran', 'unexpected')");
    fs.writeFileSync(path.join(root, "test suite", "fixture.json"), "{}");
    fs.writeFileSync(path.join(root, "local-tool"), "synthetic program");
  }
  const cwd = path.join(source, "test suite"), target = path.join(workspace, "test suite");
  const command = {
    executable: process.execPath, cwd, timeoutSeconds: 12,
    args: [path.join(cwd, "run.cjs"), "--suite=" + cwd, "one argument with spaces", ""],
    inputs: ["run.cjs", path.join(cwd, "fixture.json")],
  };
  const preset = (overrides: object = {}) => ({
    workspaceRoot: source, titleTemplate: "测试模板", objectiveTemplate: "仅修改目标文件",
    timeoutSeconds: 1800, maxAttempts: 4,
    scope: { allowedChanges: ["src/new.ts"], permittedMetadata: ["reports/**"] },
    requiredChecks: [
      { id: "a", kind: "command", definition: JSON.stringify({ ...command, ...overrides }) },
      { id: "b", kind: "semantic", definition: "独立审查代码差异" },
    ],
  });
  const save = (project: object = preset(), overrides: object = {}) => {
    const result = templates.save({ name: "临时模板", project,
      selectionSuggestion: { executorId: "dsh", modelId: "previous-model", connectionId: "previous-host" }, ...overrides });
    if (!result.ok) assert.fail(JSON.stringify(result.rejection));
    return result.template;
  };
  const load = (templateId: string, project = workspace) => loadDesktopTemplate(new ProjectTemplateStore({ file }), { templateId, workspace: project }, policy);
  return { dir, file, source, workspace, cwd, target, templates, command, preset, save, load };
}

test("a saved template reopens in another project without touching the old path or carrying a prior selection", t => {
  const f = fixture(t);
  const template = f.save(f.preset({ executable: path.join(f.source, "local-tool") }));
  fs.renameSync(f.source, path.join(f.dir, "moved"));
  const before = fs.readFileSync(f.file, "utf8");
  const loaded = f.load(template.templateId);
  assert.deepEqual(Object.keys(loaded).sort(), ["name", "project", "warnings"]);
  assert.deepEqual(Object.keys(loaded.project).sort(), ["maxAttempts", "objectiveTemplate", "requiredChecks", "scope", "timeoutSeconds", "titleTemplate"]);
  assert.doesNotMatch(JSON.stringify(loaded), /旧项目|previous-model|previous-host|authorization|taskId|sessionId/);
  assert.equal(loaded.project.maxAttempts, 2);
  assert.equal(loaded.project.timeoutSeconds, 600);
  assert.match(loaded.warnings.join(" "), /策略上限/);
  const checks = loaded.project.requiredChecks;
  assert.deepEqual(JSON.parse(checks[0]!.definition), {
    executable: path.join(f.workspace, "local-tool"), cwd: f.target, timeoutSeconds: 12,
    args: [path.join(f.target, "run.cjs"), "--suite=" + f.target, "one argument with spaces", ""],
    inputs: [path.join(f.target, "run.cjs"), path.join(f.target, "fixture.json")],
  });
  assert.equal(checks[1]!.kind, "semantic");
  assert.equal(fs.readFileSync(f.file, "utf8"), before);
  assert.equal(fs.existsSync(path.join(f.target, "ran")), false);
});

test("an old template has no implicit base, and persisted revisions and archives survive reopening", t => {
  const f = fixture(t);
  const { workspaceRoot, ...legacy } = f.preset();
  const original = f.save(legacy);
  assert.equal(f.load(original.templateId, workspaceRoot).project.titleTemplate, legacy.titleTemplate);
  assert.throws(() => f.load(original.templateId), { code: "TEMPLATE_PATH", message: /第 1 项检查.*工作目录.*旧项目/ });
  const revision = f.save({ ...f.preset(), titleTemplate: "另一个标题" }, { templateId: original.templateId });
  const reopened = new ProjectTemplateStore({ file: f.file });
  assert.deepEqual(reopened.versions(original.templateId), [revision, original]);
  assert.equal(f.load(original.templateId).project.titleTemplate, "另一个标题");
  assert.equal(reopened.archive(original.templateId).ok, true);
  assert.deepEqual(new ProjectTemplateStore({ file: f.file }).versions(original.templateId).map(item => item.templateVersion), [3, 2, 1]);
  assert.throws(() => f.load(original.templateId), { code: "TEMPLATE_ARCHIVED" });
  assert.throws(() => f.load("tmpl-unknown-1"), { code: "TEMPLATE_NOT_FOUND" });
  assert.throws(() => loadDesktopTemplate(reopened, { templateId: original.templateId, workspace: f.workspace, sessionId: "old" }, policy), { code: "INVALID_REQUEST" });
  assert.equal(f.templates.check({ name: "无效", project: { ...legacy, workspaceRoot: "relative" } }).ok, false);
  const isolatedRoot = path.join(f.dir, "wb-tree-00000000-0000-0000-0000-000000000000");
  assert.equal(f.templates.check({ name: "无效", project: { ...legacy, workspaceRoot: isolatedRoot } }).ok, false);
});

test("a failed disk replacement never publishes a phantom template revision or archive", t => {
  const f = fixture(t), template = f.save(), { templateId } = template;
  fs.renameSync(f.file, f.file + ".original");
  fs.mkdirSync(f.file);
  const saved = f.templates.save({ templateId, name: "不能保存", project: f.preset() });
  assert.equal(saved.ok, false);
  if (!saved.ok) assert.equal(saved.rejection.code, "template_store_unavailable");
  assert.equal(f.templates.archive(templateId).ok, false);
  assert.deepEqual(f.templates.versions(templateId), [template]);
  assert.equal(fs.readdirSync(f.dir).some(name => name.includes(".tmp-")), false);
  fs.rmdirSync(f.file);
  fs.renameSync(f.file + ".original", f.file);
  assert.equal(f.save(f.preset(), { templateId }).templateVersion, 2);
});

test("a stale window can read the latest versions but cannot overwrite, archive or recreate a changed store", t => {
  const f = fixture(t), { templateId } = f.save();
  const other = new ProjectTemplateStore({ file: f.file });
  const edit = { templateId, name: "本窗口", project: f.preset() };
  assert.equal(other.check(edit).ok, true);
  assert.equal(other.checkArchive(templateId).ok, true);
  const newer = f.save(f.preset(), { templateId, name: "另一窗口" });
  const bytes = fs.readFileSync(f.file);
  for (const result of [other.save(edit), other.check(edit), other.checkArchive(templateId), other.archive(templateId),
    other.save({ name: "新建", project: f.preset() })]) {
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.rejection.code, "template_store_changed");
      assert.match(result.rejection.message, /重新打开/);
    }
  }
  assert.deepEqual(other.get(templateId), newer);
  assert.deepEqual(fs.readFileSync(f.file), bytes);
  fs.unlinkSync(f.file);
  assert.equal(f.templates.save(edit).ok, false);
  assert.equal(fs.existsSync(f.file), false);
  const fresh = new ProjectTemplateStore({ file: f.file });
  assert.equal(fresh.save({ name: "重新打开", project: f.preset() }).ok, true);
});

test("a missing store that appeared after confirmation and a busy writer both refuse a second writer", t => {
  const f = fixture(t);
  const edit = { name: "准备保存", project: f.preset() };
  assert.equal(f.templates.check(edit).ok, true);
  assert.equal(fs.existsSync(f.file), false);
  const second = new ProjectTemplateStore({ file: f.file });
  fs.writeFileSync(f.file + ".lock", "foreign");
  const busy = second.save(edit);
  assert.equal(busy.ok, false);
  if (!busy.ok) assert.equal(busy.rejection.code, "template_store_busy");
  assert.equal(fs.readFileSync(f.file + ".lock", "utf8"), "foreign");
  assert.equal(fs.existsSync(f.file), false);
  fs.unlinkSync(f.file + ".lock");
  assert.equal(second.save(edit).ok, true);
  const before = fs.readFileSync(f.file);
  const stale = f.templates.save(edit);
  assert.equal(stale.ok, false);
  if (!stale.ok) assert.equal(stale.rejection.code, "template_store_changed");
  assert.deepEqual(fs.readFileSync(f.file), before);
  assert.equal(fs.existsSync(f.file + ".lock"), false);
});

test("a competing window cannot publish while another writer prepares its file, and a late external edit wins", t => {
  const f = fixture(t), { templateId } = f.save();
  const external = Buffer.from(fs.readFileSync(f.file, "utf8").replace("临时模板", "外部修改"));
  const edit = { templateId, name: "覆盖尝试", project: f.preset() };
  const other = new ProjectTemplateStore({ file: f.file });
  assert.equal(other.check(edit).ok, true);
  const flush = fs.fsyncSync;
  let secondResult = "";
  const race = t.mock.method(fs, "fsyncSync", (fd: number) => {
    flush(fd);
    if (secondResult) return;
    secondResult = "started";
    const second = other.save(edit);
    secondResult = second.ok ? "published" : second.rejection.code;
    fs.writeFileSync(f.file, external);
  });
  const first = f.templates.save(edit);
  race.mock.restore();
  assert.equal(secondResult, "template_store_busy");
  assert.equal(first.ok, false);
  if (!first.ok) assert.equal(first.rejection.code, "template_store_changed");
  assert.deepEqual(fs.readFileSync(f.file), external);
  assert.equal(fs.readdirSync(f.dir).some(name => name.endsWith(".lock") || name.includes(".tmp-")), false);
});

test("a failed initial read cannot authorize a later replacement even when file permissions recover", t => {
  const f = fixture(t), template = f.save(), before = fs.readFileSync(f.file);
  const failed = new ProjectTemplateStore({ file: f.file });
  const read = fs.readFileSync;
  const denied = t.mock.method(fs, "readFileSync", (target: string, ...args: unknown[]) => {
    if (target === f.file) throw Object.assign(Error("denied"), { code: "EACCES" });
    return Reflect.apply(read, fs, [target, ...args]);
  });
  const input = { name: "新建模板", project: f.preset() };
  assert.deepEqual(failed.list(), []);
  assert.match(failed.issues().join(" "), /无法读取/);
  assert.equal(failed.save(input).ok, false);
  denied.mock.restore();
  assert.deepEqual(failed.list(), [template]);
  assert.equal(failed.save(input).ok, false);
  assert.deepEqual(fs.readFileSync(f.file), before);
  assert.equal(new ProjectTemplateStore({ file: f.file }).save(input).ok, true);
});

test("a corrupt file or skipped record is backed up byte-for-byte before replacing it, never overwriting older backups", t => {
  const f = fixture(t), template = f.save();
  const partial = Buffer.from(JSON.stringify({ schemaVersion: 1, templates: [template, { schemaVersion: "unsupported" }] }));
  const malformed = Buffer.from([0xff, 0, 0xfe, 0x45]);
  const backups = () => fs.readdirSync(f.dir).filter(name => name.startsWith("templates.json.bak-"));
  for (const [index, input] of [partial, malformed].entries()) {
    fs.writeFileSync(f.file, input);
    const store = new ProjectTemplateStore({ file: f.file });
    assert.equal(store.list().length, index === 0 ? 1 : 0);
    assert.equal(backups().length, index);
    assert.equal(store.save({ name: "恢复后的模板", project: f.preset() }).ok, true);
    assert.match(store.issues().join(" "), /完整备份/);
    assert.equal(new ProjectTemplateStore({ file: f.file }).list().length, index === 0 ? 2 : 1);
  }
  const preserved = backups().map(name => fs.readFileSync(path.join(f.dir, name)));
  assert.equal(preserved.length, 2);
  assert.ok(preserved.some(bytes => bytes.equals(partial)));
  assert.ok(preserved.some(bytes => bytes.equals(malformed)));
});

test("an unavailable backup destination aborts the replacement and keeps the original corrupt bytes", t => {
  const f = fixture(t), invalid = Buffer.from("{partial");
  fs.writeFileSync(f.file, invalid);
  const write = fs.writeFileSync;
  const denied = t.mock.method(fs, "writeFileSync", (target: unknown, ...args: unknown[]) => {
    if (typeof target === "string" && target.startsWith(f.file + ".bak-")) throw Object.assign(Error("denied"), { code: "EACCES" });
    return Reflect.apply(write, fs, [target, ...args]);
  });
  assert.equal(f.templates.save({ name: "缺少备份", project: f.preset() }).ok, false);
  denied.mock.restore();
  assert.deepEqual(fs.readFileSync(f.file), invalid);
  assert.deepEqual(f.templates.list(), []);
  assert.equal(fs.readdirSync(f.dir).some(name => name.endsWith(".lock") || name.includes(".tmp-")), false);
  assert.equal(f.save().templateVersion, 1);
});

test("a template rejects missing dependencies, unsafe paths, links and scope mismatches with the affected item", t => {
  const f = fixture(t);
  const attempt = (override: object) => f.load(f.save(f.preset(override)).templateId);
  assert.throws(() => attempt({ inputs: ["missing.json"] }), { code: "TEMPLATE_INPUT_MISSING", message: /第 1 项检查.*输入文件.*新项目.*missing\.json/ });
  assert.throws(() => attempt({ executable: path.join(f.source, "absent.exe") }), { code: "TEMPLATE_INPUT_MISSING", message: /程序.*absent\.exe/ });
  assert.throws(() => attempt({ args: ["--config=" + f.file] }), { code: "TEMPLATE_PATH", message: /程序参数.*templates\.json/ });
  assert.throws(() => attempt({ args: ["--config=../../templates.json"] }), { code: "TEMPLATE_PATH", message: /程序参数.*templates\.json/ });
  assert.throws(() => attempt({ args: [path.join(f.source, ".git", "config")] }), { code: "TEMPLATE_PATH" });
  assert.throws(() => attempt({ args: [f.cwd + path.sep + ".." + path.sep + "local-tool"] }), { code: "TEMPLATE_PATH" });
  assert.throws(() => attempt({ cwd: f.dir, inputs: ["templates.json"] }), { code: "TEMPLATE_PATH" });
  fs.linkSync(path.join(f.cwd, "fixture.json"), path.join(f.target, "shared.json"));
  assert.throws(() => attempt({ inputs: ["shared.json"] }), { code: "TEMPLATE_PATH", message: /shared\.json/ });
  const scope = (entry: string) => f.load(f.save({ ...f.preset(), scope: { allowedChanges: [], permittedMetadata: [entry] } }).templateId);
  for (const entry of ["test suite/shared.json", ".git/config", "local-tool/**", "test suite"]) {
    assert.throws(() => scope(entry), { code: "TEMPLATE_PATH", message: /模板范围/ });
  }
  assert.equal(fs.existsSync(path.join(f.target, "ran")), false);
});

test("a semantic row cannot turn into an executable by splitting lines or reparsing JSON", t => {
  const f = fixture(t);
  const command = JSON.stringify(f.command);
  for (const definition of [command, "手动核对\n" + command, command + "\r\n说明", "说明\u2028" + command]) {
    const template = f.save({ ...f.preset(), requiredChecks: [{ id: "check-1", kind: "semantic", definition }] });
    assert.throws(() => f.load(template.templateId), { code: "TEMPLATE_INVALID", message: /第 1 项检查/ });
  }
  assert.equal(fs.existsSync(path.join(f.target, "ran")), false);
});

test("template paths are rechecked at preview, revision, review, commit and worker handoff without blocking ordinary future inputs", async t => {
  const f = fixture(t), { templateId } = f.save(), sent: DesktopDraft[] = [];
  const model = { execution: { executorId: "workbuddy" as const, connectionId: "test", providerId: "test", modelId: "new-model", reasoningEffort: null }, pricingVerified: false, credits: null };
  const session = new DesktopDispatchSession({
    requireConfirmation: true,
    catalog: async () => ({ dispatchEnabled: true, policy, models: [model], sessions: [], errors: [], requiredFreeModel: null }),
    receipt: () => null,
    enqueue: async draft => { sent.push(draft); return { requestId: draft.draftId, taskId: draft.taskId, operationId: draft.operationId, state: "launch_requested" }; },
  });
  const catalog = await session.catalog();
  const { project } = f.load(templateId);
  const terms = { title: project.titleTemplate, objective: project.objectiveTemplate, ...project.scope, checks: project.requiredChecks.map(check => check.definition),
    maxAttempts: project.maxAttempts, timeoutSeconds: project.timeoutSeconds, sessionId: null, workspace: f.workspace, catalogId: catalog.catalogId, modelKey: catalog.models[0]!.key };
  const file = path.join(f.target, "fixture.json");
  const preview = () => session.preview({ ...terms, templateId });
  fs.unlinkSync(file);
  assert.throws(preview, { code: "TEMPLATE_INPUT_MISSING" });
  const ordinary = session.preview(terms);
  assert.equal(ordinary.templateId, undefined);
  fs.writeFileSync(file, "{}");
  const first = preview();
  assert.notEqual(first.taskId, ordinary.taskId);
  assert.equal(first.contract.execution.modelId, "new-model");
  assert.equal(first.quote.credits, null);
  assert.throws(() => session.revise(first.draftId, first.digest, { templateId: null }), { code: "DRAFT_CHANGED" });
  const draft = session.revise(first.draftId, first.digest, { objective: "调整本次目标" });
  assert.equal(draft.templateId, templateId);
  const review = () => session.review(draft.draftId, draft.digest);
  const ticket = review();
  fs.unlinkSync(file);
  assert.throws(review, { code: "TEMPLATE_INPUT_MISSING" });
  assert.throws(() => session.revise(draft.draftId, draft.digest, {}), { code: "TEMPLATE_INPUT_MISSING" });
  await assert.rejects(session.commit(draft.draftId, draft.digest, ticket.confirmationId), { code: "TEMPLATE_INPUT_MISSING" });
  assert.equal(sent.length, 0);
  fs.writeFileSync(file, "{}");
  await session.commit(draft.draftId, draft.digest, review().confirmationId);
  assert.equal(sent.length, 1);
  checkDesktopDraft(undefined, sent[0]!);
  fs.unlinkSync(file);
  assert.throws(() => checkDesktopDraft(undefined, sent[0]!), { code: "TEMPLATE_INPUT_MISSING" });
  assert.equal(fs.existsSync(path.join(f.target, "ran")), false);
});
