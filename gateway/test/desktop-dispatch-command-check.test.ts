import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DesktopDispatchSession, panelChecks, type DesktopCatalogSource, type DesktopDraft, type DesktopReceipt } from "../src/desktop-dispatch.js";
import { defaultModelPolicy } from "../src/collaboration.js";
import { DesktopProjectStore } from "../src/desktop-projects.js";

const model = { execution: { executorId: "workbuddy" as const, connectionId: "local-workbuddy", providerId: "workbuddy-native", modelId: "synthetic-model", reasoningEffort: null }, credits: "x0.00", pricingVerified: true };
const rejection = (code: string, needle: string) => (error: unknown) => {
  if (!error || typeof error !== "object") return false;
  const value = error as { code?: string; message?: string };
  return value.code === code && typeof value.message === "string" && value.message.includes(needle);
};

function fixture(t: { after: (fn: () => void) => void }) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "desktop-command-check-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }));
  const project = path.join(dir, "project");
  fs.mkdirSync(project);
  fs.writeFileSync(path.join(project, "package.json"), "{}\n");
  const receipts = new Map<string, DesktopReceipt>(), dispatched: DesktopDraft[] = [];
  let enqueued = 0, now = Date.now();
  const source: DesktopCatalogSource = { models: [model], sessions: [], policy: defaultModelPolicy(), requiredFreeModel: null, dispatchEnabled: true, errors: [] };
  const session = new DesktopDispatchSession({
    catalog: async () => structuredClone(source), projects: new DesktopProjectStore({ file: path.join(dir, "state", "projects.json") }), now: () => now, receipt: id => receipts.get(id) ?? null,
    enqueue: async draft => { enqueued++; dispatched.push(draft); return { requestId: draft.draftId, taskId: draft.taskId, operationId: draft.operationId, state: "launch_requested" }; },
  });
  const terms = (checks: string[]) => ({ title: "Synthetic command task", objective: "Run the declared acceptance command", allowedChanges: ["src/**"], permittedMetadata: [], checks, maxAttempts: 1, timeoutSeconds: 600, sessionId: null, projectId: null, workspace: project });
  const spec = (override: Record<string, unknown> = {}) => JSON.stringify({ executable: process.execPath, args: ["--version"], cwd: project, timeoutSeconds: 60, inputs: ["package.json"], ...override });
  return { dir, project, session, spec, terms, get enqueued() { return enqueued; }, advance: () => { now += 300_001; },
    preview: async (checks: string[], override: Record<string, unknown> = {}) => {
      const catalog = await session.catalog();
      return session.preview({ catalogId: catalog.catalogId, modelKey: catalog.models[0]!.key, ...terms(checks), ...override });
    } };
}

test("only a JSON row that names an executable becomes a command check", () => {
  const mapped = panelChecks(["Keep the existing behavior", '{"executable":"C:\\\\node.exe","args":[]}', "[1,2]", "{\"args\":[]}", '{"executable":"C:\\\\node.exe" trailing']);
  assert.deepEqual(mapped.map(check => check.kind), ["semantic", "command", "semantic", "semantic", "semantic"]);
  assert.deepEqual(mapped.map(check => check.id), ["check-1", "check-2", "check-3", "check-4", "check-5"]);
  assert.equal(mapped[1]!.definition, '{"executable":"C:\\\\node.exe","args":[]}');
});

test("a prose check stays semantic: typing a command line never authorizes execution", async t => {
  const f = fixture(t), draft = await f.preview(["npm test", "Keep the existing behavior"]);
  assert.deepEqual(draft.contract.requiredChecks.map(check => check.kind), ["semantic", "semantic"]);
  assert.equal(f.enqueued, 0);
});

test("a valid CommandSpec row reaches the contract as a command check with its original index", async t => {
  const f = fixture(t), draft = await f.preview(["Keep the existing behavior", f.spec()]);
  assert.deepEqual(draft.contract.requiredChecks.map(check => check.kind), ["semantic", "command"]);
  assert.deepEqual(draft.contract.requiredChecks.map(check => check.id), ["check-1", "check-2"]);
  assert.equal(draft.contract.requiredChecks[1]!.definition, f.spec());
  assert.equal(f.enqueued, 0);
});

