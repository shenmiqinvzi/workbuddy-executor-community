import test from 'node:test';
import assert from 'node:assert/strict';
import {installMiniDom,MiniElement} from './support/mini-dom.mjs';
const {body}=installMiniDom();
Object.defineProperty(MiniElement.prototype,'id',{get(){return this.getAttribute('id')??''},set(v){this.setAttribute('id',v)}});
Object.defineProperty(MiniElement.prototype,'options',{get(){return this.tagName==='SELECT'?this.children:undefined}});
Object.defineProperty(MiniElement.prototype,'value',{get(){return this._value??''},set(v){this._value=this.tagName==='SELECT'&&!this.children.some(x=>x.value===String(v))?'':String(v)}});
const append=MiniElement.prototype.append;MiniElement.prototype.append=function(...nodes){append.call(this,...nodes);for(const child of this.children)child.parent=this;if(this.tagName==='SELECT'&&!this._value)this._value=this.children[0]?.value??''};
MiniElement.prototype.replaceChildren=function(...nodes){this.children=[];this._ownText='';this._value='';this.append(...nodes)};
MiniElement.prototype.prepend=function(node){this.children.unshift(node);node.parent=this};
MiniElement.prototype.after=function(node){const i=this.parent.children.indexOf(this);this.parent.children.splice(i+1,0,node);node.parent=this};
MiniElement.prototype.remove=function(){if(this.parent)this.parent.children=this.parent.children.filter(x=>x!==this)};
MiniElement.prototype.focus=function(){document.activeElement=this};
globalThis.window={addEventListener(){}};
const stored=new Map();globalThis.localStorage={getItem:key=>stored.get(key)??null,setItem:(key,value)=>stored.set(key,String(value)),removeItem:key=>stored.delete(key)};
const {mountDesktopDispatch,sourceKey}=await import('../dispatch.mjs');
const q=id=>document.getElementById(id);const tick=()=>new Promise(r=>setImmediate(r));
async function until(check){for(let i=0;i<80;i++){if(check())return;await tick()}throw Error('UI did not settle: '+body.textContent.slice(0,400)+' | source='+String(q('compose-source')?.disabled)+' open='+String(q('new-task')?.disabled))}
const projectPath='C:/synthetic/project',projectId='project-'+'a'.repeat(32);
const wb={key:'wbkey',execution:{executorId:'workbuddy',connectionId:'local-workbuddy',providerId:'workbuddy-native',modelId:'synthetic-model',reasoningEffort:null},credits:'x0.00',pricingVerified:true,blockedReason:null};
const dsh={key:'dshkey',execution:{executorId:'dsh',connectionId:'synthetic-host',providerId:'synthetic-provider',modelId:'synthetic-dsh',reasoningEffort:'low'},credits:null,pricingVerified:false,blockedReason:null};
const catalog=()=>({catalogId:'catalog-1',models:[wb,dsh],sessions:[{hostId:'synthetic-host',sessionId:'session-1',workspace:projectPath,attached:true,busy:false}],policy:{maxAttempts:3,maxTimeoutSeconds:1000},errors:[],dispatchEnabled:true,
  sources:[
    {sourceId:sourceKey(wb.execution),executorId:'workbuddy',connectionId:'local-workbuddy',providerId:'workbuddy-native',label:'WorkBuddy · 本机原生来源',state:'online',stateReason:null,dispatchable:true,stoppable:'unknown',models:[wb]},
    {sourceId:sourceKey(dsh.execution),executorId:'dsh',connectionId:'synthetic-host',providerId:'synthetic-provider',label:'DSH · synthetic-provider · synthetic-host',state:'disabled',stateReason:'DSH 来源未启用；如需使用，请检查现有连接配置。',dispatchable:false,stoppable:'unknown',models:[dsh]}],
  projects:[{projectId,realPath:projectPath,displayName:'project',state:'unverified',observedAt:'2026-11-05T00:00:00.000Z'}],projectIssues:[]});
