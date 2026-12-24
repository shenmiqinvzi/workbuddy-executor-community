import test from 'node:test';
import assert from 'node:assert/strict';
import {installMiniDom,MiniElement} from './support/mini-dom.mjs';
const {body}=installMiniDom();
// Each mount replaces global fetch. A previous editor's delayed recommendation
// must never run against the next test's transport.
test.beforeEach(t => { t.mock.timers.enable({apis:['setTimeout']}); });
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
const {mountDesktopDispatch,sourceKey,desktopTimeout}=await import('../dispatch.mjs');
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

const memoryItem = fields => ({id:'entry-1',category:'convention',summary:'Use JDK 17',source:'pom.xml',
    appliesTo:'.',version:1,status:'candidate',truncated:false,...fields});
const memoryList = fields => ({workspace:projectPath,projectId,revision:'memory-r1',enabled:false,entries:[memoryItem()],...fields});
const memoryActions = {
    memory_list:() => memoryList(),
    memory_preview:() => ({requestId:'memory-request',digest:'memory-digest',confirmationId:'never-forward'}),
    memory:() => ({ok:true})
};
const memoryButton = text => q('memory-panel').querySelectorAll('button').find(button => button.textContent === text);
async function showMemory() {
    q('memory-open').click();
    await until(() => memoryButton('刷新记忆'));
}

test('U7.1 reads memory only on demand and never shows a late result from the previous project', async () => {
    let finish;
    const calls = await openPreflight({memory_list:({workspace}) => workspace === projectPath
        ? new Promise(resolve => { finish=resolve; })
        : memoryList({workspace,projectId:'project-b',entries:[memoryItem({summary:'For project B'})]})});
    assert.equal(calls.some(c => c.action==='memory_list'),false);
    q('memory-open').click();
    await until(() => finish);
    q('compose-workspace').value='C:/project-b';
    q('compose-workspace').dispatch('input');
    assert.equal(q('memory-panel').hidden,true);
    await showMemory();
    finish(memoryList());
    await tick();
    assert.match(q('memory-panel').textContent,/For project B/);
    assert.doesNotMatch(q('memory-panel').textContent,/JDK 17/);
    assert.deepEqual(calls.filter(c=>c.action==='memory_list').map(c=>c.parameters),[{workspace:projectPath},{workspace:'C:/project-b'}]);
    q('compose-workspace').value='relative/path';
    q('compose-workspace').dispatch('input');
    assert.equal(q('memory-panel').hidden,true);
    assert.doesNotMatch(q('memory-panel').textContent,/For project B/);
});

test('U7.1 a replaced registered project cannot disclose another identity’s entries or finish a stale preview', async () => {
    let replaced=true, finish;
    const calls = await openPreflight({...memoryActions,
        memory_list:()=>memoryList({projectId:replaced?'wrong-project':projectId}),
        memory_preview:()=>new Promise(resolve=>{finish=resolve;})});
    q('memory-open').click();
    await until(()=>memoryButton('重新读取'));
    assert.doesNotMatch(q('memory-panel').textContent,/JDK 17/);
    replaced=false;
    memoryButton('重新读取').click();
    await until(()=>memoryButton('启用记忆'));
    memoryButton('启用记忆').click();
    await until(()=>finish);
    q('compose-workspace').value='D:/other';
    q('compose-workspace').dispatch('input');
    finish(memoryActions.memory_preview());
    await tick();
    assert.equal(calls.some(c=>c.action==='memory'),false);
    assert.equal(q('memory-panel').hidden,true);
});

