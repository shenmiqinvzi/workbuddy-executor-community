import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";
import { TaskStore } from "../src/task-store.js";
import { digest } from "../src/worktree-git.js";
import { defaultModelPolicy } from "../src/collaboration.js";
import { DesktopDispatchSession, desktopProjectRegistry, type DesktopCatalogSource, type DesktopDraft } from "../src/desktop-dispatch.js";
import { checkDesktopDraft, mapIsolatedChecks } from "../src/desktop-isolation-checks.js";
import { desktopModelCatalog, type CatalogReaders } from "../src/desktop-dispatch-runtime.js";
import type { Config } from "../src/config.js";

function fixture(t: TestContext, executorId: "workbuddy" | "dsh" = "workbuddy") {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "wb-draft-tree-")));
  const source = path.join(root, "项目"), dbFile = path.join(root, "tasks.sqlite");
  const store = new TaskStore(dbFile);
  t.after(() => { store.close(); fs.rmSync(root, { force: true, recursive: true, maxRetries: 3 }); });
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Synthetic", "-c", "user.email=test@example.invalid",
    "-c", "commit.gpgsign=false", ...args], { cwd: source, windowsHide: true, stdio: "pipe" });
  fs.mkdirSync(path.join(source, "src"), { recursive: true });
  const sourceFile = path.join(source, "src", "check.cjs");
  fs.writeFileSync(sourceFile, "process.stdout.write('baseline');\n");
  git("init", "-q"); git("add", "."); git("commit", "-qm", "initial");
  fs.writeFileSync(sourceFile, "process.stdout.write('user edit');\n");
  const taskId = "desktop-test";
  const { workspace, base } = store.worktrees.prepare(taskId, source);
  const sessionId = executorId === "dsh" ? "new-empty-session" : null;
  const catalog: DesktopCatalogSource = {
    models: [{ execution: { executorId, connectionId: "synthetic-host", providerId: "synthetic-provider", modelId: "chosen", reasoningEffort: null },
      credits: null, pricingVerified: false }], policy: defaultModelPolicy(), requiredFreeModel: null, dispatchEnabled: true, errors: [],
    sessions: sessionId ? [{ hostId: "synthetic-host", sessionId, workspace, busy: false, attached: true }] : [],
  };
  const binding = { taskId, source, workspace, base: base!, sessionId, modelKey: digest(catalog.models[0]!.execution) };
  const projects = desktopProjectRegistry(null);
  const sent: DesktopDraft[] = [];
  const session = new DesktopDispatchSession({
    isolationDatabase: dbFile, requireConfirmation: true, projects,
    catalog: async preferred => {
      if (sessionId) assert.ok(preferred?.includes(sessionId));
      return structuredClone(catalog);
    },
    receipt: () => null,
    enqueue: async draft => {
      sent.push(draft);
      return { taskId, operationId: draft.operationId, requestId: draft.draftId, state: "launch_requested" };
    },
  });
  const command = { executable: process.execPath, args: [sourceFile], cwd: path.dirname(sourceFile), inputs: [sourceFile, "check.cjs"], timeoutSeconds: 10 };
  async function input() {
    const current = await session.catalog();
    return { catalogId: current.catalogId, modelKey: current.models[0]!.key, sessionId, workspace: source,
      title: "Synthetic agreement", objective: "Test isolated input mapping", allowedChanges: ["src/**"], permittedMetadata: [],
      checks: [JSON.stringify(command), "Read the result independently"], maxAttempts: 2, timeoutSeconds: 600, isolationId: taskId };
  }
  return { root, store, dbFile, git, source, sourceFile, workspace, taskId, catalog, binding, command, projects, session, input, sent };
}

