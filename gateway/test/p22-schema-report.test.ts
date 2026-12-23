import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { AUTOMATION_SCHEMA_VERSION, AutomationService } from "../src/automation.js";
import { SCHEMA_REPORT_SCHEMA, inspectSchema } from "../src/schema-report.js";
import { TaskStore } from "../src/task-store.js";
import { UsageLedger } from "../src/usage-attribution.js";

const SNAPSHOT = process.env.WORKBUDDY_TEST_HISTORY_SNAPSHOT;

function tempRoot(t: { after: (fn: () => void) => void }): string {
  const root = mkdtempSync(path.join(tmpdir(), "wb-schema-report-"));
  t.after(() => {
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // A closed SQLite file can still be held for a moment on Windows.
    }
  });
  return root;
}

test("reporting a schema never writes to the file", (t) => {
  if (SNAPSHOT === undefined) {
    t.skip("no historical snapshot in this workspace");
    return;
  }
  assert.ok(path.isAbsolute(SNAPSHOT) && existsSync(SNAPSHOT), "WORKBUDDY_TEST_HISTORY_SNAPSHOT must name an existing absolute path");
  const file = path.join(tempRoot(t), "tasks.sqlite");
  copyFileSync(SNAPSHOT, file);
  const before = readFileSync(file);

  const report = inspectSchema(file);
  assert.equal(report.schemaVersion, SCHEMA_REPORT_SCHEMA);
  assert.equal(report.readable, true);
  assert.equal(report.refuse, null);
  assert.match(report.note, /read-only connection/);
  assert.deepEqual(
    report.components.filter(component => component.present).map(component => component.table).sort(),
    ["tasks", "usage_records"],
  );
  assert.ok(report.pending.includes("automation_meta (table)"), "the report names the table this build would add");
  assert.ok(report.pending.includes("automation_tickets (table)"));
  assert.deepEqual(readFileSync(file), before, "the bytes on disk are identical after reporting");
  assert.equal(report.fileSha256, inspectSchema(file).fileSha256, "two reports hash the same file the same way");
});

test("after the write path runs, the report has nothing left to add", (t) => {
  const file = path.join(tempRoot(t), "tasks.sqlite");
  const store = new TaskStore(file);
  const service = new AutomationService(store, { requirePerTaskConfirmation: true });
  assert.equal(service.describe().schemaVersion, AUTOMATION_SCHEMA_VERSION);
  const ledger = new UsageLedger(store.database);
  assert.ok(ledger, "the usage ledger owns its own table");
  store.close();

  const report = inspectSchema(file);
  assert.deepEqual(report.pending, [], "nothing is pending once this build has opened the database for writing");
  assert.equal(report.storedAutomationVersion, AUTOMATION_SCHEMA_VERSION);
  assert.equal(report.components.every(component => component.present && component.missingColumns.length === 0), true);
});

test("a database from a newer build is named as a refusal, not as pending work", (t) => {
  const file = path.join(tempRoot(t), "tasks.sqlite");
  const store = new TaskStore(file);
  const service = new AutomationService(store, { requirePerTaskConfirmation: true });
  assert.equal(service.describe().schemaVersion, AUTOMATION_SCHEMA_VERSION);
  store.close();

  const raw = new DatabaseSync(file);
  raw.prepare("UPDATE automation_meta SET schema_version=? WHERE id=1").run(AUTOMATION_SCHEMA_VERSION + 1);
  raw.close();

  const report = inspectSchema(file);
  assert.match(String(report.refuse), /Upgrade the gateway instead of rolling the database back/);
  assert.equal(report.storedAutomationVersion, AUTOMATION_SCHEMA_VERSION + 1);
});

test("a missing database is reported as absent instead of being created", (t) => {
  const file = path.join(tempRoot(t), "absent.sqlite");
  const report = inspectSchema(file);
  assert.equal(report.readable, false);
  assert.equal(report.fileSha256, null);
  assert.deepEqual(report.pending, ["the database does not exist yet"]);
  assert.equal(existsSync(file), false, "reporting never creates the file it was asked about");
});
