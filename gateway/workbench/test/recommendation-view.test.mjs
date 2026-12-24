import test from 'node:test';
import assert from 'node:assert/strict';
import {installMiniDom,MiniElement} from './support/mini-dom.mjs';
const {body}=installMiniDom();
// Each test installs its own fetch. Delayed edits must stay with that editor,
// even when the next test mounts before the 400 ms debounce has elapsed.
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
const {mountDesktopDispatch,sourceKey}=await import('../dispatch.mjs');
const q=id=>document.getElementById(id);const tick=()=>new Promise(r=>setImmediate(r));
async function until(check){for(let i=0;i<80;i++){if(check())return;await tick()}throw Error('UI did not settle: '+body.textContent.slice(0,600)+' | recommend='+String(q('recommendation')?.hidden))}
const projectPath='C:/synthetic/project',projectId='project-'+'a'.repeat(32);
const wb={key:'wbkey',execution:{executorId:'workbuddy',connectionId:'local-workbuddy',providerId:'workbuddy-native',modelId:'synthetic-model',reasoningEffort:null},credits:'x0.00',pricingVerified:true,blockedReason:null};
const wb2={key:'wb2key',execution:{executorId:'workbuddy',connectionId:'local-workbuddy',providerId:'workbuddy-native',modelId:'synthetic-model-2',reasoningEffort:'high'},credits:'x1.20',pricingVerified:true,blockedReason:null};
const dsh={key:'dshkey',execution:{executorId:'dsh',connectionId:'synthetic-host',providerId:'synthetic-provider',modelId:'synthetic-dsh',reasoningEffort:'low'},credits:null,pricingVerified:false,blockedReason:null};
const catalog=()=>({catalogId:'catalog-1',models:[wb,wb2,dsh],sessions:[{hostId:'synthetic-host',sessionId:'session-1',workspace:projectPath,attached:true,busy:false}],policy:{version:'policy-1',maxAttempts:3,maxTimeoutSeconds:1000,requireFree:false,selectionMode:'user_choice',allowed:[]},errors:[],dispatchEnabled:true,
  sources:[
    {sourceId:sourceKey(wb.execution),executorId:'workbuddy',connectionId:'local-workbuddy',providerId:'workbuddy-native',label:'WorkBuddy · 本机原生来源',state:'online',stateReason:null,dispatchable:true,stoppable:'unknown',models:[wb,wb2]},
    {sourceId:sourceKey(dsh.execution),executorId:'dsh',connectionId:'synthetic-host',providerId:'synthetic-provider',label:'DSH · synthetic-provider · synthetic-host',state:'disabled',stateReason:'DSH 来源未启用；如需使用，请检查现有连接配置。',dispatchable:false,stoppable:'unknown',models:[dsh]}],
  projects:[{projectId,realPath:projectPath,displayName:'project',state:'unverified',observedAt:'2026-11-05T00:00:00.000Z'}],projectIssues:[]});
const draft=revision=>({draftId:'draft-1',taskId:'desktop-task-1',operationId:'desktop-send-1',revision,projectId,workspace:{realPath:projectPath,device:'1',inode:'2'},sessionId:null,digest:'digest-'+revision,quote:{credits:'x0.00',pricingVerified:true,observedAt:'2026-11-05T00:00:00.000Z'},policyVersion:'policy-1',expiresAt:'2026-11-05T23:59:59.000Z',
  contract:{schemaVersion:'workbuddy-executor/vnext-2',taskId:'desktop-task-1',workspaceId:'desktop-1',title:'Synthetic scoped task',objective:'Update only the allowed files',execution:wb.execution,collaboration:{planId:'pending',expectedPlanRevision:'pending'},timeoutSeconds:600,maxAttempts:1,scope:{allowedChanges:['src/**'],permittedMetadata:[]},requiredChecks:[{id:'check-1',kind:'semantic',definition:'Independent check'}]}});
const candidate=(model,over={})=>({selection:model.execution,sourceId:sourceKey(model.execution),sourceLabel:'WorkBuddy · 本机原生来源',sourceState:'online',dispatchable:true,
  cost:{credits:model.credits,pricingVerified:model.pricingVerified,known:model.pricingVerified&&model.credits!==null,zero:model.pricingVerified&&model.credits==='x0.00',label:model.credits===null?'费用未知，可能计费':(model.credits==='x0.00'?'已核实零费率':'观察费率 '+model.credits)},
  resources:{status:'unavailable',reference:null,quotaFreshness:null,quotaRemaining:null,creditBalance:null,routingVerified:false,limitations:['resource_reference_missing','routing_unverified']},
  reasons:[{code:'cost_verified_zero',message:'费率为已核实的零。'},{code:'resource_reference_missing',message:'没有可用的资源引用；余量未知，不当作充足。'}],
  rank:{tier:2,rule:'tier_then_lexicographic'},...over});