for (const executor of ["workbuddy", "dsh"] as const) {
  test(`${executor} reviews and commits one isolated task, including project selection and mapped checks`, async t => {
    const f = fixture(t, executor);
    f.session.bindIsolation(f.binding);
    const other = structuredClone(f.catalog.models[0]!);
    other.execution.modelId = "unconfirmed-model";
    f.catalog.models.push(other);
    const input = await f.input();
    assert.throws(() => f.session.preview({ ...input, modelKey: digest(other.execution) }), { code: "WORKTREE_BINDING" });
    assert.throws(() => f.session.preview({ ...input, isolationId: "other" }), { code: "WORKTREE_BINDING" });
    assert.throws(() => f.session.preview({ ...input, sessionId: "other" }), { code: "WORKTREE_BINDING" });
    const { isolationId, ...direct } = input;
    assert.throws(() => f.session.preview({ ...direct, workspace: f.workspace }), { code: "WORKTREE_BINDING" });
    const first = f.session.preview(input);
    assert.equal(first.taskId, isolationId);
    assert.equal(first.contract.taskId, isolationId);
    assert.deepEqual(first.isolation, { source: f.source, base: f.binding.base });
    assert.equal(first.workspace.realPath, f.workspace);
    assert.deepEqual(f.projects.candidates().map(project => project.realPath), [f.source]);
    assert.equal(first.quote.credits, null);
    assert.throws(() => f.session.revise(first.draftId, first.digest, { isolationId: null }), { code: "WORKTREE_BINDING" });
    const revised = f.session.revise(first.draftId, first.digest, { projectId: first.projectId, objective: "Verify the isolated behavior" });
    assert.equal(first.taskId, revised.taskId);
    assert.equal(first.operationId, revised.operationId);
    assert.equal(revised.contract.requiredChecks[1]!.kind, "semantic");
    const mapped = JSON.parse(revised.contract.requiredChecks[0]!.definition);
    const isolatedFile = path.join(f.workspace, "src", "check.cjs");
    assert.equal(mapped.cwd, path.dirname(isolatedFile));
    assert.deepEqual(mapped.inputs, [isolatedFile, isolatedFile]);
    assert.deepEqual(mapped.args, [isolatedFile]);
    assert.equal(execFileSync(mapped.executable, mapped.args, { cwd: mapped.cwd, encoding: "utf8", windowsHide: true }), "baseline");
    assert.throws(() => f.session.review(first.draftId, first.digest), { code: "DRAFT_CHANGED" });
    const ticket = f.session.review(revised.draftId, revised.digest);
    await assert.rejects(f.session.commit(revised.draftId, revised.digest), { code: "CONFIRMATION_REQUIRED" });
    const commit = () => f.session.commit(revised.draftId, revised.digest, ticket.confirmationId);
    const [one, two] = await Promise.all([commit(), commit()]);
    assert.equal(one.taskId, f.taskId);
    assert.deepEqual(one, two);
    assert.equal(f.sent.length, 1);
    assert.throws(() => f.session.preview({ ...input, objective: "other" }), { code: "DRAFT_CONSUMED" });
    checkDesktopDraft(f.dbFile, f.sent[0]!);
    fs.unlinkSync(isolatedFile);
    assert.throws(() => checkDesktopDraft(f.dbFile, f.sent[0]!), { code: "WORKTREE_INPUT_MISSING" });
    assert.match(fs.readFileSync(f.sourceFile, "utf8"), /user edit/);
  });
}

test("isolated checks refuse missing dependencies, links, out-of-tree inputs, metadata and stale source identities", async t => {
  const f = fixture(t);
  const map = (override: object) => mapIsolatedChecks(f.binding, [
    { id: "check-1", kind: "command", definition: JSON.stringify({ ...f.command, ...override }) },
  ])[0]!.definition;
  const program = JSON.parse(map({ executable: f.sourceFile }));
  assert.equal(program.executable, path.join(f.workspace, "src", "check.cjs"));
  assert.deepEqual(JSON.parse(map({ args: ["--cwd=" + f.source] })).args, ["--cwd=" + f.workspace]);
  fs.writeFileSync(path.join(f.source, "local-only"), "dependency");
  assert.throws(() => map({ executable: path.join(f.source, "local-only") }), { code: "WORKTREE_INPUT_MISSING" });
  assert.throws(() => map({ inputs: ["missing"] }), { code: "WORKTREE_INPUT_MISSING" });
  assert.throws(() => map({ inputs: ["../local-only"] }), { code: "COMMAND_SPEC_PATH" });
  assert.throws(() => map({ cwd: f.root, inputs: ["x"] }), { code: "WORKTREE_PATH" });
  assert.throws(() => map({ cwd: f.source, inputs: [".git"] }), { code: "WORKTREE_PATH" });
  fs.linkSync(f.sourceFile, path.join(f.workspace, "src", "link"));
  assert.throws(() => map({ inputs: ["link"] }), { code: "WORKTREE_PATH" });
  fs.unlinkSync(path.join(f.workspace, "src", "link"));
  f.session.bindIsolation(f.binding);
  const draft = f.session.preview(await f.input());
  const ticket = f.session.review(draft.draftId, draft.digest);
  f.git("switch", "-qc", "another");
  await assert.rejects(f.session.commit(draft.draftId, draft.digest, ticket.confirmationId), { code: "WORKTREE_STALE" });
  assert.equal(f.sent.length, 0);
});

test("a specifically bound DSH session remains visible past the catalog limit without overriding busy state", async t => {
  const f = fixture(t, "dsh");
  const sessions = Array.from({ length: 205 }, (_, i) => ({ sessionId: "old-" + i, workspace: f.source, attached: true, busy: false }));
  sessions.push({ sessionId: f.binding.sessionId!, workspace: f.workspace, attached: true, busy: false, ...{ running: true } });
  const readers = { workbuddy: async () => ({ models: [] }), dsh: () => ({
    resolveHostId: () => "synthetic-host", models: async () => ({ models: [] }), sessions: async () => ({ sessions }),
  }) } as CatalogReaders;
  const loaded = await desktopModelCatalog({ dbFile: f.dbFile } as Config, { WORKBUDDY_DSH_ENABLED: "1" }, readers, [f.binding.sessionId!]);
  assert.equal(loaded.sessions.length, 200);
  assert.equal(loaded.sessions[0]!.sessionId, f.binding.sessionId);
  assert.equal(loaded.sessions[0]!.availability, "busy");
  assert.throws(() => DesktopDispatchSession.checkSession(loaded, f.catalog.models[0]!.execution, f.workspace, f.binding.sessionId),
    { code: "SESSION_REQUIRED" });
});
