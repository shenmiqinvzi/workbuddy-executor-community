import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { defaultModelPolicy } from "../src/collaboration.js";
import { DesktopDispatchSession, desktopProjectRegistry, type DesktopCatalogSource } from "../src/desktop-dispatch.js";
import { loadDesktopTemplate } from "../src/desktop-template.js";
import { ProjectTemplateStore } from "../src/project-template.js";
import { TaskStore } from "../src/task-store.js";

test("U4.3 one saved template maps direct and isolated checks and stale directory/model confirmations never enqueue", async t => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "wb-u4-template-")));
  const source = path.join(root, "项目"), db = path.join(root, "state.sqlite"), file = path.join(root, "templates.json");
  const store = new TaskStore(db);
  t.after(() => { store.close(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }); });
  const folder = path.join(source, "test suite");
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, "run.cjs"), "require('node:fs').writeFileSync('ran', 'unexpected')");
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Synthetic", "-c", "user.email=test@example.invalid",
    "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], { cwd: source, stdio: "pipe", windowsHide: true, timeout: 60_000 });
  git("init", "-q"); git("add", "."); git("commit", "-qm", "base");

  const saved = new ProjectTemplateStore({ file }).save({ name: "预检复用", project: {
    workspaceRoot: source, titleTemplate: "测试模板", objectiveTemplate: "仅修改目标文件",
    timeoutSeconds: 600, maxAttempts: 1, scope: { allowedChanges: ["src/new.ts"], permittedMetadata: [] },
    requiredChecks: [
      { id: "a", kind: "command", definition: JSON.stringify({ executable: process.execPath, cwd: folder, timeoutSeconds: 12,
        args: [path.join(folder, "run.cjs")], inputs: ["run.cjs"] }) },
      { id: "b", kind: "semantic", definition: "人工复核目标文件" },
    ],
  } });
  if (!saved.ok) assert.fail(JSON.stringify(saved.rejection));
  const { templateId } = saved.template;
  const policy = defaultModelPolicy();
  const catalog: DesktopCatalogSource = {
    models: [{ execution: { executorId: "workbuddy", connectionId: "local-workbuddy", providerId: "workbuddy-native",
      modelId: "synthetic-a", reasoningEffort: null }, credits: null, pricingVerified: false }],
    sessions: [], policy, requiredFreeModel: null, dispatchEnabled: true, errors: [],
  };
  let enqueued = 0;
  const session = new DesktopDispatchSession({
    projects: desktopProjectRegistry(null), requireConfirmation: true, isolationDatabase: db,
    catalog: async () => structuredClone(catalog), receipt: () => null,
    enqueue: async () => { enqueued++; throw Error("unexpected enqueue"); },
  });
  async function review(workspace: string, isolationId?: string) {
    const current = await session.catalog();
    const { project } = loadDesktopTemplate(new ProjectTemplateStore({ file }), { templateId, workspace: source }, policy);
    const fields = { templateId, workspace: source, catalogId: current.catalogId, modelKey: current.models[0]!.key, sessionId: null,
      ...(isolationId ? { isolationId } : {}), ...project.scope, checks: project.requiredChecks.map(check => check.definition) };
    const inspection = await session.inspect({ ...fields, predictIsolation: false });
    assert.equal(inspection.ready, true, JSON.stringify(inspection.checks));
    const draft = session.preview({ ...fields, title: project.titleTemplate, objective: project.objectiveTemplate,
      timeoutSeconds: project.timeoutSeconds, maxAttempts: project.maxAttempts });
    assert.equal(draft.preflight?.ready, true);
    assert.equal(draft.preflight?.binding.directoryFingerprint, inspection.binding.directoryFingerprint);
    assert.equal(draft.workspace.realPath, workspace);
    assert.equal(draft.contract.requiredChecks[1]!.kind, "semantic");
    const spec = JSON.parse(draft.contract.requiredChecks[0]!.definition);
    assert.equal(spec.cwd, path.join(workspace, "test suite"));
    assert.deepEqual(spec.inputs, [path.join(spec.cwd, "run.cjs")]);
    assert.deepEqual(spec.args, spec.inputs);
    assert.equal(fs.existsSync(path.join(spec.cwd, "ran")), false);
    return session.review(draft.draftId, draft.digest);
  }

  const direct = await review(source);
  const original = path.join(root, "original");
  fs.renameSync(source, original);
  fs.mkdirSync(source);
  await assert.rejects(session.commit(direct.draftId, direct.digest, direct.confirmationId), { code: "WORKSPACE_CONFLICT" });
  assert.equal(enqueued, 0);
  fs.rmdirSync(source);
  fs.renameSync(original, source);

  const taskId = "u4-shared-template";
  const { workspace, base } = store.worktrees.prepare(taskId, source);
  const modelKey = (await session.catalog()).models[0]!.key;
  session.bindIsolation({ taskId, workspace, source, base: base!, modelKey, sessionId: null });
  const isolated = await review(workspace, taskId);
  assert.notEqual(isolated.taskId, direct.taskId);
  assert.equal(isolated.templateId, direct.templateId);
  catalog.models[0]!.execution.modelId = "synthetic-b";
  await assert.rejects(session.commit(isolated.draftId, isolated.digest, isolated.confirmationId), { code: "MODEL_UNVERIFIED" });
  assert.equal(enqueued, 0);
});
