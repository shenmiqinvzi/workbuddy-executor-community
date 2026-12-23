import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { DeepSeekStore } from "../src/deepseek-store.js";
import { DeepSeekCoordinator } from "../src/deepseek-coordinator.js";
import { deepSeekPreflight } from "../src/deepseek-preflight.js";
import type { DshCatalog, DshSession, DshTransport } from "../src/dsh-client.js";

function fixture(t: TestContext) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "ds-preflight-")));
  const workspace = path.join(root, "project");
  fs.mkdirSync(workspace);
  fs.writeFileSync(path.join(workspace, "input.txt"), "original");
  const store = new DeepSeekStore(path.join(root, "fixture.sqlite"));
  t.after(() => { store.close(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }); });
  const expectedSelection = { providerId: "test-provider", modelId: "model", reasoningEffort: "high" };
  const hostId = "fixture", sessionId = "original";
  const health = { ok: true, hostId, capabilities: { selectModel: true } };
  const session: DshSession = { sessionId, workspace, attached: true, busy: false, running: false,
    selectedModel: expectedSelection, identity: { hostId, sessionId } };
  const catalog: DshCatalog = { pricingVerified: false, models: [
    { ...expectedSelection, reasoningEfforts: ["low", "high"], credits: null },
  ] };
  const effects: string[] = [];
  const never = async () => { effects.push("unexpected mutation"); throw Error(); };
  const client: DshTransport = {
    resolveHostId: () => hostId, async health() { return health; }, async models() { return catalog; },
    async session() { return session; }, create: never, selectModel: never, prompt: never,
    sessions: never, events: never, cancel: never,
  };
  const definition = { executable: process.execPath, args: ["-e", "require('fs').writeFileSync('ran', 'BAD')"],
    cwd: workspace, timeoutSeconds: 10, inputs: ["input.txt"] };
  const draft = { hostId, sessionId, workspace, expectedSelection, acceptanceCommands: [JSON.stringify(definition)] };
  const check = (patch: Partial<Parameters<typeof deepSeekPreflight>[0]> = {}) => deepSeekPreflight({ ...draft, ...patch }, client, store);
  t.after(() => assert.deepEqual(effects, []));
  return { root, workspace, session, client, health, catalog, check, draft, store, definition };
}

test("read-only observation reports host, session, workspace, reservation and selection blockers independently", async t => {
  const { root, workspace, session, client, health, check, draft, store, catalog } = fixture(t);
  const blocked = async (code: string, patch?: Parameters<typeof check>[0]) => {
    const report = await check(patch);
    assert.equal(report.ready, false);
    assert.equal(report.preflightFingerprint, null);
    assert.ok(report.checks.some(item => item.code === code && item.required && item.status !== "ready" && item.next), JSON.stringify(report));
  };
  health.hostId = "other";
  await blocked("DSH_HOST");
  health.hostId = draft.hostId;
  session.identity!.hostId = "other";
  await blocked("DSH_SESSION");
  session.identity!.hostId = draft.hostId;
  session.running = true;
  session.busy = true;
  await blocked("DSH_IDLE");
  session.running = false;
  session.busy = undefined;
  await blocked("DSH_IDLE");
  session.busy = false;
  await blocked("DSH_WORKSPACE", { workspace: root });
  session.workspace = undefined;
  await blocked("DSH_WORKSPACE");
  session.workspace = workspace;
  await blocked("DSH_SELECTION", { expectedSelection: undefined });
  for (const diff of [{ providerId: "other" }, { modelId: "other" }, { reasoningEffort: null }, { reasoningEffort: "max" }]) {
    await blocked("DSH_SELECTION", { expectedSelection: { ...draft.expectedSelection, ...diff } });
  }
  catalog.models[0]!.reasoningEfforts = [];
  const noEffort = { ...draft.expectedSelection, reasoningEffort: null };
  await blocked("DSH_SELECTION");
  session.selectedModel = null;
  health.capabilities.selectModel = false;
  await blocked("DSH_BINDING", { expectedSelection: noEffort });
  health.capabilities.selectModel = true;
  const good = await check({ expectedSelection: noEffort });
  assert.equal(good.ready, true, JSON.stringify(good));
  for (const code of ["DSH_BINDING", "DSH_PRICE"]) assert.equal(good.checks.find(row => row.code === code)?.status, "warning");
  assert.equal(good.checks.find(row => row.code === "client.tools")?.status, "unknown");
  const occupied = await deepSeekPreflight(draft, client, { hasOpenRun: () => true });
  assert.ok(occupied.checks.some(c => c.code === "DSH_RESERVATION" && c.status === "blocked"));
  client.models = async () => { throw Error("token-SENSITIVE-registry"); };
  await blocked("DSH_CATALOG");
  assert.doesNotMatch(JSON.stringify(await check()), /SENSITIVE/);
  assert.deepEqual(store.list(), []);
  assert.deepEqual(fs.readdirSync(workspace), ["input.txt"]);
  assert.equal(fs.readFileSync(path.join(workspace, "input.txt"), "utf8"), "original");
});

test("DSH strictly rejects semantic checks and missing inputs without executing project programs", async t => {
  const { workspace, check, definition } = fixture(t);
  for (const line of ["", "manual review", "node check.js", "{}"]) {
    const result = await check({ acceptanceCommands: [line] });
    assert.equal(result.ready, false);
    assert.ok(result.checks.some(c => c.source === "acceptanceCommands" && c.status === "blocked"));
  }
  const missing = await check({ acceptanceCommands: [JSON.stringify({ ...definition, inputs: ["missing"] })] });
  assert.equal(missing.ready, false);
  assert.ok(missing.checks.some(c => c.code === "CHECK_INPUT_MISSING" && c.status === "blocked"));
  assert.equal((await check()).ready, true);
  assert.deepEqual(fs.readdirSync(workspace), ["input.txt"]);
});

test("send refuses a stale DSH preflight before reserving, selecting or prompting", async t => {
  const { check, session, draft, catalog, workspace, store, client } = fixture(t);
  const coordinator = new DeepSeekCoordinator(store, client);
  const report = await check();
  assert.ok(report.preflightFingerprint, JSON.stringify(report));
  const input = { ...draft, taskId: "same", objective: "fixture", preflightFingerprint: report.preflightFingerprint };
  const stale = () => assert.rejects(coordinator.send(input), /PREFLIGHT_STALE/);
  session.selectedModel = { ...draft.expectedSelection, reasoningEffort: "low" };
  await stale();
  session.selectedModel = draft.expectedSelection;
  catalog.models[0]!.reasoningEfforts = ["high"];
  await stale();
  catalog.models[0]!.reasoningEfforts = ["low", "high"];
  assert.equal((await check()).preflightFingerprint, report.preflightFingerprint);
  fs.writeFileSync(path.join(workspace, "input.txt"), "changed!");
  await stale();
  assert.deepEqual(store.list(), []);
  assert.deepEqual(fs.readdirSync(workspace), ["input.txt"]);
});
