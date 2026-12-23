import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { windowsPowerShellPath } from "../src/native-process.js";
import { NativeDesktopRpcTrigger, type NativeDesktopProcessControl } from "../src/native-desktop-trigger.js";
import { readOnlyWorkbuddyCatalog } from "../src/read-only-catalog.js";
import { createDesktopDispatchSession, readOnlyCatalogReaders } from "../src/desktop-dispatch-runtime.js";
import { TaskStore } from "../src/task-store.js";
import { DatabaseSync } from "node:sqlite";
import type { Config } from "../src/config.js";

/**
 * R1 — the observation-only catalog read.
 *
 * An unarmed `evaluate` (and the workbench probe) must be able to look at the model catalog without
 * starting WorkBuddy, without restarting a running one to enable its port, and without writing the
 * renderer bridge. These cases drive the real trigger with a substituted process table: the
 * substitute records every command, so "nothing was launched" is an observed fact, not a claim.
 */
function fixture(t: { after(fn: () => void): void }): { root: string; config: Config } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wb-readonly-catalog-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const config = {
    backend: "desktop-queue",
    dbFile: path.join(root, "tasks.db"),
    runsDir: path.join(root, "runs"),
    workbuddyConfigDir: path.join(root, "workbuddy"),
    cliElectronPath: path.join(root, "WorkBuddyAI.exe"),
    serviceConfigFile: path.join(root, "persistent-service.json"),
    maxTaskAttempts: 3,
  } as unknown as Config;
  return { root, config };
}

interface Recording {
  commands: string[];
  launched: string[];
  control: NativeDesktopProcessControl;
}

function recording(options: { listeners?: string; executable?: string } = {}): Recording {
  const commands: string[] = [];
  const launched: string[] = [];
  const control: NativeDesktopProcessControl = {
    windowsProcessTable: () => [],
    run: (file) => {
      commands.push(file);
      if (file === "netstat") return options.listeners ?? "";
      if (file === windowsPowerShellPath() || file === "/bin/ps") return options.executable ?? "";
      if (file === "/usr/sbin/lsof" && options.listeners) return "p4242\n";
      return "";
    },
    launch: (executable) => { launched.push(executable); },
    pause: async () => undefined,
  };
  return { commands, launched, control };
}

test("R1 a missing native port refuses the read instead of launching WorkBuddy", async (t) => {
  const { config } = fixture(t);
  const recorder = recording();

  await assert.rejects(
    readOnlyWorkbuddyCatalog(config, { createObserver: (bound, port) => new NativeDesktopRpcTrigger(bound, port, false, recorder.control) }),
    /Native desktop is offline/,
  );

  assert.deepEqual(recorder.launched, [], "no launch was attempted");
  assert.ok(!recorder.commands.includes("taskkill"), `no quit was attempted: ${recorder.commands.join(",")}`);
  assert.ok(!recorder.commands.includes("powershell") && !recorder.commands.includes(windowsPowerShellPath()) || recorder.commands.length === 1, "the read only asked the port table");
});

test("R1 a port that is up is inspected without launching, quitting or writing the bridge", async (t) => {
  const { config } = fixture(t);
  const port = 18491;
  const list = t.mock.method(globalThis, "fetch", async () => Response.json([]));
  const recorder = recording({
    listeners: `  TCP    127.0.0.1:${port}      0.0.0.0:0      LISTENING       4242`,
    executable: config.cliElectronPath,
  });

  await assert.rejects(
    readOnlyWorkbuddyCatalog(config, { createObserver: (bound, cdpPort) => new NativeDesktopRpcTrigger(bound, cdpPort, false, recorder.control) }),
    (error: unknown) => {
      // The port belongs to this app, so the read gets as far as the renderer and stops there: no
      // WebSocket is opened against a closed port, and nothing is reconfigured.
      assert.ok(!/Native desktop is offline/.test(String((error as Error).message)), String((error as Error).message));
      assert.match((error as Error).message, /main renderer is not ready/);
      assert.equal(list.mock.callCount(), 1);
      return true;
    },
  );

  assert.deepEqual(recorder.launched, []);
  assert.ok(!recorder.commands.includes("taskkill"));
});

test("R1 an existing bridge is read and the observer is always closed", async (t) => {
  const { config } = fixture(t);
  const observed: string[] = [];
  const models = await readOnlyWorkbuddyCatalog(config, {
    createObserver: () => ({
      diagnoseReadOnly: async () => { observed.push("diagnoseReadOnly"); return { bridgeReady: true, models: [{ id: "synthetic-model", credits: "x0.00" }] }; },
      close: () => { observed.push("close"); },
    }),
  });

  assert.deepEqual(models.models, [{ id: "synthetic-model", credits: "x0.00" }]);
  assert.deepEqual(observed, ["diagnoseReadOnly", "close"], "the read used the diagnosis entry and closed the observer");
});

