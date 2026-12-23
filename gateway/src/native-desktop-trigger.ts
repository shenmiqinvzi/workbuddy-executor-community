import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { execFileSync, spawn } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import type { Config } from "./config.js";
import type { NativeDesktopTrigger } from "./persistent-service.js";
import { resolveWindowsDesktop } from "./native-windows-layout.js";
import { hasProcess, sameExecutable, windowsPowerShellPath, windowsProcessTable } from "./native-process.js";
import { latestNativeWake } from "./native-ownership.js";

// The desktop route began on macOS; these branches add the Windows equivalent
// (tasklist/netstat + WM_CLOSE relaunch) without changing the macOS behaviour.
const WINDOWS = process.platform === "win32";
const CANCEL_SESSION_TIMEOUT_MS = 3000;
const CANCEL_REPLAY_TIMEOUT_MS = 3000;
const CANCEL_EVALUATION_TIMEOUT_MS = CANCEL_SESSION_TIMEOUT_MS + CANCEL_REPLAY_TIMEOUT_MS + 7000;
export const NATIVE_CANCELLATION_TIMEOUT_MS = CANCEL_EVALUATION_TIMEOUT_MS + 7000;
// Keep the original daemon response listener alive beyond the caller's wait.
// A late acknowledgement can then be read back without a second cancellation.
const CANCEL_RECEIPT_WINDOW_MS = 60_000;

interface CancellationReceipt {
  requested: boolean;
  sessionId: string;
  wakeId: string;
  issuedAt?: string;
}