test('U7.1 candidate editing validates the category, single line summary and project-relative path before approval', async () => {
    const calls = await openPreflight({...memoryActions,memory_list:()=>memoryList({enabled:true})});
    await showMemory();
    memoryButton('核对候选').click();
    const editor=q('memory-panel').querySelector('.memory-editor');
    const category=editor.querySelector('select'), summary=editor.querySelector('textarea'), path=editor.querySelector('input');
    assert.deepEqual(category.options.map(option=>option.value),['overview','architecture','convention','decision','pitfall','verification']);
    for (const invalid of ['','a\nb','a'.repeat(4097)]) {
        summary.value=invalid;
        memoryButton('批准条目').click();
        assert.match(editor.textContent,/单行摘要/);
    }
    summary.value='Run tests from src/test';
    category.value='verification';
    for (const invalid of ['','../outside','src/../../outside','D:/outside','/tmp/outside']) {
        path.value=invalid;
        memoryButton('批准条目').click();
        assert.match(editor.textContent,/项目内相对路径/);
    }
    assert.equal(calls.some(c=>c.action==='memory_preview'),false);
    path.value='src/test';
    memoryButton('批准条目').click();
    memoryButton('批准条目').click();
    await until(()=>calls.filter(c=>c.action==='memory_list').length===2);
    assert.deepEqual(calls.filter(c=>c.action==='memory_preview'||c.action==='memory'),[
        {action:'memory_preview',parameters:{workspace:projectPath,revision:'memory-r1',action:'approve',entryId:'entry-1',
            category:'verification',summary:'Run tests from src/test',appliesTo:'src/test'}},
        {action:'memory',parameters:{requestId:'memory-request',digest:'memory-digest'}}
    ]);
    assert.equal(calls.some(c=>c.action==='preview'||c.action==='dispatch'),false);
});

test('U7.2 approved edits, revocation, enable, disable, export and clear use the current revision and native confirmation', async () => {
    let seen=0;
    const calls=await openPreflight({...memoryActions,memory_list:()=>memoryList({
        revision:'r'+(++seen), enabled:seen>=2 && seen<=4, entries:[memoryItem({status:'approved'})]
    })});
    await showMemory();
    for (const [text,action] of [['启用记忆','enable'],['编辑','edit'],['导出到 .workbuddy/','export'],['关闭记忆','disable'],['撤销','revoke'],['清空记忆','clear']]) {
        const revision='r'+seen, current=seen;
        memoryButton(text).click();
        if (action==='edit') {
            q('memory-panel').querySelector('textarea').value='JDK 21';
            memoryButton('确认修改').click();
        }
        await until(()=>seen>current && memoryButton('刷新记忆') && !q('memory-open').disabled);
        const expected={workspace:projectPath,revision,action,entryId:action==='revoke'?'entry-1':null,category:null,summary:null,appliesTo:null};
        if (action==='edit') Object.assign(expected,{entryId:'entry-1',category:'convention',summary:'JDK 21',appliesTo:'.'});
        assert.deepEqual(calls.filter(c=>c.action==='memory_preview').at(-1).parameters,expected);
    }
    assert.equal(calls.filter(c=>c.action==='memory').length,6);
    assert.equal(desktopTimeout('memory'),desktopTimeout('control'));
    assert.equal(desktopTimeout('memory_preview'),desktopTimeout('control_preview'));
});

test('U7.2 changed memory invalidates a revision and retains the original objective without injecting any new parameters', async () => {
    const calls=await openPreflight({...memoryActions,preview:input=>{
        const value=draft(1);
        value.contract.title=input.title;
        value.contract.scope.allowedChanges=input.allowedChanges;
        value.contract.objective=input.objective+' [injected background]';
        value.originalObjective=input.objective;
        value.memory={items:[memoryItem({status:'approved'})],conflicts:['JDK 21 conflicts with JDK 17'],truncated:true,digest:'reference'};
        value.preflight=report();
        value.preflight.binding.revision=1;
        return value;
    }});
    await submit();
    const review=q('review-memory');
    assert.match(review.textContent,/引用 1 条.*冲突.*JDK 21.*已截断.*Use JDK 17.*适用路径 \..*版本 1.*来源 pom.xml/);
    q('revise-task').click();
    assert.equal(q('compose-objective').value,'Check');
    assert.match(q('preview-task').textContent,/第 2 版/);
    await showMemory();
    memoryButton('启用记忆').click();
    await until(()=>calls.filter(c=>c.action==='memory_list').length===2 && !q('memory-open').disabled);
    assert.doesNotMatch(q('preview-task').textContent,/第 2 版/);
    await submit();
    const previews=calls.filter(c=>c.action==='preview');
    assert.equal(previews.length,2);
    assert.deepEqual(previews[1].parameters,previews[0].parameters);
    assert.equal(previews[1].parameters.objective,'Check');
    assert.equal('memory' in previews[1].parameters,false);
});

