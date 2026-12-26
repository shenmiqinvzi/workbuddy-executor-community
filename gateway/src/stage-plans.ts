import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";
import { AdmissionError } from "./collaboration.js";
import { operationDigest } from "./operation-admission.js";
import { WorkflowVersions, type WorkflowOrigin } from "./workflow-versions.js";
import { appendHandoff, handoffSnapshot, readHandoffs, type HandoffRecord } from "./stage-handoff-store.js";
import { validateStagePlan, type StagePlanInput, type StageIssue, type Stage } from "./stage-plan-validation.js";

// A plan is an editable proposal. It has no model, operation, session or authorization.
// Immutable revisions live separately from both the task ledger and legacy master summaries.
export type StagePlan = Omit<StagePlanInput, "expectedRevision"> & {
  schemaVersion: "stage-plan/1";
  projectId: string;
  revision: number;
  createdAt: string;
  updatedAt: string;
  workflowOrigin?: WorkflowOrigin;
  bindings: StageDraftBinding[];
};
type StageDraftBinding = {stageId: string; draftId: string; taskId: string | null; evidenceFormat?: 2};
type Problem = { ok: false; issues: StageIssue[] };
export type PlanResult = { ok: true; plan: StagePlan } | Problem;
type Row = { id: string; revision: number; digest: string; body: string };
const identifier = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export const stagePlanFile = (dbFile: string) => path.resolve(dbFile) + ".stages.sqlite";
function issue(code: string, field: string, message: string, stageId: string | null = null): Problem {
  return { ok: false, issues: [{code, field, stageId, message}] };
}
const stale = () => issue("STAGE_REVISION_CONFLICT", "expectedRevision", "已保存的版本有变化。请保留本次编辑，重新读取并核对差异。");
function unavailable(): never {
  throw new AdmissionError("STAGE_STORE_UNAVAILABLE", "阶段计划库无法读取或校验，请检查本机数据目录。");
}

// Saving a local plan must not create a directory, a database or even a
// SQLite sidecar inside the project. Check existing ancestors before mkdir.
function safeLocation(file: string, workspace?: string) {
  try {
    if (workspace) {
      const location = path.relative(workspace,file);
      if (location !== ".." && !location.startsWith(".." + path.sep) && !path.isAbsolute(location)) return false;
    }
    let parent = path.dirname(file);
    while (!fs.lstatSync(parent,{throwIfNoEntry:false})) {
      if (parent === path.dirname(parent)) return false;
      parent = path.dirname(parent);
    }
    // A runner may spell TEMP with an 8.3 alias or different case. Inspect
    // every existing component before resolving that spelling, so an alias
    // cannot hide a junction above an ordinary (possibly existing) child.
    for (let cursor = parent;; cursor = path.dirname(cursor)) {
      const stat = fs.lstatSync(cursor);
      if (!stat.isDirectory() || stat.isSymbolicLink()) return false;
      if (cursor === path.dirname(cursor)) break;
    }
    const resolved = fs.realpathSync.native(parent);
    if (process.platform !== "win32" && resolved !== parent) return false;
    if (workspace) {
      // Preserve missing suffixes so the check runs before creating a parent.
      const target = path.join(resolved, path.relative(parent,file));
      const relative = path.relative(workspace,target);
      if (relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative)) return false;
    }
    return ["","-wal","-shm","-journal"].every(suffix => {
      const entry = fs.lstatSync(file+suffix,{throwIfNoEntry:false});
      return !entry || (entry.isFile() && !entry.isSymbolicLink() && entry.nlink === 1);
    });
  } catch { return false; }
}
const badLocation = () => issue("STAGE_LOCATION","workspace","阶段计划库须位于项目外且不能经过链接，请核对本机数据目录。");
function open(file: string, write: boolean, workspace?: string) {
  if (!safeLocation(file,workspace)) return unavailable();
  if (!write && !fs.existsSync(file)) return null;
  if (write) {
    fs.mkdirSync(path.dirname(file), {recursive:true,mode:0o700});
    if (!safeLocation(file,workspace)) return unavailable();
  }
  const db = new DatabaseSync(file, {readOnly: !write});
  try {
    db.exec("PRAGMA busy_timeout=5000; PRAGMA trusted_schema=OFF");
    if (write) db.exec(`CREATE TABLE IF NOT EXISTS stage_plans(
      id TEXT NOT NULL, revision INTEGER NOT NULL, digest TEXT NOT NULL, body TEXT NOT NULL,
      PRIMARY KEY(id,revision))`);
    return db;
  } catch { db.close(); return unavailable(); }
}
function read(row: Row): StagePlan {
  const plan: StagePlan = JSON.parse(row.body);
  if (plan.schemaVersion !== "stage-plan/1" || plan.id !== row.id || plan.revision !== row.revision ||
      !Array.isArray(plan.stages) || !Array.isArray(plan.bindings) || plan.bindings.length !== plan.stages.length ||
      plan.bindings.some(binding => !binding || (binding.evidenceFormat !== undefined && binding.evidenceFormat !== 2)) ||
      operationDigest(plan) !== row.digest) return unavailable();
  return plan;
}
function lookup(db: DatabaseSync | null, id: string, revision?: number) {
  if (!db) return null;
  const row = (revision === undefined
    ? db.prepare("SELECT * FROM stage_plans WHERE id=? ORDER BY revision DESC LIMIT 1").get(id)
    : db.prepare("SELECT * FROM stage_plans WHERE id=? AND revision=?").get(id,revision)) as Row | undefined;
  return row ? read(row) : null;
}
function identities(input: StagePlanInput, projectId: string, current: StagePlan | null) {
  const byId = new Map(input.stages.map(s => [s.id,s]));
  const memo = new Map<string,StageDraftBinding>();
  // The graph is acyclic after validation. Reordering rows is presentation only.
  // Replacing any input changes every consuming draft, even on a diamond path.
  function draft(stage: Stage): StageDraftBinding {
    const seen = memo.get(stage.id);
    if (seen) return seen;
    const parents = stage.dependencies.map(d => draft(byId.get(d.stageId)!).draftId);
    const old = current?.stages.find(s => s.id === stage.id);
    const prior = current?.bindings.find(b => b.stageId === stage.id);
    const same = current && prior && current.objective === input.objective && current.workspace === input.workspace &&
      old && operationDigest(stage) === operationDigest(old) && stage.dependencies.every((d,i) =>
        current.bindings.find(b => b.stageId === d.stageId)?.draftId === parents[i]);
    // The text enters the dispatched contract. Reusing a draft must keep the
    // same format so existing sends and their handoffs can still be verified.
    const evidenceFormat = same ? prior.evidenceFormat : parents.length ? 2 as const : undefined;
    const draftId = same ? prior.draftId :
      "draft-" + operationDigest([input.id, projectId, input.expectedRevision, stage, parents, input.objective,
        ...(evidenceFormat ? [evidenceFormat] : [])]);
    const binding: StageDraftBinding = {stageId:stage.id,draftId,taskId:null,
      ...(evidenceFormat ? {evidenceFormat} : {})};
    memo.set(stage.id,binding);
    return binding;
  }
  return input.stages.map(draft);
}

