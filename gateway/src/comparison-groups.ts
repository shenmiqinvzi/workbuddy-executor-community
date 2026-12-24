import path from "node:path";
import { AdmissionError } from "./collaboration.js";
import { operationDigest } from "./operation-admission.js";
import { TASK_CONTRACT_SCHEMA_VERSION, validateTaskContract, type NormalizedTaskContract, type TaskContractCheck } from "./task-contract.js";
import type { TaskStore } from "./task-store.js";
import type { TreeBinding } from "./worktree-git.js";

type Repo = TreeBinding["repo"];
export type ComparisonSpec = {
  groupId: string; source: string; taskA: string; taskB: string;
  objective: string; strategyA: string; strategyB: string;
  scope: NormalizedTaskContract["scope"]; requiredChecks: TaskContractCheck[]; timeoutSeconds: number;
};
export type ComparisonGroup = { version: 1; digest: string; repo: Repo; spec: ComparisonSpec };
export type ComparisonMember = { group: ComparisonGroup; slot: "A" | "B" };

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const task = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;
function invalid(): never { throw new AdmissionError("COMPARISON_INVALID", "请核对比较组、任务编号、目标和项目身份。"); }
function conflict(): never { throw new AdmissionError("COMPARISON_CONFLICT", "比较组或候选编号已使用，请核对原记录。"); }
function corrupt(): never { throw new AdmissionError("COMPARISON_CORRUPT", "比较组与候选记录无法核对，请保留现场。"); }
const text = (s: string) => typeof s === "string" && !!s.trim() && !s.includes("\0");
const directory = (s: string) => text(s) && path.isAbsolute(s) && path.resolve(s) === s;
const exact = (obj: object, fields: string[]) => Object.keys(obj).length === fields.length && fields.every(k => Object.hasOwn(obj, k));

// Validate the saved identity without consulting the current checkout. Its
// live HEAD, directory identities and mapped commands are checked at use.
function identity(spec: ComparisonSpec, repo: Repo) {
  if (!exact(spec, ["groupId","source","taskA","taskB","objective","strategyA","strategyB","scope","requiredChecks","timeoutSeconds"]) ||
      !exact(repo, ["root","base","gitDir","branch","rootId","gitId"]) ||
      !text(spec.groupId) || !uuid.test(spec.groupId) || spec.taskA === spec.taskB ||
      ![spec.taskA, spec.taskB].every(s => text(s) && task.test(s)) ||
      ![spec.strategyA, spec.strategyB, repo.branch].every(text) ||
      spec.source !== repo.root || !directory(repo.root) || !directory(repo.gitDir) ||
      ![repo.rootId, repo.gitId].every(s => text(s) && /^\d+:\d+$/.test(s)) ||
      !text(repo.base) || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(repo.base)) return invalid();
  const { objective, scope, requiredChecks, timeoutSeconds } = spec;
  if (!validateTaskContract({ schemaVersion: TASK_CONTRACT_SCHEMA_VERSION, taskId: spec.taskA, workspaceId: "comparison",
    title: "comparison", objective, model: "comparison", timeoutSeconds, maxAttempts: 1, scope, requiredChecks }).ok) return invalid();
  return operationDigest(["comparison-group/1", { version: 1, spec, repo }]);
}