const explanation=(over={})=>({schemaVersion:'workbuddy-executor/recommendation-1',explanationVersion:1,readOnly:true,generatedAt:'2026-11-05T12:00:00.000Z',
  decision:'delegate',mode:'recommend',authorization:{state:'none',requires:['preview','confirmation']},attempt:null,nativeAttempt:'none',
  catalog:{catalogId:'catalog-1',observedAt:'2026-11-05T11:59:00.000Z',expiresAt:'2026-11-05T12:05:00.000Z',fresh:true},
  policy:{version:'policy-1',requireFree:false,selectionMode:'user_choice',allowedCount:0,maxAttempts:3,maxTimeoutSeconds:1000,dispatchEnabled:true},
  decisionReason:{code:'delegate_ranked_candidates',message:'按当前政策与能力快照排出首个候选；这不是质量排名。',codes:['cost_verified_zero']},
  userSelection:null,recommended:candidate(wb),candidates:[candidate(wb),candidate(wb2)],
  excluded:[{selection:dsh.execution,sourceLabel:'DSH · synthetic-provider · synthetic-host',code:'source_not_online',message:'来源状态为 disabled；在线不等于可执行。'}],
  missing:[{code:'no_statistics_sample',message:'没有可用的历史统计样本；不据此推断质量、节省或优劣。',severity:'limits'}],
  history:{status:'unavailable',code:'statistics_not_read',window:null,sampleSize:null,coverage:null,limitations:[],claims:{savings:null,superiority:null}},
  constraints:{freeOnly:false,hardCostCap:{status:'none',requested:null,message:null}},
  limitations:['recommendation_only','no_model_call','no_attempt_created','routing_unverified'],notes:[],digest:'a'.repeat(64),drift:null,...over});
function setup(){body.replaceChildren();const sheet=document.createElement('div');sheet.className='sheet';const heading=document.createElement('div');heading.className='page-heading';const tools=document.createElement('div');tools.className='heading-tools';const title=document.createElement('h1');title.id='page-title';const intro=document.createElement('p');intro.className='page-intro';heading.append(title,intro,tools);sheet.append(heading);body.append(sheet);const source=document.createElement('input');source.id='data-source';source.value='live';body.append(source);}
const byText=(tag,text)=>body.descendants().filter(node=>node.tagName===tag&&node.textContent.trim()===text);
function submit(){
    const form=body.descendants().find(node=>node.tagName==='FORM');
    const handlers=[...form.listeners.get('submit')??[]];
    return Promise.all(handlers.map(handler=>handler({type:'submit',preventDefault(){}})));
}
/** A host that answers the recommendation command; `answer` decides each reply. */
async function openEditor({answer=()=>explanation(),statistics=null,reference=null,catalogOverride=null}={}){
    setup();const calls=[];let dispatched=0;
    globalThis.fetch=async(url,init)=>{
        const address=String(url);
        if(address.endsWith('capabilities'))return new Response(JSON.stringify({ok:true,value:{available:true}}));
        if(address.includes('/workbench/v1/statistics'))return statistics?new Response(JSON.stringify(statistics)):new Response(JSON.stringify({ok:false}),{status:503});
        if(address.includes('/workbench/v1/resources/plan-reference'))return reference?new Response(JSON.stringify(reference)):new Response('{}',{status:404});
        const {action,parameters}=JSON.parse(init.body);calls.push({action,parameters});
        if(action==='latest')return new Response(JSON.stringify({ok:true,value:null}));
        if(action==='catalog')return new Response(JSON.stringify({ok:true,value:(catalogOverride||catalog)()}));
        if(action==='preview')return new Response(JSON.stringify({ok:true,value:draft(calls.filter(call=>call.action==='preview').length)}));
        if(action==='dispatch'){dispatched++;return new Response(JSON.stringify({ok:true,value:{requestId:'draft-1',taskId:'desktop-task-1',operationId:'desktop-send-1',state:'launch_requested'}}));}
        if(action==='recommend'){
            const reply=await answer(parameters,calls.filter(call=>call.action==='recommend').length);
            if(reply==='unsupported')return new Response(JSON.stringify({ok:false,error:{code:'DESKTOP_COMMAND_FAILED',message:'Unsupported desktop command.'}}));
            return new Response(JSON.stringify({ok:true,value:reply}));
        }
        return new Response(JSON.stringify({ok:true,value:null}));
    };
    await mountDesktopDispatch({onTask:async()=>{}});q('new-task').click();await until(()=>q('compose-source')&&!q('compose-source').disabled);
    return {calls,dispatched:()=>dispatched};
}
function fillIntent(){
    q('compose-workspace').value=projectPath;q('compose-workspace').dispatch('input');
    q('compose-title').value='Synthetic scoped task';q('compose-objective').value='Update only the allowed files';q('compose-checks').value='Independent check';
}