// A draft is only revisable while it is alive, so the fixture carries a live
// expiry; `draftExpiresIn` lets one test move it into the past on purpose.
let draftExpiresIn=300000;
const draft=(revision,warnings=[])=>({draftId:'draft-1',taskId:'desktop-task-1',operationId:'desktop-send-1',revision,projectId,workspace:{realPath:projectPath,device:'1',inode:'2'},sessionId:null,digest:'digest-'+revision,quote:{credits:'x0.00',pricingVerified:true,observedAt:'2026-11-05T00:00:00.000Z'},policyVersion:'policy-1',expiresAt:new Date(Date.now()+draftExpiresIn).toISOString(),warnings,
  contract:{schemaVersion:'workbuddy-executor/vnext-2',taskId:'desktop-task-1',workspaceId:'desktop-1',title:'Synthetic scoped task',objective:'Update only the allowed files',execution:wb.execution,collaboration:{planId:'pending',expectedPlanRevision:'pending'},timeoutSeconds:600,maxAttempts:1,scope:{allowedChanges:['src/**'],permittedMetadata:[]},requiredChecks:[{id:'check-1',kind:'semantic',definition:'Independent check'}]}});
function setup(){body.replaceChildren();const sheet=document.createElement('div');sheet.className='sheet';const heading=document.createElement('div');heading.className='page-heading';const tools=document.createElement('div');tools.className='heading-tools';const title=document.createElement('h1');title.id='page-title';const intro=document.createElement('p');intro.className='page-intro';heading.append(title,intro,tools);sheet.append(heading);body.append(sheet);const source=document.createElement('input');source.id='data-source';source.value='live';body.append(source);}
const byText=(tag,text)=>body.descendants().filter(node=>node.tagName===tag&&node.textContent.trim()===text);
function submit(){
    const form=body.descendants().find(node=>node.tagName==='FORM');
    const handlers=[...form.listeners.get('submit')??[]];
    return Promise.all(handlers.map(handler=>handler({type:'submit',preventDefault(){}})));
}
async function openEditor(warnings=[],fixture=null){
    setup();const calls=[];globalThis.fetch=async(url,init)=>{if(url.endsWith('capabilities'))return new Response(JSON.stringify({ok:true,value:{available:true,worktrees:!!fixture}}));const {action,parameters}=JSON.parse(init.body);calls.push({action,parameters});
        if(action==='latest')return new Response(JSON.stringify({ok:true,value:null}));
        if(fixture) return new Response(JSON.stringify({ok:true,value:await fixture(action,parameters)}));
        if(action==='preview'){const revision=(calls.filter(call=>call.action==='preview').length);return new Response(JSON.stringify({ok:true,value:draft(revision,warnings)}));}
        return new Response(JSON.stringify({ok:true,value:action==='catalog'?catalog():null}));};
    await mountDesktopDispatch({onTask:async()=>{}});q('new-task').click();await until(()=>q('compose-source')&&!q('compose-source').disabled);
    return calls;
}

const report = (phase = 'actual', blocked = false) => ({
    phase, ready: !blocked, readOnly: true, observedAt: '2026-12-23T12:00:00Z',
    binding: { revision: null, projectId, directoryFingerprint: 'files', capabilityId: 'catalog-1', termsDigest: 'terms' },
    checks: [
        { code:'GIT', required:true, status:'ready', source:'git', message:'Git 基线 e2ef00', next:'' },
        { code:'CLIENT', required:false, status:'unknown', source:'MCP', message:'未观察到客户端', next:'重新加载工具' },
        ...(blocked ? [{ code:'INPUT', required:true, status:'blocked', source:'files', message:'缺少 <img src=x> 输入', next:'核对输入目录' }] : [])
    ]
});

