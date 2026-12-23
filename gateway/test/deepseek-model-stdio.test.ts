import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

// Only the Harness controller is synthetic. The shipped adapter must enforce
// the same model binding on both requests, including the one after MCP restart.
test("standalone MCP binds the confirmed selection across dispatch, duplicate send and continuation", { timeout: 180_000 }, async t => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "ds-")));
  const root = path.join(dir, "b");
  const hostId = "dsh-test", sessionId = "session-one", taskId = "binding-test";
  const identity = { version: "0.2.1-rc.2", profile: "desktop", runtimeSource: "cli" };
  const expectedSelection = { providerId: "demo", modelId: "example", reasoningEffort: "max" };
  const events: Array<{ seq: number; type: string; data: unknown }> = [];
  const append = (type: string, data: unknown) => events.push({ seq: events.length, type, data });
  const prompts: Array<Record<string, unknown>> = [];
  const selections: Array<Record<string, unknown>> = [];
  const controller = {
    async inspect() { return { meta: { id: sessionId, cwd: dir }, events: [...events] }; },
    async modelCatalog() {
      return { groups: [{ id: "demo", models: [{ id: "example", reasoning: { efforts: [{ id: "low" }, { id: "max" }] } }] }] };
    },
    async selectModel({ sessionId: id, ...config }: Record<string, unknown>) {
      assert.equal(id, sessionId);
      append("model/selection", config);
    },
    async prompt({ requestId, content }: { requestId: string; content: unknown }) {
      const turn = prompts.length;
      const message = { source: { kind: "user", rpcId: requestId }, content };
      append("agent/inbox/spliced", { target: "next-turn", start: 0, inserted: [message] });
      append("turn/start", { turn });
      append("agent/inbox/spliced", { target: "next-turn", start: 0, removedCount: 1, inserted: [] });
      append("step/start", { turn, step: 1 });
      append("user/message", message);
      // A continuation reuses the original header through the adapter's request ledger.
      if (turn === 1) append("request/header", { header: { config: events.find(e => e.type === "model/selection")?.data } });
      append("assistant/message", { message: { content: [{ type: "text", text: "result " + turn }] } });
      append("turn/end", { turn, reason: { kind: "completed" } });
      return { accepted: true };
    },
  };
  const { createAdapter } = await import(new URL("../deepseek-plugin/adapter.mjs", import.meta.url).href);
  const { startTransport } = await import(new URL("../deepseek-plugin/transport.mjs", import.meta.url).href);
  const ctx = { get: () => undefined, sessionController: controller, agents: { get: () => ({ status: "idle" }) } };
  const adapter = await createAdapter(ctx, { root, hostId, identity });
  const bridge = await startTransport({
    root, hostId, identity,
    invoke(method: string, params: Record<string, unknown>, signal: AbortSignal) {
      if (method === "prompt") prompts.push(params);
      if (method === "select_model") selections.push(params);
      return adapter.invoke(method, params, signal);
    },
  });
  let client: Client;
  async function connect() {
    client = new Client({ name: "model-binding-test", version: "1" });
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: ["--import", "tsx", path.resolve("src/deepseek-server.ts")],
      env: { DEEPSEEK_BRIDGE_REGISTRY_DIR: path.join(root, "hosts"), DEEPSEEK_DB_FILE: path.join(dir, "tasks.sqlite") },
      stderr: "pipe",
    }));
  }
  t.after(async () => {
    await client?.close();
    await bridge.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });
  async function call(name: string, args: Record<string, unknown>) {
    const result = await client.callTool({ name, arguments: args });
    const text = (result.content as { text: string }[])[0]!.text;
    return result.isError ? { ok: false, error: text } : JSON.parse(text);
  }

  await connect();
  const catalog = await call("deepseek_list_models", { hostId });
  assert.equal(catalog.ok, true, catalog.error);
  assert.equal(catalog.hostId, hostId);
  assert.equal(catalog.pricingVerified, false);
  assert.deepEqual(catalog.models, [{ providerId: "demo", modelId: "example", reasoningEfforts: ["low", "max"], credits: null }]);
  const input = { taskId, hostId, sessionId, workspace: dir, objective: "Read the synthetic fixture" };
  const clientTools = (await client!.listTools()).tools;
  const draft = { hostId, sessionId, workspace: dir, expectedSelection };
  const stale = await call("deepseek_preflight", { ...draft, clientTools: [{ name: "deepseek_send_task", parameters: ["sessionId"] }] });
  assert.equal(stale.ready, false);
  assert.equal(stale.preflightFingerprint, null);
  assert.match(JSON.stringify(stale.checks), /client.tool.deepseek_list_models/);
  assert.match(JSON.stringify(stale.checks), /client.parameter.deepseek_send_task.expectedSelection/);
  const preflight = await call("deepseek_preflight", { ...draft, clientTools });
  assert.equal(preflight.readOnly, true, preflight.error);
  assert.equal(preflight.ready, true, JSON.stringify(preflight.checks));
  assert.match(preflight.preflightFingerprint, /^[a-f0-9]{64}$/);
  assert.deepEqual((await call("deepseek_list_tasks", {})).tasks, []);
  assert.deepEqual([selections.length, prompts.length], [0, 0]);
  const missing = await call("deepseek_send_task", input);
  assert.equal(missing.ok, false);
  assert.match(missing.error, /model|selection/i);
  assert.deepEqual([selections.length, prompts.length], [0, 0]);

  const first = await call("deepseek_send_task", { ...input, expectedSelection, preflightFingerprint: preflight.preflightFingerprint });
  assert.equal(first.ok, true, first.error);
  assert.deepEqual(first.task.expectedSelection, expectedSelection);
  assert.deepEqual(selections, [{ sessionId, ...expectedSelection }]);
  assert.deepEqual(prompts[0]?.expectedSelection, expectedSelection);
  assert.equal(prompts[0]?.requestId, first.task.requestId);
  await client!.close();
  await connect();
  const duplicate = await call("deepseek_send_task", { ...input, expectedSelection });
  assert.equal(duplicate.created, false);
  assert.equal(duplicate.task.requestId, first.task.requestId);
  assert.deepEqual([selections.length, prompts.length], [1, 1]);

  const readback = await call("deepseek_get_task", { taskId });
  assert.equal(readback.task.state, "needs_review", readback.task.blockingReason);
  assert.deepEqual(readback.task.expectedSelection, expectedSelection);
  const headerSeq = events.find(e => e.type === "request/header")!.seq;
  assert.deepEqual(readback.task.modelEvidence, {
    ...expectedSelection, headerSeq, requestId: first.task.requestId, sessionId, source: "request/header",
  });
  const changed = await call("deepseek_continue_task", {
    taskId, feedback: "Attempt a changed selection", expectedSelection: { ...expectedSelection, reasoningEffort: "low" },
  });
  assert.equal(changed.ok, false);
  assert.match(changed.error, /MODEL_BINDING_CHANGED/);
  assert.deepEqual([selections.length, prompts.length], [1, 1]);
  const second = await call("deepseek_continue_task", { taskId, feedback: "Repeat the fixture check" });
  assert.equal(second.ok, true, second.error);
  assert.notEqual(second.task.requestId, first.task.requestId);
  assert.deepEqual(prompts.map(p => [p.requestId, p.sessionId, p.expectedSelection]), [
    [first.task.requestId, sessionId, expectedSelection],
    [second.task.requestId, sessionId, expectedSelection],
  ]);
  const final = await call("deepseek_get_task", { taskId, detail: "full" });
  assert.equal(final.task.state, "needs_review", final.task.blockingReason);
  assert.equal(final.task.report, "result 2");
  assert.deepEqual(final.task.modelEvidence, {
    ...expectedSelection, headerSeq, requestId: second.task.requestId, sessionId, source: "bridge",
  });
  assert.deepEqual(final.attempts.map((a: { expectedSelection: unknown }) => a.expectedSelection), [expectedSelection, expectedSelection]);
  const accepted = await call("deepseek_accept_task", {
    taskId, note: "Inspected both synthetic turns", evidence: ["Checked two distinct requests and the final result"],
  });
  assert.equal(accepted.task.state, "accepted", accepted.error);
  assert.deepEqual(accepted.task.expectedSelection, expectedSelection);
});