test('editing the question schedules only one read-only recommendation for the current editor',async t=>{
    const host=await openEditor();
    const start=host.calls.length;
    fillIntent();
    t.mock.timers.tick(399);
    assert.deepEqual(host.calls.slice(start),[]);
    t.mock.timers.tick(1);
    await until(()=>q('recommendation-digest'));
    assert.deepEqual(host.calls.slice(start).map(c=>c.action),['recommend']);
    assert.equal(host.dispatched(),0);
});

test('the explanation shows reasons, exclusions, the missing sample and no authorization',async()=>{
    const host=await openEditor();
    fillIntent();
    q('recommendation-refresh').click();
    await until(()=>q('recommendation-decision'));
    assert.equal(q('recommendation').hidden,false);
    assert.match(q('recommendation-decision').textContent,/建议交给执行器/);
    assert.match(q('recommendation-decision').textContent,/已核实零费率/);
    assert.match(q('recommendation-why').textContent,/费率为已核实的零/);
    assert.match(q('recommendation-why').textContent,/delegate_ranked_candidates/);
    assert.match(q('recommendation-candidates').textContent,/采用此候选/);
    assert.match(q('recommendation-excluded').textContent,/在线不等于可执行/);
    assert.match(q('recommendation-missing').textContent,/没有可用的历史统计样本/);
    assert.match(q('recommendation-history').textContent,/历史统计：不可用/);
    assert.match(q('recommendation-history').textContent,/样本量与时间窗未知/);
    assert.match(q('recommendation-limitations').textContent,/routing_unverified/);
    assert.match(q('recommendation-digest').textContent,/评估 aaaaaaaaaaaaaaaa/);
    assert.match(body.textContent,/推荐不等于授权/);
    assert.equal(host.calls.filter(call=>call.action==='dispatch').length,0,'a recommendation never dispatches');
    assert.equal(host.calls.filter(call=>call.action==='preview').length,0,'a recommendation never prepares a plan');
});

test('a host without the command hides the panel and keeps the composer usable',async()=>{
    const host=await openEditor({answer:()=>'unsupported'});
    fillIntent();
    q('recommendation-refresh').click();
    await until(()=>q('recommendation').hidden===true);
    assert.equal(q('recommendation').hidden,true);
    assert.match(q('catalog-notices').textContent,/DSH 来源未启用/,'the rest of the composer still reports its own state');
    q('compose-source').value=sourceKey(wb.execution);q('compose-source').dispatch('change');
    q('compose-model').value='synthetic-model';q('compose-model').dispatch('change');
    q('compose-effort').value='__none__';q('compose-effort').dispatch('change');
    assert.equal(q('preview-task').disabled,false);
    await submit();await until(()=>q('confirm-task'));
    assert.match(q('revision-note').textContent,/第 1 版/);
    assert.ok(host.calls.some(call=>call.action==='preview'),'preparing a plan does not depend on the recommendation');
});

test('applying a candidate switches the fields and keeps the choice explicit',async()=>{
    const host=await openEditor();
    fillIntent();
    q('recommendation-refresh').click();
    await until(()=>q('recommendation-candidates'));
    const target=body.descendants().filter(node=>node.tagName==='LI'&&/synthetic-model-2/.test(node.textContent))[0];
    const apply=target.descendants().find(node=>node.tagName==='BUTTON');
    apply.click();
    await until(()=>q('compose-model').value==='synthetic-model-2');
    assert.equal(q('compose-source').value,sourceKey(wb2.execution));
    assert.equal(q('compose-effort').value,'high');
    assert.match(body.textContent,/已改用 synthetic-model-2 · high/);
    q('recommendation-refresh').click();
    await until(()=>host.calls.filter(call=>call.action==='recommend').length>=2);
    const last=host.calls.filter(call=>call.action==='recommend').at(-1);
    assert.equal(last.parameters.constraints?.selection?.modelId,'synthetic-model-2','the chosen candidate is sent as an explicit choice');
});

test('a changed snapshot blocks the confirmation instead of dispatching',async()=>{
    const host=await openEditor({answer:(parameters)=>parameters.previous?explanation({digest:'b'.repeat(64),drift:{codes:['catalog_changed','policy_changed'],message:'能力快照与政策已更新。',blockedForDispatch:true}}):explanation()});
    fillIntent();
    q('compose-source').value=sourceKey(wb.execution);q('compose-source').dispatch('change');
    q('compose-model').value='synthetic-model';q('compose-model').dispatch('change');
    q('compose-effort').value='__none__';q('compose-effort').dispatch('change');
    q('recommendation-refresh').click();
    await until(()=>q('recommendation-decision'));
    await submit();await until(()=>q('confirm-task'));
    q('confirm-task').click();
    await until(()=>/能力快照或政策已变化/.test(body.textContent));
    assert.match(body.textContent,/catalog_changed、policy_changed/);
    assert.match(body.textContent,/不会按旧解释派工/);
    assert.equal(host.dispatched(),0,'no dispatch on an outdated explanation');
    assert.equal(q('confirm-task').disabled,false,'the user may return and review again');
});

