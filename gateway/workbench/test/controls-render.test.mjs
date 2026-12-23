import test from 'node:test';
import assert from 'node:assert/strict';
import {installMiniDom,MiniElement} from './support/mini-dom.mjs';
const {body}=installMiniDom();
Object.defineProperty(MiniElement.prototype,'id',{get(){return this.getAttribute('id')??''},set(v){this.setAttribute('id',v)}});
Object.defineProperty(MiniElement.prototype,'options',{get(){return this.tagName==='SELECT'?this.children:undefined}});
Object.defineProperty(MiniElement.prototype,'value',{get(){return this._value??''},set(v){this._value=this.tagName==='SELECT'&&!this.children.some(x=>x.value===String(v))?'':String(v)}});
const append=MiniElement.prototype.append;MiniElement.prototype.append=function(...nodes){append.call(this,...nodes);for(const child of this.children)child.parent=this;if(this.tagName==='SELECT'&&!this._value)this._value=this.children[0]?.value??''};
MiniElement.prototype.replaceChildren=function(...nodes){this.children=[];this._ownText='';this._value='';this.append(...nodes)};
MiniElement.prototype.remove=function(){if(this.parent)this.parent.children=this.parent.children.filter(x=>x!==this)};
MiniElement.prototype.focus=function(){document.activeElement=this};
// The control card skips work for detached nodes; mini-dom has no tree walk of
// its own, so answer the one question the card asks: is this still mounted?
Object.defineProperty(MiniElement.prototype,'isConnected',{get(){let node=this;while(node.parent)node=node.parent;return node===document.body||node===body}});
globalThis.window={addEventListener(){}};
const {renderDesktopControls,renderControlUnavailable,renderCheckComparisons,renderReworkDraft,renderReworkPermission,hasRetestProblem,controlCandidates}=await import('../controls.mjs');
const {desktopTimeout}=await import('../dispatch.mjs');
const tick=()=>new Promise(r=>setImmediate(r));
const record=()=>({taskId:'desktop-task-1',businessState:'needs_review',
  presentation:{objective:'把结算模块的超时策略改成显式配置',report:{authentication:'authenticated'}},
  view:{schemaVersion:'workbuddy-executor/stage-2',displayState:'needs_review',businessState:'needs_review',revision:'rev-7',remoteStopped:true,attempt:{id:'attempt-1',number:1,limit:2},timing:{nativeStoppedAt:'2026-11-05T10:00:00.000Z'}},
  reviews:[{reviewId:'review-1',attemptId:'attempt-1',committedRevision:'rev-7',basisRevision:'rev-7',checks:[{checkId:'check-1',status:'passed',actor:'program'}]}]});

function serve(value){
  globalThis.fetch=async(url,init)=>{
    const action=JSON.parse(init.body).action;
    return new Response(JSON.stringify({ok:true,value:typeof value==='function'?value(action):value}),{status:200,headers:{'Content-Type':'application/json'}});
  };
}
const names=()=>body.descendants().filter(node=>node.tagName==='BUTTON').map(node=>node.textContent.trim());

test('an empty control journal is "no receipt yet", not a broken card',async()=>{
  serve(null);
  body.replaceChildren();
  const card=renderDesktopControls(record(),{refresh:async()=>{}});
  body.append(card);
  for(let i=0;i<6;i++)await tick();
  const text=body.textContent;
  assert.ok(!/Cannot read|not a function|undefined is not/.test(text),'the card must not surface a runtime error: '+text);
  assert.ok(names().includes('提交返工'),'the rework button stays rendered');
  assert.ok(names().includes('确认验收'),'the accept button stays rendered');
});

test('a control journal that answers with a list still drives the buttons',async()=>{
  serve(action=>action==='control_list'?[{kind:'accept',state:'rejected',revision:'rev-7',message:'上一份验收请求被拒绝。'}]:null);
  body.replaceChildren();
  body.append(renderDesktopControls(record(),{refresh:async()=>{}}));
  for(let i=0;i<6;i++)await tick();
  assert.ok(body.textContent.includes('上一份验收请求被拒绝。'),'the last receipt reason is shown: '+body.textContent);
});