export class StagePlans {
  readonly file: string;
  readonly workflows = new WorkflowVersions((write,run)=>this.use(write,run));
  constructor(dbFile: string, readonly maxAttempts: number, private readonly clock: () => number = Date.now) {
    this.file = stagePlanFile(dbFile);
  }
  private use<T>(write: boolean, run: (db: DatabaseSync | null) => T, workspace?: string): T {
    let db: DatabaseSync | null = null;
    try {
      db = open(this.file,write,workspace);
      if (write) db!.exec("BEGIN IMMEDIATE");
      const result = run(db);
      if (write) db!.exec("COMMIT");
      return result;
    } catch { return unavailable(); }
    finally { db?.close(); } // An uncommitted transaction is rolled back on close.
  }
  list() {
    return this.use(false, db => {
      if (!db) return [];
      const rows = db.prepare(`SELECT p.* FROM stage_plans p JOIN
        (SELECT id, max(revision) AS revision FROM stage_plans GROUP BY id) USING(id, revision)`).iterate();
      const records = [];
      for (const row of rows) {
        const {id,title,revision,projectId,updatedAt,stages} = read(row as Row);
        records.push({id,title,revision,projectId,updatedAt,stageCount:stages.length});
      }
      return records.sort((a,b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id));
    });
  }
  get(id: string, revision?: number) {
    if (typeof id !== "string" || !identifier.test(id) ||
        (revision !== undefined && (!Number.isSafeInteger(revision) || revision < 1))) return null;
    return this.use(false, db => lookup(db,id,revision));
  }
  private next(input: StagePlanInput, projectId: string, current: StagePlan | null, origin?:WorkflowOrigin): PlanResult {
    const {expectedRevision,...terms} = input;
    if ((current?.revision ?? null) !== expectedRevision) return stale();
    if (current && current.projectId !== projectId)
      return issue("STAGE_PROJECT_CHANGED", "workspace", "原项目目录身份已变化，请重新选择项目。");
    const now = new Date(this.clock()).toISOString();
    const source = current ? current.workflowOrigin && {...current.workflowOrigin,edited:true as const} : origin;
    return {ok:true, plan:{...structuredClone(terms),schemaVersion:"stage-plan/1", projectId,
      ...(source ? {workflowOrigin:structuredClone(source)} : {}),
      revision:(expectedRevision ?? 0)+1, createdAt:current?.createdAt ?? now, updatedAt:now,
      bindings: identities(input,projectId,current)}};
  }
  preview(value: unknown, origin?:WorkflowOrigin): PlanResult {
    const v = validateStagePlan(value, this.maxAttempts);
    if (!v.ok) return v;
    if (!safeLocation(this.file,v.input.workspace)) return badLocation();
    return this.next(v.input,v.projectId,this.get(v.input.id),origin);
  }
  save(value: unknown, reviewed?: StagePlan): PlanResult {
    const initial = validateStagePlan(value,this.maxAttempts);
    if (!initial.ok) return initial;
    if (!safeLocation(this.file,initial.input.workspace)) return badLocation();
    if (reviewed && reviewed.projectId !== initial.projectId)
      return issue("STAGE_PROJECT_CHANGED","workspace","预览后目录身份已变化，请重新选择。");
    return this.use(true, db => {
      // Another process may have won the write lock while this client waited.
      const v = validateStagePlan(value,this.maxAttempts);
      if (!v.ok) return v;
      if (initial.projectId !== v.projectId || (reviewed && v.projectId !== reviewed.projectId))
        return issue("STAGE_PROJECT_CHANGED","workspace","预览后目录身份已变化，请重新选择。");
      const result = this.next(v.input,v.projectId,lookup(db,v.input.id),reviewed?.workflowOrigin);
      if (!result.ok) return result;
      const {plan} = result;
      if (reviewed && operationDigest({...plan,updatedAt:reviewed.updatedAt,createdAt:reviewed.createdAt}) !== operationDigest(reviewed))
        return stale();
      db!.prepare("INSERT INTO stage_plans(id,revision,digest,body) VALUES (?,?,?,?)")
        .run(plan.id,plan.revision,operationDigest(plan),JSON.stringify(plan));
      return result;
    },initial.input.workspace);
  }
  records(plan: StagePlan) {
    return this.use(false,db => readHandoffs(db,plan));
  }
  detail(id: string, revision?: number) {
    return this.use(false,db => {
      const plan = lookup(db,id,revision);
      return plan ? {plan,handoffs:readHandoffs(db,plan).map(handoffSnapshot)} : null;
    });
  }
  saveHandoff(plan: StagePlan, before: HandoffRecord[], record: HandoffRecord) {
    if (!safeLocation(this.file,plan.workspace)) return badLocation();
    return this.use(true,db => {
      const latest = lookup(db,plan.id);
      if (!latest || operationDigest(latest) !== operationDigest(plan) ||
          operationDigest(readHandoffs(db,latest)) !== operationDigest(before)) return stale();
      if (!appendHandoff(db!,record))
        return issue("STAGE_TASK_REUSED","taskId","该任务已绑定其他阶段草稿，请检查原始交接。",record.stageId);
      return {ok:true as const,handoff:handoffSnapshot(record)};
    },plan.workspace);
  }
  draft(id: string, revision: number, stageId: string) {
    const plan = this.get(id);
    if (!plan || revision !== plan.revision) return stale();
    const stage = plan.stages.find(s => s.id === stageId);
    const binding = plan.bindings.find(b => b.stageId === stageId);
    if (!stage || !binding) return issue("STAGE_UNKNOWN","stageId","此版本中没有指定阶段。");
    const input = editStagePlan(plan);
    const verified = validateStagePlan(input, this.maxAttempts);
    if (!verified.ok) return verified;
    if (verified.projectId !== plan.projectId)
      return issue("STAGE_PROJECT_CHANGED","workspace","原项目已被替换，请重新核对项目。");
    if (stage.dependencies.length)
      return issue("STAGE_WAITING","dependencies","前置阶段的交接依据尚未核对。",stage.id);
    return {ok:true as const,draft:{planId:id,revision,stageId,draftId:binding.draftId,
      ...workflowTask(plan,stageId),
      workspace:plan.workspace,projectId:plan.projectId,title:stage.role,objective:stage.objective,scope:stage.scope,
      requiredChecks:stage.requiredChecks,timeoutSeconds:stage.timeoutSeconds,maxAttempts:stage.maxAttempts,
      deliverables:stage.deliverables,deliveryConditions:stage.deliveryConditions}};
  }
}
// A manually amended plan keeps provenance but its edited terms need new task identities.
export function workflowTask(plan:StagePlan,stageId:string) {
  const origin = plan.workflowOrigin;
  if (!origin || origin.edited) return {};
  const task = origin.tasks.find(t=>t.stageId===stageId);
  if (!task?.taskId) return unavailable();
  return {taskId:task.taskId};
}
export function editStagePlan({id,title,objective,workspace,revision,stages}:StagePlan): StagePlanInput {
  return {id,title,objective,workspace,expectedRevision:revision,stages:structuredClone(stages)};
}