test('an unchanged snapshot lets the confirmed dispatch proceed',async()=>{
    const host=await openEditor({answer:(parameters)=>parameters.previous?explanation({drift:{codes:[],message:'与上次评估一致。',blockedForDispatch:false}}):explanation()});
    fillIntent();
    q('compose-source').value=sourceKey(wb.execution);q('compose-source').dispatch('change');
    q('compose-model').value='synthetic-model';q('compose-model').dispatch('change');
    q('compose-effort').value='__none__';q('compose-effort').dispatch('change');
    q('recommendation-refresh').click();
    await until(()=>q('recommendation-decision'));
    await submit();await until(()=>q('confirm-task'));
    q('confirm-task').click();
    await until(()=>host.dispatched()===1);
    assert.equal(host.calls.filter(call=>call.action==='dispatch').length,1);
});

async function editAfterRecommendation(answer) {
    const host = await openEditor({answer, catalogOverride:()=>({...catalog(), capabilityId:'choices-1'})});
    fillIntent();
    q('compose-source').value=sourceKey(wb.execution);q('compose-source').dispatch('change');
    q('compose-model').value='synthetic-model';q('compose-model').dispatch('change');
    q('compose-effort').value='__none__';q('compose-effort').dispatch('change');
    q('recommendation-refresh').click();
    await until(()=>q('recommendation-decision'));
    q('compose-objective').value='Check the newly specified scope';
    q('compose-allowedChanges').value='test/**';
    q('compose-checks').value='Check the new output';
    q('compose-timeoutSeconds').value='180';
    return host;
}

test('preview binds a recommendation to the final edits even before the debounce fires', async ()=>{
    const host = await editAfterRecommendation(parameters=>{
        const digest = parameters.intent.timeoutSeconds === 180 ? 'b'.repeat(64) : 'a'.repeat(64);
        return explanation({digest, catalog:{catalogId:'choices-1',fresh:true},
            drift:parameters.previous ? {blockedForDispatch:parameters.previous.digest!==digest,codes:['snapshot_changed']} : null});
    });
    await submit();await until(()=>q('confirm-task'));
    assert.equal(host.dispatched(),0);
    const baseline=host.calls.filter(call=>call.action==='recommend').at(-1).parameters;
    assert.equal(baseline.previous,undefined);
    assert.deepEqual(baseline.intent.allowedChanges,['test/**']);
    assert.deepEqual(baseline.intent.checks,['Check the new output']);
    assert.equal(baseline.intent.objective,'Check the newly specified scope');
    assert.equal(baseline.intent.timeoutSeconds,180);
    q('confirm-task').click();
    await until(()=>host.dispatched()===1);
    const check=host.calls.filter(call=>call.action==='recommend').at(-1).parameters;
    assert.equal(check.previous.digest,'b'.repeat(64));
    assert.deepEqual(check.intent,baseline.intent);
    assert.deepEqual(check.constraints,baseline.constraints);
});

test('editing the intent cannot accept a new capability snapshot, policy or unavailable model', async ()=>{
    for (const change of [{catalog:{catalogId:'choices-2',fresh:true}}, {policy:{version:'policy-2'}},
            {catalog:{catalogId:'choices-1',fresh:false}}, {userSelection:{status:'unavailable'}}]) {
        const host = await editAfterRecommendation(parameters=>explanation({
            catalog:{catalogId:'choices-1',fresh:true}, ...(parameters.intent.timeoutSeconds===180 ? change : {})
        }));
        await submit();
        assert.match(body.textContent,/刷新来源与费率后重新核对/);
        assert.equal(host.calls.filter(call=>call.action==='preview').length,0);
        assert.equal(host.dispatched(),0);
        assert.equal(q('compose-objective').value,'Check the newly specified scope');
    }
});

test('an edit during the refreshed evaluation cannot reach preview or replace the new input', async ()=>{
    const pending = Promise.withResolvers();
    const host = await editAfterRecommendation(parameters=>parameters.intent.timeoutSeconds===180 ? pending.promise : explanation());
    const waiting = submit();
    await until(()=>host.calls.some(call=>call.action==='recommend'&&call.parameters.intent.timeoutSeconds===180));
    assert.equal(q('preview-task').disabled,true);
    q('compose-objective').value='Later edit';
    pending.resolve(explanation({catalog:{catalogId:'choices-1',fresh:true}}));
    await waiting;
    assert.match(body.textContent,/核对期间草稿或数据来源已变化/);
    assert.equal(q('compose-objective').value,'Later edit');
    assert.equal(q('preview-task').disabled,false);
    assert.equal(host.calls.filter(call=>call.action==='preview').length,0);
    assert.equal(host.dispatched(),0);
});