test('a stopped task with nothing to explain renders no unavailable card at all',async()=>{
  // Everything the panel could complain about is satisfied: stopped, reviewed,
  // checks passed. The card must then be absent rather than an empty shell.
  assert.equal(renderControlUnavailable(record(),{desktopAvailable:true,live:true,capacity:null}),null);
  const pending={...record(),view:{...record().view,remoteStopped:false,timing:{nativeStoppedAt:null}}};
  const card=renderControlUnavailable(pending,{desktopAvailable:true,live:true,capacity:null});
  assert.equal(card.tagName==='SECTION'||card.type!=='',true);
  assert.ok(card.textContent.includes('尚未确认原生停止'),'the real reason is named: '+card.textContent);
});

const stage = (id, fields = {}) => ({
  id, status:'failed', reason:null, checkedAt:'2026-12-23T09:00:00Z', exitCode:1,
  format:'tap', passed:2, total:4, evidenceRef:'evidence-'+id, ...fields
});
const comparison = (fields = {}) => ({
  checkId:'node-test', before:stage('baseline'), after:stage('current'), adopted:null, adoption:'not_applicable',
  changes:{comparable:true,reason:null,cases:[
    {id:'A',name:'A',before:'passed',after:'passed',change:'passed'},
    {id:'B',name:'B',before:'failed',after:'failed',change:'persistent_failure'},
    {id:'C',name:'C',before:'failed',after:'passed',change:'fixed'},
    {id:'D',name:'D',before:'passed',after:'failed',change:'regression'}
  ]}, postChanges:null, followUp:null, ...fields
});
const comparisonCard = (...rows) => renderCheckComparisons({checkComparisons:rows});

test('U6.1 equal 2/4 counts retain all four case outcomes and evidence without any review', () => {
  const card = comparisonCard(comparison({after:stage('current',{codeVersion:'rev-42',commandHash:'command-digest'})}));
  assert.deepEqual(card.querySelectorAll('tr').map(row => row.children.map(cell => cell.textContent)), [
    ['用例','修改前','修改后','变化'],
    ['A','通过','通过','持续通过'], ['B','失败','失败','持续失败'],
    ['C','失败','通过','已修复'], ['D','通过','失败','新增回归']
  ]);
  assert.equal(card.textContent.match(/2\/4/g).length, 2);
  assert.match(card.textContent,/node-test.*evidence-baseline.*evidence-current.*采纳后不适用/);
  assert.match(card.textContent,/代码版本 rev-42.*命令摘要 command-digest/);
  assert.equal(hasRetestProblem({checkComparisons:[comparison()]}),false);
});

test('U6.1 missing cases stay visible and a changed script invalidates attribution', () => {
  const missing = {id:'D',name:'D',before:'failed',after:null,change:'missing'};
  const removed = comparisonCard(comparison({changes:{comparable:false,reason:'缺少必需用例',cases:[missing]}}));
  assert.match(removed.textContent,/缺少必需用例.*D失败无记录用例缺失/);
  assert.doesNotMatch(removed.textContent,/已修复/);
  const replaced = comparisonCard(comparison({changes:{...comparison().changes,comparable:false,reason:'检查脚本已更换'}}));
  assert.match(replaced.textContent,/不可比.*检查脚本已更换.*C失败通过无法判定/);
  assert.doesNotMatch(replaced.textContent,/新增回归|已修复/);
});

test('U6.2 failed launch, timeout, missing baseline and environment differences name the gap', () => {
  const card = comparisonCard(...[
    ['checker_error','命令无法启动'], ['unknown','运行超时'], ['not_run','未获准运行'], ['passed','环境已变化']
  ].map(([status,reason],i) => comparison({
    checkId:'command-'+i, before:null,
    after:stage('current-'+i,{status,reason,format:'exit',passed:0,total:0,exitCode:i===3 ? 0 : null,evidenceRef:null}),
    changes:{comparable:false,reason:'运行环境不可比',cases:[]}
  })));
  assert.equal(card.querySelectorAll('article').length,4);
  assert.match(card.textContent,/缺少基线.*检查器错误.*无退出码.*命令无法启动.*证据引用 未提供/);
  assert.match(card.textContent,/未知.*运行超时.*未运行.*未获准运行.*通过.*仅退出码.*退出码 0.*环境已变化/);
  assert.doesNotMatch(card.textContent,/0\/0|新增回归|已修复/);
  const exit = stage('exit-only',{status:'passed',format:'exit',passed:0,total:0,exitCode:0});
  const command = comparisonCard(comparison({before:exit,after:exit,changes:{comparable:true,reason:null,cases:[]}}));
  assert.match(command.textContent,/仅比较整条命令/);
  assert.equal(command.querySelector('table'),null);
});

