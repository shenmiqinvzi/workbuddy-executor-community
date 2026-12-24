import { AdmissionError } from "./collaboration.js";
import { operationDigest } from "./operation-admission.js";
import type { StagePlans } from "./stage-plans.js";
import type { TaskStore } from "./task-store.js";

type State = { paused: boolean; version: number };
type Change = { id: string; revision: number; expectedVersion: number; paused: boolean };
type Head = State & { revision: number; digest: string | null };

function invalid(): never { throw new AdmissionError("STAGE_CONTROL_INVALID", "请核对计划编号、版本和暂停操作。"); }
function conflict(): never { throw new AdmissionError("STAGE_CONTROL_CONFLICT", "队列状态已变化，请刷新后核对当前状态。"); }
function stale(): never { throw new AdmissionError("STAGE_REVISION_CONFLICT", "请重新打开计划的当前版本。"); }
function corrupt(): never { throw new AdmissionError("STAGE_QUEUE_CORRUPT", "暂停与恢复记录无法核对，请保留现场。"); }
const validId = (id: string) => typeof id === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(id);

function checked(input: Change) {
  if (!input || typeof input !== "object" || Object.getPrototypeOf(input) !== Object.prototype ||
      Reflect.ownKeys(input).length !== 4 || !["id","revision","expectedVersion","paused"].every(
        key => Object.getOwnPropertyDescriptor(input, key)?.value !== undefined)) return invalid();
  const { id, revision, expectedVersion, paused } = input;
  if (!validId(id) || !Number.isSafeInteger(revision) || revision < 1 ||
      !Number.isSafeInteger(expectedVersion) || expectedVersion < 0 || expectedVersion >= Number.MAX_SAFE_INTEGER ||
      typeof paused !== "boolean") return invalid();
  return { id, revision, expectedVersion, paused };
}

export class StageQueueControl {
  constructor(private readonly store: TaskStore, private readonly plans: StagePlans) {}

  private read(id: string): Head {
    if (!validId(id)) return invalid();
    const db = this.store.database;
    let last: Head = { paused: false, version: 0, revision: 0, digest: null };
    try {
      const tables = db.prepare(`SELECT type FROM sqlite_schema
        WHERE name IN ('stage_queue_control','stage_queue_control_history')`).all();
      if (!tables.length) return last;
      if (tables.length !== 2 || tables.some(row => row.type !== "table")) return corrupt();
      // A single statement sees a consistent snapshot even when another process
      // changes the queue. The separate head detects a missing final entry.
      const rows = db.prepare(`
        SELECT 0 AS head,version,revision,paused,digest FROM stage_queue_control_history WHERE plan_id=?
        UNION ALL SELECT 1,version,revision,paused,digest FROM stage_queue_control WHERE plan_id=?
        ORDER BY head,version`).iterate(id, id);
      let matched = false;
      for (const row of rows) {
        if (row.head === 1) {
          if (matched || !last.version || row.version !== last.version || row.revision !== last.revision ||
              row.paused !== Number(last.paused) || row.digest !== last.digest) return corrupt();
          matched = true;
          continue;
        }
        const { revision, version } = row;
        const paused = !last.paused;
        if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < Math.max(1, last.revision) ||
            version !== last.version + 1 || row.paused !== Number(paused)) return corrupt();
        const digest = operationDigest([id, revision, version, paused, last.digest]);
        if (row.digest !== digest) return corrupt();
        last = { paused, version, revision, digest };
      }
      if (last.version && !matched) return corrupt();
      return last;
    } catch { return corrupt(); }
  }

  view(id: string): State {
    const { paused, version } = this.read(id);
    return { paused, version };
  }

  set(input: Change): State {
    const { id, revision, expectedVersion, paused } = checked(input);
    // Serialize changes with the original send reservation in the task database.
    // Only an explicit transition can advance this version, including after edits.
    return this.store.atomic(() => {
      if (this.plans.get(id)?.revision !== revision) return stale();
      const prior = this.read(id);
      if (prior.revision > revision) return corrupt();
      if (prior.version !== expectedVersion || prior.paused === paused) return conflict();
      const db = this.store.database;
      if (!prior.version) db.exec(`
        CREATE TABLE IF NOT EXISTS stage_queue_control(
          plan_id TEXT PRIMARY KEY NOT NULL, version INTEGER NOT NULL, revision INTEGER NOT NULL,
          paused INTEGER NOT NULL, digest TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS stage_queue_control_history(
          plan_id TEXT NOT NULL, version INTEGER NOT NULL, revision INTEGER NOT NULL,
          paused INTEGER NOT NULL, digest TEXT NOT NULL, PRIMARY KEY(plan_id,version))`);
      const version = prior.version + 1;
      const digest = operationDigest([id, revision, version, paused, prior.digest]);
      const result = db.prepare(`INSERT INTO stage_queue_control(plan_id,version,revision,paused,digest)
        VALUES(?,?,?,?,?) ON CONFLICT(plan_id) DO UPDATE SET version=excluded.version, revision=excluded.revision,
          paused=excluded.paused, digest=excluded.digest
        WHERE version=? AND paused<>excluded.paused AND digest=?`)
        .run(id, version, revision, Number(paused), digest, expectedVersion, prior.digest);
      if (result.changes !== 1) return conflict();
      db.prepare(`INSERT INTO stage_queue_control_history(plan_id,version,revision,paused,digest)
        VALUES(?,?,?,?,?)`).run(id, version, revision, Number(paused), digest);
      // Plan revisions live in a separate database. Roll back if an edit won
      // while the transition was being recorded.
      if (this.plans.get(id)?.revision !== revision) return stale();
      return { paused, version };
    });
  }
}