test("R1 an absent bridge is reported as unavailable instead of being prepared", async (t) => {
  const { config } = fixture(t);
  const observed: string[] = [];
  await assert.rejects(
    readOnlyWorkbuddyCatalog(config, {
      createObserver: () => ({
        diagnoseReadOnly: async () => { observed.push("diagnoseReadOnly"); return { bridgeReady: false }; },
        close: () => { observed.push("close"); },
      }),
    }),
    /bridge is not ready/,
  );
  assert.deepEqual(observed, ["diagnoseReadOnly", "close"]);
});

test("only manual refresh on an enabled, current desktop attaches to a cold renderer without launching or selecting a model", async t => {
  const { root, config } = fixture(t);
  const events: string[] = [];
  let state = "cold";
  const prototype = NativeDesktopRpcTrigger.prototype;
  t.mock.method(prototype, "diagnoseReadOnly", async function (this: NativeDesktopRpcTrigger) {
    assert.equal(Reflect.get(this, "autoLaunch"), false);
    events.push("probe");
    if (state === "foreign") throw new Error("private ownership diagnostic");
    if (state === "ready") return { bridgeReady: true, models: [{ id: "ready", credits: "x0.00" }] };
    return { bridgeReady: false };
  });
  t.mock.method(prototype, "listModels", async function (this: NativeDesktopRpcTrigger, ...args: unknown[]) {
    events.push("connect");
    assert.equal(Reflect.get(this, "autoLaunch"), false);
    assert.equal(this.cdpPort, 18491);
    assert.deepEqual(args, []);
    if (state === "failed") throw new Error("private connection detail");
    return { models: [{ id: "synthetic", name: "cold", credits: "x1.00" }] };
  });
  t.mock.method(prototype, "close", () => events.push("close"));
  const set = t.mock.method(prototype, "setModel", () => { throw Error("unexpected setModel"); });
  const env = { WORKBUDDY_DESKTOP_STATE_DIR: root, WORKBUDDY_DESKTOP_DISPATCH_ENABLED: "1" };
  const legacy = new DatabaseSync(config.dbFile);
  legacy.close();
  const oldSession = createDesktopDispatchSession(config, env);
  assert.equal((await oldSession.catalog("refresh")).dispatchEnabled, false);
  const store = new TaskStore(config.dbFile);
  store.close();
  const disabled = createDesktopDispatchSession(config, { ...env, WORKBUDDY_DESKTOP_DISPATCH_ENABLED: "0" });
  assert.equal((await disabled.catalog("refresh")).models.length, 0);
  const session = createDesktopDispatchSession(config, env);
  const opening = await session.catalog();
  assert.match(opening.errors.join(" "), /刷新来源与费率/);
  assert.equal(opening.models.length, 0);
  state = "foreign";
  const refused = await session.catalog("refresh");
  assert.equal(refused.models.length, 0);
  assert.doesNotMatch(JSON.stringify(refused), /private ownership/);
  state = "ready";
  assert.equal((await session.catalog("refresh")).models[0]?.execution.modelId, "ready");
  assert.deepEqual(events, Array.from({ length: 5 }, () => ["probe", "close"]).flat());
  state = "cold";
  const refreshed = await session.catalog("refresh");
  assert.equal(refreshed.models[0]?.execution.modelId, "synthetic");
  assert.equal(refreshed.models[0]?.credits, "x1.00");
  assert.deepEqual(events.slice(-4), ["probe", "close", "connect", "close"]);
  state = "failed";
  const failure = await session.catalog("refresh");
  assert.equal(failure.models.length, 0);
  assert.doesNotMatch(JSON.stringify(failure), /private connection/);
  assert.deepEqual(events.slice(-4), ["probe", "close", "connect", "close"]);
  assert.equal(events.filter(event => event === "connect").length, 2);
  assert.equal(set.mock.callCount(), 0);
});

test("R1 the observation-only readers are the ones the unarmed entry points use", async (t) => {
  fixture(t);
  assert.equal(readOnlyCatalogReaders().workbuddy, readOnlyWorkbuddyCatalog, "the read-only reader set does not fall back to the launching one");
  const root = path.resolve(import.meta.dirname, "..");
  const cli = fs.readFileSync(path.join(root, "src/automation-cli.ts"), "utf8");
  const server = fs.readFileSync(path.join(root, "src/server.ts"), "utf8");
  for (const [name, source] of [["automation-cli.ts", cli], ["server.ts", server]] as const) {
    assert.match(source, /readOnlyCatalogReaders\(\)/, `${name} must read the catalog through the read-only reader set`);
    assert.ok(!/desktopModelCatalog\(config, process\.env\)/.test(source), `${name} must not call desktopModelCatalog with the launching default readers`);
  }
});
