// P18: a source string is a label, not a credential — and an executor cannot hand itself one.
//
// The automation seam is the only write entry for saved policies. These cases pin the three
// observable facts the guard combines: a dispatched task cannot authorize itself, a non-interactive
// process cannot claim an operator source, and a `user:` label must match the interactive shell's
// account. `local-operator:` stays a free label, but only inside an interactive terminal.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { trustedSource, runAutomationCli } from "../src/automation-cli.js";

const OPERATOR = { interactive: true, account: "tester" } as const;

test("an interactive operator shell may claim its own user: or a local-operator: label", () => {
  assert.deepEqual(trustedSource("user:tester", {}, OPERATOR), { ok: true, source: "user:tester", kind: "user" });
  assert.deepEqual(trustedSource("user:TESTER", {}, OPERATOR), {
    ok: true,
    source: "user:TESTER",
    kind: "user",
  }, "the account comparison is case-insensitive, while the audit keeps the operator's spelling");
  assert.deepEqual(trustedSource("local-operator:workshop", {}, OPERATOR), {
    ok: true,
    source: "local-operator:workshop",
    kind: "local-operator",
  });
});

test("a non-interactive process cannot claim any operator source", () => {
  for (const value of ["user:tester", "local-operator:workshop"]) {
    const outcome = trustedSource(value, {}, { interactive: false, account: "tester" });
    assert.equal(outcome.ok, false, `${value} must be refused without a terminal`);
    assert.equal(outcome.ok === false && outcome.code, "PLAN_CONFIRMATION_REQUIRED");
    assert.match(outcome.ok === false ? outcome.message : "", /interactive operator terminal/);
  }
});

test("a user: claim must match the signed-in account", () => {
  const wrong = trustedSource("user:someone-else", {}, OPERATOR);
  assert.equal(wrong.ok, false);
  assert.match(wrong.ok === false ? wrong.message : "", /does not match the signed-in account/);
  const missing = trustedSource("user:tester", {}, { interactive: true, account: null });
  assert.equal(missing.ok, false);
  assert.match(missing.ok === false ? missing.message : "", /does not match the signed-in account/);
});

test("a dispatched task cannot authorize a policy", () => {
  for (const env of [
    { WORKBUDDY_TASK_ID: "desktop-1" },
    { WORKBUDDY_ATTEMPT_ID: "attempt-1" },
    { DESKTOP_QUEUE_ROOT: "C:/queue" },
  ]) {
    for (const value of ["user:tester", "local-operator:workshop"]) {
      const outcome = trustedSource(value, env, OPERATOR);
      assert.equal(outcome.ok, false, `${value} must be refused inside a task`);
      assert.equal(outcome.ok === false && outcome.code, "PLAN_CONFIRMATION_REQUIRED");
      assert.match(outcome.ok === false ? outcome.message : "", /cannot authorize its own policy/);
    }
  }
});

test("desktop: is refused at the command line, whatever the environment", () => {
  for (const env of [{}, { WORKBUDDY_TASK_ID: "desktop-1" }]) {
    const outcome = trustedSource("desktop:panel", env, OPERATOR);
    assert.equal(outcome.ok, false);
    assert.match(outcome.ok === false ? outcome.message : "", /desktop shell/);
  }
});

test("shapes that are not a source are refused before anything else", () => {
  for (const value of ["agent:bot", "user:", "user:has space", "", "USER:tester", "user:" + "x".repeat(121)]) {
    assert.equal(trustedSource(value, {}, OPERATOR).ok, false, `${JSON.stringify(value)} must be refused`);
  }
});

async function withOutput(run: () => Promise<void>): Promise<{ exitCode: number | undefined; body: Record<string, unknown> }> {
  const written: string[] = [];
  const original = process.stdout.write.bind(process.stdout);
  (process.stdout as unknown as { write: (chunk: string) => boolean }).write = (chunk: string) => {
    written.push(String(chunk));
    return true;
  };
  try {
    await run();
    return { exitCode: process.exitCode, body: JSON.parse(written.join("")) as Record<string, unknown> };
  } finally {
    (process.stdout as unknown as { write: (chunk: string) => boolean }).write = original;
  }
}

