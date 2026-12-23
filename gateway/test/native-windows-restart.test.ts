import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import type { Config } from "../src/config.js";
import { NativeDesktopRpcTrigger } from "../src/native-desktop-trigger.js";
import { windowsPowerShellPath } from "../src/native-process.js";

const endpoint = "ws://127.0.0.1:18491/devtools/page/1";
const listener = "TCP 127.0.0.1:18491 0.0.0.0:0 LISTENING ";

function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wb-启动's-"));
  const image = path.join(root, "WorkBuddyAI.exe");
  fs.writeFileSync(image, "synthetic");
  const db = new DatabaseSync(path.join(root, "workbuddy.db"));
  t.after(() => {
    db.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  db.exec("CREATE TABLE sessions (status TEXT, deleted_at INTEGER); INSERT INTO sessions VALUES ('idle', NULL)");
  const state = {
    roots: [42], portOwner: 0, tables: 0, launches: 0, probes: 0,
    unavailable: false, commands: [] as string[], scripts: [] as string[],
    onRead() {}, onClose() { state.roots = []; return "closed"; },
  };
  t.mock.method(globalThis, "fetch", async () => {
    state.probes++;
    const url = pathToFileURL(path.join(root, "resources", "app.asar", "renderer", "index.html")).href;
    return Response.json([{ type: "page", url, webSocketDebuggerUrl: endpoint }]);
  });
  const trigger = new NativeDesktopRpcTrigger({ cliElectronPath: image, workbuddyConfigDir: root } as Config, 18491, true, {
    windowsProcessTable() {
      state.tables++;
      state.onRead();
      return state.unavailable ? [] : [
        { pid: 5, ppid: 1, exe: path.join(root, "other.exe") },
        { pid: 6, ppid: 42, exe: image, commandLine: "--type=renderer" },
        ...state.roots.map(pid => ({ pid, ppid: 5, exe: image, commandLine: image })),
      ];
    },
    run(file, args) {
      state.commands.push(file);
      if (file === "netstat") return state.portOwner ? listener + state.portOwner : "";
      state.scripts.push(args.at(-1)!);
      return state.onClose();
    },
    launch(executable, port) {
      assert.equal(executable, image);
      assert.equal(port, 18491);
      state.launches++;
      state.roots = [43];
      state.portOwner = 43;
    },
    async pause() { assert.fail("unexpected wait"); },
  });
  const discover = () => (trigger as unknown as { discoverWindows(): Promise<string> }).discoverWindows();
  return { state, discover, db, image };
}

test("Windows setup closes only a verified window and waits for exit before one fresh launch", async t => {
  const { state, discover, image } = fixture(t);
  assert.equal(await discover(), endpoint);
  assert.equal(state.probes, 1);
  assert.equal(state.launches, 1);
  assert.deepEqual(state.commands.filter(command => command !== "netstat"), [windowsPowerShellPath()]);
  const script = state.scripts[0]!;
  assert.ok(script.includes(Buffer.from(image).toString("base64")));
  assert.ok(!script.includes(image));
  for (const check of ["Get-Process -Id 42", "SessionId", "GetOwnerSid", "StartTime", "MainWindowHandle", "target.Path", "HasExited"]) {
    assert.ok(script.includes(check) && script.indexOf(check) < script.indexOf("CloseMainWindow()"), check);
  }
  assert.match(script, /CloseMainWindow\(\) -and \$target\.WaitForExit\(10000\)/);
  assert.doesNotMatch(script, /taskkill|Stop-Process|\.Kill\(/i);
});

test("Windows PowerShell refuses a different owner, session, image, replacement PID or hidden window", {
  skip: process.platform !== "win32",
}, async t => {
  const { state, discover, image } = fixture(t);
  await discover();
  // Evaluate the production script with synthetic CIM and process objects only.
  const mock = `
    $ErrorActionPreference = 'Stop'
    $image = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(image).toString("base64")}'))
    $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    function Get-Process($Id) {
      if ($Id -eq $PID) { return [pscustomobject]@{SessionId=1} }
      if ($Id -ne 42) { throw 'unexpected pid' }
      return $fake
    }
    function Get-CimInstance { [pscustomobject]@{CommandLine=$commandLine} }
    function Invoke-CimMethod { [pscustomobject]@{ReturnValue=0; Sid=$ownerSid} }
    foreach ($case in 'ok','owner','session','image','replacement','hidden','helper','exited','veto','timeout') {
      $ownerSid = $sid
      $commandLine = $image
      $fake = [pscustomobject]@{
        Handle=9; SessionId=1; Path=$image; StartTime=[datetime]::Now.AddHours(-1);
        HasExited=$false; MainWindowHandle=[IntPtr]1; Requests=0; Waits=0
      }
      $fake | Add-Member ScriptMethod CloseMainWindow { $this.Requests++; return $case -ne 'veto' }
      $fake | Add-Member ScriptMethod WaitForExit { $this.Waits++; return $case -ne 'timeout' }
      switch ($case) {
        'owner' { $ownerSid='other' }
        'session' { $fake.SessionId=2 }
        'image' { $fake.Path='other.exe' }
        'replacement' { $fake.StartTime=[datetime]::Now.AddMinutes(1) }
        'hidden' { $fake.MainWindowHandle=[IntPtr]::Zero }
        'helper' { $commandLine+=' --type=renderer' }
        'exited' { $fake.HasExited=$true }
      }
      $answer = & { ${state.scripts[0]} }
      if (($answer -eq 'closed') -ne ($case -eq 'ok')) { throw "unexpected outcome $case" }
      if ($fake.Requests -ne [int]($case -in 'ok','veto','timeout')) { throw "unexpected request $case" }
      if ($fake.Waits -ne [int]($case -in 'ok','timeout')) { throw "unexpected wait $case" }
    }
    'passed'
  `;
  const output = execFileSync(windowsPowerShellPath(), [
    "-NoProfile", "-NonInteractive", "-Command", mock,
  ], { encoding: "utf8", timeout: 20_000, windowsHide: true, stdio: "pipe" });
  assert.equal(output.trim(), "passed");
});

for (const failure of ["veto", "unexpected reply", "timeout"]) {
  test("Windows setup stops after a single graceful close attempt on " + failure, async t => {
    const { state, discover } = fixture(t);
    state.onClose = () => {
      if (failure === "timeout") throw Error("timeout");
      return failure === "veto" ? "" : "unknown";
    };
    await assert.rejects(discover(), /从系统托盘退出/);
    assert.deepEqual(state.commands.filter(command => command !== "netstat"), [windowsPowerShellPath()]);
    assert.deepEqual(state.roots, [42]);
    assert.equal(state.launches, 0);
    assert.equal(state.probes, 0);
  });
}

for (const change of ["busy", "unknown state", "missing database schema", "late task", "other root", "new pid", "new listener", "empty table"]) {
  test("Windows setup makes no close or launch request on " + change, async t => {
    const { state, discover, db } = fixture(t);
    if (change === "busy") db.exec("UPDATE sessions SET status='running'");
    if (change === "unknown state") db.exec("UPDATE sessions SET status=NULL");
    if (change === "missing database schema") db.exec("DROP TABLE sessions");
    if (change === "other root") state.roots.push(45);
    if (change === "empty table") state.unavailable = true;
    state.onRead = () => {
      if (state.tables !== 2) return;
      if (change === "late task") db.exec("UPDATE sessions SET status='running'");
      if (change === "new pid") state.roots = [44];
      if (change === "new listener") state.portOwner = 5;
    };
    await assert.rejects(discover(), /Waiting for native|changed during setup|已停止自动重启/);
    assert.deepEqual(state.commands.filter(command => command !== "netstat"), []);
    assert.equal(state.launches, 0);
    assert.equal(state.probes, 0);
  });
}

for (const change of ["port", "root", "task"]) {
  test("Windows setup refuses replacement if another " + change + " appears during close", async t => {
    const { state, discover, db } = fixture(t);
    state.onClose = () => {
      if (change === "task") db.exec("UPDATE sessions SET status='running'");
      state.roots = change === "root" ? [44] : [];
      if (change === "port") state.portOwner = 5;
      return "closed";
    };
    await assert.rejects(discover(), change === "task" ? /退出期间/ : /no replacement was launched/);
    assert.equal(state.scripts.length, 1);
    assert.equal(state.launches, 0);
    assert.equal(state.probes, 0);
  });
}