test('U7.2 stale memory at confirmation blocks a second click until a new preview', async () => {
    let revision=0, rejected=0;
    await openPreflight({preview:input=>{
        const value=draft(++revision);
        value.originalObjective=input.objective;
        value.memory={items:[memoryItem({status:'approved'})],conflicts:[],truncated:false,digest:'reference'};
        value.preflight=report();
        value.preflight.binding.revision=revision;
        return value;
    }});
    const request=globalThis.fetch;
    globalThis.fetch=async (url,init)=>{
        if (JSON.parse(init.body).action==='dispatch') {
            rejected++;
            return Response.json({ok:false,error:{code:'MEMORY_STALE',message:'来源已变化'}});
        }
        return request(url,init);
    };
    await submit();
    q('confirm-task').click();
    await until(()=>q('review-memory')?.textContent.includes('项目记忆已失效'));
    assert.equal(q('confirm-task').disabled,true);
    q('confirm-task').click();
    assert.equal(rejected,1);
    q('revise-task').click();
    await submit();
    assert.equal(q('confirm-task').disabled,false);
});

test('U7.2 read-only desktop connections cannot manage memory and isolation always reads the original project', async () => {
    const readonly=await openPreflight({...memoryActions,catalog:()=>({...catalog(),dispatchEnabled:false}),
        memory_list:()=>memoryList({enabled:true,entries:[memoryItem({status:'approved'})]})});
    await showMemory();
    assert.match(q('memory-panel').textContent,/只读/);
    assert.deepEqual(q('memory-panel').querySelectorAll('button').map(button=>button.textContent),['刷新记忆']);
    assert.equal(readonly.some(call=>call.action==='memory_preview'),false);
    const calls=await openPreflight(memoryActions);
    q('compose-mode').value='isolated';
    q('compose-mode').dispatch('change');
    q('preflight-task').click();
    await until(()=>q('prepare-isolation').hidden===false);
    q('prepare-isolation').click();
    await until(()=>q('isolation-status').textContent.includes('synthetic/worktree'));
    await showMemory();
    assert.deepEqual(calls.find(c=>c.action==='memory_list').parameters,{workspace:projectPath});
});

test('U7.3 expired and revoked entries remain visible, and unsafe display text creates no markup', async () => {
    const unsafe='<img src=x onerror="alert(1)">';
    await openPreflight({...memoryActions,memory_list:()=>memoryList({entries:[
        memoryItem({status:'expired',source:unsafe,summary:unsafe,truncated:true}),
        memoryItem({status:'revoked',id:'entry-2'})
    ]}),preview:()=>{
        const value=draft(1);
        value.contract.objective='Check + injected background';
        value.memory={items:[memoryItem({source:unsafe})],conflicts:[unsafe],truncated:true,digest:'memory-digest'};
        return value;
    }});
    await showMemory();
    assert.match(q('memory-panel').textContent,/已过期.*<img.*摘要已截断.*已撤销/);
    assert.equal(q('memory-panel').querySelector('img'),null);
    assert.equal(memoryButton('编辑'),undefined);
    await submit();
    assert.equal(q('review-memory').querySelector('img'),null);
    assert.match(q('review-memory').textContent,/<img.*已截断/);
    q('revise-task').click();
    assert.equal(q('compose-objective').value,'Check');
});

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

test('U5 an unknown receipt reads only matching evidence and separates preparation from dispatch', async t => {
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
    t.mock.timers.tick(401);
    await tick();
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