test('U6.4 keeps adoption visible alongside retest problems, with no actions or new review permissions', () => {
  const row = comparison({
    adoption:'adopted', adopted:stage('original',{format:'junit'}),
    postChanges:{comparable:false,reason:'原项目的环境不同',cases:[]}, followUp:'按原约定范围修复。'
  });
  const task = {...record(),reviews:[],checkComparisons:[row]};
  const card = renderCheckComparisons(task);
  assert.equal(hasRetestProblem(task),true);
  assert.match(card.textContent,/已采纳.*复测异常.*采纳后未通过.*JUnit.*evidence-original/);
  assert.match(card.textContent,/修改后 → 采纳后.*不可比.*原项目的环境不同.*后续建议.*原约定范围修复/);
  assert.deepEqual(controlCandidates(task),controlCandidates({...task,checkComparisons:null}));
  assert.equal(card.querySelector('button'),null);
  assert.equal(card.querySelector('a'),null);
  assert.match(comparisonCard({...row,adopted:null,postChanges:null}).textContent,/已采纳.*缺少复测记录/);
  const passed = {...row,adopted:stage('post',{status:'passed',passed:4,exitCode:0}),postChanges:{comparable:true,reason:null,cases:[
    {name:'D',id:'case-d',before:'failed',after:'passed',change:'fixed'}
  ]},followUp:null};
  assert.equal(hasRetestProblem({checkComparisons:[passed]}),false);
  assert.equal(hasRetestProblem({checkComparisons:[{...passed,postChanges:row.postChanges}]}),true);
  const post = comparisonCard(passed).querySelectorAll('table')[1];
  assert.match(post.textContent,/修改后采纳后变化D失败通过已修复/);
  assert.equal(post.querySelector('tbody').querySelector('th').getAttribute('title'),'case-d');
});

test('U6 legacy records remain unchanged and external names, reasons and references are always text', () => {
  for (const checkComparisons of [undefined,null,[],[null]]) {
    assert.equal(renderCheckComparisons({checkComparisons}),null);
    assert.equal(hasRetestProblem({checkComparisons}),false);
  }
  const unsafe = '<img src=x onerror="alert(1)">';
  const card = comparisonCard(comparison({
    checkId:unsafe, before:stage('baseline',{reason:unsafe,evidenceRef:unsafe}),
    changes:{comparable:true,reason:null,cases:[{id:'id',name:unsafe,before:'skipped',after:'passed',change:'unknown'}]},
    followUp:unsafe
  }));
  assert.equal(card.textContent.split(unsafe).length-1,5);
  assert.equal(card.querySelector('img'),null);
  assert.match(card.textContent,/跳过通过无法判定/);
  const repeated = comparisonCard(comparison({changes:{comparable:true,reason:null,cases:[
    {id:'suite-a',name:'重复名称',before:null,after:'passed',change:'added'},
    {id:'suite-b',name:'重复名称',before:'failed',after:'failed',change:'persistent_failure'}
  ]}}));
  assert.match(repeated.textContent,/重复名称suite-a.*新增用例.*重复名称suite-b.*持续失败/);
});

const reworkDraft = (fields = {}) => ({
  schemaVersion:1,taskId:'desktop-task-1',attemptId:'attempt-1',revision:'rev-7',kind:'rework',status:'review',reasons:[],
  feedback:'预期 A 通过\n实际 A 失败\n复现 node --test\n允许范围 src/module.js\n复验 check-1',
  items:[{checkId:'check-1',kind:'command',status:'failed',expected:'A 通过',actual:'A 失败',reproduce:'node --test'}],
  scope:['src/module.js'],recheck:['check-1'],...fields
});

async function mountDraft(task, receipts = [], previousFeedback = null) {
  const requests = [];
  serve(action => { requests.push(action); return action === 'control_list' ? receipts : null; });
  const draftCard = renderReworkDraft(task);
  const controls = renderDesktopControls(task,{refresh:async()=>{},draftCard,previousFeedback});
  body.replaceChildren(controls,draftCard);
  await tick();
  return {controls,draftCard,requests,feedback:controls.querySelector('#control-feedback'),fill:draftCard?.querySelector('button')};
}

