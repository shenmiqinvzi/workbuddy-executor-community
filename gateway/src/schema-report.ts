import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { AUTOMATION_SCHEMA_VERSION } from "./automation.js";
import { USAGE_RECORDS_TABLE, USAGE_RECORDS_DDL } from "./usage-attribution.js";

/**
 * A schema report answers one question without touching the database: what would
 * this build add if it opened the file for writing?
 *
 * It is deliberately built from a read-only connection, so running it can never
 * migrate anything. A reader that wanted to prove "opening this database does not
 * change it" needs exactly this: the connection itself refuses writes.
 */
export const SCHEMA_REPORT_SCHEMA = "workbuddy-executor/schema-report-1";

export interface SchemaCheck {
  component: string;
  table: string;
  present: boolean;
  missingColumns: string[];
}

export interface SchemaReport {
  schemaVersion: string;
  file: string;
  readable: boolean;
  storedAutomationVersion: number | null;
  expectedAutomationVersion: number;
  components: SchemaCheck[];
  pending: string[];
  refuse: string | null;
  fileSha256: string | null;
  note: string;
}

const TASK_COLUMNS = ["task_id", "message_id", "objective", "state", "created_at", "updated_at", "revision", "attempt_id", "submission_hash"];
const USAGE_COLUMNS: string[] = (USAGE_RECORDS_DDL.match(/^\s{2}([a-z_]+) /gm) ?? [])
  .map(line => line.trim().split(" ")[0])
  .filter((name): name is string => typeof name === "string" && name.length > 0);
const AUTOMATION_META_COLUMNS = ["schema_version", "enabled", "paused", "updated_at"];
const AUTOMATION_TICKET_COLUMNS = ["confirmation_id", "decision_id", "digest", "issued_at", "consumed_at"];

function sha256(file: string): string | null {
  try {
    return createHash("sha256").update(readFileSync(file)).digest("hex");
  } catch {
    return null;
  }
}

export function inspectSchema(file: string): SchemaReport {
  const base: SchemaReport = {
    schemaVersion: SCHEMA_REPORT_SCHEMA,
    file,
    readable: false,
    storedAutomationVersion: null,
    expectedAutomationVersion: AUTOMATION_SCHEMA_VERSION,
    components: [],
    pending: [],
    refuse: null,
    fileSha256: null,
    note: "This report comes from a read-only connection: it creates no table, alters no column and writes nothing to the file.",
  };
  if (!existsSync(file)) {
    return { ...base, pending: ["the database does not exist yet"], note: "No database at this path; opening it for writing would create one." };
  }
  base.fileSha256 = sha256(file);
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    const tables = new Set((db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>).map(row => row.name));
    const columns = (table: string) => new Set((db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(row => row.name));
    const check = (component: string, table: string, expected: string[]): SchemaCheck => {
      if (!tables.has(table)) return { component, table, present: false, missingColumns: expected };
      const present = columns(table);
      return { component, table, present: true, missingColumns: expected.filter(name => !present.has(name)) };
    };
    const components = [
      check("tasks", "tasks", TASK_COLUMNS),
      check("usage", USAGE_RECORDS_TABLE, USAGE_COLUMNS),
      check("automation", "automation_meta", AUTOMATION_META_COLUMNS),
      check("automation", "automation_tickets", AUTOMATION_TICKET_COLUMNS),
    ];
    const pending: string[] = [];
    for (const component of components) {
      if (!component.present) pending.push(`${component.table} (table)`);
      else for (const column of component.missingColumns) pending.push(`${component.table}.${column}`);
    }
    let stored: number | null = null;
    let refuse: string | null = null;
    if (tables.has("automation_meta")) {
      const row = db.prepare("SELECT schema_version FROM automation_meta WHERE id=1").get() as { schema_version?: number } | undefined;
      if (row && Number.isInteger(Number(row.schema_version))) {
        stored = Number(row.schema_version);
        if (stored > AUTOMATION_SCHEMA_VERSION) {
          refuse = `This build reads automation schema ${AUTOMATION_SCHEMA_VERSION}; the database reports ${stored}. Upgrade the gateway instead of rolling the database back.`;
        }
      }
    }
    return { ...base, readable: true, storedAutomationVersion: stored, components, pending, refuse };
  } finally {
    db.close();
  }
}