async function reviewedWithPendingCheck() {
    const pending = Promise.withResolvers();
    const host = await openEditor({answer:parameters=>parameters.previous ? pending.promise : explanation()});
    fillIntent();
    q('compose-source').value=sourceKey(wb.execution);q('compose-source').dispatch('change');
    q('compose-model').value='synthetic-model';q('compose-model').dispatch('change');
    q('compose-effort').value='__none__';q('compose-effort').dispatch('change');
    q('recommendation-refresh').click();
    await until(()=>q('recommendation-decision'));
    await submit();await until(()=>q('confirm-task')&&!q('confirm-task').disabled);
    q('confirm-task').click();
    await until(()=>host.calls.some(call=>call.action==='recommend' && call.parameters.previous));
    return {host,pending};
}

test('a pending recommendation check locks the agreement before a double click or a return to editing', async ()=>{
    const {host,pending}=await reviewedWithPendingCheck();
    assert.equal(q('confirm-task').disabled,true);
    assert.equal(q('revise-task').disabled,true);
    assert.equal(q('new-task').disabled,true);
    assert.equal(document.querySelector('.dispatch-back').disabled,true);
    // Directly deliver queued events even though a browser now disables the controls.
    q('confirm-task').dispatch('click');
    q('revise-task').dispatch('click');
    q('new-task').dispatch('click');
    document.querySelector('.dispatch-back').dispatch('click');
    assert.equal(q('task-compose').hidden,false);
    assert.equal(host.calls.filter(call=>call.action==='recommend'&&call.parameters.previous).length,1);
    assert.equal(host.dispatched(),0);
    pending.resolve(explanation({drift:{blockedForDispatch:false,codes:[]}}));
    await until(()=>host.dispatched()===1);
    assert.deepEqual(host.calls.filter(call=>call.action==='dispatch').map(x=>x.parameters),[{draftId:'draft-1',digest:'digest-1'}]);
});

test('a pending check cannot open confirmation after changing to demo data', async ()=>{
    const {host,pending}=await reviewedWithPendingCheck();
    q('data-source').value='demo';
    pending.resolve(explanation({drift:{blockedForDispatch:false,codes:[]}}));
    await until(()=>!q('revise-task').disabled);
    assert.equal(host.dispatched(),0);
    assert.equal(q('confirm-task').disabled,true);
});

test('a failed recheck preserves the draft and does not send a dispatch request', async ()=>{
    const {host,pending}=await reviewedWithPendingCheck();
    pending.reject(Error('network unavailable'));
    await until(()=>!q('confirm-task').disabled);
    assert.match(body.textContent,/未能重新核对推荐，尚未派工/);
    assert.equal(q('revise-task').disabled,false);
    assert.equal(host.dispatched(),0);
});

const withResources = has => candidate(wb, {resources:{status:has?'fresh':'unavailable',reference:null,quotaFreshness:has?'fresh':null,quotaRemaining:has?12000:null,creditBalance:has?'x4.00':null,routingVerified:false,limitations:has?['routing_unverified']:['resource_reference_missing']}});
test('the statistics window and the resource reference reach the panel when available',async()=>{
    await openEditor({
        statistics:{schemaVersion:'workbuddy-executor/statistics-1',window:{from:'2026-10-01T00:00:00.000Z',to:null},coverage:{tasksRead:20,tasksIncluded:12,tasksExcludedOutsideWindow:8,tasksWithoutEvents:0,tasksIncomplete:0,eventsRead:60,tasksTruncated:0,eventsTruncated:0},limitations:[],claims:{savings:null,superiority:null}},
        reference:{schemaVersion:'workbuddy-executor/plan-resource-reference-1',generatedAt:'2026-11-05T11:58:00.000Z',execution:wb.execution,routingVerified:false,attribution:'execution_link_declared',association:{status:'linked'},quota:{unit:'tokens',freshness:'fresh',remaining:12000,limitations:[]},credit:{unit:'credit',balance:'x4.00',cacheFreshness:'fresh',limitations:[]},caveats:['resource_reference_only','not_task_usage','not_a_spend_limit','routing_unverified']},
        answer:parameters=>{
            const has = Array.isArray(parameters.resources) && parameters.resources.length > 0;
            return explanation({
                candidates:[withResources(has)],
                recommended:withResources(has),
                history:{status:'partial',code:'statistics_partial_coverage',window:{from:'2026-10-01T00:00:00.000Z',to:null},sampleSize:12,coverage:{tasksIncluded:12},limitations:[],claims:{savings:null,superiority:null}},
            });
        },
    });
    fillIntent();
    q('recommendation-refresh').click();
    await until(()=>q('recommendation-decision')&&/资源引用新鲜/.test(q('recommendation-decision').textContent));
    assert.match(q('recommendation-history').textContent,/仅部分覆盖/);
    assert.match(q('recommendation-history').textContent,/样本 12 项/);
    assert.match(q('recommendation-history').textContent,/2026-10-01T00:00:00.000Z 至 现在/);
});

