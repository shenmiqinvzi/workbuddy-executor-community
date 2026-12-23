import assert from "node:assert/strict";
import test from "node:test";
import { checkPreflightCapabilities, checkPreflightVersions } from "../src/preflight-capabilities.js";
import { blocksDispatch } from "../src/dispatch-preflight-types.js";
import { runtimeVersion } from "../src/runtime-version.js";

const requiredTools = { deepseek_list_models: [], deepseek_send_task: ["expectedSelection", "preflightFingerprint"] };
const tools = (clientTools?: unknown) => checkPreflightCapabilities({ requiredTools, clientTools });

test("preflight distinguishes a changed installation, a replaced same-version build and missing evidence", () => {
  const running = { packageVersion: "0.9.2", codeHash: "aa", pid: 42 };
  const disk = { packageVersion: "0.9.1", codeHash: "bb" };
  const rows = checkPreflightVersions(running, disk, true);
  assert.match(rows.find(row => row.code === "runtime.version")!.message, /42.*0\.9\.2/);
  assert.match(rows.find(row => row.code === "disk.version")!.message, /0\.9\.1/);
  assert.deepEqual(rows.filter(blocksDispatch).map(c => c.code), ["disk.version", "runtime.code"]);
  assert.deepEqual(checkPreflightVersions(running, { ...running, codeHash: "bb" }, true).filter(blocksDispatch).map(c => c.code), ["runtime.code"]);
  assert.equal(checkPreflightVersions(running, {}, true).filter(row => row.status === "unknown" && blocksDispatch(row)).length, 2);
  assert.ok(checkPreflightVersions(running, running, true).every(row => row.status === "ready"));
});

test("desktop needs no MCP inventory and source execution never pretends to verify compiled files", () => {
  const checks = checkPreflightCapabilities({ requiredTools: {} });
  assert.equal(checks.some(c => c.code.startsWith("client.")), false);
  assert.equal(checks.some(blocksDispatch), false);
  assert.ok(checks.find(c => c.code === "runtime.version")!.message.includes(runtimeVersion.packageVersion));
  assert.equal(checks.find(c => c.code === "runtime.code")!.status, "unknown");
  const missing = tools().find(c => c.code === "client.tools")!;
  assert.equal(missing.status, "unknown");
  assert.equal(missing.required, false);
});

test("one issue per missing client capability, then either current tools/list or condensed fields pass", () => {
  const old = tools([{ name: "deepseek_send_task", inputSchema: { type: "object", properties: { sessionId: {} } } }]);
  assert.deepEqual(old.filter(blocksDispatch).map(c => c.code), [
    "client.tool.deepseek_list_models", "client.parameter.deepseek_send_task.expectedSelection",
    "client.parameter.deepseek_send_task.preflightFingerprint",
  ]);
  for (const row of old.filter(blocksDispatch)) assert.match(row.next, /刷新.*tools\/list/);
  const current = Object.entries(requiredTools).map(([name, parameters]) => ({ name, parameters }));
  assert.equal(tools(current).some(blocksDispatch), false);
  assert.equal(tools(current.map(({ name, parameters }) => ({ name,
    inputSchema: { type: "object", properties: Object.fromEntries(parameters.map(key => [key, {}])) } }))).some(blocksDispatch), false);
  assert.equal(tools([...current, current[0]]).some(blocksDispatch), true);
  assert.equal(tools([{ name: "deepseek_list_models" }, { name: "deepseek_send_task" }]).some(blocksDispatch), true);
  assert.equal(tools([]).some(blocksDispatch), true);
  assert.equal(tools("invalid").some(blocksDispatch), true);
});