// The renderer forwards requests into the desktop's existing local daemon.
// No UI controls, account tokens, CLI host or model are created by this code.
export const RENDERER_BRIDGE = String.raw`(async function(){
  const requestedFreeModel="";
  let requestedZeroRate=true;
  const previous=globalThis.__codexNativeQueueBridgeV2;
  if(previous?.revision===7&&previous.policyRevision===2&&[2,3].includes(previous.stopRevision)&&previous.failureRevision===1&&previous.historyRevision===2){
    previous.configurePolicy(requestedFreeModel,requestedZeroRate);
    return true;
  }
  if(globalThis.__codexNativeQueueBridgeInstall){
    await globalThis.__codexNativeQueueBridgeInstall;
    globalThis.__codexNativeQueueBridgeV2.configurePolicy(requestedFreeModel,requestedZeroRate);
    return true;
  }
  const installation=(async()=>{
  // Keep a legacy bridge alive during upgrade: its pending native turn and
  // receipts must remain visible until they settle. Never close it to refresh policy.
  const legacy=previous?.revision===7?previous:undefined;
  if(previous&&!legacy)throw Error('Incompatible native bridge; inspect its active sessions before upgrade');
  if(legacy&&!requestedFreeModel)throw Error('Legacy bridge policy is unknown; an explicit free-only model policy is required for upgrade');
  let freeModel=requestedFreeModel;
  const configurePolicy=(model,zeroRate)=>{
    if(typeof model!=='string')throw Error('Invalid native model policy');
    if(freeModel&&!model)throw Error('An unrestricted client cannot relax the active free-only model policy');
    // Once the zero-rate rule is on, a later configurePolicy call may keep or tighten it,
    // never switch it off: otherwise a paid run could be admitted after the fact.
    if(requestedZeroRate===true&&zeroRate===false)throw Error('An unrestricted client cannot relax the active zero-rate policy');
    if(typeof zeroRate==='boolean')requestedZeroRate=zeroRate;
    freeModel=model;
  };
  const mc=new MessageChannel(), pending=new Map(), markers=new Map(), outgoing=new Map(), failures=new Map(), lastUser=new Map();
  const cancellationReceipts=new Map();
  let sequence=0, openResolve, closed=false;
  const opened=new Promise(resolve=>openResolve=resolve);
  const marker=(sid,id)=>{if(typeof id==='string'&&/^wake-run-[a-f0-9-]{36}$/.test(id)){if(!markers.has(sid))markers.set(sid,new Set());markers.get(sid).add(id);}};
  mc.port1.onmessage=event=>{
    const frame=event.data;
    if(frame.kind==='open'){openResolve();return;}
    if(frame.kind==='close'){closed=true;for(const q of pending.values()){clearTimeout(q.timer);q.reject(Error('Native desktop transport closed'));}pending.clear();return;}
    if(frame.kind!=='message')return;
    let message=frame.json;try{message??=JSON.parse(frame.text);}catch{return;}
    if(message.type==='event'&&typeof message.channel==='string'&&message.channel.startsWith('session:event:')){
      const data=message.result||{},update=data.update||{},sid=data.sessionId||message.channel.slice(14);
      if(update.sessionUpdate==='user_message_chunk'){
        const meta=(data._meta||{})['codebuddy.ai']||{};
        let current;
        for(const key of ['requestId','userMessageId','messageRequestId'])if(typeof meta[key]==='string')current=meta[key];
        for(const key of ['requestId','userMessageId','messageRequestId'])marker(sid,meta[key]);
        const content=Array.isArray(update.content)?update.content:[update.content];
        for(const item of content){if(item?.type==='text'&&typeof item.text==='string'){const match=item.text.match(/\[CODEX_QUEUE_WAKE (wake-run-[a-f0-9-]{36})\]/);if(match){marker(sid,match[1]);current=match[1];}}}
        lastUser.set(sid,current);
      }
      return;
    }
    const q=pending.get(message.id);if(!q)return;pending.delete(message.id);clearTimeout(q.timer);
    if(message.type==='error')q.reject(Error(typeof message.error?.message==='string'?message.error.message:'Native RPC failed'));
    else q.resolve(message.result);
  };
  mc.port1.start();
  window.postMessage({type:'workbuddy:open-local-daemon-transport-port',target:{transportType:'local'}},'*',[mc.port2]);
  let openTimer;try{await Promise.race([opened,new Promise((_,reject)=>openTimer=setTimeout(()=>reject(Error('Native port open timed out')),10000))]);}finally{clearTimeout(openTimer);}
  const rpc=(channel,args,timeout=15000)=>new Promise((resolve,reject)=>{
    if(closed){reject(Error('Native desktop transport closed'));return;}
    const id='codex-native-'+(++sequence);
    const timer=timeout?setTimeout(()=>{pending.delete(id);reject(Error('Native RPC timed out: '+channel));},timeout):undefined;
    pending.set(id,{resolve,reject,timer});mc.port1.postMessage({kind:'message',json:{id,type:'request',channel,args}});
  });
  const inspect=async sid=>{
    const active=await rpc('daemon:getActiveSessions',[]);
    if(!Array.isArray(active))throw Error('Incompatible native activity response');
    const session=await rpc('session:get',[sid]);
    if(!session||!session.cwd)throw Error('Native worker session was not found');
    const observation={workspace:session.cwd,...lastUser.has(sid)?{latestWakeId:lastUser.get(sid)??null}:{},...Number.isFinite(session.lastBackendActivityAt)?{activityAt:session.lastBackendActivityAt}:{},...failures.has(sid)?{failure:failures.get(sid)}:{}};
    if(legacy){
      const prior=await legacy.inspect(sid);
      if(prior.state!=='idle')return prior;
      if(!observation.failure&&prior.failure)observation.failure=prior.failure;
    }
    const waiting=session.pendingInputKind||(session.pendingPermissions?.length)||(session.pendingQuestions?.length)||(session.pendingElicitations?.length);
    if(waiting)return {...observation,state:'waiting_input',reason:'WorkBuddy requires native permission or input'};
    // Native terminal status can mask hasActiveToolCalls. Retain unfinished
    // calls from the raw view history rather than trusting the derived flag.
    const tools=new Map();
    for(const event of session.eventHistory||[]){
      const u=event?.update;
      if(!u||!['tool_call','tool_call_update'].includes(u.sessionUpdate)||typeof u.toolCallId!=='string')continue;
      const prior=tools.get(u.toolCallId),meta=u._meta;
      // Argument completion can arrive after the result, replaying a pending
      // tool_call. Only that exact invocation's terminal result takes priority.
      const matches=key=>typeof meta?.[key]==='string'&&meta[key].length>0&&meta[key]===prior?.meta?.[key];
      const wakeKey='codebuddy.ai/messageRequestId',replay=meta?.['codebuddy.ai'],priorReplay=prior?.meta?.['codebuddy.ai'];
      // Persisted history omits wake metadata. Require two explicitly marked
      // history events and the same nonempty native request ID in that case.
      const sameRequest=matches(wakeKey)||(meta?.[wakeKey]===undefined&&prior?.meta?.[wakeKey]===undefined&&
        replay?.mode==='history'&&priorReplay?.mode==='history'&&Number.isFinite(replay.offset)&&Number.isFinite(priorReplay.offset)&&matches('codebuddy.ai/requestId'));
      const sameInvocation=sameRequest&&['codebuddy.ai/toolName','codebuddy.ai/conversationRequestId','codebuddy.ai/modelRequestId'].every(matches);
      if(u.sessionUpdate==='tool_call'&&u.status==='pending'&&meta?.['codebuddy.ai/toolArgumentsComplete']===true&&
          prior&&['completed','failed','cancelled'].includes(prior.status)&&sameInvocation)continue;
      tools.set(u.toolCallId,{status:typeof u.status==='string'?u.status:prior?.status||'pending',meta:meta??prior?.meta});
    }
    const unfinishedTools=[...tools.values()].some(tool=>!['completed','failed','cancelled'].includes(tool.status));
    const team=session.teamRuntime;
    const unfinishedTeam=team&&(team.hasActiveMembers||team.teamTrulyIdle===false||(team.teamActive===true&&team.teamTrulyIdle!==true));
    // Name the exact signals that keep this session busy. The observation is
    // recorded in the run journal, so an operator stuck on "session never goes
    // idle" can read which flag is stuck instead of guessing. The flags are
    // only descriptive: the busy decision itself is unchanged.
    const busyFlags={
      outgoingCall:outgoing.has(sid),
      daemonActiveSession:active.some(s=>(s.sessionId||s.id)===sid||samePath(s.cwd,session.cwd)),
      isProcessing:Boolean(session.isProcessing),
      stopRequested:Boolean(session.stopRequested),
      hasActiveTeamMembers:Boolean(session.hasActiveTeamMembers),
      hasActiveToolCalls:Boolean(session.hasActiveToolCalls),
      unfinishedTools,
      unfinishedTeam:Boolean(unfinishedTeam),
      hasRunningBackgroundTasks:Boolean(session.hasRunningBackgroundTasks),
      hasActiveChildAgents:Boolean(session.hasActiveChildAgents),
    };
    const stillBusy=Object.keys(busyFlags).filter(key=>busyFlags[key]);
    if(stillBusy.length)return {...observation,state:'busy',reason:'Native WorkBuddy session is active',diagnostics:{
      stillBusy,
      pendingToolCalls:[...tools.entries()].filter(([,tool])=>!['completed','failed','cancelled'].includes(tool.status))
        .slice(0,10).map(([toolCallId,tool])=>({toolCallId,status:String(tool.status)})),
      observedAt:new Date().toISOString(),
      // What the queue would need before it may call this turn stopped. A
      // replayed history entry has no attempt/wake binding and a quiet window
      // proves nothing on its own, so neither may be used as stop evidence.
      requiredUpstreamEvidence:[
        'a native event that binds each unfinished tool call to a finished turn (attempt or wake identity, or a terminal tool_call_update)',
        'or a daemon signal that the current turn ended for this session',
      ],
    }};
    if(!['completed','failed','cancelled','idle','stopped','pending','terminated'].includes(String(session.status).toLowerCase()))return {...observation,state:'busy',reason:'Native state is not confirmed idle: '+String(session.status)};
    return {...observation,state:'idle'};
  };
  const findWake=async(sid,wakeId)=>{
    if(markers.get(sid)?.has(wakeId))return true;
    const session=await rpc('session:get',[sid]);
    await rpc('session:load',[sid,{cwd:session?.cwd,forceRendererHistoryReplay:true}]);
    return markers.get(sid)?.has(wakeId)===true;
  };
  const listModels=async sid=>{
    const product=await rpc('config:getProductConfiguration',[true],30000);
    if(product?.remoteProductConfigurationStatus==='pending')throw Error('WorkBuddy model configuration is still loading; retry the query');
    if(!Array.isArray(product?.models))throw Error('Incompatible native model list');
    const allowed=Array.isArray(product.availableModels)?new Set(product.availableModels):null;
    const models=product.models.filter(m=>m&&typeof m.id==='string'&&m.id.trim()&&(!allowed?.size||allowed.has(m.id)||allowed.has(m.id.replace(/^custom-local:/,'')))).map(m=>({id:m.id,name:m.name||m.id,...m.credits!==undefined?{credits:m.credits}:{},...m.isFree!==undefined?{isFree:m.isFree}:{},...m.creditMultiplier!==undefined?{creditMultiplier:m.creditMultiplier}:{}}));
    const session=sid?await rpc('session:get',[sid]):undefined;
    return {models,currentModel:session?.model||session?.config?.model,...sid?{sessionId:sid}:{}};
  };
  const applyModel=async(sid,model)=>{
    const available=await listModels(sid);
    const selected=available.models.find(m=>m.id===model);
    if(!selected)throw Error('Model is not available in WorkBuddy: '+model);
    if(freeModel&&(model!==freeModel||(requestedZeroRate&&!/^x0(?:\.0+)?(?: credits)?$/i.test(String(selected.credits||'').trim()))))throw Error((requestedZeroRate?'Free-only policy blocked this model; no paid fallback is allowed: ':'Pinned-model policy blocked this model: ')+model);
    if(available.currentModel!==model){
      const result=await rpc('session:updateConfig',[sid,{model}],45000);
      if(result?.error||result?.errorCode||result?.success===false)throw Error('Native model configuration was rejected');
    }
    const session=await rpc('session:get',[sid]);
    const actual=session?.model||session?.config?.model;
    if(actual!==model)throw Error('Native model change was not confirmed; inspect the session before retrying');
    if(freeModel&&model!==freeModel)throw Error('Free-only policy changed during native model configuration');
    return {sessionId:sid,model:actual};
  };
  const setModel=async(sid,model)=>{
    const state=await inspect(sid);
    if(state.state!=='idle'||outgoing.has(sid))throw Error('Wait for the native WorkBuddy session to finish before changing its model');
    outgoing.set(sid,{configuration:true});
    try{return await applyModel(sid,model);}finally{outgoing.delete(sid);}
  };
  const wakeIdle=async(sid,wakeId,prompt,model)=>{
    if(freeModel)model=model||freeModel;
    if(markers.get(sid)?.has(wakeId))return {accepted:true,receipt:wakeId};
    const state=await inspect(sid);
    if(state.state!=='idle'||outgoing.has(sid))return {accepted:false};
    const operation={wakeId,error:undefined};outgoing.set(sid,operation);
    failures.delete(sid);
    // A created session is not opened in the renderer yet. Several desktop
    // builds drop session:sendMessage until the conversation is loaded, and the
    // prompt then never reaches the native history. Load it first when needed.
    try{
      const active=await rpc('daemon:getActiveSessions',[]);
      const already=Array.isArray(active)&&active.some(s=>(s&&(s.sessionId||s.id)===sid)||(s&&state.workspace&&s.cwd===state.workspace));
      if(!already){const session=await rpc('session:get',[sid]);await rpc('session:load',[sid,{cwd:state.workspace||session?.cwd,forceRendererHistoryReplay:true}],45000);}
    }catch(error){outgoing.delete(sid);return {accepted:false,error:error.message};}
    // The reservation remains held during loading and model configuration.
    try{if(model)await applyModel(sid,model);if(freeModel&&model!==freeModel)throw Error('Free-only policy changed before dispatch');}catch(error){outgoing.delete(sid);return {accepted:false,error:error.message};}
    const meta={'codebuddy.ai':{requestId:wakeId,userMessageId:wakeId,messageRequestId:wakeId,emitSyntheticUserPromptLive:true}};
    rpc('session:sendMessage',[sid,[{type:'text',text:prompt}],meta],0).then(()=>outgoing.delete(sid),error=>{operation.error=error.message;failures.set(sid,{wakeId,error:String(error.message).slice(0,2000),observedAt:new Date().toISOString(),phase:'session:sendMessage'});outgoing.delete(sid);});
    const deadline=Date.now()+8000;
    while(Date.now()<deadline){
      if(markers.get(sid)?.has(wakeId))return {accepted:true,receipt:wakeId};
      if(operation.error)throw Error(operation.error);
      await new Promise(resolve=>setTimeout(resolve,100));
    }
    throw Error('Native submission receipt is uncertain; do not automatically replay');
  };
  // Windows returns the native cwd with backslashes; compare normalized paths
  // instead of raw strings so a real creation is not reported as a mismatch.
  const samePath=(a,b)=>{const n=v=>String(v??'').replace(/\\/g,'/').replace(/\/+$/,'');if(n(a)===n(b))return true;return /^[a-zA-Z]:\//.test(n(a))&&n(a).toLowerCase()===n(b).toLowerCase();};
  const createWorker=async(workspace,sessionId,title)=>{
    const initialized=await rpc('workspace:initialize',[{cwd:workspace}]);
    if(!initialized?.success)throw Error(initialized?.error||'Native workspace initialization failed');
    const created=await rpc('session:create',[{cwd:workspace,sessionId,isPlayground:false}],45000);
    if(created?.sessionId!==sessionId||!samePath(created?.cwd,workspace))throw Error('Native session creation returned a different identity or workspace; do not replay');
    if(title)await rpc('session:rename',[sessionId,title]);
    return {sessionId:created.sessionId,workspace:created.cwd};
  };
  const cancelAttempt=async(sid,wakeId,workspace,issuedAt)=>{
    if(!/^wake-run-[a-f0-9-]{36}$/.test(wakeId))throw Error('Invalid cancellation wake identity');
    if(issuedAt!==undefined&&(typeof issuedAt!=='string'||!Number.isFinite(Date.parse(issuedAt))))throw Error('Invalid cancellation issue time');
    const session=await rpc('session:get',[sid],${CANCEL_SESSION_TIMEOUT_MS});
    if((session?.sessionId||session?.id)!==sid||!samePath(session?.cwd,workspace))throw Error('Cancellation session/workspace mismatch');
    const own=outgoing.get(sid);
    if(own&&own.wakeId!==wakeId)throw Error('Another operation owns this session');
    await rpc('session:load',[sid,{cwd:workspace,forceRendererHistoryReplay:true}],${CANCEL_REPLAY_TIMEOUT_MS});
    if(lastUser.get(sid)!==wakeId)throw Error('Latest native user turn changed; cancellation refused');
    // The host also verifies the latest persisted user turn, not just marker existence.
    const slot={workspace};
    if(issuedAt!==undefined){
      cancellationReceipts.delete(sid);
      cancellationReceipts.set(sid,slot);
      if(cancellationReceipts.size>200)cancellationReceipts.delete(cancellationReceipts.keys().next().value);
    }
    // Reserve the slot before awaiting. A late reply for an older turn must
    // not overwrite the receipt for the current turn in this session.
    const result=await rpc('session:cancel',[sid],${CANCEL_RECEIPT_WINDOW_MS});
    if(result===false||result?.error||result?.success===false)throw Error('Native cancellation rejected');
    if(lastUser.get(sid)!==wakeId)throw Error('Latest native user turn changed during cancellation');
    const receipt={requested:true,sessionId:sid,wakeId,issuedAt};
    slot.receipt=receipt;
    return receipt;
  };
  const readCancellationReceipt=(sid,wakeId,workspace,issuedAt)=>{
    const saved=cancellationReceipts.get(sid);
    if(!saved?.receipt||lastUser.get(sid)!==wakeId||saved.receipt.wakeId!==wakeId||saved.receipt.issuedAt!==issuedAt||!samePath(saved.workspace,workspace))return null;
    return saved.receipt;
  };
  globalThis.__codexNativeQueueBridgeV2={revision:7,policyRevision:2,stopRevision:3,failureRevision:1,historyRevision:2,get freeModel(){return freeModel;},configurePolicy,inspect,findWake,wakeIdle,createWorker,listModels,setModel,cancelAttempt,readCancellationReceipt,close:()=>{mc.port1.close();legacy?.close?.();}};
  return true;
  })();
  globalThis.__codexNativeQueueBridgeInstall=installation;
  try{return await installation;}finally{if(globalThis.__codexNativeQueueBridgeInstall===installation)delete globalThis.__codexNativeQueueBridgeInstall;}
})()`;