test('missing resource facts stay unknown, and a hard cap is disclosed as unsupported',async()=>{
    const host=await openEditor({answer:()=>explanation({
        recommended:candidate(wb2),
        candidates:[candidate(wb2),candidate(dsh)],
        constraints:{freeOnly:false,hardCostCap:{status:'unsupported',requested:'x5.00',message:'费率不构成硬性上限'}},
    })});
    fillIntent();
    q('recommendation-refresh').click();
    await until(()=>q('recommendation-decision'));
    assert.match(q('recommendation-candidates').textContent,/剩余额度未知/,'a missing quota is not shown as a number');
    assert.match(q('recommendation-candidates').textContent,/余额未知/);
    assert.match(q('recommendation-candidates').textContent,/费用未知，可能计费/);
    assert.match(q('recommendation-authority').textContent,/建议不授予派工权/);
    assert.match(q('recommendation-authority').textContent,/预览与本机确认/);
    assert.match(q('recommendation-authority').textContent,/记录的执行轮次：无/);
    assert.match(q('recommendation-cost-cap').textContent,/不支持硬性花费上限/);
    assert.match(q('recommendation-cost-cap').textContent,/x5\.00/);
    assert.equal(/免费|上限已生效/.test(q('recommendation-cost-cap').textContent),false,'an unsupported cap is never presented as a guarantee');
    assert.equal(host.calls.filter(call=>call.action==='dispatch').length,0);
    assert.equal(host.calls.filter(call=>call.action==='preview').length,0);
});

test('a direct decision names the recomposition and still creates no attempt',async()=>{
    const host=await openEditor({answer:()=>explanation({decision:'direct',recommended:null,candidates:[],excluded:[],
        decisionReason:{code:'direct_work_is_cheaper',message:'这个任务在本机直接完成更快。',codes:[]}})});
    fillIntent();
    q('recommendation-refresh').click();
    await until(()=>q('recommendation-decision'));
    assert.match(q('recommendation-decision').textContent,/建议直接处理/);
    assert.match(q('recommendation-direct').textContent,/建议直接处理/);
    assert.match(q('recommendation-authority').textContent,/记录的执行轮次：无/);
    assert.match(q('recommendation-authority').textContent,/原生派工：未发生/);
    assert.equal(host.calls.filter(call=>call.action==='dispatch').length,0);
});

const optionText=id=>{const select=q(id);return select.children.find(option=>option.value===select.value)?.textContent.trim()??''};

test('the composer preselects no model or effort, and reading the catalog prepares nothing',async()=>{
    const host=await openEditor();
    assert.equal(q('compose-model').value,'');
    assert.equal(q('compose-effort').value,'');
    assert.match(q('compose-model').children[0].textContent.trim(),/^请(先选择来源|选择精确模型)$/);
    assert.match(q('compose-effort').children[0].textContent.trim(),/^请(先选择模型|选择推理档位)$/);
    assert.match(q('compose-rate').textContent,/请选择完整模型/);
    assert.match(body.textContent,/读取可用目录不会准备或切换模型/);
    assert.equal(host.calls.filter(call=>call.action==='preview'||call.action==='dispatch').length,0);
});

test('an unknown price is a choice the user makes knowingly, not a silent block',async()=>{
    const unknown={...wb,key:'wb-unknown',execution:{...wb.execution,modelId:'synthetic-unknown'},credits:null,pricingVerified:false,blockedReason:null};
    const base=catalog();
    const host=await openEditor({catalogOverride:()=>({...base,models:[unknown]})});
    q('compose-workspace').value=projectPath;q('compose-workspace').dispatch('input');
    q('compose-source').value=sourceKey(wb.execution);q('compose-source').dispatch('change');
    q('compose-model').value='synthetic-unknown';q('compose-model').dispatch('change');
    q('compose-effort').value='__none__';q('compose-effort').dispatch('change');
    assert.equal(optionText('compose-model'),'synthetic-unknown');
    assert.match(q('compose-rate').textContent,/费用未知/);
    assert.equal(q('preview-task').disabled,false);
    assert.match(body.textContent,/本页只准备约定/);
    assert.equal(host.calls.filter(call=>call.action==='dispatch').length,0);
});

test('a Chinese project path is located by identity among several candidates',async()=>{
    const chinese='C:/合成/项目 甲';
    const base=catalog();
    await openEditor({catalogOverride:()=>({...base,projects:[
        {projectId,realPath:chinese,displayName:'项目 甲',state:'unverified',observedAt:'2026-11-05T00:00:00.000Z'},
        {projectId:'project-'+'b'.repeat(32),realPath:'C:/synthetic/other',displayName:'other',state:'unverified',observedAt:'2026-11-05T00:00:00.000Z'}]})});
    q('compose-workspace').value=chinese;q('compose-workspace').dispatch('input');
    q('compose-source').value=sourceKey(wb.execution);q('compose-source').dispatch('change');
    q('compose-model').value='synthetic-model';q('compose-model').dispatch('change');
    q('compose-effort').value='__none__';q('compose-effort').dispatch('change');
    await until(()=>!q('preview-task').disabled);
    assert.match(body.textContent,/项目 甲/);
});