test('U6.3 browser reads the complete draft once with no action, editor or dependency on a review', () => {
  const draft = reworkDraft();
  const card = renderReworkDraft({reworkDraft:draft});
  assert.equal(card.querySelector('pre').textContent,draft.feedback);
  assert.equal(card.textContent.split('node --test').length,2);
  assert.equal(card.querySelector('button'),null);
  assert.equal(card.querySelector('textarea'),null);
  for (const reworkDraft of [undefined,null,{}, {...draft,schemaVersion:2}, {...draft,feedback:' '}]) {
    assert.equal(renderReworkDraft({reworkDraft}),null);
  }
});

test('U6.3 filling a current desktop draft only edits the blank buffer, never previews or submits', async () => {
  const task = {...record(),reworkDraft:reworkDraft()};
  const saved = JSON.stringify(task);
  const {feedback,fill,controls,requests} = await mountDraft(task);
  assert.equal(fill.textContent,'填入返工草稿');
  assert.equal(fill.hidden,false);
  assert.equal(feedback.value,'');
  assert.equal(controls.querySelector('.task-control-feedback').hidden,true);
  fill.click();
  assert.equal(feedback.value,task.reworkDraft.feedback);
  assert.equal(controls.querySelector('.task-control-feedback').hidden,false);
  assert.equal(document.activeElement,feedback);
  assert.match(controls.textContent,/尚未提交/);
  feedback.value='请先保留我的修改';
  feedback.dispatch('input');
  assert.equal(fill.disabled,true);
  fill.click();
  await tick();
  assert.equal(feedback.value,'请先保留我的修改');
  assert.equal(JSON.stringify(task),saved);
  assert.deepEqual(requests,['control_list']);
});

test('U6.3 manual feedback survives tab changes, is never overwritten and stays with the original attempt', async () => {
  const task = {...record(),reworkDraft:reworkDraft()};
  const first = await mountDraft(task);
  first.controls.querySelector('.task-control-button').click();
  first.feedback.value='  已写反馈  ';
  first.fill.click(); // A programmatic change need not have fired an input event.
  assert.equal(first.feedback.value,'  已写反馈  ');
  const restored = await mountDraft(task,[],first.feedback);
  assert.equal(restored.feedback.value,'  已写反馈  ');
  assert.equal(restored.fill.disabled,true);
  const newer = {...task,view:{...task.view,revision:'rev-8'},reworkDraft:reworkDraft({revision:'rev-8'})};
  assert.equal((await mountDraft(newer,[],restored.feedback)).feedback.value,'');
  const editing = await mountDraft(task,[],restored.feedback);
  editing.feedback.value='';
  editing.feedback.dispatch('input');
  assert.equal(editing.fill.disabled,false);
  editing.fill.click();
  assert.equal(editing.feedback.value,task.reworkDraft.feedback);
});

test('U6.3 paused drafts and follow-ups stay read-only and render untrusted feedback and reasons as text', async () => {
  const unsafe = '<img src=x onerror="alert(1)">';
  const paused = await mountDraft({...record(),reworkDraft:reworkDraft({status:'paused',reasons:[unsafe,unsafe],feedback:'复现 '+unsafe})});
  assert.equal(paused.fill,null);
  assert.match(paused.draftCard.textContent,/已暂停.*暂停原因/);
  assert.equal(paused.draftCard.querySelector('img'),null);
  assert.equal(paused.draftCard.textContent.split(unsafe).length-1,1);
  const task = {...record(),reworkDraft:reworkDraft({kind:'follow_up',status:'paused',reasons:['请核实环境',unsafe]}),
    checkComparisons:[comparison({adoption:'adopted',followUp:'重复提示'})]};
  const followUp = await mountDraft(task);
  assert.match(followUp.draftCard.textContent,/后续修复草稿.*暂停原因.*请核实环境.*<img/);
  assert.equal(followUp.draftCard.querySelector('img'),null);
  assert.equal(followUp.fill,null);
  assert.doesNotMatch(renderCheckComparisons(task).textContent,/重复提示/);
  assert.equal((await mountDraft({...task,reworkDraft:reworkDraft({kind:'follow_up'})})).fill,null);
});