/** One place that decides which native model policy the gateway asks for.
 * WORKBUDDY_PINNED_MODEL pins an exact model without demanding a zero rate;
 * WORKBUDDY_REQUIRED_FREE_MODEL is the legacy pin that also demands x0.
 * A legacy free-only pin stays binding: pinning a model may change which model
 * runs, never whether the zero-rate rule applies. */
export function nativeModelPolicy(env: NodeJS.ProcessEnv = process.env): { model: string; requireZeroRate: boolean } {
  const pinned = (env.WORKBUDDY_PINNED_MODEL ?? "").trim();
  const free = (env.WORKBUDDY_REQUIRED_FREE_MODEL ?? "").trim();
  if (pinned) return { model: pinned, requireZeroRate: free.length > 0 || env.WORKBUDDY_PINNED_MODEL_ZERO_RATE === "1" };
  return { model: free, requireZeroRate: !!free };
}

export function rendererBridgeForFreeModel(model: string): string {
  return rendererBridgeForPolicy({ model, requireZeroRate: true });
}

/** Injects the exact model the native app is pinned to, plus whether that pin
 * also demands a verified zero rate. A pinned paid model is allowed only when
 * the caller says the pin does not carry the free-only rule. */
export function rendererBridgeForPolicy(policy: { model: string; requireZeroRate: boolean }): string {
  return RENDERER_BRIDGE
    .replace('const requestedFreeModel="";', `const requestedFreeModel=${JSON.stringify(policy.model)};`)
    .replace('let requestedZeroRate=true;', `let requestedZeroRate=${policy.requireZeroRate ? "true" : "false"};`);
}