test('adopting a recommendation only fills the form and never dispatches',async()=>{
    const host=await openEditor();
    fillIntent();
    q('recommendation-refresh').click();
    await until(()=>q('recommendation-decision'));
    const adopt=body.descendants().find(node=>node.tagName==='BUTTON'&&node.textContent.trim()==='采用此候选');
    assert.ok(adopt,'the recommendation offers one candidate to adopt');
    adopt.click();
    assert.equal(q('compose-model').value,wb.execution.modelId);
    assert.match(body.textContent,/仍需核对约定/);
    assert.equal(host.calls.filter(call=>call.action==='dispatch').length,0);
    assert.equal(host.dispatched(),0);
});

const performanceSample = (over={}) => ({
    valid:10, firstPass:7, reworked:3, medianMs:12345,
    coverage:{measured:10,total:13},
    excluded:{cancelled:1, blocked:1, checker_error:1, unfinished:0, unknown:0},
    costs:{status:'unknown',requests:0,amounts:[],coveredTasks:0}, used:true,
    message:'样本满足原档内比较条件。', ...over,
});
function ranked(category, performance=performanceSample(), over={}) {
    const first = candidate(wb2,{performance});
    const ranking = {category, from:'2026-10-06T12:00:00.000Z', to:'2026-11-05T12:00:00.000Z',
        generatedAt:'2026-11-05T12:01:00.000Z', used:performance.used,
        message:performance.used?'仅调整同档顺序。':'同档至少一个候选不足 10 个有效样本。',
        limitations:['仅统计可验证的历史任务。']};
    return explanation({explanationVersion:2, recommended:first, candidates:[first,candidate(wb)],
        history:{...explanation().history,ranking}, ...over});
}
const chooseType = category => {
    q('recommendation-category').value=category;
    q('recommendation-category').dispatch('change');
};
const selectManualModel = () => {
    q('compose-source').value=sourceKey(wb.execution);q('compose-source').dispatch('change');
    q('compose-model').value=wb.execution.modelId;q('compose-model').dispatch('change');
    q('compose-effort').value='__none__';q('compose-effort').dispatch('change');
};

test('U13 shows reviewed denominators, time window, exclusions and missing spend without adopting a choice',async()=>{
    const host=await openEditor({answer:parameters=>ranked(parameters.intent.category)});
    fillIntent();
    const selector=q('recommendation-category');
    assert.equal(selector.value,'auto');
    assert.deepEqual(selector.children.map(o=>o.value),['auto','java_backend','frontend','fix','review','research']);
    chooseType('frontend');
    await until(()=>q('recommendation-ranking'));
    const summary=q('recommendation-ranking'), details=document.querySelector('.recommendation-performance');
    assert.equal(summary.getAttribute('data-used'),'true');
    assert.match(summary.textContent,/前端 · 已参考历史表现排序/);
    assert.match(summary.textContent,/2026-10-06T12:00:00.000Z 至 2026-11-05T12:00:00.000Z/);
    assert.match(summary.textContent,/统计更新时间 2026-11-05T12:01:00.000Z/);
    assert.match(summary.textContent,/仅统计可验证的历史任务/);
    assert.match(details.textContent,/有效样本 10\/13.*首轮通过 7\/10.*返工 3\/10/);
    assert.match(details.textContent,/耗时中位数 12\.345 秒 · 时长覆盖 10\/10/);
    assert.match(details.textContent,/取消 1 · 阻塞 1 · 检查器异常 1 · 未完成 0 · 未知 0/);
    assert.match(details.textContent,/历史费用未知 · 费用覆盖 0\/13/);
    assert.doesNotMatch(details.textContent,/免费|节省/);
    assert.equal(q('compose-model').value,'');
    assert.equal(q('compose-effort').value,'');
    assert.deepEqual(host.calls.filter(c=>c.action==='recommend').map(c=>c.parameters.intent.category),['frontend']);
    assert.equal(host.dispatched(),0);
});

test('U13 type changes and refresh preserve a manual choice and send only read-only recommendations',async()=>{
    const partial = performanceSample({valid:9,firstPass:6,coverage:{measured:8,total:12},
        costs:{status:'partial',requests:3,coveredTasks:2,amounts:[{unit:'CNY',amount:'0.30'},{unit:'USD',amount:'1.25'}]},
        used:false,message:'样本不足，保留原排序。'});
    const host=await openEditor({answer:parameters=>ranked(parameters.intent.category??'unknown',partial)});
    fillIntent();selectManualModel();
    const start = host.calls.length;
    chooseType('review');await until(()=>q('recommendation-ranking'));
    assert.equal(q('recommendation-ranking').getAttribute('data-used'),'false');
    assert.match(q('recommendation-ranking').textContent,/不足 10 个有效样本/);
    assert.match(document.querySelector('.recommendation-performance').textContent,/时长覆盖 8\/9/);
    assert.match(document.querySelector('.recommendation-costs').textContent,/部分费用 0.30 CNY、1.25 USD，其余未知 · 费用覆盖 2\/12/);
    const oldButton=q('recommendation-candidates').querySelector('button');
    chooseType('fix');
    assert.equal(q('recommendation-ranking'),null);
    oldButton.click();
    await until(()=>q('recommendation-ranking'));
    assert.match(q('recommendation-ranking').textContent,/修复/);
    q('recommendation-refresh').click();
    await until(()=>host.calls.length===start+3);
    chooseType('auto');await until(()=>q('recommendation-ranking'));
    const calls=host.calls.slice(start);
    assert.deepEqual(calls.map(c=>c.action),['recommend','recommend','recommend','recommend']);
    assert.deepEqual(calls.map(c=>c.parameters.intent.category),['review','fix','fix',undefined]);
    for(const call of calls)assert.deepEqual(call.parameters.constraints.selection,wb.execution);
    assert.equal(q('compose-model').value,wb.execution.modelId);
    assert.equal(q('compose-effort').value,'__none__');
    assert.equal(host.dispatched(),0);
    chooseType('frontend');await until(()=>q('recommendation-ranking'));
    await submit();await until(()=>q('confirm-task'));
    assert.ok(!('category' in host.calls.find(c=>c.action==='preview').parameters));
});

