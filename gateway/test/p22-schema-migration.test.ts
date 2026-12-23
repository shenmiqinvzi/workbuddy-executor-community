import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { AUTOMATION_SCHEMA_VERSION, AutomationService, ensureAutomationSchema } from "../src/automation.js";
import { TaskStore } from "../src/task-store.js";

function tempRoot(t: { after: (fn: () => void) => void }): string {
  const root = mkdtempSync(path.join(tmpdir(), "wb-p22-"));
  t.after(() => {
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // Windows keeps a handle on the -wal file for a moment after close; the
      // assertions already ran, so a leftover temporary directory is not a result.
    }
  });
  return root;
}

test("an older automation database keeps what it had and gains the pause switch and the ticket table", (t) => {
  const root = tempRoot(t);
  const file = path.join(root, "tasks.sqlite");
  const db = new DatabaseSync(file);
  db.exec(`
    CREATE TABLE automation_meta (id INTEGER PRIMARY KEY, schema_version INTEGER NOT NULL, enabled INTEGER NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE automation_policies (
      policy_id TEXT PRIMARY KEY, revision INTEGER NOT NULL, is_current INTEGER NOT NULL,
      status TEXT NOT NULL, body TEXT NOT NULL, digest TEXT NOT NULL,
      authorized_at TEXT NOT NULL, authorization_source TEXT NOT NULL,
      expires_at TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  `);
  db.prepare("INSERT INTO automation_meta (id,schema_version,enabled,updated_at) VALUES (1,1,1,?)").run("2026-11-01T00:00:00.000Z");
  db.prepare(`INSERT INTO automation_policies VALUES ('policy-kept',1,1,'active','{}','digest-kept','2026-11-01T00:00:00.000Z','user:operator','2027-11-01T00:00:00.000Z','2026-11-01T00:00:00.000Z','2026-11-01T00:00:00.000Z')`).run();

  ensureAutomationSchema(db);

  const meta = db.prepare("SELECT schema_version, enabled, paused FROM automation_meta WHERE id=1").get() as { schema_version: number; enabled: number; paused: number };
  assert.equal(meta.schema_version, AUTOMATION_SCHEMA_VERSION, "the stored version is brought forward, not guessed");
  assert.equal(meta.enabled, 1, "an operator who had switched automation on stays switched on");
  assert.equal(meta.paused, 0, "a database written before the pause switch does not arrive paused");
  const kept = db.prepare("SELECT policy_id, status, authorization_source FROM automation_policies").all() as Array<{ policy_id: string; status: string; authorization_source: string }>;
  assert.deepEqual(kept.map(row => ({ ...row })), [{ policy_id: "policy-kept", status: "active", authorization_source: "user:operator" }]);
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('automation_tickets','automation_decisions','automation_audit') ORDER BY name").all() as Array<{ name: string }>;
  assert.deepEqual(tables.map(row => row.name), ["automation_audit", "automation_decisions", "automation_tickets"]);
  db.close();
});

test("a database from a newer build is refused instead of being rolled back", (t) => {
  const root = tempRoot(t);
  const file = path.join(root, "tasks.sqlite");
  const store = new TaskStore(file);
  const db = new DatabaseSync(file);
  ensureAutomationSchema(db);
  db.prepare("UPDATE automation_meta SET schema_version=? WHERE id=1").run(AUTOMATION_SCHEMA_VERSION + 1);
  db.close();
  store.close();

  const reopened = new TaskStore(file);
  t.after(() => reopened.close());
  const service = new AutomationService(reopened, { requirePerTaskConfirmation: true });
  assert.throws(() => service.describe(), (error: unknown) => {
    return error instanceof Error && /Upgrade the gateway instead of rolling the database back/.test(error.message);
  }, "a newer schema is a stop sign for this build, not something to overwrite");
});

test("two hosts on one database share the ticket table and neither rebuilds it", (t) => {
  const root = tempRoot(t);
  const file = path.join(root, "tasks.sqlite");
  const first = new TaskStore(file);
  const second = new TaskStore(file);
  t.after(() => { first.close(); second.close(); });
  const left = new AutomationService(first, { requirePerTaskConfirmation: true });
  const right = new AutomationService(second, { requirePerTaskConfirmation: true });
  assert.equal(left.describe().schemaVersion, AUTOMATION_SCHEMA_VERSION);
  assert.equal(right.describe().schemaVersion, AUTOMATION_SCHEMA_VERSION);
  assert.equal(right.describe().paused, false);
  const raw = new DatabaseSync(file);
  const columns = raw.prepare("PRAGMA table_info(automation_meta)").all() as Array<{ name: string }>;
  assert.equal(columns.filter(column => column.name === "paused").length, 1, "the column is added once, not once per host");
  const meta = raw.prepare("SELECT COUNT(*) AS rows FROM automation_meta").get() as { rows: number };
  assert.equal(meta.rows, 1, "a second host reuses the row the first one wrote");
  raw.close();
});

test("an installation that predates automation keeps every task and gains the tables", (t) => {
  const source = process.env.WORKBUDDY_TEST_HISTORY_SNAPSHOT;
  if (source === undefined) {
    t.skip("no historical snapshot in this workspace");
    return;
  }
  assert.ok(path.isAbsolute(source) && existsSync(source), "WORKBUDDY_TEST_HISTORY_SNAPSHOT must name an existing absolute path");
  const root = tempRoot(t);
  const file = path.join(root, "tasks.sqlite");
  copyFileSync(source, file);
  const counts = (db: DatabaseSync, table: string) => (db.prepare(`SELECT COUNT(*) AS rows FROM ${table}`).get() as { rows: number }).rows;
  const before = new DatabaseSync(file);
  const tasksBefore = counts(before, "tasks");
  const contractsBefore = counts(before, "task_contracts");
  const plansBefore = counts(before, "collaboration_plans");
  const versions = (before.prepare("SELECT DISTINCT schema_version FROM task_contracts ORDER BY 1").all() as Array<{ schema_version: string }>).map(row => row.schema_version);
  before.close();
  assert.ok(tasksBefore > 0, "the fixture really carries tasks");

  const store = new TaskStore(file);
  t.after(() => store.close());
  const service = new AutomationService(store, { requirePerTaskConfirmation: true });
  assert.equal(service.describe().schemaVersion, AUTOMATION_SCHEMA_VERSION);
  assert.equal(store.listTasks().length, tasksBefore, "every task the installation had is still readable");

  const after = new DatabaseSync(file);
  assert.equal(counts(after, "task_contracts"), contractsBefore, "no contract is rewritten by opening the database");
  assert.equal(counts(after, "collaboration_plans"), plansBefore, "no plan is rewritten by opening the database");
  const versionsAfter = (after.prepare("SELECT DISTINCT schema_version FROM task_contracts ORDER BY 1").all() as Array<{ schema_version: string }>).map(row => row.schema_version);
  assert.deepEqual(versionsAfter, versions, "the historic contract schema version is preserved verbatim");
  after.close();
});