function syntheticDatabase(t: { after(fn: () => void): void }): { root: string; db: string; saved: Record<string, string | undefined> } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "p18-source-"));
  const saved = {
    db: process.env.WORKBUDDY_DB_FILE,
    runs: process.env.WORKBUDDY_RUNS_DIR,
    task: process.env.WORKBUDDY_TASK_ID,
    attempt: process.env.WORKBUDDY_ATTEMPT_ID,
    queue: process.env.DESKTOP_QUEUE_ROOT,
  };
  process.env.WORKBUDDY_DB_FILE = path.join(root, "tasks.sqlite");
  process.env.WORKBUDDY_RUNS_DIR = path.join(root, "runs");
  fs.mkdirSync(path.join(root, "runs"), { recursive: true });
  for (const name of ["WORKBUDDY_TASK_ID", "WORKBUDDY_ATTEMPT_ID", "DESKTOP_QUEUE_ROOT"]) delete process.env[name];
  t.after(() => {
    process.exitCode = 0;
    if (saved.db === undefined) delete process.env.WORKBUDDY_DB_FILE; else process.env.WORKBUDDY_DB_FILE = saved.db;
    if (saved.runs === undefined) delete process.env.WORKBUDDY_RUNS_DIR; else process.env.WORKBUDDY_RUNS_DIR = saved.runs;
    if (saved.task === undefined) delete process.env.WORKBUDDY_TASK_ID; else process.env.WORKBUDDY_TASK_ID = saved.task;
    if (saved.attempt === undefined) delete process.env.WORKBUDDY_ATTEMPT_ID; else process.env.WORKBUDDY_ATTEMPT_ID = saved.attempt;
    if (saved.queue === undefined) delete process.env.DESKTOP_QUEUE_ROOT; else process.env.DESKTOP_QUEUE_ROOT = saved.queue;
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { root, db: process.env.WORKBUDDY_DB_FILE!, saved };
}

async function auditTableExists(db: string): Promise<boolean> {
  if (!fs.existsSync(db)) return false;
  const { DatabaseSync } = await import("node:sqlite");
  const handle = new DatabaseSync(db);
  try {
    const tables = handle.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>;
    return tables.some((row) => row.name === "automation_audit");
  } finally {
    handle.close();
  }
}

test("the command line refuses a non-TTY claim and writes no audit", async (t) => {
  const env = syntheticDatabase(t);
  const outcome = await withOutput(() => runAutomationCli(["enable", "--source", "user:tester"], {
    operatorClaim: { interactive: false, account: "tester" },
  }));
  assert.equal(outcome.exitCode, 1, "a non-TTY claim must exit non-zero");
  assert.equal(outcome.body.ok, false);
  assert.equal(outcome.body.code, "PLAN_CONFIRMATION_REQUIRED");
  assert.match(String(outcome.body.message), /interactive operator terminal/);
  assert.equal(await auditTableExists(env.db), false, "a refused source must not write audit rows");
});

test("the command line refuses a task-scoped claim before it touches the saved policy", async (t) => {
  const env = syntheticDatabase(t);
  process.env.WORKBUDDY_TASK_ID = "desktop-abc";
  const first = await withOutput(() => runAutomationCli(["pause", "--source", "user:tester"]));
  assert.equal(first.exitCode, 1, "a task-scoped claim must exit non-zero");
  assert.equal(first.body.code, "PLAN_CONFIRMATION_REQUIRED");
  assert.match(String(first.body.message), /cannot authorize its own policy/);

  process.exitCode = 0;
  delete process.env.WORKBUDDY_TASK_ID;
  const second = await withOutput(() => runAutomationCli(["enable", "--source", "desktop:forged"]));
  assert.equal(second.exitCode, 1);
  assert.equal(second.body.code, "PLAN_CONFIRMATION_REQUIRED");
  assert.match(String(second.body.message), /desktop shell/);
  assert.equal(await auditTableExists(env.db), false, "a refused source must not write audit rows");
});

test("the seam keeps using the trusted check, not a bare string", () => {
  const source = fs.readFileSync(new URL("../src/automation-cli.ts", import.meta.url), "utf8");
  assert.match(source, /const trust = trustedSource\(required\(parsed, "source"\), process\.env, claim\);/);
  assert.match(source, /if \(!trust\.ok\) throw new AdmissionError\(trust\.code, trust\.message\);/);
  assert.match(source, /process\.stdin\.isTTY/);
  assert.match(source, /sameAccount\(match\[2\]!, claim\.account\)/);
  assert.match(source, /WORKBUDDY_TASK_ID", "WORKBUDDY_ATTEMPT_ID", "DESKTOP_QUEUE_ROOT"/);
  assert.doesNotMatch(source, /switches\.has\(["']interactive["']\)/, "there is no CLI flag that manufactures a terminal");
});