export function matchesNativeRendererFileUrl(url: string | undefined, archivePath: string): boolean {
  if (!url) return false;
  try {
    const candidate = new URL(url);
    if (candidate.protocol !== "file:") return false;
    // Round-trip both paths through the same serializer: Chromium can leave
    // unreserved characters such as a short-path tilde literal while Node
    // escapes them. Decoding also rejects ambiguous encoded path separators.
    const archiveUrl = pathToFileURL(archivePath).href.toLowerCase();
    const candidateUrl = pathToFileURL(fileURLToPath(candidate)).href.toLowerCase();
    return candidateUrl.startsWith(archiveUrl + "/");
  } catch { return false; }
}

interface CdpResponse { id?: number; error?: {message?: string}; result?: { result?: {value?: unknown}; exceptionDetails?: {text?: string;exception?: {description?: string}} } }

export interface NativeDesktopProcessControl {
  windowsProcessTable?: typeof windowsProcessTable;
  run(file: string, args: string[], timeoutMs: number): string;
  launch(executable: string, cdpPort: number): void;
  pause(milliseconds: number): Promise<void>;
}

/** A desktop launch must not inherit the CLI's Electron-as-Node switch.
 * The gateway sets ELECTRON_RUN_AS_NODE=1 when it uses the same executable as a
 * headless Node host; a GUI launch that inherits it starts as a bare runtime,
 * exits 0 before the first window, and leaves no startup log behind — which is
 * indistinguishable from "the desktop refused to start". */
export function desktopLaunchEnv(cdpPort: number, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base, WORKBUDDY_REMOTE_DEBUGGING_PORT: String(cdpPort) };
  delete env.ELECTRON_RUN_AS_NODE;
  return env;
}

const DEFAULT_PROCESS_CONTROL: NativeDesktopProcessControl = {
  run: (file,args,timeoutMs) => execFileSync(file,args,{encoding:"utf8",timeout:timeoutMs,windowsHide:true}),
  launch(executable,cdpPort) {
    const child=spawn(executable,[],{detached:true,stdio:"ignore",windowsHide:true,env:desktopLaunchEnv(cdpPort)});
    child.on("error",()=>undefined);child.unref();
  },
  pause: milliseconds => new Promise(resolve=>setTimeout(resolve,milliseconds)),
};

