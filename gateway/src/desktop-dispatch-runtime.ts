import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import type { Config } from "./config.js";
import { DISPATCH_HEARTBEAT_MS } from "./dispatch-settlement.js";
import { AdmissionError, defaultModelPolicy, type ModelPolicy } from "./collaboration.js";
import { checkDesktopDraft } from "./desktop-isolation-checks.js";
import { readOnlyDesktopEndpoint, readOnlyWorkbuddyCatalog, WorkbuddyBridgeUnavailable } from "./read-only-catalog.js";
import { DshClient } from "./dsh-client.js";
import { NativeDesktopRpcTrigger, nativeModelPolicy } from "./native-desktop-trigger.js";
import { TaskStore } from "./task-store.js";
import { TaskCoordinator } from "./coordinator.js";
import { WorkBuddyClient } from "./workbuddy-client.js";
import { TaskApplicationService } from "./task-application-service.js";
import { configuredDshCoordinator } from "./dsh-runtime.js";
import { runsDirectory } from "./run-journal.js";
import { DesktopDispatchSession, desktopCapabilityId, desktopWorkspace, normalizedDesktopCatalog, type DesktopCatalogSource, type DesktopDraft } from "./desktop-dispatch.js";
import { verifyDraftObservation } from "./dispatch-preflight.js";
import { DesktopProjectStore } from "./desktop-projects.js";
import { DesktopMemory } from "./desktop-memory.js";
import { StagePlans } from "./stage-plans.js";
import { DesktopStagePlans } from "./desktop-stage-plans.js";
import { DesktopDispatchJournal } from "./desktop-dispatch-journal.js";
import { collaborationTermsHash } from "./task-contract.js";

const sha = (value: unknown) => crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");
const gateway = fileURLToPath(new URL("..", import.meta.url));
export function assertDesktopDispatchDatabase(config: Config): void {
  const db = new DatabaseSync(config.dbFile, { readOnly: true });
  try {
    const tables = new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map(row=>row.name));
    const columns = new Set(db.prepare("PRAGMA table_info(tasks)").all().map(row=>row.name));
    if (!columns.has("revision") || ["task_contracts","collaboration_plans","task_operations","workspace_scope_baselines","task_review_records"].some(name=>!tables.has(name))) throw new AdmissionError("GATEWAY_UPGRADE_REQUIRED","当前任务库尚未通过新版网关部署核验，不能从桌面入口迁移或派工。");
  } finally { db.close(); }
}
function policy(config: Config): ModelPolicy {
  const db = new DatabaseSync(config.dbFile,{readOnly:true});
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='collaboration_policy'").get()) return defaultModelPolicy(config.maxTaskAttempts??3);
    const row = db.prepare("SELECT body_json,digest FROM collaboration_policy WHERE id=1").get();
    if (!row) return defaultModelPolicy(config.maxTaskAttempts??3);
    const value = JSON.parse(String(row.body_json));
    if (sha(value)!==row.digest) throw new AdmissionError("CONTRACT_INTEGRITY","当前模型政策无法核实。");
    return value;
  } finally { db.close(); }
}
/** Same bound the catalog admission check applies; keeping the source inside it keeps the page usable. */
const SESSION_CATALOG_LIMIT = 200;
type WorkbuddyCatalogReader = (config: Config) => Promise<{ models?: Array<{ id: string; credits?: unknown }> }>;
export type CatalogReaders = { workbuddy: WorkbuddyCatalogReader; dsh: (registry?: string, host?: string) => Pick<DshClient, "resolveHostId" | "models" | "sessions"> };
/**
 * R1 — readers for observation-only callers. WorkBuddy is read through the non-launching catalog
 * read, so an unarmed evaluation or a workbench probe cannot start, restart or reconfigure the
 * native client just to look at it.
 */
