// Explicit synthetic test harness, excluded from release packaging. It refuses
// every database outside the marked fixture root. It has no native provider.
import fs from 'node:fs';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {DatabaseSync} from 'node:sqlite';
import {loadConfig} from '../../dist/config.js';
import {TaskStore} from '../../dist/task-store.js';
import {TaskCoordinator} from '../../dist/coordinator.js';
import {DshTaskCoordinator} from '../../dist/dsh-coordinator.js';
import {TaskApplicationService} from '../../dist/task-application-service.js';
import {WorkbenchHttpServer,workbenchHealth} from '../../dist/workbench-http.js';
import {DesktopDispatchSession} from '../../dist/desktop-dispatch.js';
import {DesktopIsolationSession} from '../../dist/desktop-isolation.js';
import {DesktopWorktreeSession} from '../../dist/desktop-worktrees.js';
import {DesktopControlSession} from '../../dist/desktop-control.js';
import {desktopControlJournal,inspectDesktopControl,runDesktopControlWorker} from '../../dist/desktop-control-runtime.js';
import {DesktopQueue} from '../../dist/desktop-queue.js';
import {RunJournal,writePrivateJson} from '../../dist/run-journal.js';
import {checkDesktopDraft} from '../../dist/desktop-isolation-checks.js';
import {DesktopDispatchJournal} from '../../dist/desktop-dispatch-journal.js';
import {defaultModelPolicy} from '../../dist/collaboration.js';
import {sendDesktopAgreement,desktopProjects} from '../../dist/desktop-dispatch-runtime.js';
import {openProductivityRuntime} from '../../dist/productivity-runtime.js';
import {desktopProductivityCommands,installDesktopCommands} from '../../scripts/workbench-desktop-commands.mjs';
import {canonicalPath,inside} from './path-contains.mjs';

// No installation .env: all configuration belongs to the marked test root.
const config=loadConfig(),root=process.env.WORKBENCH_SYNTHETIC_ROOT;
if(!root||!path.isAbsolute(root)||!fs.existsSync(path.join(root,'.synthetic-workbench')))throw Error('Marked synthetic fixture root required.');
const canonical=canonicalPath(root);
if(!inside(root,config.dbFile)||!inside(root,config.runsDir||''))throw Error('Fixture cannot open an external task database or runs directory.');
if(!inside(root,config.workbuddyConfigDir)||!process.env.WORKBUDDY_DESKTOP_STATE_DIR||!inside(root,process.env.WORKBUDDY_DESKTOP_STATE_DIR)||
 !inside(root,path.join(config.workbuddyConfigDir,'workbuddy.db'))||process.env.WORKBUDDY_DSH_ENABLED!=='0')
 throw Error('Only local synthetic templates, session evidence and control journals are allowed.');
