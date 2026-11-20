import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";

import { AutomationService } from "../src/automation.js";
import { TaskStore } from "../src/task-store.js";
import { UsageLedger } from "../src/usage-attribution.js";

/**
 * P22: a start that only verifies must never migrate. `check-schema` opens the file read-only,
 * names what a write would add, and exits 2 while anything is missing — so a caller can refuse to
 * start instead of letting the schema move underneath it.
 */

const gatewayRoot = path.resolve(import.meta.dirname, "..");
const built = path.join(gatewayRoot, "dist", "service-cli.js");
const snapshot = path.resolve(
  gatewayRoot,
  "..", "..", "..", "outputs", "executor-local-finish-20261114", "evidence", "P00", "attempt-01",
  "tasks-live-fc14-wb41q-snapshot.sqlite",
);

function tempRoot(t: { after: (fn: () => void) => void }): string {
  const root = mkdtempSync(path.join(tmpdir(), "wb-p22-check-"));
  t.after(() => {
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // A closed database can keep its -wal handle briefly on Windows; the assertions already ran.
    }
  });
  return root;
}

function digest(file: string): string {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

function checkSchema(dbFile: string): { status: number | null; body: any } {
  const result = spawnSync(process.execPath, [built, "check-schema", "--config", path.join(path.dirname(dbFile), "absent.json")], {
    cwd: gatewayRoot,
    env: { ...process.env, WORKBUDDY_DB_FILE: dbFile },
    encoding: "utf8",
  });
  const line = (result.stdout ?? "").trim().split("\n").filter(Boolean).pop() ?? "{}";
  return { status: result.status, body: JSON.parse(line) };
}

test("a schema check on a database that predates the automation tables exits 2 and writes nothing", { skip: !built || !existsSync(snapshot) }, (t) => {
  const root = tempRoot(t);
  const file = path.join(root, "tasks.sqlite");
  copyFileSync(snapshot, file);
  const before = digest(file);

  const { status, body } = checkSchema(file);
  assert.equal(status, 2, "a database a write would migrate must not report ok");
  assert.equal(body.ok, false);
  assert.ok(body.report.pending.includes("automation_meta (table)"), `pending named: ${JSON.stringify(body.report.pending)}`);
  assert.match(body.report.note, /read-only connection/);
  assert.equal(digest(file), before, "the check must leave the file byte-identical");
});

test("once the write path has run, the same check exits 0 and has nothing left to add", { skip: !built || !existsSync(snapshot) }, (t) => {
  const root = tempRoot(t);
  const file = path.join(root, "tasks.sqlite");
  copyFileSync(snapshot, file);

  const store = new TaskStore(file);
  new AutomationService(store).describe();
  new UsageLedger(store.database);
  store.close();

  const { status, body } = checkSchema(file);
  assert.equal(status, 0, `expected a clean check, got ${JSON.stringify(body.report.pending)}`);
  assert.equal(body.ok, true);
  assert.deepEqual(body.report.pending, []);
  assert.equal(body.report.refuse, null);
});

test("a database from a newer build is refused by the check instead of being opened for writing", { skip: !built || !existsSync(snapshot) }, (t) => {
  const root = tempRoot(t);
  const file = path.join(root, "tasks.sqlite");
  copyFileSync(snapshot, file);

  const store = new TaskStore(file);
  new AutomationService(store).describe();
  store.database.prepare("UPDATE automation_meta SET schema_version = 99 WHERE id = 1").run();
  store.close();
  const before = digest(file);

  const { status, body } = checkSchema(file);
  assert.equal(status, 2);
  assert.match(String(body.report.refuse), /Upgrade the gateway instead of rolling the database back/);
  assert.equal(digest(file), before, "a refusal is not a migration");
});