export function readOnlyCatalogReaders(overrides: Partial<CatalogReaders> = {}): CatalogReaders {
  return { workbuddy: readOnlyWorkbuddyCatalog, dsh: (registry, host) => new DshClient(registry, host), ...overrides };
}
// The first refresh after WorkBuddy restarts may need a new in-memory bridge.
// Use a fresh trigger so the read-only probe's existing socket cannot skip
// initialization. Recheck the registered process and renderer, never auto-launch.
async function connectRunningWorkbuddy(config: Config) {
  const { bound, cdpPort } = readOnlyDesktopEndpoint(config);
  const trigger = new NativeDesktopRpcTrigger(bound, cdpPort, false);
  try { return await trigger.listModels(); }
  finally { trigger.close(); }
}
export async function desktopModelCatalog(config: Config, env: NodeJS.ProcessEnv = process.env,
  readers: CatalogReaders = readOnlyCatalogReaders(), preferredSessionIds: readonly string[] = [],
  mode: "read" | "refresh" = "read"): Promise<DesktopCatalogSource> {
  const pinned = nativeModelPolicy(env);
  const source: DesktopCatalogSource = {models:[],sessions:[],policy:policy(config),requiredFreeModel:pinned.model||null,requireZeroRate:pinned.requireZeroRate,dispatchEnabled:env.WORKBUDDY_DESKTOP_DISPATCH_ENABLED==="1",errors:[],diagnostics:[]};
  const diagnostic=(origin:"workbuddy"|"dsh",code:string,message:string)=>{source.diagnostics!.push({source:origin,code,message});source.errors.push(message);};
  if (source.dispatchEnabled) try { assertDesktopDispatchDatabase(config); } catch { source.dispatchEnabled=false;source.errors.push("现有网关需先完成部署核验；当前仅可准备任务。"); }
  // Sequential on purpose: the WorkBuddy read probes the native CDP port with a four
  // second budget, and a concurrent DSH history read (hundreds of sessions) starves it
  // into a timeout that would report the whole native source as unavailable.
  const settle = async (read: () => Promise<void>): Promise<PromiseSettledResult<void>> => {
    try { await read(); return { status: "fulfilled", value: undefined }; } catch (reason) { return { status: "rejected", reason }; }
  };
  const readWorkbuddy = async () => {
      let result: Awaited<ReturnType<WorkbuddyCatalogReader>>;
      try { result = await readers.workbuddy(config); }
      catch (error) {
        if (mode !== "refresh" || !source.dispatchEnabled || !(error instanceof WorkbuddyBridgeUnavailable)) throw error;
        result = await connectRunningWorkbuddy(config);
      }
      if (!Array.isArray(result?.models)) throw new Error("invalid catalog");
      for(const model of result.models) if(model&&typeof model.id==="string") source.models.push({execution:{executorId:"workbuddy",connectionId:"local-workbuddy",providerId:"workbuddy-native",modelId:model.id,reasoningEffort:null},credits:typeof model.credits==="string"?model.credits:null,pricingVerified:typeof model.credits==="string"});
    };
  const readDsh = async () => {
      if(env.WORKBUDDY_DSH_ENABLED!=="1"){diagnostic("dsh","source_disabled","DSH 来源未启用；如需使用，请检查现有连接配置。");return;}
      const client=readers.dsh(env.WORKBUDDY_DSH_REGISTRY_DIR,env.WORKBUDDY_DSH_HOST_ID);
      let hostId:string;
      try {hostId=client.resolveHostId(env.WORKBUDDY_DSH_HOST_ID);} catch(error) {
        const code=typeof error==="object"&&error!==null&&"code" in error?String(error.code):"";
        if(code==="HOST_AMBIGUOUS")diagnostic("dsh","host_ambiguous","DSH 宿主不唯一；请明确选择已有宿主后刷新。");
        else if(code==="HOST_NOT_FOUND")diagnostic("dsh","host_missing","没有发现可用的 DSH 宿主；请检查已有桥接连接。");
        else if(code==="HOST_DISCOVERY_UNAVAILABLE")diagnostic("dsh","registry_unverified","无法核验 DSH 私有注册；请检查注册状态后刷新。");
        else diagnostic("dsh","source_unavailable","DSH 连接不可用；请检查已有桥接连接后刷新。");
        return;
      }
      let catalog:Awaited<ReturnType<DshClient["models"]>>;
      try {catalog=await client.models(hostId);if(!Array.isArray(catalog?.models)||catalog.models.some(model=>!model||typeof model.providerId!=="string"||typeof model.modelId!=="string"||!Array.isArray(model.reasoningEfforts)||model.reasoningEfforts.some(effort=>typeof effort!=="string")))throw new Error("invalid catalog");} catch {diagnostic("dsh","catalog_unavailable","无法读取 DSH 模型目录；请检查连接后刷新。");return;}
      for(const model of catalog.models) for(const effort of model.reasoningEfforts.length?model.reasoningEfforts:[null]) source.models.push({execution:{executorId:"dsh",connectionId:hostId,providerId:model.providerId,modelId:model.modelId,reasoningEffort:effort},credits:catalog.pricingVerified?model.credits:null,pricingVerified:catalog.pricingVerified&&typeof model.credits==="string"});
      try {const {sessions}=await client.sessions(hostId);
        // The catalog bound exists so one source cannot flood the page. A long native history would
        // exceed it and disable the whole catalog, so beyond the bound the sessions that can still
        // receive a dispatch are offered first and the rest are cut with a stated count. Inside the
        // bound the native order is preserved exactly as reported.
        const known=sessions.filter(s=>typeof s.workspace==="string");
        // A newly created DSH session may follow hundreds of old sessions.
        // Preserve its real state (including busy/disconnected and duplicates).
        const order = new Map(preferredSessionIds.map((id, i) => [id, i]));
        const rank = (item: typeof known[number]) => order.get(item.sessionId) ??
          (preferredSessionIds.length + (item.attached === false ? 1 : 0));
        const offered = known.length <= SESSION_CATALOG_LIMIT ? known :
          [...known].sort((a, b) => rank(a) - rank(b)).slice(0, SESSION_CATALOG_LIMIT);
        if(offered.length<known.length)source.errors.push(`目录列出 ${offered.length} 个 DSH 会话（共 ${known.length} 个）；未列出的会话无法接收派工。`);
        source.sessions=offered.map(s=>{
          const running = (s as { running?: boolean }).running === true;
          return {hostId,sessionId:s.sessionId,workspace:s.workspace!,attached:s.attached===true,busy:running || s.busy!==false,
            availability:s.attached===false?"disconnected":running || s.busy===true?"busy":s.attached===true&&s.busy===false?"idle":"unknown"};
        });
      } catch {diagnostic("dsh","sessions_unavailable","无法读取 DSH 会话；请检查当前宿主连接后刷新。");}
    };
  const observations = [await settle(readWorkbuddy), await settle(readDsh)];
  if (observations[0]?.status === "rejected") {
    const hint = source.dispatchEnabled && observations[0].reason instanceof WorkbuddyBridgeUnavailable
      ? "WorkBuddy 已运行，连接尚未建立。点击「刷新来源与费率」连接当前应用，不会启动、重启或派工。"
      : "无法读取 WorkBuddy 模型目录。请确认原应用已启动、本机端口已启用且安装路径正确，待更新完成后刷新。";
    diagnostic("workbuddy", "catalog_unavailable", hint);
  }
  if (observations[1]?.status === "rejected") diagnostic("dsh", "source_unavailable", "DSH 来源不可用；请检查已有连接后刷新。");
  return normalizedDesktopCatalog(source);
}
function desktopStateDir(config: Config, env: NodeJS.ProcessEnv) {
  const configured=env.WORKBUDDY_DESKTOP_STATE_DIR;
  if(configured&&!path.isAbsolute(configured))throw new AdmissionError("INVALID_CONFIGURATION","桌面状态目录必须是绝对路径。");
  const root=configured??path.join(process.platform==="win32"?process.env.LOCALAPPDATA??os.homedir():path.join(os.homedir(),".local","state"),"WorkBuddyWorkbench","dispatch");
  return path.join(root,sha([gateway,config.dbFile,runsDirectory(config)]).slice(0,24));
}
export function desktopJournal(config: Config, env: NodeJS.ProcessEnv = process.env) {
  return new DesktopDispatchJournal(path.join(desktopStateDir(config,env),"requests.sqlite"));
}
/** Remembered project identities live next to the dispatch journal, never in
 * the shared task database: their schema is local to this surface. */