function noProcessMatch(error: unknown): boolean {
  const failure=error as {status?:number;stdout?:unknown};
  return failure?.status===1&&String(failure.stdout??"").trim()==="";
}

export class NativeDesktopRpcTrigger implements NativeDesktopTrigger {
  private observer?: NativeDesktopRpcTrigger;
  private socket?: WebSocket;
  private sequence = 0;
  private pending = new Map<number, {resolve: (value: unknown) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout>}>();
  private connection?: Promise<void>;
  constructor(private readonly config: Config, readonly cdpPort: number, private readonly autoLaunch = true, private readonly processControl: NativeDesktopProcessControl = DEFAULT_PROCESS_CONTROL) {
    if (!Number.isInteger(cdpPort) || cdpPort < 1 || cdpPort > 65535) throw new Error("Invalid native desktop CDP port");
  }

  private portState(): "absent" | "native" | "foreign" | "unavailable" {
    if (WINDOWS) return this.portStateWindows(resolveWindowsDesktop(this.config.cliElectronPath).image);
    let output:string;
    try {
      output = this.processControl.run("/usr/sbin/lsof", ["-nP", `-iTCP:${this.cdpPort}`, "-sTCP:LISTEN", "-Fp"], 3000);
    } catch(error) { return noProcessMatch(error)?"absent":"unavailable"; }
    const pids = [...output.matchAll(/^p(\d+)$/gm)].map(match => Number(match[1]));
    if(pids.length===0)return output.trim()===""?"absent":"unavailable";
    try {
      return pids.length === 1 && this.processControl.run("/bin/ps", ["-p", String(pids[0]), "-o", "comm="], 3000).trim() === path.resolve(this.config.cliElectronPath) ? "native" : "foreign";
    } catch {return "unavailable";}
  }

  /** Windows port ownership is proven by the process that listens on it. */
  private portStateWindows(image: string): "absent" | "native" | "foreign" | "unavailable" {
    let output: string;
    try { output = this.processControl.run("netstat", ["-ano", "-p", "tcp"], 10_000); }
    catch { return "unavailable"; }
    const pids: number[] = [];
    for (const line of output.split(/\r?\n/)) {
      const match = line.trim().match(/^TCP\s+\S+:(\d+)\s+\S+\s+LISTENING\s+(\d+)$/i);
      if (match && Number(match[1]) === this.cdpPort && Number(match[2]) > 0) pids.push(Number(match[2]));
    }
    if (pids.length === 0) return "absent";
    if (pids.length !== 1) return "foreign";
    const pid = pids[0] as number;
    let table: Array<{ pid: number; exe?: string }> = [];
    try { table = (this.processControl.windowsProcessTable ?? windowsProcessTable)(); } catch { table = []; }
    const row = table.find((entry) => entry.pid === pid);
    // WMI enumeration can be filtered in restricted desktop sessions: a missing row is not proof that the
    // listener belongs to somebody else, so ask the process itself when the table cannot see it.
    const executable = row?.exe ?? this.executablePathOf(pid);
    return executable && sameExecutable(executable, image) ? "native" : "foreign";
  }

  /** Get-Process reports the image path without WMI, so it still answers in filtered sessions. */
  private executablePathOf(pid: number): string | null {
    try {
      const output = String(this.processControl.run(windowsPowerShellPath(), ["-NoProfile", "-NonInteractive", "-Command", `[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false); (Get-Process -Id ${Math.trunc(pid)} -ErrorAction Stop).Path`], 15_000)).trim();
      return output && !/\bCannot find\b|\b找不到\b/i.test(output) ? output : null;
    } catch { return null; }
  }

  private ownerIsNative(): boolean {
    return this.portState()==="native";
  }

  private nativePids(): number[] {
    if (WINDOWS) return this.nativePidsWindows(resolveWindowsDesktop(this.config.cliElectronPath).image);
    const executable=path.resolve(this.config.cliElectronPath);
    const output = this.processControl.run("/bin/ps", ["-axo", "pid=,command="], 3000);
    return output.split("\n").flatMap(line => {const match=line.trim().match(/^(\d+)\s+(.+)$/);const command=match?.[2]??"";return match && (command===executable||command.startsWith(executable+" --"))&&!/--type=|--stdio|cli\/bin|sidecar-entry|daemon-app-server/.test(command) ? [Number(match[1])] : [];});
  }

  /** Root WorkBuddy processes: the executable matches and it is not a helper child. */
  private nativePidsWindows(executable: string): number[] {
    const rows = (this.processControl.windowsProcessTable ?? windowsProcessTable)();
    if (!rows.length) throw new Error("无法确认 WorkBuddy 进程状态，已停止自动重启。请稍后重试。");
    return rows
      .filter((row) => sameExecutable(row.exe, executable) && !/--type=|--stdio|sidecar-entry|daemon-app-server|cli[\\/]bin/i.test(row.commandLine ?? ""))
      .map((row) => row.pid);
  }

  private rootPidExists(pid:number): boolean {
    if (WINDOWS) return hasProcess(pid);
    try {return this.processControl.run("/bin/ps",["-p",String(pid),"-o","pid="],3000).trim()===String(pid);}
    catch(error){if(noProcessMatch(error))return false;throw error;}
  }

  /** Request one ordinary window close. A tray icon, dialog or veto requires manual exit. */
  private quitNativeWindows(pid: number, image: string, observedAt: number): boolean {
    if (!Number.isSafeInteger(pid) || pid <= 0) return false;
    // Hold the process handle through the owner check and wait. Reject PID reuse
    // since the first snapshot, helpers and desktops in other logon sessions.
    const encodedImage = Buffer.from(path.resolve(image), "utf8").toString("base64");
    const script = `
      $ErrorActionPreference = 'Stop'
      $env:PSModulePath = [IO.Path]::Combine($PSHOME, 'Modules')
      $target = Get-Process -Id ${pid}
      $null = $target.Handle
      $expected = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encodedImage}'))
      if ($target.SessionId -ne (Get-Process -Id $PID).SessionId -or
          -not [string]::Equals($target.Path, $expected, [StringComparison]::OrdinalIgnoreCase) -or
          ([DateTimeOffset]$target.StartTime).ToUnixTimeMilliseconds() -ge ${observedAt}) { return }
      $row = Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}'
      if ([string]::IsNullOrWhiteSpace($row.CommandLine) -or
          $row.CommandLine -match '--type[=\\s]|--stdio|sidecar-entry|daemon-app-server|cli[\\\\/]bin|--user-data-dir') { return }
      $owner = Invoke-CimMethod -InputObject $row -MethodName GetOwnerSid
      if ($owner.ReturnValue -ne 0 -or $owner.Sid -ne [Security.Principal.WindowsIdentity]::GetCurrent().User.Value) { return }
      if ($target.HasExited -or $target.MainWindowHandle -eq [IntPtr]::Zero) { return }
      if ($target.CloseMainWindow() -and $target.WaitForExit(10000)) { 'closed' }
    `;
    try {
      return this.processControl.run(windowsPowerShellPath(), ["-NoProfile", "-NonInteractive", "-Command", script], 20_000).trim() === "closed";
    } catch { return false; }
  }