test("an unusable command is refused at preview time, before any native confirmation", async t => {
  const f = fixture(t);
  await assert.rejects(async () => f.preview([f.spec({ executable: "node" })]), rejection("COMMAND_SPEC_PATH", "contract.requiredChecks[0].executable"));
  await assert.rejects(async () => f.preview([f.spec({ cwd: path.join(f.dir, "outside") })]), rejection("COMMAND_SPEC_PATH", "contract.requiredChecks[0].cwd"));
  await assert.rejects(async () => f.preview([f.spec({ inputs: [] })]), rejection("COMMAND_SPEC_INVALID_VALUE", "contract.requiredChecks[0].inputs"));
  await assert.rejects(async () => f.preview([f.spec({ inputs: ["../escape.txt"] })]), rejection("COMMAND_SPEC_PATH", "contract.requiredChecks[0].inputs[0]"));
  await assert.rejects(async () => f.preview([f.spec({ timeoutSeconds: 0 })]), rejection("COMMAND_SPEC_INVALID_VALUE", "contract.requiredChecks[0].timeoutSeconds"));
  await assert.rejects(async () => f.preview([f.spec({ shell: true })]), rejection("COMMAND_SPEC_UNKNOWN_FIELD", "contract.requiredChecks[0].shell"));
  assert.equal(f.enqueued, 0);
});

test("a revision keeps the command kind for rows the user did not edit", async t => {
  const f = fixture(t), first = await f.preview([f.spec()]);
  assert.equal(first.contract.requiredChecks[0]!.kind, "command");
  const revised = await f.session.preview({ catalogId: (await f.session.catalog()).catalogId, modelKey: (await f.session.catalog()).models[0]!.key, ...f.terms([f.spec()]), draftId: first.draftId, digest: first.digest, objective: "Run the declared acceptance command after the fix" });
  assert.equal(revised.taskId, first.taskId);
  assert.equal(revised.revision, first.revision + 1);
  assert.equal(revised.contract.requiredChecks[0]!.kind, "command");
  const semantic = await f.session.preview({ catalogId: (await f.session.catalog()).catalogId, modelKey: (await f.session.catalog()).models[0]!.key, ...f.terms(["Inspect the diff by hand"]), draftId: revised.draftId, digest: revised.digest });
  assert.deepEqual(semantic.contract.requiredChecks.map(check => check.kind), ["semantic"]);
  assert.equal(f.enqueued, 0);
});

test("an expired draft is refused by name and never dispatched", async t => {
  const f = fixture(t), first = await f.preview([f.spec()]);
  assert.equal(first.revision, 1);
  f.advance();
  const catalog = await f.session.catalog();
  const base = { catalogId: catalog.catalogId, modelKey: catalog.models[0]!.key, ...f.terms([f.spec()]) };
  await assert.rejects(async () => f.session.preview({ ...base, draftId: first.draftId, digest: first.digest }), (error: unknown) => {
    if (!rejection("DRAFT_EXPIRED", "确认时间已过")(error)) return false;
    // The message carries the deadline so the panel can explain why a new
    // preview becomes a new task identity instead of the next revision.
    return (error as { message: string }).message.includes(first.expiresAt);
  });
  assert.equal(f.enqueued, 0);
  const fresh = await f.preview([f.spec()]);
  assert.notEqual(fresh.taskId, first.taskId);
  assert.equal(fresh.revision, 1);
});

test("a draft identity the backend never issued is refused instead of renumbered", async t => {
  const f = fixture(t), first = await f.preview([f.spec()]);
  const catalog = await f.session.catalog();
  await assert.rejects(async () => f.session.preview({ catalogId: catalog.catalogId, modelKey: catalog.models[0]!.key, ...f.terms([f.spec()]), draftId: "draft-that-never-existed", digest: first.digest }),
    rejection("DRAFT_CHANGED", "任务约定已失效"));
  assert.equal(f.enqueued, 0);
});