export function desktopProjects(config: Config, env: NodeJS.ProcessEnv = process.env) {
  return new DesktopProjectStore({file:path.join(desktopStateDir(config,env),"projects.json")});
}
export function desktopMemory(config: Config, env: NodeJS.ProcessEnv=process.env) {
  return new DesktopMemory(path.join(desktopStateDir(config, env), "memory.sqlite"), config.dbFile,
    env.WORKBUDDY_DESKTOP_DISPATCH_ENABLED === "1");
}
export function createDesktopDispatchSession(config: Config, env: NodeJS.ProcessEnv=process.env) {
  const journal=desktopJournal(config,env),projects=desktopProjects(config,env);
  return new DesktopDispatchSession({requireConfirmation:true,isolationDatabase:config.dbFile,memory:desktopMemory(config,env),
    stagePlans:new DesktopStagePlans(new StagePlans(config.dbFile,config.maxTaskAttempts ?? 3),env.WORKBUDDY_DESKTOP_DISPATCH_ENABLED === "1",Date.now,()=>policy(config)),
    catalog:(preferred,mode)=>desktopModelCatalog(config,env,readOnlyCatalogReaders(),preferred,mode),projects,receipt:id=>journal.receipt(id),latest:()=>journal.latest(),observe:async id=>{
    assertDesktopDispatchDatabase(config);
    const draft=journal.request(id);if(!draft||journal.receipt(id)?.state!=="submitted")throw new AdmissionError("OPERATION_PENDING","请先核对原派工回执。");
    const store=new TaskStore(config.dbFile);
    try {
      const saved=store.getContract(draft.taskId);
      if(saved.state!=="found"||collaborationTermsHash(saved.record.contract)!==collaborationTermsHash(draft.contract))throw new AdmissionError("CONTRACT_INTEGRITY","当前记录与原派工约定不符。");
      const service=new TaskApplicationService(new TaskCoordinator(config,store,new WorkBuddyClient(config)),config.maxTaskAttempts??3,runsDirectory(config),configuredDshCoordinator(store,runsDirectory(config),env));
      await service.sync(draft.taskId);
      return {taskId:draft.taskId,observedAt:new Date().toISOString()};
    } finally {store.close();}
  },enqueue:async draft=>{
    if(env.WORKBUDDY_DESKTOP_DISPATCH_ENABLED!=="1")throw new AdmissionError("DISPATCH_NOT_ENABLED","当前安装尚未启用派工。");
    assertDesktopDispatchDatabase(config);
    const existing=journal.receipt(draft.draftId);if(existing)return existing;
    journal.enqueue(draft);
    try {
      const child=spawn(process.execPath,[path.join(gateway,"scripts","workbench-dispatch-worker.mjs"),draft.draftId],{cwd:gateway,env:{...env,WORKBUDDY_DB_FILE:config.dbFile,WORKBUDDY_RUNS_DIR:runsDirectory(config)},shell:false,detached:true,windowsHide:true,stdio:"ignore"});
      await new Promise<void>((resolve,reject)=>{child.once("spawn",resolve);child.once("error",reject);});
      child.unref();
    } catch { journal.finish(draft.draftId,"failed","WORKER_START_FAILED","派工进程未能启动；没有自动重试。请保留原任务与操作编号。"); }
    return journal.receipt(draft.draftId)!;
  }});
}
/** Trusted worker composition after native confirmation. Existing backend
 * remains the sole owner of admission, preparation, execution and deadlines. */