  private canEnablePortWithoutInterruptingWork(): boolean {
    let db:DatabaseSync|undefined;
    try {
      // Initial setup can be sent from a desktop without debugging enabled.
      // Wait for its configuration turn (and every other native task) to finish
      // before the one-time graceful restart needed for the startup setting.
      db=new DatabaseSync(path.join(this.config.workbuddyConfigDir,"workbuddy.db"),{readOnly:true});
      const rows=db.prepare("SELECT status FROM sessions WHERE deleted_at IS NULL").all();
      return rows.every(row=>['completed','failed','cancelled','idle','stopped','archived','terminated','error'].includes(String(row.status).trim().toLowerCase()));
    } catch {return false;} finally {db?.close();}
  }

  private async discover(): Promise<string> {
    if (WINDOWS) return this.discoverWindows();
    const portState=this.portState();
    if(portState==="foreign"||portState==="unavailable")throw new Error("Registered local port is occupied by another process or its owner cannot be verified; WorkBuddy was left running");
    if (portState!=="native") {
      if (!this.autoLaunch) throw new Error("Native desktop is offline");
      const running=this.nativePids();
      if (running.length) {
        if(running.length!==1||!this.canEnablePortWithoutInterruptingWork())throw new Error("Waiting for native WorkBuddy tasks to finish before enabling its persistent local port");
        const rootPid=running[0]!;
        const current=this.nativePids();
        if(current.length!==1||current[0]!==rootPid||this.portState()!=="absent")throw new Error("Native WorkBuddy changed during setup; no restart was requested");
        // WorkBuddy's SIGTERM handler calls process.exit directly. The native
        // application quit event runs its ordinary before-quit teardown instead.
        this.processControl.run("/usr/bin/osascript",["-e",'tell application id "com.tencent.workbuddy.mac" to quit'],15000);
        for(let retry=0;retry<40&&this.rootPidExists(rootPid);retry++)await this.processControl.pause(250);
        if(this.rootPidExists(rootPid))throw new Error("Native WorkBuddy did not finish its graceful setup restart");
        if(this.nativePids().length)throw new Error("Another WorkBuddy root appeared during setup; no replacement was launched");
      }
      if(this.portState()!=="absent")throw new Error("Registered local port changed during setup; no replacement was launched");
      if (!fs.statSync(this.config.cliElectronPath).isFile()) throw new Error("WorkBuddy desktop executable is missing");
      this.processControl.launch(this.config.cliElectronPath,this.cdpPort);
      for (let retry=0;retry<60&&!this.ownerIsNative();retry++) await this.processControl.pause(250);
      if (!this.ownerIsNative()) throw new Error("Native WorkBuddy local RPC port did not become available");
    }
    const response = await fetch(`http://127.0.0.1:${this.cdpPort}/json/list`, {signal:AbortSignal.timeout(4000)});
    const targets = await response.json() as Array<{type?:string;url?:string;webSocketDebuggerUrl?:string}>;
    const target = targets.find(item => item.type === "page" && this.isAppUrl(item.url ?? "") && !(item.url ?? "").includes("splash") && item.webSocketDebuggerUrl);
    if (!target?.webSocketDebuggerUrl) throw new Error("WorkBuddy main renderer is not ready");
    const url = new URL(target.webSocketDebuggerUrl);
    if (!['127.0.0.1','localhost'].includes(url.hostname) || Number(url.port) !== this.cdpPort || url.protocol !== 'ws:') throw new Error("Native debugger target is not the registered loopback endpoint");
    return target.webSocketDebuggerUrl;
  }