test('U13 an outdated category response cannot replace a newer category or repopulate stale candidates',async()=>{
    const pending=Promise.withResolvers();
    const host=await openEditor({answer:p=>p.intent.category==='research'?pending.promise:ranked(p.intent.category)});
    fillIntent();chooseType('research');
    await until(()=>host.calls.some(c=>c.action==='recommend'&&c.parameters.intent.category==='research'));
    chooseType('java_backend');await until(()=>q('recommendation-ranking'));
    pending.resolve(ranked('research'));await tick();await tick();
    assert.match(q('recommendation-ranking').textContent,/Java 后端/);
    assert.doesNotMatch(q('recommendation-ranking').textContent,/资料整理/);
    assert.equal(q('compose-model').value,'');
    assert.equal(host.dispatched(),0);
});

test('U13 a handpicked item outside the returned shortlist shows only its own provider and effort counts',async()=>{
    const userSelection={status:'available',selection:wb.execution};
    const chosen=candidate(wb,{performance:performanceSample()});
    const others=Array.from({length:20},(_,i)=>candidate(wb,{
        selection:{...wb.execution,reasoningEffort:i?'max':null,providerId:'other-'+i},
        performance:performanceSample({firstPass:9,reworked:1}),
    }));
    const host=await openEditor({answer:()=>ranked('frontend',chosen.performance,{
        userSelection,recommended:chosen,candidates:others,
    })});
    fillIntent();selectManualModel();chooseType('frontend');
    await until(()=>q('recommendation-specified'));
    assert.equal(q('recommendation-candidates').children.length,8);
    assert.match(q('recommendation-candidates').textContent,/首轮通过 9\/10/);
    assert.doesNotMatch(q('recommendation-candidates').textContent,/首轮通过 7\/10/);
    assert.match(q('recommendation-specified').textContent,/首轮通过 7\/10/);
    assert.doesNotMatch(q('recommendation-specified').textContent,/首轮通过 9\/10/);
    assert.equal(q('recommendation-specified').querySelector('button'),null);
    assert.equal(q('compose-model').value,wb.execution.modelId);
    assert.equal(host.dispatched(),0);
});

test('U13 a reported unavailable user selection waits for a refresh or a different explicit selection',async()=>{
    let offline=true;
    const host=await openEditor({answer:parameters=>ranked('fix',performanceSample(),offline ? {
        decision:'wait',recommended:null,userSelection:{status:'unavailable',selection:parameters.constraints.selection},
        decisionReason:{code:'user_selection_unavailable',message:'当前来源不可用',codes:[]},
    }:{userSelection:{status:'available',selection:wb.execution},recommended:candidate(wb)})});
    fillIntent();selectManualModel();chooseType('fix');
    await until(()=>q('recommendation-unavailable'));
    assert.match(q('recommendation-unavailable').textContent,/等待来源恢复或重新选择/);
    assert.equal(q('compose-model').value,wb.execution.modelId);
    assert.equal(q('preview-task').disabled,true);
    await submit();
    assert.equal(host.calls.filter(c=>c.action==='preview'||c.action==='dispatch').length,0);
    offline=false;
    q('recommendation-refresh').click();await until(()=>!q('recommendation-unavailable'));
    assert.equal(q('preview-task').disabled,false);
    assert.equal(q('compose-model').value,wb.execution.modelId);
    assert.equal(host.dispatched(),0);
});

test('U13 a newly unavailable selection cannot dispatch even when the host omitted drift reasons',async()=>{
    const {host,pending}=await reviewedWithPendingCheck();
    pending.resolve(explanation({decision:'wait',recommended:null,
        userSelection:{status:'unavailable',selection:wb.execution},drift:null}));
    await until(()=>!q('confirm-task').disabled);
    assert.match(body.textContent,/指定项当前不可用/);
    assert.equal(host.dispatched(),0);
});