const project=path.join(canonical,'project'),stateFile=path.join(canonical,'fixture-requests.sqlite'),journal=new DesktopDispatchJournal(stateFile);
if (canonicalPath(project) !== project) throw Error('Expected the synthetic project itself.');
const store=new TaskStore(config.dbFile),statsFile=path.join(canonical,'actor-stats.json');
function count(name){let stats={};try{stats=JSON.parse(fs.readFileSync(statsFile))}catch{}stats[name]=(stats[name]||0)+1;fs.writeFileSync(statsFile,JSON.stringify(stats,null,2));}
const queue=new DesktopQueue(config,()=>({desktopPid:process.pid}));
const nativeClient={
 async sendMessage(prompt,workspace,timeoutSeconds,sessionId,options){
  if(!inside(canonical,workspace)||sessionId!=='synthetic-workbuddy-session'||options.model!=='synthetic-workbuddy-model')
   throw Error('Only the synthetic worker is available.');
  const native=new DatabaseSync(path.join(config.workbuddyConfigDir,'workbuddy.db'));
  try {
   native.exec('CREATE TABLE sessions(id TEXT PRIMARY KEY,cwd TEXT,is_playground INTEGER,deleted_at INTEGER)');
   native.prepare('INSERT INTO sessions VALUES(?,?,0,NULL)').run(sessionId,workspace);
  } finally { native.close(); }
  queue.start({...options,prompt,workspace,timeoutSeconds,sessionId});
  const run=new RunJournal(config.runsDir,options.attemptId);
  writePrivateJson(path.join(run.dir,'model-ready.json'),{model:options.model,sessionId,attemptId:options.attemptId});
  count('workbuddyPrompts');return {};
 },
 runSnapshot:id=>new RunJournal(config.runsDir,id).snapshot(),
 messages:async({afterMessageId,limit})=>queue.messages(afterMessageId,limit),
};
const coordinator=new TaskCoordinator(config,store,nativeClient,async(_config,input)=>{count('workbuddyPreparations');return{workspace:input.workspace,sessionId:'synthetic-workbuddy-session'}},async(_config,sessionId,modelId)=>({sessionId,modelId,selectedModel:modelId,credits:'x0.00',observedAt:new Date().toISOString(),level:'selected'}));
let selectedModel=null;
const session={sessionId:'synthetic-dsh-session',workspace:project,attached:true,busy:false};
// The independent worker process must find the exact simulated session that
// creation returned. Keep the original session available to detect a mix-up.
const sessionFile=path.join(canonical,'isolated-session.json');
const eventFile=path.join(canonical,'dsh-events.json');
function sessions() { return fs.existsSync(sessionFile) ? [session,JSON.parse(fs.readFileSync(sessionFile,'utf8'))] : [session]; }
function findSession(id) {
 const found=sessions().find(item=>item.sessionId===id);
 if (!found || !inside(canonical,found.workspace)) throw Error('Unknown synthetic session.');
 return found;
}
function reportDsh(sessionId,requestId,{providerId:provider,modelId:model,reasoningEffort}){
 const events=[
  {type:'started',rawType:'turn/start'},
  {type:'progress',rawType:'request/header',data:{header:{config:{provider,model,reasoningEffort}}}},
  {type:'completed',rawType:'turn/end',text:'TASK_STATUS: completed\nTEST_RESULT: synthetic self-report only'},
 ].map((event,seq)=>({...event,seq,requestId,timestamp:new Date().toISOString(),turnId:sessionId+':turn:1'}));
 fs.writeFileSync(eventFile,JSON.stringify(events),{flag:'wx'});
}
const dshClient={resolveHostId:()=> 'synthetic-dsh-host',health:async()=>({}),sessions:async()=>({sessions:sessions()}),
 create:async({workspace})=>{
  if(!inside(canonical,workspace)||workspace===project)throw Error('Expected a marked isolated directory.');
  const created={...session,sessionId:'synthetic-isolated-dsh',workspace};
  fs.writeFileSync(sessionFile,JSON.stringify(created),{flag:'wx'});
  count('dshCreated');
  return created;
 },
 session:async({sessionId})=>({...findSession(sessionId),selectedModel}),
 models:async()=>({models:[{providerId:'synthetic-provider',modelId:'synthetic-dsh-model',reasoningEfforts:['low','high'],credits:null}],pricingVerified:false}),
 selectModel:async({sessionId,providerId,modelId,reasoningEffort})=>{count('dshSelections');selectedModel={providerId,modelId,reasoningEffort};return{...findSession(sessionId),selectedModel}},
 prompt:async({requestId,sessionId})=>{
  // The coordinator has to observe the bound stop event and the task must
  // still pass independent review before another task starts.
  if(findSession(sessionId).workspace===project)reportDsh(sessionId,requestId,selectedModel);
  count('dshPrompts');return{requestId,accepted:true};
 },
 events:async({requestId,afterSeq})=>{
  const events=fs.existsSync(eventFile)?JSON.parse(fs.readFileSync(eventFile,'utf8')).filter(e=>e.requestId===requestId&&e.seq>afterSeq):[];
  return {events,cursor:events.at(-1)?.seq??afterSeq};
 },
 cancel:async()=>{throw Error('Fixture does not cancel native work')}};