export async function sendDesktopAgreement(service: TaskApplicationService,draft: DesktopDraft,memory?: DesktopMemory) {
  if(sha(desktopWorkspace(draft.workspace.realPath))!==sha(draft.workspace))throw new AdmissionError("WORKSPACE_CONFLICT","项目目录身份已变化。");
  if((draft.memory||draft.originalObjective!==undefined)&&!memory)throw new AdmissionError("MEMORY_STALE","项目记忆不可核验，请重新预览。");
  memory?.assertCurrent(draft);
  service.registerWorkspace(draft.contract.workspaceId,draft.workspace.realPath,path.basename(draft.workspace.realPath));
  const plan=service.createCollaborationPlan(draft.contract,{mode:"manual",reason:"User reviewed the exact task, scope, selection and rate in the native desktop confirmation.",ttlSeconds:300,operationId:draft.operationId+":plan"});
  const authorized=service.authorizeCollaborationPlan(plan.planId,plan.revision,"desktop-native-confirmation",{operationId:draft.operationId+":authorize"});
  const contract={...draft.contract,collaboration:{planId:authorized.planId,expectedPlanRevision:authorized.revision}};
  return service.send({taskId:draft.taskId,objective:contract.objective,workspace:draft.workspace.realPath,contract,...(draft.sessionId?{sessionId:draft.sessionId}:{}),operationId:draft.operationId,expectedRevision:null,expectedAttemptId:null});
}
export async function runDesktopDispatchWorker(config:Config,requestId:string,env:NodeJS.ProcessEnv=process.env) {
  if(env.WORKBUDDY_DESKTOP_DISPATCH_ENABLED!=="1")throw new AdmissionError("DISPATCH_NOT_ENABLED","Desktop dispatch is disabled.");
  assertDesktopDispatchDatabase(config);
  const journal=desktopJournal(config,env);
  const owner={pid:process.pid,startedAt:new Date(Date.now()-Math.round(process.uptime()*1000)).toISOString()};
  const draft=journal.claim(requestId,owner);if(!draft)return;
  let store:TaskStore|undefined;
  /** The lease is refreshed while the real work runs, so a worker that dies
   * mid-dispatch stops looking healthy after the TTL instead of forever. */
  const beat=setInterval(()=>{try{journal.heartbeat(requestId,owner);}catch{}},DISPATCH_HEARTBEAT_MS);
  try {
    if(Date.parse(draft.expiresAt)<=Date.now())throw new AdmissionError("DRAFT_EXPIRED","Desktop agreement expired before dispatch.");
    const current=await desktopModelCatalog(config,env,readOnlyCatalogReaders(),draft.sessionId?[draft.sessionId]:[]),model=current.models.find(m=>sha(m.execution)===sha(draft.contract.execution));
    if(!current.dispatchEnabled||!model||current.policy.version!==draft.policyVersion||(model.pricingVerified?model.credits:null)!==draft.quote.credits||model.pricingVerified!==draft.quote.pricingVerified)throw new AdmissionError("QUOTE_CHANGED","The selected source or quote changed before dispatch.");
    DesktopDispatchSession.checkSession(current, draft.contract.execution, draft.workspace.realPath, draft.sessionId);
    checkDesktopDraft(config.dbFile, draft);
    verifyDraftObservation(draft, desktopCapabilityId(current), config.dbFile);
    if(Date.parse(draft.expiresAt)<=Date.now())throw new AdmissionError("DRAFT_EXPIRED","Desktop agreement expired while refreshing its source.");
    store=new TaskStore(config.dbFile);
    const coordinator=new TaskCoordinator(config,store,new WorkBuddyClient(config));
    const service=new TaskApplicationService(coordinator,config.maxTaskAttempts??3,runsDirectory(config),configuredDshCoordinator(store,runsDirectory(config),env));
    const result=await sendDesktopAgreement(service,draft,desktopMemory(config,env));
    if(!result.ok)throw new AdmissionError("DISPATCH_NOT_ACCEPTED","The original backend did not accept this dispatch.");
    journal.finish(requestId,"submitted");
  } catch(error) {
    const operation=store?.operations.get(draft.operationId);
    const uncertain=!!operation&&operation.state!=="rejected";
    const reason = error instanceof AdmissionError && ["WORKTREE_PATH", "WORKTREE_INPUT_MISSING", "WORKTREE_BINDING", "WORKTREE_STALE", "SESSION_REQUIRED", "TEMPLATE_PATH", "TEMPLATE_INPUT_MISSING"].includes(error.code)
      ? error.message : "派工未完成。请检查原任务与操作记录后处理，不会自动换模型或重试。";
    journal.finish(requestId,uncertain?"outcome_unknown":"failed",error instanceof AdmissionError?error.code:"DISPATCH_FAILED",uncertain?"派工结果尚未明确。请查询原任务和原操作，不要重复派工。":reason);
  } finally {clearInterval(beat);store?.close();}
}