async function openPreflight(overrides = {}) {
    const tree = { taskId:'tree-1', source:projectPath, workspace:'C:/synthetic/worktree', base:'e2ef00', sessionId:null };
    let revision = 0;
    const calls = await openEditor([], (action, input) => {
        if (overrides[action]) return overrides[action](input);
        if (action === 'catalog') return { ...catalog(), supportsPreflight:true, capabilityId:'catalog-1' };
        if (action === 'preflight') return report(input.predictIsolation ? 'prediction' : 'actual');
        if (action === 'isolate') return tree;
        if (action === 'preview') {
            const value = draft(++revision);
            if (input.isolationId) Object.assign(value, { taskId:tree.taskId, workspace:{realPath:tree.workspace},
                isolation:{source:tree.source,base:tree.base} });
            value.preflight = report();
            value.preflight.binding.revision = revision;
            return value;
        }
        return null;
    });
    for (const [key, value] of Object.entries({project:projectId, source:sourceKey(wb.execution), model:wb.execution.modelId, effort:'__none__'})) {
        q('compose-' + key).value = value;
        q('compose-' + key).dispatch('change');
    }
    q('compose-title').value = 'Test';
    q('compose-objective').value = 'Check';
    q('compose-checks').value = 'Independent check';
    return calls;
}

test('U4 blocked preflight lists every item as text and rechecks the current selection before preview', async () => {
    let blocked = true;
    const calls = await openPreflight({ preflight: () => report('actual', blocked) });
    await submit();
    const output = q('preflight-report');
    assert.match(output.textContent, /当前目录预检.*Git 基线.*未观察到客户端.*<img src=x>.*核对输入目录.*files · INPUT/);
    assert.equal(output.querySelector('img'), null);
    assert.equal(calls.some(row=>['preview','dispatch','isolate'].includes(row.action)), false);
    const first = calls.find(row => row.action === 'preflight').parameters;
    assert.equal(first.projectId, projectId);
    assert.equal(first.workspace, null);
    assert.equal(first.modelKey, wb.key);
    assert.deepEqual(first.checks, ['Independent check']);
    blocked = false;
    q('compose-checks').value = 'Fixed check';
    q('compose-checks').dispatch('input');
    assert.equal(output.textContent, '');
    await submit();
    assert.deepEqual(calls.filter(row => row.action === 'preflight').at(-1).parameters.checks, ['Fixed check']);
    assert.match(body.textContent, /当前目录预检 · 可以继续/);
    assert.equal(q('confirm-task').disabled, false);
    assert.equal(calls.some(row => row.action === 'dispatch'), false);
});

test('U4 empty checks are allowed for isolation prediction, which never authorizes an actual draft', async () => {
    const calls = await openPreflight();
    q('compose-mode').value = 'isolated'; q('compose-mode').dispatch('change');
    q('compose-checks').value = '';
    assert.equal(q('prepare-isolation').hidden, true);
    q('preflight-task').click();
    await until(() => q('prepare-isolation').hidden === false);
    assert.match(q('preflight-report').textContent, /隔离前预测/);
    assert.deepEqual(calls.filter(c=>c.action==='preflight').at(-1).parameters.checks, []);
    assert.equal(calls.some(row => row.action === 'isolate'), false);
    q('compose-allowedChanges').value = 'src/**'; q('compose-allowedChanges').dispatch('input');
    assert.equal(q('prepare-isolation').hidden, true);
    q('preflight-task').click();
    await until(() => q('prepare-isolation').hidden === false);
    q('prepare-isolation').click();
    await until(() => q('isolation-status').textContent.includes('synthetic/worktree'));
    assert.equal(q('preflight-report').textContent, '');
    q('compose-checks').value = 'Independent check';
    await submit();
    const actual = calls.filter(c=>c.action === 'preflight').at(-1).parameters;
    assert.equal(actual.predictIsolation, false);
    assert.equal(actual.isolationId, 'tree-1');
    assert.match(body.textContent, /当前目录预检/);
    assert.equal(q('confirm-task').disabled, false);
    assert.equal(calls.some(row => row.action === 'dispatch'), false);
});

