import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export interface MasterTask {
  id: string;
  title: string;
  objective: string;
  subtasks: { taskId: string; role: string; resultExcerpt?: string }[];
  summary: string | null;
  createdAt: string;
  updatedAt: string;
}

export function masterFile(dbFile: string): string {
  return path.resolve(dbFile) + ".master.sqlite";
}

function checkText(value: unknown, name: string, max: number): asserts value is string {
  if (typeof value !== "string" || !value.trim() || value.length > max || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(value)) {
    throw new Error(`Invalid ${name}`);
  }
}

export function listMasters(file: string): MasterTask[] {
  if (!fs.existsSync(file)) return [];
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const rows = db.prepare("SELECT payload FROM master_tasks ORDER BY updated_at DESC, id ASC").all() as { payload: string }[];
    return rows.map(row => JSON.parse(row.payload));
  } finally {
    db.close();
  }
}

export function saveMaster(file: string, input: Record<string, unknown>): MasterTask {
  if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).some(key => !["id", "title", "objective", "subtasks", "summary"].includes(key))) {
    throw new Error("Invalid master task fields");
  }
  checkText(input.id, "id", 200);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  try {
    db.exec("PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS master_tasks (id TEXT PRIMARY KEY, payload TEXT NOT NULL, updated_at TEXT NOT NULL); BEGIN IMMEDIATE");
    try {
      const existing = db.prepare("SELECT payload FROM master_tasks WHERE id=?").get(input.id) as { payload: string } | undefined;
      const old: MasterTask | undefined = existing ? JSON.parse(existing.payload) : undefined;
      const title = input.title ?? old?.title;
      const objective = input.objective ?? old?.objective;
      const subtasks = input.subtasks ?? old?.subtasks ?? [];
      const summary = input.summary === undefined ? old?.summary ?? null : input.summary;
      checkText(title, "title", 500);
      checkText(objective, "objective", 20000);
      if (!Array.isArray(subtasks) || subtasks.length > 2) throw new Error("subtasks must contain at most two explicit tasks");
      const ids = new Set<string>();
      for (const sub of subtasks) {
        if (!sub || typeof sub !== "object" || Array.isArray(sub) || Object.keys(sub).some(key => !["taskId", "role", "resultExcerpt"].includes(key))) {
          throw new Error("Invalid subtask");
        }
        checkText(sub.taskId, "taskId", 200);
        checkText(sub.role, "role", 5000);
        if (sub.resultExcerpt !== undefined) checkText(sub.resultExcerpt, "resultExcerpt", 20000);
        if (ids.has(sub.taskId)) throw new Error("Duplicate taskId");
        ids.add(sub.taskId);
      }
      if (summary !== null) checkText(summary, "summary", 100000);
      const now = new Date().toISOString();
      const task: MasterTask = { id: input.id, title, objective, subtasks, summary, createdAt: old?.createdAt ?? now, updatedAt: now };
      db.prepare("INSERT INTO master_tasks(id,payload,updated_at) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload,updated_at=excluded.updated_at").run(task.id, JSON.stringify(task), now);
      db.exec("COMMIT");
      return task;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  } finally {
    db.close();
  }
}
