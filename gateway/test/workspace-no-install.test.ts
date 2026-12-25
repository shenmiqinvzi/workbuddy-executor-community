import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import type { Config } from "../src/config.js";
import { NativeDesktopRpcTrigger } from "../src/native-desktop-trigger.js";
import { TaskStore } from "../src/task-store.js";
import { ensureWorkspace, installAutostartIfNeeded, listModels } from "../src/workspace-manager.js";
import { readWorkspaceWorkers } from "../src/workspace-workers.js";

function fixture(t: TestContext) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "wb-no-install-")));
  const workspace = path.join(root, "review");
  fs.mkdirSync(workspace);
  const config = {
    backend: "desktop-queue", nativeServiceMode: "in-process", dbFile: path.join(root, "tasks.sqlite"),
    runsDir: path.join(root, "runs"), serviceConfigFile: path.join(root, "persistent-service.json"),
    workbuddyConfigDir: root, cliElectronPath: path.join(root, "no-desktop"),
  } as Config;
  const store = new TaskStore(config.dbFile);
  t.after(() => {
    store.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  return { root, workspace, config, store };
}

test("in-process supervision never invokes the installer and respects an existing registration", () => {
  let calls = 0;
  const install = () => { calls++; };
  assert.deepEqual(installAutostartIfNeeded(undefined, install, "in-process"), { installed: false, reused: false });
  assert.deepEqual(installAutostartIfNeeded({}, install, "in-process"), { installed: false, reused: true });
  assert.equal(calls, 0);
  assert.deepEqual(installAutostartIfNeeded(undefined, install), { installed: true, reused: false });
  assert.equal(calls, 1);
});

test("catalog observation disables launch only on opt-in and retains registration checks and port", async t => {
  const { root, workspace, config } = fixture(t);
  const seen: Array<[boolean, number]> = [];
  t.mock.method(NativeDesktopRpcTrigger.prototype, "listModels", async function (this: NativeDesktopRpcTrigger) {
    seen.push([Reflect.get(this, "autoLaunch"), this.cdpPort]);
    return { models: [] };
  });
  await listModels({ ...config, nativeServiceMode: undefined });
  await listModels(config);
  const registration = { version: 1, sessionId: "registered", workspace, projectDir: root, nodeBin: process.execPath,
    dbFile: config.dbFile, runsDir: config.runsDir, workbuddyConfigDir: root, cliElectronPath: config.cliElectronPath, cdpPort: 18111 };
  fs.writeFileSync(config.serviceConfigFile!, JSON.stringify(registration));
  await listModels(config, registration.sessionId);
  const wrong = { ...config, dbFile: path.join(root, "other.sqlite") };
  await assert.rejects(listModels(wrong), { code: "BRIDGE_DATABASE_MISMATCH" });
  await assert.rejects(ensureWorkspace(wrong, { workspace }), { code: "BRIDGE_DATABASE_MISMATCH" });
  assert.deepEqual(seen, [[true, 18491], [false, 18491], [false, 18111]]);
});

test("in-process preparation reserves a new admitted worker before native calls without installing a service", async t => {
  const { root, workspace, config, store } = fixture(t);
  // Fail the installer's build prerequisite even if a regression calls it.
  const exists = fs.existsSync;
  t.mock.method(fs, "existsSync", (file: fs.PathLike) =>
    String(file).endsWith(path.join("dist", "service-cli.js")) ? false : exists(file));
  const taskId = "review", operationId = "send-review", model = "selected-model";
  const input = { workspace, model, workerKey: taskId, admissionTaskId: taskId, admissionOperationId: operationId };
  const create = t.mock.method(NativeDesktopRpcTrigger.prototype, "createWorker",
    async function (this: NativeDesktopRpcTrigger, directory: string, sessionId: string) {
      assert.equal(Reflect.get(this, "autoLaunch"), false);
      assert.equal(store.operations.get(operationId)?.preparationSessionId, sessionId);
      assert.equal(directory, workspace);
      const db = new DatabaseSync(path.join(root, "workbuddy.db"));
      try {
        db.exec("CREATE TABLE sessions(id TEXT PRIMARY KEY,cwd TEXT,is_playground INTEGER,deleted_at INTEGER)");
        db.prepare("INSERT INTO sessions VALUES (?,?,1,NULL)").run(sessionId, workspace);
      } finally { db.close(); }
      return { sessionId, workspace };
    });
  const select = t.mock.method(NativeDesktopRpcTrigger.prototype, "setModel",
    async function (this: NativeDesktopRpcTrigger, sessionId: string, selected: string) {
      assert.equal(Reflect.get(this, "autoLaunch"), false);
      assert.equal(selected, model);
      assert.equal(store.operations.get(operationId)?.preparationSessionId, sessionId);
      return { sessionId, model: selected };
    });
  await assert.rejects(ensureWorkspace(config, input), { code: "OPERATION_REQUIRED" });
  await store.operations.run("send", taskId, "workbuddy", { model }, { operationId, expectedRevision: null, expectedAttemptId: null }, { model }, async () => {
    store.createOrGet({ taskId, messageId: "pending", objective: "Review", state: "blocked", workspace });
    store.workspaceProtection.create(taskId, workspace, "terms", { allowedChanges: [], permittedMetadata: [] }, config.runsDir!);
    store.operations.reservePreparation(operationId, { taskId, workspace, sessionId: null, model, workerKey: taskId, title: null });
    await assert.rejects(ensureWorkspace(config, { ...input, model: "other" }), { code: "MODEL_BINDING_CHANGED" });
    const result = await ensureWorkspace(config, input);
    assert.equal(result.created, true);
    assert.equal(readWorkspaceWorkers(config)[0]?.sessionId, result.sessionId);
    assert.deepEqual(result.persistentService, { installed: false, reused: false });
    assert.match(result.next, /in-process/);
    store.operations.preparationReturned(operationId);
    return { ok: true };
  });
  assert.equal(create.mock.callCount(), 1);
  assert.equal(select.mock.callCount(), 1);
  assert.equal(fs.existsSync(config.serviceConfigFile!), false);
});