test('U4 the latest server-bound result controls dispatch, including missing and prediction-only reports', async () => {
    const stale = ['projectId','capabilityId','revision'].map(key => {
        const value = report();
        value.binding.revision = 1;
        value.binding[key] = 'different';
        return value;
    });
    for (const preflight of [report('actual',true), report('prediction'), undefined, ...stale]) {
        const calls = await openPreflight({preview:() => ({...draft(1),preflight})});
        await submit();
        assert.equal(q('confirm-task').disabled, true);
        if (preflight?.ready === false) assert.match(body.textContent, /核对输入目录/);
        if (stale.includes(preflight)) assert.match(body.textContent, /草稿版本不符/);
        q('confirm-task').click();
        assert.equal(calls.some(row => row.action === 'dispatch'), false);
    }
});

test('U4 late preflight for an old directory cannot unlock preview or isolation creation', async () => {
    const pending = Promise.withResolvers();
    const calls = await openPreflight({preflight:() => pending.promise});
    q('compose-mode').value = 'isolated'; q('compose-mode').dispatch('change');
    q('preflight-task').click();
    await until(() => calls.some(row => row.action === 'preflight'));
    q('compose-workspace').value = 'C:/synthetic/another'; q('compose-workspace').dispatch('input');
    pending.resolve(report('prediction'));
    await until(() => body.textContent.includes('请重新预检'));
    assert.equal(q('preflight-report').textContent, '');
    assert.equal(q('prepare-isolation').hidden, true);
    assert.equal(calls.some(row => ['preview','dispatch','isolate'].includes(row.action)), false);
});

test('U4 a changed input at commit keeps the identity but requires a new review', async () => {
    const calls = await openPreflight();
    const request = globalThis.fetch;
    let rejected = 0;
    globalThis.fetch = async (url, init) => {
        if (init?.body && JSON.parse(init.body).action === 'dispatch') {
            rejected++;
            return new Response(JSON.stringify({ok:false,error:{code:'PREFLIGHT_STALE',message:'检查输入已修改'}}));
        }
        return request(url, init);
    };
    await submit();
    q('confirm-task').click();
    await until(() => body.textContent.includes('预检已失效'));
    assert.match(body.textContent, /已保留原任务与操作编号/);
    assert.equal(q('confirm-task').disabled, true);
    q('confirm-task').click();
    assert.equal(rejected, 1);
    q('revise-task').click();
    await submit();
    const preview = calls.filter(call => call.action === 'preview').at(-1);
    assert.equal(preview.parameters.draftId, 'draft-1');
    assert.equal(preview.parameters.digest, 'digest-1');
    assert.equal(q('confirm-task').disabled, false);
});

test('U5 an unknown receipt reads only matching evidence and separates preparation from dispatch', async () => {
    setup();
    const receipt = { requestId:'request-1', operationId:'operation-1', taskId:'task-1', state:'outcome_unknown' };
    const evidence = { ...receipt, available:true, integrity:'verified', preparationEnteredAt:'2026-12-24T12:00:00Z',
        dispatch:null, conclusion:'outcome_unsettled' };
    const calls = [];
    globalThis.fetch = async (url, init) => {
        if (url.endsWith('capabilities')) return Response.json({ok:true,value:{available:true}});
        const input = JSON.parse(init.body);
        calls.push(input);
        return Response.json({ok:true,value:input.action === 'latest' ? receipt : evidence});
    };
    await mountDesktopDispatch({onTask:async()=>{}});
    q('new-task').click();
    await until(()=>byText('BUTTON','查看恢复证据').length > 0);
    assert.deepEqual(calls.map(row=>row.action), ['latest']);
    const read = () => byText('BUTTON','查看恢复证据')[0].click();
    read();
    await until(()=>body.textContent.includes('准备结果待确认'));
    assert.match(body.textContent, /未见进入派工的记录.*原会话是否已登记.*不要重派/);
    evidence.dispatchEnteredAt = '2026-12-24T12:01:00Z';
    read();
    await until(()=>body.textContent.includes('已进入派工，执行结果待确认'));
    assert.doesNotMatch(body.textContent,/准备结果待确认/);
    evidence.taskId = 'another-task';
    evidence.state = 'succeeded';
    read();
    await until(()=>body.textContent.includes('未找到可核对'));
    assert.doesNotMatch(body.textContent,/原操作已有结论|已成功完成|another-task/);
    assert.deepEqual(calls.slice(1),Array(3).fill({action:'recovery_show',parameters:{identity:receipt.operationId}}));
});