test('U6.3 stale or oversized drafts, no remaining attempt, and unresolved receipts cannot populate feedback', async () => {
  for (const fields of [{taskId:'other'},{attemptId:'older'},{revision:'rev-6'},{revision:null},{feedback:'a'.repeat(4001)}]) {
    const {draftCard,fill} = await mountDraft({...record(),reworkDraft:reworkDraft(fields)});
    assert.ok(draftCard);
    assert.equal(fill,null);
  }
  const task = {...record(),reworkDraft:reworkDraft()};
  const exhausted = {...task,view:{...task.view,attempt:{...task.view.attempt,limit:1}}};
  assert.equal((await mountDraft(exhausted)).fill,null);
  const blocked = await mountDraft(task,[{kind:'rework',state:'outcome_unknown'}]);
  assert.equal(blocked.fill.hidden,true);
  assert.equal(blocked.fill.disabled,true);
  assert.equal(blocked.feedback.value,'');
  const current = await mountDraft(task);
  task.view.remoteStopped = false;
  current.fill.click();
  assert.equal(current.feedback.value,'');
  task.view.remoteStopped = true;
  const changed = await mountDraft(task);
  task.view.revision = 'rev-9';
  changed.fill.click();
  assert.equal(changed.feedback.value,'');
  assert.deepEqual(changed.requests,['control_list']);
});

const permissionTask = (state = 'off', fields = {}) => ({...record(),reworkPermission:{
  state, permissionId:state==='off' ? null : 'permission-1', remaining:1,maxRounds:2,expiresAt:'2026-12-24T12:30:00Z',
  reason:null,rate:'0.04 元/次',lastOperationId:'operation-6',...fields
}});
const preview = {requestId:'request-1',digest:'preview-digest',confirmationId:'never-forward',unexpected:true};
async function mountPermission(task, options = {}) {
  const requests = [], refreshed = [];
  globalThis.fetch = async (url,init) => {
    const request = JSON.parse(init.body);
    requests.push(request);
    let payload;
    if (request.action === 'control_list') payload = {ok:true,value:options.receipts ?? []};
    else if (request.action === 'rework_permission_preview') payload = {ok:true,value:options.preview ? options.preview() : preview};
    else if (request.action === 'rework_permission') payload = options.confirm ? options.confirm() : {ok:true,value:{}};
    else throw Error('Unexpected desktop action');
    return Response.json(payload);
  };
  const controls = renderDesktopControls(task,{refresh:async id => { refreshed.push(id); }});
  body.replaceChildren(controls);
  await tick();
  const card = controls.querySelector('.rework-permission');
  const [rounds,minutes] = card.querySelectorAll('input');
  return {card,button:card.querySelector('button'),rounds,minutes,requests,refreshed};
}

test('U6.5 permission facts are inert in a browser and absent for legacy task records', () => {
  assert.equal(renderReworkPermission(record()),null);
  assert.equal(renderReworkPermission({...record(),reworkPermission:null}),null);
  const unsafe = '<img src=x onerror="alert(1)">';
  const card = renderReworkPermission(permissionTask('paused',{reason:unsafe,rate:null}));
  assert.match(card.textContent,/已暂停.*默认关闭.*独立审查失败.*原任务和会话.*不会自动发起检查、采纳或验收/);
  assert.match(card.textContent,/许可剩余 1 \/ 2 次.*到期时间.*费率 未知.*<img.*最近操作号 operation-6/);
  for (const tag of ['button','input','img']) assert.equal(card.querySelector(tag),null);
  assert.equal(desktopTimeout('rework_permission'),desktopTimeout('control'));
  assert.equal(desktopTimeout('rework_permission_preview'),desktopTimeout('control_preview'));
});