const service=new TaskApplicationService(coordinator,3,config.runsDir,new DshTaskCoordinator(store,dshClient,config.runsDir));
if(process.argv.includes('--fixture-complete')){
 // Explicit simulated native turn. No completion method is exposed on the
 // host pipe. This caller only writes a new file in its reserved test tree.
 const draft=journal.request(process.argv.at(-1));
 const workspace=draft?.workspace.realPath;
 if(!draft?.isolation||draft.isolation.source!==project||workspace===project||!inside(canonical,workspace)||
    !inside(workspace,path.join(workspace,'src'))||store.worktrees.status(draft.taskId).workspace!==workspace)
  throw Error('Expected the original isolated test tree.');
 const claim=draft.contract.execution.executorId==='workbuddy'?await queue.claim('synthetic-workbuddy-session',0):null;
 if(claim&&(claim.status!=='task'||claim.attemptId!==store.get(draft.taskId).attemptId))throw Error('Missing original queue claim.');
 const binding=store.dshBindings.forTask(draft.taskId);
 if(!claim&&(!binding?.runOpen||binding.sessionId!==draft.sessionId||findSession(binding.sessionId).workspace!==workspace))
  throw Error('Missing original synthetic DSH request.');
 fs.writeFileSync(path.join(workspace,'src','answer.cjs'),'module.exports = 42;\n',{flag:'wx'});
 if(claim){
  queue.report({...claim,status:'completed',text:'TASK_STATUS: completed\nTEST_RESULT: synthetic worker self-report',artifacts:[]});
  queue.observeNative(claim.attemptId,{state:'idle',workspace});
 }else reportDsh(binding.sessionId,binding.requestId,binding.execution);
 store.close();
}else if(process.argv.includes('--fixture-worker')){
 const id=process.argv.at(-1),draft=journal.claim(id);
 if(draft){
  try{await new Promise(resolve=>setTimeout(resolve,1500));checkDesktopDraft(config.dbFile,draft);const result=await sendDesktopAgreement(service,draft);if(!result.ok)throw Error('Synthetic dispatch not accepted');journal.finish(id,'submitted');}
  catch(error){journal.finish(id,'failed',error.code??'SYNTHETIC_REJECTED','合成请求未完成，未连接真实执行器。');}
 }
 store.close();
}else{
 const models=[{execution:{executorId:'workbuddy',connectionId:'local-workbuddy',providerId:'workbuddy-native',modelId:'synthetic-workbuddy-model',reasoningEffort:null},credits:'x0.00',pricingVerified:true},...['low','high'].map(reasoningEffort=>({execution:{executorId:'dsh',connectionId:'synthetic-dsh-host',providerId:'synthetic-provider',modelId:'synthetic-dsh-model',reasoningEffort},credits:null,pricingVerified:false}))];
 const dispatch=new DesktopDispatchSession({requireConfirmation:true,isolationDatabase:config.dbFile,
 catalog:async()=>({models,sessions:sessions().map(item=>({hostId:'synthetic-dsh-host',...item})),policy:defaultModelPolicy(),requiredFreeModel:null,dispatchEnabled:true,errors:['合成验证：未连接真实执行器，不产生模型调用。']}),projects:desktopProjects(config,process.env),receipt:id=>journal.receipt(id),latest:()=>journal.latest(),
 observe:async id=>{const draft=journal.request(id);if(!draft)throw Error('Missing fixture request');await service.sync(draft.taskId);return{taskId:draft.taskId,observedAt:new Date().toISOString()}},
 enqueue:async draft=>{
  if((draft.isolation?.source??draft.workspace.realPath)!==project||!inside(canonical,draft.workspace.realPath))throw Error('Only the marked synthetic project is allowed.');
  if(journal.receipt(draft.draftId))return journal.receipt(draft.draftId);
  journal.enqueue(draft);
  const child=spawn(process.execPath,[fileURLToPath(import.meta.url),'--fixture-worker',draft.draftId],{cwd:process.cwd(),env:process.env,detached:true,windowsHide:true,stdio:'ignore'});
  await new Promise((resolve,reject)=>{child.once('spawn',resolve);child.once('error',reject)});child.unref();return journal.receipt(draft.draftId);
 }});
 const server=new WorkbenchHttpServer({service,health:()=>workbenchHealth({runtime:{release:'synthetic-validation',pid:process.pid,startedAt:new Date().toISOString(),codeHash:'synthetic'}})});
 const port=await server.listen(0);console.log(JSON.stringify({event:'desktop_host_ready',port,readOnly:true,desktopCommands:true,syntheticValidation:true}));
 const isolation=new DesktopIsolationSession(config,dispatch,dshClient);
 const worktrees=new DesktopWorktreeSession(config,taskId=>store.worktrees.panel(taskId));
 // Restrict the synthetic control worker to the two real review steps and
 // the fixture's one known, non-executing Node syntax check.
 const controlJournal=desktopControlJournal(config);
 const serviceFor=()=>({coordinator,service});
 const inspect=async(config,taskId,kind)=>{
  if(!['review','accept'].includes(kind))throw Error('Synthetic worker only supports review and acceptance.');
  const snapshot=await inspectDesktopControl(config,taskId,kind,process.env,serviceFor);
  const {workspace,requirements}=snapshot;
  const check=JSON.parse(requirements[0].definition),cwd=path.join(workspace,'src');
  if(!inside(canonical,cwd)||!inside(canonical,path.join(cwd,'input.js'))||requirements.length!==1||
    requirements[0].kind!=='command'||check.executable!==process.execPath||check.cwd!==cwd||
    JSON.stringify(check.args)!==JSON.stringify(['--check','input.js'])||
    JSON.stringify(check.inputs)!==JSON.stringify([path.join(cwd,'input.js')]))
   throw Error('Only the synthetic syntax check may run.');
  return snapshot;
 };
 const controls=new DesktopControlSession({requireConfirmation:true,inspect:(taskId,kind)=>inspect(config,taskId,kind),
  receipt:id=>controlJournal.receipt(id),forAttempt:(taskId,attemptId)=>controlJournal.forAttempt(taskId,attemptId),
  enqueue:async draft=>{
   const receipt=controlJournal.enqueue(draft);
   if(receipt.state==='requested')await runDesktopControlWorker(config,draft.requestId,process.env,{inspect,serviceFor});
   return controlJournal.receipt(draft.requestId);
  }});
 const runtime=openProductivityRuntime({configDir:config.workbuddyConfigDir,store});
 const productivity=desktopProductivityCommands(runtime);
 installDesktopCommands(dispatch,process.stdin,process.stdout,controls,null,null,null,{
  sources:productivity.sources,
  run:(method,args)=>method==='productivity_catalog'||method.startsWith('productivity_template_')
   ?productivity.run(method,args):{handled:false},
 },worktrees,{
  review:args=>{
   if(args?.workspace!==project||canonicalPath(project)!==project)throw Error('Only the marked synthetic project is allowed.');
   return isolation.review(args);
  },
  commit:args=>isolation.commit(args),
 });
 process.stdin.resume();
 process.stdin.once('end',()=>void server.close().finally(()=>{store.close();process.exit(0)}));
}