test('a source that failed or is disabled stays visible with its own reason',async()=>{
    await openEditor();
    const options=[...q('compose-source').options].map(node=>({value:node.value,text:node.textContent,disabled:node.disabled}));
    assert.equal(options.length,3);
    assert.equal(options[0].value,'');
    assert.match(options[1].text,/可用/);
    assert.equal(options[1].disabled,false);
    assert.match(options[2].text,/未启用/);
    assert.equal(options[2].disabled,true);
    assert.match(q('catalog-notices').textContent,/DSH 来源未启用/);
});

test('a remembered project is chosen by identity and sent without re-typing its path',async()=>{
    const calls=await openEditor();
    assert.match(q('compose-project').options[1].textContent,/project/);
    q('compose-project').value=projectId;q('compose-project').dispatch('change');
    assert.equal(q('compose-workspace').value,projectPath);
    assert.match(q('project-notice').textContent,/已核验项目身份/);
    q('compose-source').value=sourceKey(wb.execution);q('compose-source').dispatch('change');
    q('compose-model').value='synthetic-model';q('compose-model').dispatch('change');
    q('compose-effort').value='__none__';q('compose-effort').dispatch('change');
    q('compose-title').value='Synthetic scoped task';q('compose-objective').value='Update only the allowed files';q('compose-checks').value='Independent check';
    assert.equal(q('preview-task').disabled,false);
    await submit();await tick();
    const preview=calls.filter(call=>call.action==='preview').at(-1);
    assert.equal(preview.parameters.projectId,projectId);
    assert.equal(preview.parameters.workspace,null);
    assert.equal(preview.parameters.draftId,undefined);
});

test('going back keeps the task identity and the next review is a new revision',async()=>{
    const calls=await openEditor();
    q('compose-workspace').value=projectPath;q('compose-workspace').dispatch('input');
    q('compose-source').value=sourceKey(wb.execution);q('compose-source').dispatch('change');
    q('compose-model').value='synthetic-model';q('compose-model').dispatch('change');
    q('compose-effort').value='__none__';q('compose-effort').dispatch('change');
    q('compose-title').value='Synthetic scoped task';q('compose-objective').value='Update only the allowed files';q('compose-checks').value='Independent check';
    await submit();await until(()=>q('confirm-task'));
    assert.match(q('revision-note').textContent,/第 1 版/);
    byText('BUTTON','返回修改')[0].click();
    await until(()=>q('preview-task'));
    assert.match(q('preview-task').textContent,/第 2 版/);
    assert.match(body.textContent,/已保留原任务身份/);
    await submit();await until(()=>q('confirm-task'));
    const previews=calls.filter(call=>call.action==='preview');
    assert.equal(previews.length,2);
    assert.equal(previews[1].parameters.draftId,'draft-1');
    assert.equal(previews[1].parameters.digest,'digest-1');
    assert.match(q('revision-note').textContent,/第 2 版/);
    assert.match(body.textContent,/desktop-task-1/);
});

test('an expired draft is described as a new identity, never as the next revision',async()=>{
    draftExpiresIn=-60000;
    try{
        await openEditor();
        q('compose-workspace').value=projectPath;q('compose-workspace').dispatch('input');
        q('compose-source').value=sourceKey(wb.execution);q('compose-source').dispatch('change');
        q('compose-model').value='synthetic-model';q('compose-model').dispatch('change');
        q('compose-effort').value='__none__';q('compose-effort').dispatch('change');
        q('compose-title').value='Synthetic scoped task';q('compose-objective').value='Update only the allowed files';q('compose-checks').value='Independent check';
        await submit();await until(()=>q('confirm-task'));
        byText('BUTTON','返回修改')[0].click();
        await until(()=>q('preview-task'));
        assert.match(body.textContent,/已过期：再次核对会建立新的任务身份/);
        assert.doesNotMatch(body.textContent,/已保留原任务身份/);
    } finally { draftExpiresIn=300000; }
});