test('U6.5 grant uses explicit bounded integers and sends only the preview identity to native confirmation once', async () => {
  const task = permissionTask('expired');
  task.view.attempt.limit = 20;
  const {button,rounds,minutes,requests,refreshed} = await mountPermission(task);
  assert.equal(rounds.getAttribute('max'),'10');
  assert.equal(minutes.getAttribute('max'),'1440');
  for (const [count,duration] of [['',''],[0,1],[11,1],[1.5,1],[1,0],[1,1441],[1,1.2],['1e0',60]]) {
    rounds.value=count; minutes.value=duration; button.click();
  }
  assert.deepEqual(requests.map(r=>r.action),['control_list']);
  rounds.value=10; minutes.value=1440;
  button.click(); button.click();
  await tick();
  button.click();
  assert.deepEqual(requests.slice(1),[
    {action:'rework_permission_preview',parameters:{
      taskId:task.taskId,attemptId:'attempt-1',revision:'rev-7',decision:'grant',permissionId:null,rounds:10,minutes:1440
    }},
    {action:'rework_permission',parameters:{requestId:preview.requestId,digest:preview.digest}}
  ]);
  assert.deepEqual(refreshed,[task.taskId]);
  assert.equal(task.reworkPermission.state,'expired');
});

test('U6.5 grants require an eligible state, remaining task budget and a free manual rework control', async () => {
  for (const state of ['off','revoked','expired','exhausted']) {
    const {button,rounds,minutes,requests} = await mountPermission(permissionTask(state));
    assert.equal(button.textContent,'授权自动返工');
    assert.equal(rounds.getAttribute('max'),'1');
    rounds.value=2; minutes.value=1; button.click();
    assert.deepEqual(requests.map(r=>r.action),['control_list']);
  }
  const stopped = permissionTask();
  stopped.view.remoteStopped=false;
  const exhausted = permissionTask();
  exhausted.view.attempt.limit=1;
  for (const task of [stopped,exhausted,permissionTask('unavailable'),permissionTask('unknown'),permissionTask('active',{permissionId:null})]) {
    assert.equal((await mountPermission(task)).button,null);
  }
  const blocked = await mountPermission(permissionTask(),{receipts:[{kind:'rework',state:'outcome_unknown'}]});
  assert.equal(blocked.button.disabled,true);
  blocked.button.click();
  assert.deepEqual(blocked.requests.map(r=>r.action),['control_list']);
});

test('U6.5 revocation works for active and paused permissions even while busy or with no remaining rounds', async () => {
  for (const state of ['active','paused']) {
    const task=permissionTask(state);
    task.view.remoteStopped=false;
    task.view.attempt.limit=1;
    const {card,button,requests,refreshed} = await mountPermission(task);
    assert.equal(button.textContent,'撤销自动返工许可');
    assert.equal(card.querySelector('input'),null);
    button.click();
    await tick();
    assert.deepEqual(requests[1],{action:'rework_permission_preview',parameters:{
      taskId:task.taskId,attemptId:'attempt-1',revision:'rev-7',decision:'revoke',permissionId:'permission-1',rounds:null,minutes:null
    }});
    assert.deepEqual(requests[2],{action:'rework_permission',parameters:{requestId:preview.requestId,digest:preview.digest}});
    assert.deepEqual(refreshed,[task.taskId]);
  }
});

test('U6.5 stale and incomplete permission previews never reach native confirmation', async () => {
  for (const stale of [true,false]) {
    const task=permissionTask();
    const {button,rounds,minutes,requests,refreshed} = await mountPermission(task,{preview:() => {
      if (stale) task.view.revision='changed';
      return stale ? preview : {requestId:preview.requestId};
    }});
    rounds.value=1; minutes.value=1; button.click();
    await tick();
    assert.deepEqual(requests.map(r=>r.action),['control_list','rework_permission_preview']);
    assert.deepEqual(refreshed,[]);
  }
});

test('U6.5 cancelled and timed out native confirmations do not retry or claim success', async () => {
  for (const cancel of [true,false]) {
    const {button,card,requests,refreshed} = await mountPermission(permissionTask('active'),{confirm:() => {
      if (cancel) return {ok:false,error:{code:'CONFIRMATION_CANCELLED'}};
      throw new DOMException('Timed out','TimeoutError');
    }});
    button.click(); await tick(); await tick();
    assert.match(card.textContent,cancel ? /已取消，许可未改变/ : /超时.*刷新任务核对许可状态/);
    assert.equal(button.disabled,!cancel);
    assert.deepEqual(requests.map(r=>r.action),['control_list','rework_permission_preview','rework_permission']);
    assert.deepEqual(refreshed,[]);
  }
});