function lookup(store: TaskStore, key: string, byTask: boolean): ComparisonGroup | undefined {
  const db = store.database;
  try {
    const tables = db.prepare(`SELECT type FROM sqlite_schema
      WHERE name IN ('comparison_groups','comparison_members')`).all();
    if (!tables.length) return;
    if (tables.length !== 2 || tables.some(t => t.type !== "table")) return corrupt();
    // Search both sides in the same snapshot. Deleting either member must
    // never make its task look available for a new group or an ordinary tree.
    const groups = byTask ? "task_a=:key OR task_b=:key" : "group_id=:key";
    const members = byTask ? "task_id=:key" : "group_id=:key";
    const rows = db.prepare(`SELECT g.group_id, g.body, g.digest, a.task_id AS a, b.task_id AS b
      FROM (SELECT group_id FROM comparison_groups WHERE ` + groups + `
            UNION SELECT group_id FROM comparison_members WHERE ` + members + `) ids
      LEFT JOIN comparison_groups g ON g.group_id=ids.group_id
      LEFT JOIN comparison_members a ON a.group_id=ids.group_id AND a.slot='A'
      LEFT JOIN comparison_members b ON b.group_id=ids.group_id AND b.slot='B'`).all({ ":key": key });
    if (!rows.length) return;
    const row = rows[0]!;
    const body = JSON.parse(String(row.body));
    if (rows.length !== 1 || !exact(body, ["version","spec","repo"]) || body.version !== 1 ||
        body.spec.groupId !== row.group_id || body.spec.taskA !== row.a || body.spec.taskB !== row.b ||
        identity(body.spec, body.repo) !== row.digest) return corrupt();
    return { ...body, digest: row.digest };
  } catch { return corrupt(); }
}

export function findComparison(store: TaskStore, groupId: string): ComparisonGroup | undefined {
  if (typeof groupId !== "string" || !uuid.test(groupId)) return invalid();
  return lookup(store, groupId, false);
}

export function comparisonMember(store: TaskStore, taskId: string): ComparisonMember | undefined {
  const group = lookup(store, taskId, true);
  if (!group) return;
  if (taskId === group.spec.taskA) return { group, slot: "A" };
  if (taskId === group.spec.taskB) return { group, slot: "B" };
  return corrupt();
}

export function saveComparison(store: TaskStore, spec: ComparisonSpec, repo: Repo): ComparisonGroup {
  let digest: string;
  try {
    ({ spec, repo } = structuredClone({ spec, repo }));
    digest = identity(spec, repo);
  } catch { return invalid(); }
  const { groupId, taskA, taskB } = spec;
  return store.atomic(() => {
    const existing = findComparison(store, groupId);
    if (existing) return existing.digest === digest ? existing : conflict();
    const db = store.database;
    // A collaboration proposal may predate the comparison. A reserved or
    // rejected send, prior task or recovery still owns its original identity.
    const used = db.prepare(`SELECT 1 FROM tasks WHERE task_id=:id
      UNION ALL SELECT 1 FROM task_worktrees WHERE task_id=:id
      UNION ALL SELECT 1 FROM workspace_scope_baselines WHERE task_id=:id
      UNION ALL SELECT 1 FROM operation_recoveries WHERE task_id=:id
      UNION ALL SELECT 1 FROM task_operations WHERE task_id=:id AND kind IN ('send','rework','queue')
      UNION ALL SELECT 1 FROM dsh_attempt_bindings WHERE task_id=:id
      UNION ALL SELECT 1 FROM workflow_capacity WHERE task_id=:id LIMIT 1`);
    for (const id of [taskA, taskB])
      if (comparisonMember(store, id) || used.get({ ":id": id })) return conflict();
    db.exec(`CREATE TABLE IF NOT EXISTS comparison_groups (
      group_id TEXT PRIMARY KEY NOT NULL, body TEXT NOT NULL, digest TEXT NOT NULL,
      task_a TEXT AS (json_extract(body,'$.spec.taskA')) NOT NULL UNIQUE,
      task_b TEXT AS (json_extract(body,'$.spec.taskB')) NOT NULL UNIQUE);
      CREATE TABLE IF NOT EXISTS comparison_members (
        task_id TEXT PRIMARY KEY NOT NULL, group_id TEXT NOT NULL REFERENCES comparison_groups(group_id),
        slot TEXT NOT NULL CHECK(slot IN ('A','B')), UNIQUE(group_id,slot))`);
    db.prepare("INSERT INTO comparison_groups(group_id,body,digest) VALUES(?,?,?)")
      .run(groupId, JSON.stringify({ version: 1, spec, repo }), digest);
    db.prepare("INSERT INTO comparison_members(task_id,group_id,slot) VALUES(?,?,'A'),(?,?,'B')")
      .run(taskA, groupId, taskB, groupId);
    const saved = findComparison(store, groupId);
    return saved?.digest === digest ? saved : corrupt();
  });
}