test('one agreement is confirmed once, and a refusal keeps the exact identity',async()=>{
    const calls=await openEditor();
    let dispatchCount=0,outcome='cancel';
    globalThis.fetch=async(url,init)=>{if(url.endsWith('capabilities'))return new Response(JSON.stringify({ok:true,value:{available:true}}));const {action,parameters}=JSON.parse(init.body);calls.push({action,parameters});
        if(action==='latest')return new Response(JSON.stringify({ok:true,value:null}));
        if(action==='catalog')return new Response(JSON.stringify({ok:true,value:catalog()}));
        if(action==='preview')return new Response(JSON.stringify({ok:true,value:draft(1)}));
        if(action==='dispatch'){dispatchCount++;if(outcome==='cancel')return new Response(JSON.stringify({ok:false,error:{code:'CONFIRMATION_CANCELLED',message:'已在本机确认窗口取消。'}}));
            if(outcome==='consumed')return new Response(JSON.stringify({ok:false,error:{code:'PLAN_ALREADY_CONSUMED',message:'同一份任务约定已在其他任务上派工。'}}));
            return new Response(JSON.stringify({ok:true,value:{requestId:'draft-1',taskId:'desktop-task-1',operationId:'desktop-send-1',state:'launch_requested'}}));}
        return new Response(JSON.stringify({ok:true,value:null}));};
    q('compose-workspace').value=projectPath;q('compose-workspace').dispatch('input');
    q('compose-source').value=sourceKey(wb.execution);q('compose-source').dispatch('change');
    q('compose-model').value='synthetic-model';q('compose-model').dispatch('change');
    q('compose-effort').value='__none__';q('compose-effort').dispatch('change');
    q('compose-title').value='Synthetic scoped task';q('compose-objective').value='Update only the allowed files';q('compose-checks').value='Independent check';
    await submit();await until(()=>q('confirm-task'));
    q('confirm-task').click();await until(()=>dispatchCount===1);await until(()=>/已在本机确认窗口取消/.test(body.textContent));
    assert.equal(q('confirm-task').disabled,false);
    outcome='consumed';q('confirm-task').click();await until(()=>dispatchCount===2);await until(()=>/同一份任务约定/.test(body.textContent));
    assert.equal(q('confirm-task').disabled,true);
    assert.equal(calls.filter(call=>call.action==='dispatch').length,2);
});

test('a scope warning is shown on the terms it belongs to and never blocks the review',async()=>{
    const warnings=[{code:'scope_not_declared',message:'目标看起来要改动文件，但允许修改范围为空。'},
        {code:'scope_path_not_covered',message:'目标提到 docs/README.md，但它不在允许修改范围里。'}];
    await openEditor(warnings);
    q('compose-workspace').value=projectPath;q('compose-workspace').dispatch('input');
    q('compose-source').value=sourceKey(wb.execution);q('compose-source').dispatch('change');
    q('compose-model').value='synthetic-model';q('compose-model').dispatch('change');
    q('compose-effort').value='__none__';q('compose-effort').dispatch('change');
    q('compose-title').value='Synthetic scoped task';q('compose-objective').value='Update docs/README.md';q('compose-checks').value='Independent check';
    await submit();await until(()=>q('confirm-task'));
    assert.match(q('review-warnings').textContent,/正文与允许范围不一致/);
    assert.match(q('review-warnings').textContent,/docs\/README\.md/);
    assert.match(q('review-warnings').textContent,/不会扩大范围/);
    // The warning asks the user to fix the scope; it is not a refusal and it
    // does not grant anything.
    assert.equal(q('confirm-task').disabled,false);
    assert.match(q('review-warnings').textContent,/正文与允许范围不一致/);
});
