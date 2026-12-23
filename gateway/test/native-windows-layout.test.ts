import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import type { Config } from "../src/config.js";
import { NativeDesktopRpcTrigger } from "../src/native-desktop-trigger.js";
import { sameExecutable } from "../src/native-process.js";
import { resolveWindowsDesktop } from "../src/native-windows-layout.js";

const record = "WB-ACTIVATION-1\n3\nhealthy\n5.12.5\n-\n0\n";
const valid = { valid: true, publisher: "Synthetic publisher" };
const verified = () => [valid, valid];
const refused = /无法核实 WorkBuddy/;

function fixture(t: TestContext) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "wb-version-layout-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const install = path.join(root, "示例 WorkBuddy's");
  const active = path.join(install, "versions", "5.12.5");
  const image = path.join(active, "WorkBuddyAI-app.exe");
  const launcher = path.join(install, "WorkBuddyAI.exe");
  const activation = path.join(install, "activation.record");
  const archive = path.join(active, "resources", "app.asar");
  fs.mkdirSync(path.dirname(archive), { recursive: true });
  for (const file of [launcher, image, archive]) fs.writeFileSync(file, "Synthetic file only");
  fs.writeFileSync(activation, record);
  return { root, install, active, image, launcher, activation, archive };
}

test("versioned Windows install uses only the signed activated image and its adjacent renderer", t => {
  const f = fixture(t);
  const other = path.join(f.install, "versions", "8.0.0", "WorkBuddyAI-app.exe");
  fs.mkdirSync(path.dirname(other));
  fs.writeFileSync(other, "not active");
  const layout = resolveWindowsDesktop(f.launcher, (launcher, image) => {
    assert.equal(launcher, f.launcher);
    assert.equal(image, f.image);
    return verified();
  });
  assert.equal(layout.image, f.image);
  assert.ok(!sameExecutable(f.launcher, layout.image));
  assert.ok(!sameExecutable(other, layout.image));
  assert.ok(!sameExecutable(path.join(f.root, "WorkBuddyAI-app.exe"), layout.image));
  assert.equal(resolveWindowsDesktop(f.image, verified).image, f.image);
  assert.throws(() => resolveWindowsDesktop(other, verified), refused);
  layout.assertCurrent();
  fs.writeFileSync(f.activation, record.replace("5.12.5", "8.0.0"));
  assert.throws(layout.assertCurrent, refused);
});

test("invalid or incomplete activation never consults a fallback executable or launcher", t => {
  const f = fixture(t);
  let calls = 0;
  for (const body of ["", "5.12.5", record.replace("healthy", "staged"), record.replace("WB-ACTIVATION-1", "WB-ACTIVATION-2"),
      record.replace("5.12.5", "../5.12.5"), record.replace("5.12.5", "5.12.5\\..\\5.12.5"),
      record.replace("5.12.5", ".5.12.5.stub"), record.replace("5.12.5", "9.9.9"), record.replace("\n-\n", "\n5.12.6\n"),
      record + "other", "a".repeat(1024)]) {
    fs.writeFileSync(f.activation, body);
    assert.throws(() => resolveWindowsDesktop(f.launcher, () => { calls++; return verified(); }), refused);
  }
  assert.equal(calls, 0);
  fs.unlinkSync(f.activation);
  assert.throws(() => resolveWindowsDesktop(f.launcher, verified), refused);
});

test("both binaries need trusted signatures with the same nonempty publisher", t => {
  const f = fixture(t);
  const bad = { ...valid, valid: false };
  for (const pair of [[bad, valid], [valid, bad], [valid, { ...valid, publisher: "different" }],
      [valid], [], [valid, { ...valid, publisher: "" }], [{ ...valid, publisher: " " }, { ...valid, publisher: " " }]]) {
    assert.throws(() => resolveWindowsDesktop(f.launcher, () => pair), refused);
  }
  assert.throws(() => resolveWindowsDesktop(f.launcher, () => { throw Error("unavailable"); }), refused);
});

test("version redirects, hard links, missing resources and changes during verification fail closed", t => {
  const f = fixture(t);
  fs.renameSync(f.active, path.join(f.root, "outside"));
  fs.symlinkSync(path.join(f.root, "outside"), f.active, process.platform === "win32" ? "junction" : "dir");
  assert.throws(() => resolveWindowsDesktop(f.launcher, verified), refused);
  const g = fixture(t);
  fs.linkSync(g.image, path.join(g.root, "alternate"));
  assert.throws(() => resolveWindowsDesktop(g.launcher, verified), refused);
  const h = fixture(t);
  assert.throws(() => resolveWindowsDesktop(h.launcher, () => {
    fs.appendFileSync(h.image, "changed"); return verified();
  }), refused);
  fs.unlinkSync(h.archive);
  assert.throws(() => resolveWindowsDesktop(h.launcher, verified), refused);
});

test("an in-place desktop keeps its registered identity", t => {
  const f = fixture(t);
  for (const file of ["WorkBuddyAI.exe", "WorkBuddy.exe"]) {
    const exe = path.join(f.root, file);
    fs.writeFileSync(exe, "legacy");
    assert.equal(resolveWindowsDesktop(exe, () => assert.fail("no versioned layout")).image, exe);
  }
});

test("a foreign or unavailable port cannot supply renderer URLs as proof of ownership", async t => {
  const f = fixture(t);
  const app = path.join(f.root, "WorkBuddy.exe");
  let probes = 0;
  t.mock.method(globalThis, "fetch", async () => { probes++; throw Error("untrusted endpoint"); });
  const listener = "TCP 127.0.0.1:18491 0.0.0.0:0 LISTENING ";
  for (const owner of ["foreign", "duplicate", "unavailable"]) {
    const trigger = new NativeDesktopRpcTrigger({cliElectronPath: app} as Config, 18491, true, {
      windowsProcessTable: () => [{ pid: 10, ppid: 1, exe: path.join(f.root, "foreign.exe") }],
      run() {
        if (owner === "foreign") return listener + "10\n";
        if (owner === "duplicate") return listener + "10\n" + listener + "11\n";
        throw Error("no process metadata");
      },
      launch() { assert.fail("foreign listener must not cause launch"); },
      async pause() { assert.fail("foreign listener must not be retried"); },
    });
    await assert.rejects((trigger as unknown as { discoverWindows(): Promise<string> }).discoverWindows(), /owner cannot be verified/);
  }
  assert.equal(probes, 0);
});
