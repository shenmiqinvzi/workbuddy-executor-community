import type { DatabaseSync } from "node:sqlite";
import type { StagePlan } from "./stage-plans.js";
import { operationDigest } from "./operation-admission.js";
import { AdmissionError } from "./collaboration.js";

export type Requirement = "report" | "accepted" | "adopted";
export interface HandoffRecord {
  planId: string;
  revision: number;
  stageId: string;
  draftId: string;
  previousId: string | null;
  inputDigest: string;
  taskId: string;
  summary: string;
  paths: Record<string,string>;
  unresolved: string[];
  level: Requirement;
  attemptId: string;
  reportDigest: string;
  reviewId: string | null;
  reviewDigest: string | null;
  adoptionId: string | null;
}
export function handoffSnapshot(item: HandoffRecord) {
  const {stageId,draftId,taskId,revision,summary,unresolved,level} = item;
  return {stageId,draftId,taskId,revision,summary,files:Object.keys(item.paths),unresolved,level,
    handoffId:operationDigest(item),evidenceRefs:[item.attemptId,item.reviewId,item.adoptionId].filter((s): s is string => !!s)};
}
export function readHandoffs(db: DatabaseSync | null, plan: StagePlan): HandoffRecord[] {
  if (!db?.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='stage_handoffs'").get()) return [];
  // Look up the latest compatible record at this point in history. A revision
  // keeps its original draft identities, including after a later edit/revert.
  const select = db.prepare(`SELECT body, digest, revision, task_id FROM stage_handoffs
    WHERE plan_id=? AND draft_id=? AND revision<=? ORDER BY sequence DESC LIMIT 1`);
  const result: HandoffRecord[] = [];
  for (const binding of plan.bindings) {
    const row = select.get(plan.id,binding.draftId,plan.revision);
    if (!row) continue;
    const item: HandoffRecord = JSON.parse(String(row.body));
    if (item.planId !== plan.id || item.draftId !== binding.draftId || item.stageId !== binding.stageId ||
        item.revision !== row.revision || item.taskId !== row.task_id || operationDigest(item) !== row.digest)
      throw new AdmissionError("STAGE_HANDOFF_CORRUPT","历史交接依据无法核对。");
    result.push(item);
  }
  return result;
}
export function appendHandoff(db: DatabaseSync, record: HandoffRecord) {
  db.exec(`CREATE TABLE IF NOT EXISTS stage_handoffs(
    sequence INTEGER PRIMARY KEY, plan_id TEXT NOT NULL, revision INTEGER NOT NULL, draft_id TEXT NOT NULL,
    task_id TEXT NOT NULL, digest TEXT NOT NULL UNIQUE, body TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS stage_handoff_history ON stage_handoffs(plan_id,draft_id,sequence);
    CREATE INDEX IF NOT EXISTS stage_handoff_source ON stage_handoffs(task_id)`);
  const old = db.prepare(`SELECT 1 FROM stage_handoffs WHERE task_id=? AND
    (plan_id<>? OR draft_id<>? OR json_extract(body,'$.inputDigest') IS NOT ?) LIMIT 1`)
    .get(record.taskId,record.planId,record.draftId,record.inputDigest);
  if (old) return false;
  db.prepare(`INSERT INTO stage_handoffs(plan_id,revision,draft_id,task_id,digest,body)
    VALUES(?,?,?,?,?,?)`).run(record.planId,record.revision,record.draftId,record.taskId,operationDigest(record),JSON.stringify(record));
  return true;
}
