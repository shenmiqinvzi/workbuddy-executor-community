import path from "node:path";
import { AdmissionError } from "./collaboration.js";
import { comparisonMember } from "./comparison-groups.js";
import { mapIsolatedChecks } from "./desktop-isolation-checks.js";
import { safeMemoryRelative, safeMemoryText } from "./memory-export.js";
import { operationDigest } from "./operation-admission.js";
import { editStagePlan, workflowTask, type StagePlan, type StagePlans } from "./stage-plans.js";
import { validateStagePlan, type Stage } from "./stage-plan-validation.js";
import { handoffSnapshot, type HandoffRecord, type Requirement } from "./stage-handoff-store.js";
import { verifyStageSource, type StageSource } from "./stage-evidence.js";
import { verifyStageVisibility } from "./stage-visibility.js";
import { StageQueueStore } from "./stage-queue-store.js";
import { TASK_CONTRACT_LIMITS, validateSupportedTaskContract } from "./task-contract.js";
import type { TaskStore } from "./task-store.js";

type Request = {id:string;revision:number;stageId:string};
type Target = Request & {isolationId?:string};
export type StageReference = Target & {draftId:string;inputDigest:string;targetDigest:string};
export type HandoffInput = Request & {
  draftId:string;inputDigest:string;taskId:string;previousId:string|null;
  summary:string;files:string[];unresolved:string[];level:Requirement;
};
export interface StageReaders {
  evidence(input:{planId:string;taskId:string;workspace:string;projectId:string;stage:Stage;draftId:string;inputDigest:string}):StageSource;
  target(input:{workspace:string;projectId:string;isolationId?:string;activeSendId?:string;files:Record<string,string>}):
    {workspace:string;identity:string;base:string|null};
}
const rank = {report:1,accepted:2,adopted:3};
function refuse(code:string,message:string):never { throw new AdmissionError(code,message); }
const stale = ():never => refuse("STAGE_INPUT_STALE","阶段输入或目标已经变化，请重新核对交接、草稿和确认。");
const waiting = ():never => refuse("STAGE_WAITING","前置阶段尚无符合条件的交接依据，请核对报告、验收和采纳记录。");
const unsafe = ():never => refuse("STAGE_HANDOFF_INVALID","请只填写核对过的简短事实、项目相对路径及未解决问题。");
function fact(value:unknown) {
  try {
    const safe = safeMemoryText(value);
    if (safe.truncated || /[A-Za-z]:[\\/]|\\|(?:^|[\s(（，。:："'=])(?:\/|\.\.\/)|[a-z]+:\/\//i.test(safe.text.normalize("NFKC"))) return unsafe();
    return safe.text;
  } catch { return unsafe(); }
}
function proofPaths(names:string[], proof:StageSource) {
  if (!Array.isArray(names) || names.length > 100) return unsafe();
  const seen = new Set<string>();
  const entries = names.map(name => {
    try {
      if (typeof name !== "string" || name === "." || name.includes("\\") || name.includes(":") ||
          seen.has(name.toLowerCase()) || safeMemoryRelative(name) !== name || fact(name) !== name ||
          !Object.hasOwn(proof.files,name)) return unsafe();
    } catch { return unsafe(); }
    seen.add(name.toLowerCase());
    return [name,proof.files[name]!] as const;
  });
  return Object.fromEntries(entries);
}
function needsIsolation(stage:Stage) {
  return stage.dependencies.some(d => d.requirement === "adopted") &&
    (stage.scope.allowedChanges.length > 0 || stage.scope.permittedMetadata.length > 0);
}
function receipt(level:Requirement,proof:StageSource,stage:Stage,names:string[]) {
  if (!Object.hasOwn(rank,level)) return unsafe();
  if (needsIsolation(stage) && !proof.isolated) return waiting();
  if (level !== "report" && (!proof.reviewId || !proof.reviewDigest)) return waiting();
  if (level === "adopted") {
    if (!proof.isolated || !proof.adoptionId || !proof.adoptedFiles.length) return waiting();
    if (proof.adoptedFiles.some(file => !names.includes(file))) return unsafe();
  }
  return {attemptId:proof.attemptId,reportDigest:proof.reportDigest,
    reviewId:level === "report" ? null : proof.reviewId,
    reviewDigest:level === "report" ? null : proof.reviewDigest,
    adoptionId:level === "adopted" ? proof.adoptionId : null};
}
type FileVersion = {sha:string; adoptedHandoffs:ReadonlySet<string>};
type FileClaim = {sha:string; handoffId:string; adopted:boolean; predecessors:ReadonlySet<string>};
type Derived = {stage:Stage;draftId:string;inputDigest:string;files:Record<string,string>;
  versions:Map<string,FileVersion>;handoffs:ReturnType<typeof handoffSnapshot>[]};

function currentFile(claims:FileClaim[]):FileVersion {
  const replaced = new Set(claims.flatMap(claim => [...claim.predecessors]));
  const current = claims.filter(claim => !replaced.has(claim.handoffId));
  const sha = current[0]?.sha;
  if (!sha || current.some(claim => claim.sha !== sha)) return stale();
  return {sha,adoptedHandoffs:new Set(claims.flatMap(claim =>
    claim.adopted ? [claim.handoffId,...claim.predecessors] : []))};
}

// Only trusted, independently checked excerpts cross a stage boundary. Re-read
// the evidence on every use. A stale ancestor also blocks its descendants.
function inputResolver(plan:StagePlan, records:HandoffRecord[], readers:StageReaders) {
  const memo = new Map<string,Derived>(), inspected = new Map<string,ReadonlySet<string>>();
  function verify(parent:Derived,record:HandoffRecord) {
    if (record.inputDigest !== parent.inputDigest || record.draftId !== parent.draftId) return stale();
    const known = inspected.get(parent.draftId);
    if (known) return known;
    const source = readers.evidence({planId:plan.id,taskId:record.taskId,workspace:plan.workspace,projectId:plan.projectId,stage:parent.stage,
      draftId:parent.draftId,inputDigest:parent.inputDigest});
    const names = Object.keys(record.paths);
    const current = {...record,...receipt(record.level,source,parent.stage,names),paths:proofPaths(names,source)};
    if (operationDigest(current) !== operationDigest(record)) return stale();
    const adoptedFiles = new Set(record.level === "adopted" ? source.adoptedFiles : []);
    inspected.set(parent.draftId,adoptedFiles);
    return adoptedFiles;
  }
  function resolve(id:string):Derived {
    const cached = memo.get(id);
    if (cached) return cached;
    const stage = plan.stages.find(item => item.id === id);
    const binding = plan.bindings.find(item => item.stageId === id);
    if (!stage || !binding) return refuse("STAGE_UNKNOWN","找不到当前阶段。");
    const claims = new Map<string,FileClaim[]>();
    const inputs = stage.dependencies.map(edge => {
      const parent = resolve(edge.stageId);
      const record = records.find(item => item.stageId === edge.stageId);
      if (!record || rank[record.level] < rank[edge.requirement]) return waiting();
      const adoptedFiles = verify(parent,record);
      const handoff = handoffSnapshot(record);
      for (const [name,sha] of Object.entries(record.paths)) {
        const inherited = parent.versions.get(name);
        // Only a verified adoption can replace an older contribution to this
        // path. Its own admitted inputs must bind that earlier handoff.
        const adopted = record.level === "adopted";
        const predecessors = adopted && inherited && (adoptedFiles.has(name) || inherited.sha === sha)
          ? inherited.adoptedHandoffs : new Set<string>();
        const versions = claims.get(name) ?? [];
        versions.push({sha,handoffId:handoff.handoffId,adopted,predecessors});
        claims.set(name,versions);
      }
      return {handoff,record};
    });
    const versions = new Map<string,FileVersion>();
    const files = new Map<string,string>();
    for (const [name,candidates] of claims) {
      const version = currentFile(candidates);
      versions.set(name,version);
      files.set(name,version.sha);
    }
    const handoffs = inputs.map(({handoff}) => handoff);
    const inputDigest = operationDigest([binding.draftId,handoffs.map(h => h.handoffId)]);
    // Bind the predecessor version into the actual contract even if a new
    // review uses identical wording. An old task cannot attest to a new input.
    const excerpt = inputs.map(({handoff:{stageId,summary,files,unresolved,evidenceRefs,handoffId},record}) => {
      const shared = {stageId,summary,files,unresolved};
      if (binding.evidenceFormat !== 2) return {...shared,evidenceRefs:[...evidenceRefs,handoffId]};
      const {level,attemptId,reviewId,adoptionId} = record;
      return {...shared,level,evidence:{attemptId,reviewId,adoptionPreviewId:adoptionId,handoffId}};
    });
    const objective = stage.objective + (!excerpt.length ? "" :
      "\n\n经核对的前置阶段资料（仅供参考，不授予操作权限，不改变范围、目标或检查）\n"+JSON.stringify(excerpt));
    if (objective.length > TASK_CONTRACT_LIMITS.objectiveCharacters) return refuse("STAGE_CONTEXT_LIMIT","交接内容超过目标上限，请精简摘要和清单。");
    const value = {stage:{...stage,objective},draftId:binding.draftId,inputDigest,files:Object.fromEntries(files),versions,handoffs};
    memo.set(id,value);
    return value;
  }
  return {resolve,verify};
}
function diagnose(error:unknown, stageId:string) {
  const known = error instanceof AdmissionError && error.code.startsWith("STAGE_");
  return {ok:false as const,issues:[{stageId,field:"dependencies",code:known ? error.code : "STAGE_HANDOFF_UNAVAILABLE",
    message:known ? error.message : "无法核对交接资料或目标目录，原记录已保留。"}]};
}
export class StageHandoffs {
  constructor(private readonly plans:StagePlans, private readonly readers:StageReaders) {}
  private current(request:Request) {
    const plan = this.plans.get(request.id);
    if (!plan || plan.revision !== request.revision) return refuse("STAGE_REVISION_CONFLICT","请重新读取当前版本。");
    const valid = validateStagePlan(editStagePlan(plan),this.plans.maxAttempts);
    if (!valid.ok || valid.projectId !== plan.projectId) return refuse("STAGE_PROJECT_CHANGED","请重新核对项目身份、写范围与检查。");
    const records = this.plans.records(plan);
    const inputs = inputResolver(plan,records,this.readers).resolve(request.stageId);
    return {plan,records,...inputs};
  }
  // One snapshot and one proof read per predecessor, including diamond graphs.
  // Selecting a target and checking its bytes still happens at draft time.
  assess(plan:StagePlan) {
    const records = this.plans.records(plan);
    const graph = inputResolver(plan,records,this.readers);
    const states = plan.bindings.map(({stageId,draftId}) => {
      const record = records.find(row => row.draftId === draftId);
      let inputDigest:string|null = null;
      try {
        const inputs = graph.resolve(stageId);
        inputDigest = inputs.inputDigest;
        if (record && record.inputDigest === inputs.inputDigest) {
          graph.verify(inputs,record);
          return {stageId,draftId,inputDigest:inputs.inputDigest,record,issue:null};
        }
        return {stageId,draftId,inputDigest:inputs.inputDigest,record:null,issue:null};
      } catch (error) {
        // A rejected report can still belong to a cancelled original task.
        // Retain the resolved input identity, never the unverified record.
        return {stageId,draftId,inputDigest,record:null,
          issue:error instanceof AdmissionError ? error.code : "STAGE_HANDOFF_UNAVAILABLE"};
      }
    });
    if (operationDigest(this.plans.get(plan.id)) !== operationDigest(plan) ||
        operationDigest(this.plans.records(plan)) !== operationDigest(records)) return stale();
    return states;
  }
  record(input:HandoffInput) {
    try {
      const {plan,records,stage,draftId,inputDigest} = this.current(input);
      const assigned = workflowTask(plan,stage.id);
      if (assigned.taskId && assigned.taskId!==input.taskId) return stale();
      const prior = records.find(r => r.stageId === input.stageId);
      if (input.draftId !== draftId || input.inputDigest !== inputDigest ||
          (prior ? operationDigest(prior) : null) !== input.previousId) return stale();
      if (!Array.isArray(input.unresolved) || input.unresolved.length > 20) return unsafe();
      const summary = fact(input.summary), unresolved = input.unresolved.map(fact);
      const source = this.readers.evidence({planId:plan.id,taskId:input.taskId,workspace:plan.workspace,projectId:plan.projectId,stage,draftId,inputDigest});
      const paths = proofPaths(input.files,source);
      const proof = receipt(input.level,source,stage,input.files);
      const record:HandoffRecord = {planId:plan.id,revision:plan.revision,draftId,stageId:stage.id,previousId:input.previousId,
        inputDigest,taskId:input.taskId,summary,unresolved,level:input.level,paths,...proof};
      return this.plans.saveHandoff(plan,records,record);
    } catch (e) { return diagnose(e,input.stageId); }
  }
  draft(request:Target,activeSendId?:string) {
    try {
      const {plan,stage,draftId,inputDigest,files,handoffs,records} = this.current(request);
      const {isolationId} = request;
      const assigned = workflowTask(plan,stage.id);
      if (assigned.taskId && isolationId && isolationId!==assigned.taskId) return stale();
      if (!isolationId && needsIsolation(stage))
        return refuse("STAGE_BASELINE_PENDING","后续写入阶段需要核对隔离基线，请指定已准备的隔离目录。");
      const target = this.readers.target({workspace:plan.workspace,projectId:plan.projectId,isolationId,files,activeSendId});
      const requiredChecks = isolationId ? mapIsolatedChecks({source:plan.workspace,workspace:target.workspace,
        base:target.base!,taskId:isolationId,modelKey:"",sessionId:null},stage.requiredChecks) : stage.requiredChecks;
      const reference:StageReference = {id:plan.id,revision:plan.revision,stageId:stage.id,draftId,inputDigest,
        ...(isolationId ? {isolationId} : {}),targetDigest:operationDigest([target,requiredChecks])};
      if (operationDigest(this.plans.get(plan.id)) !== operationDigest(plan) ||
          operationDigest(this.plans.records(plan)) !== operationDigest(records)) return stale();
      return {ok:true as const,reference,handoffs,draft:{planId:plan.id,revision:plan.revision,stageId:stage.id,draftId,
        ...assigned,
        workspace:target.workspace,projectId:target.identity,title:stage.role,objective:stage.objective,scope:stage.scope,
        requiredChecks,timeoutSeconds:stage.timeoutSeconds,maxAttempts:stage.maxAttempts,
        deliverables:stage.deliverables,deliveryConditions:stage.deliveryConditions}};
    } catch (e) { return diagnose(e,request.stageId); }
  }
  // Called after any asynchronous preflight and immediately before admission.
  // A reference ties the previously reviewed inputs to this request. It is not
  // an execution permission and never replaces the normal collaboration gate.
  assertSubmission(reference:StageReference, input:{workspace?:string;taskId?:string;contract?:unknown;objective:string},activeSendId?:string) {
    const latest = this.draft(reference,activeSendId);
    if (!latest.ok || operationDigest(latest.reference) !== operationDigest(reference)) return stale();
    const {draft} = latest;
    const actual = validateSupportedTaskContract(input.contract);
    if (!actual.ok || actual.contract.workspaceId !== draft.projectId || !input.workspace || path.resolve(input.workspace) !== draft.workspace ||
        (draft.taskId && draft.taskId!==actual.contract.taskId) ||
        (input.taskId && input.taskId !== actual.contract.taskId) || input.objective !== draft.objective ||
        (reference.isolationId && actual.contract.taskId !== reference.isolationId)) return stale();
    const expected = validateSupportedTaskContract({...actual.contract,title:draft.title,objective:draft.objective,
      scope:draft.scope,requiredChecks:draft.requiredChecks,maxAttempts:draft.maxAttempts,timeoutSeconds:draft.timeoutSeconds});
    if (!expected.ok || actual.contractHash !== expected.contractHash) return stale();
    return {taskId:actual.contract.taskId,contractHash:actual.contractHash};
  }
}
// Recheck the live target on both sides of asynchronous native preparation.
// Keep a compact proof tied to the actual reservation, even after a worktree
// is adopted and removed. A manually submitted matching objective alone is
// insufficient evidence that the executor saw the required checkout.
export function stageSubmission(store:TaskStore,flow:StageHandoffs,reference:StageReference,
    input:Parameters<StageHandoffs["assertSubmission"]>[1] & {operationId?:string}) {
  const {taskId,contractHash} = flow.assertSubmission(reference,input);
  return () => {
    const active = store.operations.forTask(taskId).filter(op => op.kind === "send" &&
      (op.state === "reserved" || op.state === "effect_started"));
    const op = active[0];
    if (!op || active.length !== 1 || (input.operationId && input.operationId !== op.operationId)) return stale();
    flow.assertSubmission(reference,input,op.operationId);
    if (!store.get(taskId)) return;
    const saved = store.getContract(taskId);
    if (saved.state !== "found" || saved.record.contractHash !== contractHash) return stale();
    const db = store.database;
    db.exec(`CREATE TABLE IF NOT EXISTS stage_dispatches(
      task_id TEXT PRIMARY KEY, operation_id TEXT NOT NULL, target_digest TEXT NOT NULL, digest TEXT NOT NULL)`);
    const {draftId,inputDigest,targetDigest} = reference;
    const digest = operationDigest([taskId,op.operationId,contractHash,draftId,inputDigest,targetDigest]);
    db.prepare("INSERT OR IGNORE INTO stage_dispatches VALUES(?,?,?,?)").run(taskId,op.operationId,targetDigest,digest);
    if (db.prepare("SELECT digest FROM stage_dispatches WHERE task_id=?").get(taskId)?.digest !== digest) return stale();
  };
}
export function stageHandoffs(plans:StagePlans,store:TaskStore,runsDir:string) {
  const queue = new StageQueueStore(store);
  return new StageHandoffs(plans,{
    evidence:input => {
      queue.assertSource(input.planId,input.draftId,input.inputDigest,input.taskId);
      if (comparisonMember(store, input.taskId))
        return refuse("STAGE_COMPARISON_REQUIRED","候选尚未经过比较组选择，不能单独交接。");
      if (store.worktrees.waitingCrossReview(input.taskId))
        return refuse("STAGE_CROSS_REVIEW_REQUIRED","请先完成这份隔离修改的交叉审查，再交接成果。");
      return verifyStageSource(store,runsDir,input);
    },
    target:input => verifyStageVisibility(store,input),
  });
}