  /** A renderer belongs to this app when its decoded file URL lives under the asar bundle beside the configured executable. */
  private isAppUrl(url: string): boolean {
    try {
      const decoded = decodeURI(url.split("?")[0] ?? "").replace(/^file:\/{2,3}/i, "").replace(/\//g, "\\");
      const root = path.resolve(path.dirname(this.config.cliElectronPath), "resources", "app.asar");
      return path.resolve(decoded).toLowerCase().startsWith(root.toLowerCase() + "\\");
    } catch { return false; }
  }

  private async discoverWindows(): Promise<string> {
    const layout = resolveWindowsDesktop(this.config.cliElectronPath);
    // The renderer URL is supplied by the endpoint. It cannot override a
    // mismatched or unverified listener, even if it names the right bundle.
    const portState = this.portStateWindows(layout.image);
    if (portState === "foreign" || portState === "unavailable") {
      if (process.env.WORKBUDDY_WORKBENCH_DIAGNOSTICS === "1") {
        let detail: unknown;
        try {
          const output = this.processControl.run("netstat", ["-ano", "-p", "tcp"], 10_000);
          const pids = output.split(/\r?\n/).flatMap((line) => { const match = line.trim().match(/^TCP\s+\S+:(\d+)\s+\S+\s+LISTENING\s+(\d+)$/i); return match && Number(match[1]) === this.cdpPort ? [Number(match[2])] : []; });
          const table = windowsProcessTable();
          let rawCount = "unread";
          try { rawCount = String(this.processControl.run("powershell", ["-NoProfile", "-NonInteractive", "-Command", "(Get-CimInstance Win32_Process | Measure-Object).Count"], 30_000)).trim(); } catch (error) { rawCount = "failed:" + String((error as Error)?.message ?? error); }
          detail = { pids, rows: pids.map((pid) => table.find((row) => row.pid === pid) ?? null), tableRows: table.length, rawCount, samplePids: table.slice(0, 5).map((row) => row.pid), executable: pids.length === 1 ? this.executablePathOf(pids[0] as number) : null };
        } catch (error) { detail = { failed: String((error as Error)?.message ?? error) }; }
        console.error("[port] " + JSON.stringify({ state: portState, port: this.cdpPort, cli: this.config.cliElectronPath, detail }));
      }
      throw new Error("Registered local port is occupied by another process or its owner cannot be verified; WorkBuddy was left running");
    }
    if (portState !== "native") {
      if (!this.autoLaunch) throw new Error("Native desktop is offline");
      const observedAt = Date.now();
      const running = this.nativePidsWindows(layout.image);
      if (running.length) {
        if (running.length !== 1 || !this.canEnablePortWithoutInterruptingWork()) throw new Error("Waiting for native WorkBuddy tasks to finish before enabling its persistent local port");
        const rootPid = running[0]!;
        const current = this.nativePidsWindows(layout.image);
        if (current.length !== 1 || current[0] !== rootPid || this.portStateWindows(layout.image) !== "absent") throw new Error("Native WorkBuddy changed during setup; no restart was requested");
        layout.assertCurrent();
        if (!this.canEnablePortWithoutInterruptingWork()) throw new Error("WorkBuddy 任务状态已变化，已停止自动重启。请等待任务结束后重试。");
        if (!this.quitNativeWindows(rootPid, layout.image, observedAt)) throw new Error("无法确认 WorkBuddy 已正常退出。请等待任务结束、保存工作并从系统托盘退出 WorkBuddy 后重试。");
        if (this.nativePidsWindows(layout.image).length) throw new Error("Another WorkBuddy root appeared during setup; no replacement was launched");
        if (!this.canEnablePortWithoutInterruptingWork()) throw new Error("退出期间 WorkBuddy 任务状态发生变化，已停止自动重启。请确认任务结束后重试。");
      }
      if (this.portStateWindows(layout.image) !== "absent") throw new Error("Registered local port changed during setup; no replacement was launched");
      if (!fs.statSync(this.config.cliElectronPath).isFile()) throw new Error("WorkBuddy desktop executable is missing");
      layout.assertCurrent();
      this.processControl.launch(this.config.cliElectronPath, this.cdpPort);
      let current = this.portStateWindows(layout.image);
      for (let retry = 0; retry < 60 && current === "absent"; retry++) {
        await this.processControl.pause(250);
        current = this.portStateWindows(layout.image);
      }
      if (current !== "native") throw new Error("Native WorkBuddy local RPC port did not become available");
    }
    const response = await fetch(`http://127.0.0.1:${this.cdpPort}/json/list`, { signal: AbortSignal.timeout(4000) });
    const targets = await response.json() as Array<{type?:string;url?:string;webSocketDebuggerUrl?:string}>;
    // Windows reports the renderer as file:///D:/<app>/resources/app.asar/renderer/index.html.
    layout.assertCurrent();
    const appAsar = path.join(path.dirname(path.resolve(layout.image)), "resources", "app.asar");
    const target = targets.find((item) => item.type === "page" && typeof item.url === "string" && item.webSocketDebuggerUrl && matchesNativeRendererFileUrl(item.url, appAsar) && !item.url.toLowerCase().includes("splash"));
    if (!target?.webSocketDebuggerUrl) throw new Error("WorkBuddy main renderer is not ready");
    const url = new URL(target.webSocketDebuggerUrl);
    if (!['127.0.0.1','localhost'].includes(url.hostname) || Number(url.port) !== this.cdpPort || url.protocol !== 'ws:') throw new Error("Native debugger target is not the registered loopback endpoint");
    return target.webSocketDebuggerUrl;
  }

  private async connect(observeOnly = false): Promise<void> {
    if (this.socket?.readyState === WebSocket.OPEN) return;
    if (this.connection) return this.connection;
    const connecting = (async () => {
      const socket = new WebSocket(await this.discover()); this.socket = socket;
      socket.addEventListener("message", event => {
        let frame:CdpResponse;try{frame=JSON.parse(String(event.data)) as CdpResponse;}catch{return;}
        if (!frame.id) return;
        const request=this.pending.get(frame.id);if(!request)return;this.pending.delete(frame.id);clearTimeout(request.timer);
        const exception=frame.result?.exceptionDetails;
        if(frame.error||exception)request.reject(new Error(frame.error?.message??exception?.exception?.description??exception?.text??"Native RPC evaluation failed"));
        else request.resolve(frame.result?.result?.value);
      });
      socket.addEventListener("close", () => {if(this.socket===socket)this.socket=undefined;for(const request of this.pending.values()){clearTimeout(request.timer);request.reject(new Error("Native desktop disconnected; submission outcome may be uncertain"));}this.pending.clear();});
      await new Promise<void>((resolve,reject)=>{const timer=setTimeout(()=>reject(new Error("Native CDP connection timed out")),5000);socket.addEventListener("open",()=>{clearTimeout(timer);resolve();},{once:true});socket.addEventListener("error",()=>{clearTimeout(timer);reject(new Error("Native CDP connection failed"));},{once:true});});
      if (!observeOnly) await this.evaluateConnected(rendererBridgeForPolicy(nativeModelPolicy(process.env)));
    })();
    this.connection=connecting;
    try { await connecting; } finally { if(this.connection===connecting)this.connection=undefined; }
  }

  private evaluateConnected(expression: string, timeoutMs = 22000): Promise<unknown> {
    const socket=this.socket;if(socket?.readyState!==WebSocket.OPEN)return Promise.reject(new Error("Native desktop socket is closed"));
    const id=++this.sequence;
    return new Promise((resolve,reject)=>{const timer=setTimeout(()=>{this.pending.delete(id);reject(new Error("Native evaluation timed out; never replay an uncertain submission"));},timeoutMs);this.pending.set(id,{resolve,reject,timer});socket.send(JSON.stringify({id,method:"Runtime.evaluate",params:{expression,awaitPromise:true,returnByValue:true}}));});
  }

  private async call(method: "inspect"|"findWake"|"wakeIdle"|"listModels"|"setModel", args: Array<string|undefined>, timeoutMs = 90000): Promise<unknown> {
    await this.connect();
    return this.evaluateConnected(`globalThis.__codexNativeQueueBridgeV2.${method}(...${JSON.stringify(args)})`,timeoutMs);
  }
  async listModels(sessionId?: string): Promise<{models:Array<{id:string;name:string}>;currentModel?:string;sessionId?:string}> {
    return await this.call("listModels",[sessionId]) as Awaited<ReturnType<NativeDesktopRpcTrigger["listModels"]>>;
  }
  async setModel(sessionId: string, model: string): Promise<{sessionId:string;model:string}> {
    return await this.call("setModel",[sessionId,model]) as {sessionId:string;model:string};
  }
  /** Inspect an existing bridge without installing/configuring it or launching the app. */
  async diagnoseReadOnly(): Promise<{ bridgeReady: boolean; models?: Array<{ id: string; credits?: unknown }> }> {
    if (this.autoLaunch) throw new Error("Read-only diagnosis requires autoLaunch=false");
    await this.connect(true);
    return await this.evaluateConnected("(async()=>{const b=globalThis.__codexNativeQueueBridgeV2;if(b?.revision!==7||typeof b.listModels!=='function')return {bridgeReady:false};const r=await b.listModels();return {bridgeReady:true,models:r.models.map(m=>({id:m.id,credits:m.credits}))};})()", 35000) as { bridgeReady: boolean; models?: Array<{ id: string; credits?: unknown }> };
  }
  async createWorker(workspace: string, sessionId: string, title?: string): Promise<{sessionId: string; workspace: string}> {
    if(!path.isAbsolute(workspace)||!fs.statSync(workspace).isDirectory())throw new Error("workspace must be an existing absolute directory");
    if(!/^[a-f0-9-]{36}$/.test(sessionId))throw new Error("A reserved native session UUID is required");
    await this.connect();
    return await this.evaluateConnected(`globalThis.__codexNativeQueueBridgeV2.createWorker(...${JSON.stringify([workspace,sessionId,title])})`,55000) as {sessionId:string;workspace:string};
  }
  async inspect(sessionId: string, options?: { readOnly?: boolean }): ReturnType<NativeDesktopTrigger["inspect"]> {
    if (options?.readOnly && this.autoLaunch) {
      this.observer ??= new NativeDesktopRpcTrigger(this.config, this.cdpPort, false, this.processControl);
      return this.observer.inspect(sessionId);
    }
    try {
      const observation = await this.call("inspect",[sessionId]) as Awaited<ReturnType<NativeDesktopTrigger["inspect"]>>;
      return {...observation,latestWakeId:latestNativeWake(this.config.workbuddyConfigDir,sessionId) ?? null};
    }
    catch(error){return {state:"offline",reason:error instanceof Error?error.message:String(error)};}
  }
  async findWake(sessionId: string, wakeId: string): Promise<boolean> {return await this.call("findWake",[sessionId,wakeId])===true;}
  async cancelAttempt(sessionId: string, wakeId: string, workspace: string, issuedAt: string): Promise<void> {
    // Stop never enables a debug port, restarts the app or launches a replacement.
    if (this.autoLaunch) {
      this.observer ??= new NativeDesktopRpcTrigger(this.config, this.cdpPort, false, this.processControl);
      return this.observer.cancelAttempt(sessionId, wakeId, workspace, issuedAt);
    }
    await this.connect();
    if (latestNativeWake(this.config.workbuddyConfigDir, sessionId) !== wakeId) throw new Error("stop_unconfirmed: latest native user turn does not belong to this attempt; no session was stopped");
    const remaining = Date.parse(issuedAt) + NATIVE_CANCELLATION_TIMEOUT_MS - Date.now();
    if (!(remaining > CANCEL_EVALUATION_TIMEOUT_MS)) throw new Error("Native cancellation window elapsed before the request was sent");
    const receipt = await this.evaluateConnected(`globalThis.__codexNativeQueueBridgeV2.cancelAttempt(...${JSON.stringify([sessionId, wakeId, workspace, issuedAt])})`, CANCEL_EVALUATION_TIMEOUT_MS) as CancellationReceipt | undefined;
    if (!receipt || receipt.requested !== true || receipt.sessionId !== sessionId || receipt.wakeId !== wakeId || (receipt.issuedAt !== undefined && receipt.issuedAt !== issuedAt)) {
      throw new Error("The native cancellation acknowledgement does not match the original request");
    }
  }

  async readCancellationAcknowledgement(sessionId: string, wakeId: string, workspace: string, issuedAt: string): Promise<boolean> {
    if (this.autoLaunch) {
      this.observer ??= new NativeDesktopRpcTrigger(this.config, this.cdpPort, false, this.processControl);
      return this.observer.readCancellationAcknowledgement(sessionId, wakeId, workspace, issuedAt);
    }
    await this.connect(true);
    if (latestNativeWake(this.config.workbuddyConfigDir, sessionId) !== wakeId) return false;
    const receipt = await this.evaluateConnected(`globalThis.__codexNativeQueueBridgeV2?.readCancellationReceipt?.(...${JSON.stringify([sessionId, wakeId, workspace, issuedAt])})`, 4000) as CancellationReceipt | null | undefined;
    return receipt?.requested === true && receipt.sessionId === sessionId && receipt.wakeId === wakeId && receipt.issuedAt === issuedAt;
  }
  async wakeIdle(sessionId: string, wakeId: string, prompt: string, model?: string): ReturnType<NativeDesktopTrigger["wakeIdle"]> {
    if(!/^wake-run-[a-f0-9-]{36}$/.test(wakeId)||!prompt.startsWith(`[CODEX_QUEUE_WAKE ${wakeId}]`))throw new Error("Wake identity must match its queue marker");
    return await this.call("wakeIdle",[sessionId,wakeId,prompt,model]) as Awaited<ReturnType<NativeDesktopTrigger["wakeIdle"]>>;
  }
  close(): void { this.observer?.close();this.observer=undefined;this.socket?.close();this.socket=undefined; }
}

export function createNativeDesktopTrigger(config: Config, options: {cdpPort:number}): NativeDesktopRpcTrigger {
  return new NativeDesktopRpcTrigger(config,options.cdpPort);
}
