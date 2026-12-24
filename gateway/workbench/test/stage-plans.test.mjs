import test from 'node:test';
import assert from 'node:assert/strict';
import { installMiniDom, MiniElement } from './support/mini-dom.mjs';
import { mountMasterView } from '../master-view.mjs';
import { desktopTimeout } from '../dispatch.mjs';

MiniElement.prototype.showModal=function(){ this.open=true; };
MiniElement.prototype.close=function(){ this.open=false; this.dispatch('close'); };
MiniElement.prototype.focus=function(){ document.activeElement=this; };
const tick=()=>new Promise(resolve=>setImmediate(resolve));
const workspace='C:/station';
const stageNames=['requirements','survey','backend','frontend','integration','review'];
function proposal() {
    const roles=['需求澄清','只读调查','后端实现','前端实现','联调验证','最终验收'];
    return {title:'快递驿站超时提醒',objective:'核对超时提醒',stages:stageNames.map((id,i)=>{
        const inputRefs=i===4?['backend','frontend']:i?[stageNames[i-1]]:[];
        const requirement=i===1?'report':i===3||i===4?'adopted':'accepted';
        return {id,role:roles[i],objective:'核对 '+id,inputRefs,dependencies:inputRefs.map(stageId=>({stageId,requirement})),
            scope:{allowedChanges:i===2?['server/**']:[],permittedMetadata:[]},deliverables:['交付 '+id],
            deliveryConditions:['验收 '+id],requiredChecks:[{id:'check-'+id,kind:'semantic',definition:'验证 '+id}],
            timeoutSeconds:600,maxAttempts:1};
    })};
}
const savedPlan = () => ({...proposal(),id:'station',workspace,projectId:'project-1',revision:1,
    bindings:[{stageId:'backend',draftId:'draft-server',taskId:null}]});

async function open({saved=savedPlan(),desktop=true,override,otherPlans=[],getDetail,onTask}={}) {
    installMiniDom();
    document.documentElement={style:{overflow:''}};
    const reads=[],requests=[];
    let pending, available=desktop, timer;
    const view=mountMasterView({onTask,interval:callback=>{timer=callback;},canEditPlans:()=>available,
        fetcher:async url=>{
            reads.push(url);
            if(url.endsWith('/master-tasks')) return Response.json({masterTasks:[{id:'legacy',title:'旧主任务',subtasks:[]}]});
            if(url.endsWith('/stage-plans')) return Response.json({plans:[saved,...otherPlans].filter(Boolean)
                .map(plan=>({...plan,stageCount:plan.stages.length}))});
            if(getDetail && url.includes('/stage-plans?id=')) return getDetail(url.split('=')[1]);
            if(url.endsWith('/stage-plans?id='+saved?.id)) return Response.json({plan:saved});
            throw Error('Unexpected read '+url);
        },
        request:async (action,input)=>{
            requests.push({action,input:structuredClone(input)});
            if (override) {
                const result=await override(action,input);
                if (result) return result;
            }
            if(action==='stages_preview'){
                const {expectedRevision,...terms}=input;
                pending={...terms,revision:(expectedRevision??0)+1,projectId:'project-1'};
                return {ok:true,plan:pending,requestId:'plan-request',digest:'terms',confirmationId:'private'};
            }
            if(action!=='stages_save') throw Error('Unexpected desktop action');
            saved=structuredClone(pending);
            return {ok:true,plan:saved};
        }});
    const button=name=>view.panel.querySelectorAll('button').find(node=>node.textContent===name);
    const field=(key,selector='.stage-layout')=>{
        const root=view.panel.querySelector(selector);
        return root.descendants().find(node=>node.getAttribute('data-field')===key);
    };
    const change=(input,value)=>{input.value=value;input.dispatch(input.tagName==='SELECT'?'change':'input');};
    const click=async name=>{assert.ok(button(name),'button '+name);button(name).click();await tick();};
    const importFile=async data=>{
        const file=view.panel.querySelectorAll('input').find(input=>input.getAttribute('type')==='file');
        const text=JSON.stringify(data);
        file.files=[{size:Buffer.byteLength(text),text:async()=>text}];
        file.dispatch('change');
        await tick();
    };
    view.open();await tick();
    assert.deepEqual(reads,['/workbench/v1/master-tasks']);
    await click('阶段计划');
    return {panel:view.panel,view,reads,requests,field,change,button,click,importFile,timer,
        desktop(value){available=value;},saved:()=>saved};
}

test('U8.1 readonly browsing uses separate GETs, leaves legacy summaries intact and escapes plan text',async()=>{
    const plan=savedPlan();
    plan.stages[1].objective='<img src=x onerror=alert(1)>';
    const {panel,reads,requests,button,click,timer}=await open({saved:plan,desktop:false});
    assert.deepEqual(reads.slice(1),['/workbench/v1/stage-plans','/workbench/v1/stage-plans?id=station']);
    assert.equal(panel.querySelectorAll('.stage-detail-row').length,6);
    assert.match(panel.textContent,/只需报告.*<img|<img.*只需报告/);
    assert.match(panel.textContent,/需已验收成果.*draft-server.*需写回原项目.*验收 review/s);
    assert.equal(panel.querySelector('img'),null);
    assert.equal(button('新建计划'),undefined);
    assert.equal(button('编辑计划'),undefined);
    timer();await tick();
    assert.equal(reads.length,3);
    await click('关联任务');
    assert.match(panel.textContent,/旧主任务/);
    assert.equal(panel.querySelectorAll('.stage-detail-row').length,0);
    assert.deepEqual(requests,[]);
});

const handoff = (changes={}) => ({stageId:'backend',draftId:'draft-server',taskId:'task-server',revision:1,
    level:'accepted',summary:'后端接口已核对',files:['server/api.js','tests/api.js'],unresolved:['需确认重试上限'],
    evidenceRefs:['check:api','review:server'],...changes});

test('U8.3 shows only checked handoff fields per stage and preserves the original revision and delivery level',async()=>{
    const plan=savedPlan();
    plan.revision=2;
    plan.bindings.push({stageId:'requirements',draftId:'draft-spec',taskId:null},{stageId:'frontend',draftId:'draft-ui',taskId:'task-ui'});
    const handoffs=[
        handoff({stageId:'frontend',draftId:'draft-ui',taskId:'task-ui',level:'adopted',revision:2,summary:'界面已更新'}),
        handoff({summary:'<img src=x>后端接口已核对',rawReport:'private transcript'}),
        handoff({stageId:'requirements',draftId:'draft-spec',taskId:'task-spec',level:'report',summary:'需求摘要',files:[],unresolved:[]})];
    const {panel,requests,reads}=await open({saved:plan,desktop:false,getDetail:()=>Response.json({plan,handoffs})});
    const [spec,survey,backend,frontend]=panel.querySelectorAll('.stage-detail-row');
    assert.match(spec.querySelector('summary').textContent,/第 1 版交接 · 仅核对报告/);
    assert.match(spec.textContent,/需求摘要.*文件清单无.*未解决问题无/s);
    assert.equal(survey.querySelector('.stage-handoff'),null);
    assert.match(backend.querySelector('summary').textContent,/第 1 版交接 · 已验收/);
    assert.match(backend.textContent,/<img src=x>后端接口已核对.*server\/api.js\ntests\/api.js.*需确认重试上限/s);
    assert.match(backend.textContent,/task-server.*check:api\nreview:server.*当时的核对结果.*draft-server/s);
    assert.doesNotMatch(backend.textContent,/已采纳|尚未关联|界面已更新/);
    assert.match(frontend.querySelector('summary').textContent,/第 2 版交接 · 已采纳至原项目/);
    assert.doesNotMatch(panel.textContent,/private transcript/);
    for (const tag of ['img','a','button']) assert.equal(backend.querySelector(tag),null);
    assert.deepEqual(reads.slice(1),['/workbench/v1/stage-plans','/workbench/v1/stage-plans?id=station']);
    assert.deepEqual(requests,[]);
});

test('U8.3 rejects mismatched drafts, invalid versions and malformed handoff fields without losing the plan',async()=>{
    const plan=savedPlan();
    for (const change of [{draftId:'replaced'},{stageId:'survey'},{revision:2},{revision:0},{level:'unknown'},{files:[{}]}]) {
        const {panel}=await open({saved:plan,getDetail:()=>Response.json({plan,handoffs:[handoff(change)]})});
        assert.equal(panel.querySelectorAll('.stage-detail-row').length,6);
        assert.equal(panel.querySelector('.stage-handoff'),null);
        assert.doesNotMatch(panel.textContent,/后端接口已核对|版交接/);
    }
});

test('U8.3/U9.1 changing plans clears handoffs and the queue immediately and tolerates a legacy detail response',async()=>{
    const {plan,queue}=queued(), other={...plan,id:'other',title:'新计划'};
    let resolveOther;
    const next=new Promise(resolve=>{resolveOther=resolve;});
    const {panel,change,requests}=await open({saved:plan,otherPlans:[other],getDetail:id=>id===plan.id
        ? Response.json({plan,handoffs:[handoff()],queue}) : next});
    assert.match(panel.textContent,/后端接口已核对/);
    assert.ok(panel.querySelector('.stage-queue'));
    change(panel.querySelector('.stage-plans').querySelector('select'),'other');
    assert.doesNotMatch(panel.textContent,/后端接口已核对/);
    assert.equal(panel.querySelector('.stage-queue'),null);
    resolveOther(Response.json({plan:other}));
    await tick();
    assert.match(panel.querySelector('.stage-detail').textContent,/新计划/);
    assert.equal(panel.querySelector('.stage-handoff'),null);
    assert.equal(panel.querySelector('.stage-queue'),null);
    assert.deepEqual(requests,[]);
});

test('U8.3 plan edits and previews do not relay or reuse handoffs even when bindings match',async()=>{
    const plan=savedPlan(), handoffs=[handoff()];
    const {panel,click,requests}=await open({saved:plan,getDetail:()=>Response.json({plan,handoffs}),
        override:()=>({ok:true,plan:{...plan,revision:2},handoffs,requestId:'request',digest:'terms'})});
    assert.match(panel.textContent,/后端接口已核对/);
    await click('编辑计划');
    assert.equal(panel.querySelector('.stage-handoff'),null);
    await click('放弃编辑');
    assert.match(panel.textContent,/后端接口已核对/);
    await click('编辑计划');
    await click('预览计划');
    assert.equal(panel.querySelector('.stage-handoff'),null);
    await click('确认保存');
    assert.match(panel.textContent,/已保存第 2 版/);
    assert.equal(panel.querySelector('.stage-handoff'),null);
    assert.deepEqual(requests.map(item=>item.action),['stages_preview','stages_save']);
    assert.doesNotMatch(JSON.stringify(requests),/handoffs|task-server|后端接口已核对/);
});

function queued(statuses=['completed','waiting_adoption','waiting_confirmation','waiting_dependency','blocked','cancelled']) {
    const plan=savedPlan();
    plan.bindings=stageNames.map(stageId=>({stageId,draftId:stageId==='backend'?'draft-server':'draft-'+stageId,taskId:null}));
    const stages=plan.bindings.map((binding,index)=>({...binding,status:statuses[index],reason:null}));
    return {plan,queue:{revision:plan.revision,nextStageId:stages.find(row=>row.status==='waiting_confirmation')?.stageId??null,stages}};
}

test('U9.1 read-only queue counts deliveries and highlights only the next stage selected by the gateway',async()=>{
    const {plan,queue}=queued();
    queue.stages[2].reason='请核对本阶段的目录、范围与费用。';
    queue.stages.reverse();
    const {panel,requests,reads,click}=await open({saved:plan,desktop:false,getDetail:()=>Response.json({plan,queue})});
    const summary=panel.querySelector('.stage-queue');
    assert.match(summary.textContent,/已完成 1 \/ 6 · 待采纳 1 · 阻塞 1 · 已取消 1/);
    assert.match(summary.textContent,/下一步待确认 · 第 3 阶段 后端实现（backend）/);
    assert.deepEqual(panel.querySelectorAll('.stage-queue-status').map(node=>node.textContent),
        ['已完成','待采纳','待确认','等待前置阶段','已阻塞','已取消']);
    const row=panel.querySelectorAll('.stage-detail-row')[2];
    assert.equal(row.querySelector('summary').getAttribute('aria-current'),'step');
    assert.match(row.textContent,/目录、范围与费用/);
    assert.equal(panel.querySelector('.stage-detail').querySelector('button'),null);
    assert.equal(reads.length,3);
    queue.nextStageId=null;
    await click('刷新计划');
    assert.doesNotMatch(panel.querySelector('.stage-queue').textContent,/下一步待确认/);
    assert.deepEqual(requests,[]);
});

test('U10 pending cross review is neither a delivery nor an adoption request',async()=>{
    const {plan,queue}=queued(['completed','completed','waiting_cross_review','waiting_dependency','waiting_dependency','waiting_dependency']);
    const {panel,requests}=await open({saved:plan,desktop:false,getDetail:()=>Response.json({plan,queue})});
    const summary=panel.querySelector('.stage-queue').textContent;
    assert.match(summary,/已完成 2 \/ 6 · 待采纳 0/);
    assert.doesNotMatch(summary,/下一步待确认/);
    assert.equal(panel.querySelectorAll('.stage-queue-status')[2].textContent,'等待交叉审查');
    assert.deepEqual(requests,[]);
});

test('U9.1 distinguishes queue state from prior handoffs and opens the exact original task with no dispatch',async()=>{
    const {plan,queue}=queued(['ready','running','needs_review','waiting_handoff','paused','reconcile']);
    const taskId='任务/x?#&2';
    Object.assign(queue.stages[2],{taskId,reason:'<img src=x>请独立核对。',rawReport:'hidden report'});
    Object.assign(queue.stages[5],{reason:'请核对原操作。',operationId:'op-6'});
    let opened;
    const {panel,requests}=await open({saved:plan,desktop:false,onTask:id=>{opened=id;},
        getDetail:()=>Response.json({plan,queue,handoffs:[handoff()]})});
    assert.deepEqual(panel.querySelectorAll('.stage-queue-status').map(node=>node.textContent),
        ['已就绪','执行中','待验收','待交接','已暂停','待对账']);
    assert.match(panel.querySelector('.stage-queue').textContent,/已完成 0 \/ 6 · 待采纳 0 · 阻塞 1/);
    assert.match(panel.textContent,/操作编号 op-6/);
    const row=panel.querySelectorAll('.stage-detail-row')[2];
    assert.match(row.textContent,/待验收.*第 1 版交接 · 已验收.*<img src=x>请独立核对/s);
    assert.equal(row.querySelector('img'),null);
    assert.doesNotMatch(row.textContent,/hidden report|尚未关联/);
    const link=row.querySelector('.master-link');
    assert.equal(link.href,'#taskId='+encodeURIComponent(taskId));
    link.onclick({preventDefault(){}});
    assert.equal(opened,taskId);
    assert.equal(panel.open,false);
    assert.deepEqual(requests,[]);
});

test('U9.1 mismatched versions, drafts, unknown states, malformed identifiers and duplicate rows do not offer a next step',async()=>{
    const {plan,queue}=queued();
    const row={...queue.stages[2],taskId:'obsolete',reason:'旧状态'};
    for (const data of [{...queue,revision:2,stages:[row]}, {...queue,stages:[row,row]},
        ...[{draftId:'old'},{status:'unknown'},{taskId:{}},{reason:{}}].map(change=>({...queue,stages:[{...row,...change}]}))]) {
        const {panel}=await open({saved:plan,getDetail:()=>Response.json({plan,queue:data})});
        assert.equal(panel.querySelector('.stage-queue'),null);
        assert.doesNotMatch(panel.textContent,/obsolete|旧状态|下一步待确认/);
        assert.equal(panel.querySelectorAll('.stage-detail-row').length,6);
    }
});

test('U9.1 discarding edits refreshes queue data, previews and saved responses never reuse it',async()=>{
    const {plan,queue}=queued();
    const {panel,click,requests}=await open({saved:plan,getDetail:()=>Response.json({plan,queue}),
        override:()=>({ok:true,plan:{...plan,revision:2},queue:{...queue,revision:2},requestId:'review',digest:'terms'})});
    const summary=()=>panel.querySelector('.stage-queue');
    assert.match(summary().textContent,/下一步待确认/);
    await click('编辑计划');
    assert.equal(summary(),null);
    queue.nextStageId=null;
    await click('放弃编辑');
    assert.doesNotMatch(summary().textContent,/下一步待确认/);
    await click('编辑计划');
    await click('预览计划');
    assert.equal(summary(),null);
    await click('确认保存');
    assert.equal(summary(),null);
    assert.deepEqual(requests.map(item=>item.action),['stages_preview','stages_save']);
    assert.doesNotMatch(JSON.stringify(requests),/queue|nextStageId|waiting_confirmation/);
});

test('U9.2 pausing holds future work without hiding the running task or offering a new send',async()=>{
    const {plan,queue}=queued(['completed','completed','running','waiting_confirmation','ready','waiting_dependency']);
    queue.control={paused:true,version:1};
    queue.active={stageId:'backend',taskId:'server-3',operationId:'send:3'};
    Object.assign(queue.stages[2],queue.active);
    queue.stages[3].reason='核对下一项并准备启动';
    queue.stages[4].reason='已就绪，待启动';
    const {panel,requests,reads,click}=await open({saved:plan,desktop:false,getDetail:()=>Response.json({plan,queue})});
    const hold=panel.querySelector('.stage-queue-hold');
    assert.match(hold.textContent,/队列已暂停.*原任务仍占用执行名额.*阶段 backend.*server-3.*操作编号 send:3/s);
    assert.match(hold.textContent,/恢复时只同步原任务.*原执行器中停止并核对结果/);
    assert.doesNotMatch(panel.textContent,/待确认|已就绪|启动|未关联当前草稿/);
    assert.deepEqual(panel.querySelectorAll('.stage-queue-status').map(node=>node.textContent),
        ['已完成','已完成','执行中','已暂停','已暂停','等待前置阶段']);
    assert.equal(panel.querySelectorAll('summary').some(node=>node.getAttribute('aria-current')==='step'),false);
    assert.equal(panel.querySelector('.stage-detail').querySelector('button'),null);
    assert.equal(reads.length,3);
    queue.control={paused:false,version:2};
    await click('刷新计划');
    assert.doesNotMatch(panel.textContent,/队列已暂停|下一步待确认/);
    assert.match(panel.querySelector('.stage-queue-hold').textContent,/只同步原任务/);
    assert.deepEqual(requests,[]);
});

test('U9.2 an idle paused queue has no task link and only a fresh unpaused response restores the next step',async()=>{
    const {plan,queue}=queued();
    queue.control={paused:true,version:1};
    queue.active=null;
    const {panel,click,requests}=await open({saved:plan,getDetail:()=>Response.json({plan,queue})});
    const hold=panel.querySelector('.stage-queue-hold');
    assert.match(hold.textContent,/队列已暂停/);
    assert.doesNotMatch(panel.querySelector('.stage-queue').textContent,/占用执行名额|下一步待确认/);
    assert.equal(hold.querySelector('.master-link'),null);
    queue.control={paused:false,version:2};
    await click('刷新计划');
    assert.equal(panel.querySelector('.stage-queue-hold'),null);
    assert.match(panel.querySelector('.stage-queue').textContent,/下一步待确认 · 第 3 阶段/);
    assert.deepEqual(requests,[]);
});

test('U9.2 revised or removed stages keep the original task accessible without linking it to a new draft',async()=>{
    for (const stageId of ['backend','retired']) {
        const {plan,queue}=queued();
        plan.revision=queue.revision=2;
        plan.bindings[2].draftId='new-server';
        queue.stages[2].draftId='new-server';
        queue.control={paused:true,version:3};
        queue.active={stageId,taskId:'原任务/A?#',operationId:'send:original'};
        let opened;
        const {panel,requests}=await open({saved:plan,desktop:false,onTask:id=>{opened=id;},
            getDetail:()=>Response.json({plan,queue})});
        const owner=panel.querySelector('.stage-queue-owner');
        assert.match(owner.textContent,/未关联当前草稿.*原任务\/A.*操作编号 send:original/);
        assert.doesNotMatch(panel.querySelectorAll('.stage-detail-row')[2].textContent,/原任务\/A|send:original/);
        const link=owner.querySelector('.master-link');
        assert.equal(link.href,'#taskId='+encodeURIComponent(queue.active.taskId));
        link.onclick({preventDefault(){}});
        assert.equal(opened,queue.active.taskId);
        assert.equal(panel.open,false);
        assert.deepEqual(requests,[]);
    }
});

test('U9.2 malformed control or owner data never supplies a task link or next step',async()=>{
    const {plan,queue}=queued();
    const active={stageId:'backend',taskId:'old-task',operationId:'old-operation'};
    for (const extra of [{control:{paused:'false',version:1}},{control:{paused:true,version:-1}},
        {active:{...active,operationId:null}},{active:{...active,taskId:{}}},{active,revision:2}]) {
        const {panel}=await open({saved:plan,getDetail:()=>Response.json({plan,queue:{...queue,...extra}})});
        assert.equal(panel.querySelector('.stage-queue'),null);
        assert.doesNotMatch(panel.textContent,/下一步待确认|old-task|old-operation/);
        assert.equal(panel.querySelectorAll('.stage-detail-row').length,6);
    }
});

const previousTask = {stageId:'backend',revision:1,taskId:'旧任务/A?#',operationId:'send:old',status:'blocked'};

test('U9.3 a revised stage links to its closed original without treating it as current work',async()=>{
    for (const status of ['blocked','cancelled']) {
        const {plan,queue}=queued(['completed','completed','waiting_confirmation','waiting_dependency','waiting_dependency','waiting_dependency']);
        plan.revision=queue.revision=2;
        queue.control={paused:true,version:1};
        queue.stages[2].previous={...previousTask,status};
        let opened;
        const {panel,requests,reads}=await open({saved:plan,desktop:false,onTask:id=>{opened=id;},
            getDetail:()=>Response.json({plan,queue})});
        const row=panel.querySelectorAll('.stage-detail-row')[2];
        const history=row.querySelector('.stage-previous');
        assert.match(history.textContent,/第 1 版原任务已关闭.*操作编号 send:old/);
        assert.match(history.textContent,status==='blocked' ? /已阻塞/ : /已取消/);
        assert.match(row.querySelector('summary').textContent,/已暂停/);
        assert.match(panel.querySelector('.stage-queue').textContent,/已完成 2 \/ 6 · 待采纳 0 · 阻塞 0 · 已取消 0/);
        assert.doesNotMatch(panel.textContent,/仍占用执行名额|下一步待确认/);
        const link=history.querySelector('.master-link');
        assert.equal(link.href,'#taskId='+encodeURIComponent(previousTask.taskId));
        link.onclick({preventDefault(){}});
        assert.equal(opened,previousTask.taskId);
        assert.equal(panel.open,false);
        assert.equal(reads.length,3);
        assert.deepEqual(requests,[]);
    }
});

test('U9.3 only closed, earlier same-stage records distinct from the current reservation are shown',async()=>{
    const {plan,queue}=queued();
    plan.revision=queue.revision=3;
    queue.active={stageId:'backend',taskId:'current-task',operationId:'send:current'};
    const current=queue.stages[2];
    Object.assign(current,queue.active,{status:'running',previous:previousTask});
    const {panel,click,requests}=await open({saved:plan,getDetail:()=>Response.json({plan,queue})});
    const owner=panel.querySelector('.stage-queue-owner');
    assert.match(owner.textContent,/current-task/);
    assert.doesNotMatch(owner.textContent,/旧任务|send:old/);
    assert.ok(panel.querySelector('.stage-previous'));
    for (const change of [{revision:0},{revision:3},{revision:4},{revision:1.5},{stageId:'frontend'},{status:'running'},
        {taskId:current.taskId},{operationId:current.operationId},{taskId:{}},{operationId:'\n'},{taskId:'x'.repeat(513)}]) {
        current.previous={...previousTask,...change};
        await click('刷新计划');
        assert.equal(panel.querySelector('.stage-previous'),null);
        assert.match(panel.querySelector('.stage-queue-owner').textContent,/current-task/);
    }
    Object.assign(current,{status:'waiting_confirmation',taskId:null,operationId:null,previous:{...previousTask,taskId:queue.active.taskId}});
    await click('刷新计划');
    assert.equal(panel.querySelector('.stage-previous'),null);
    assert.doesNotMatch(panel.textContent,/下一步待确认|原任务已关闭/);
    assert.deepEqual(requests,[]);
});

test('U9.3 blocked stages name distinct failed ancestors across branches, never siblings or unrelated input',async()=>{
    const {plan,queue}=queued(['completed','completed','blocked','cancelled','blocked','blocked']);
    plan.stages[3].inputRefs=['survey'];
    plan.stages[3].dependencies=[{stageId:'survey',requirement:'accepted'}];
    queue.stages[2].blockedBy=['frontend','review','backend','survey'];
    queue.stages[4].blockedBy=['backend','frontend'];
    queue.stages[5].blockedBy=['frontend','backend','backend','<img src=x>',{},null];
    const {panel,click,requests}=await open({saved:plan,desktop:false,getDetail:()=>Response.json({plan,queue})});
    const notes=panel.querySelectorAll('.stage-blockers');
    assert.equal(notes.length,2);
    for (const note of notes) {
        assert.match(note.textContent,/阻塞来源.*后端实现（backend）.*前端实现（frontend）/);
        assert.equal(note.querySelectorAll('span').length,2);
    }
    assert.equal(panel.querySelectorAll('.stage-detail-row')[2].querySelector('.stage-blockers'),null);
    assert.doesNotMatch(panel.textContent,/<img|\[object Object\]/);
    queue.stages[2].status='reconcile';
    queue.active={stageId:'backend',taskId:'task-backend',operationId:'send:backend'};
    Object.assign(queue.stages[2],queue.active);
    await click('刷新计划');
    assert.match(panel.querySelector('.stage-queue-owner').textContent,/task-backend/);
    assert.match(panel.querySelector('.stage-blockers').textContent,/后端实现（backend）/);
    queue.stages[4].blockedBy=[];
    queue.stages[5].blockedBy='backend';
    await click('刷新计划');
    assert.equal(panel.querySelector('.stage-blockers'),null);
    assert.deepEqual(requests,[]);
});

test('U8.1 import six stages, review, save once, reopen, edit and reread without any execution actions',async()=>{
    const {view,panel,importFile,field,change,click,button,requests,saved}=await open({saved:null});
    await importFile({...proposal(),workspace:'C:/untrusted'});
    assert.match(panel.textContent,/本地提案仅接受/);
    await importFile(proposal());
    assert.equal(field('id','.stage-basics').value,'');
    assert.equal(field('workspace','.stage-basics').value,'');
    change(field('id','.stage-basics'),'station');
    change(field('workspace','.stage-basics'),workspace);
    await click('预览计划');
    assert.deepEqual(requests[0],{action:'stages_preview',input:{...proposal(),id:'station',workspace,expectedRevision:null}});
    assert.equal(saved(),null);
    button('确认保存').click();button('确认保存').click();await tick();
    assert.deepEqual(requests[1],{action:'stages_save',input:{requestId:'plan-request',digest:'terms'}});
    assert.equal(saved().revision,1);
    view.panel.close();view.open();await tick();
    assert.equal(panel.querySelectorAll('.stage-detail-row').length,6);
    await click('编辑计划');
    await click('3 · 后端实现');
    change(field('allowedChanges'),'server/**\nchecks/backend.test.js');
    change(field('deliveryConditions'),'接口规范已核对');
    change(field('definition'),'覆盖重复调用');
    await click('预览计划');
    assert.equal(requests[2].input.expectedRevision,1);
    assert.deepEqual(requests[2].input.stages[2].scope.allowedChanges,['server/**','checks/backend.test.js']);
    await click('确认保存');
    await click('刷新计划');
    assert.equal(saved().revision,2);
    assert.equal(saved().stages[2].requiredChecks[0].id,'check-backend');
    assert.deepEqual(saved().stages[4].dependencies,proposal().stages[4].dependencies);
    assert.match(panel.textContent,/第 2 版.*接口规范已核对.*覆盖重复调用/s);
    assert.deepEqual(requests.map(item=>item.action),['stages_preview','stages_save','stages_preview','stages_save']);
    assert.equal(desktopTimeout('stages_save'),desktopTimeout('control'));
    assert.equal(desktopTimeout('stages_preview'),desktopTimeout('control_preview'));
});

test('U8.1 edits stable identifiers, dependency types, ordering and structured command fields',async()=>{
    const {panel,click,change,field,requests}=await open();
    await click('编辑计划');
    await click('3 · 后端实现');
    change(field('id'),'api');
    await click('上移');
    await click('添加命令检查');
    change(field('executable'),'C:/node/node.exe');
    change(field('args'),'--test\nchecks/a.js');
    change(field('inputs'),'checks/a.js');
    await click('添加阶段');
    await click('删除阶段');
    await click('5 · 联调验证');
    const dependency=panel.querySelector('.stage-layout').querySelectorAll('select');
    assert.equal(dependency[0].value,'api');
    change(dependency[1],'accepted');
    await click('添加前置阶段');
    await click('预览计划');
    const {stages}=requests[0].input;
    assert.equal(stages.length,6);
    assert.equal(stages[1].id,'api');
    assert.equal(stages[1].requiredChecks[0].id,'check-backend');
    assert.deepEqual(JSON.parse(stages[1].requiredChecks[1].definition),
        {executable:'C:/node/node.exe',args:['--test','checks/a.js'],cwd:workspace,inputs:['checks/a.js'],timeoutSeconds:300});
    assert.deepEqual(stages[4].inputRefs,['api','frontend','requirements']);
    assert.equal(stages[4].dependencies[0].requirement,'accepted');
    assert.equal('bindings' in requests[0].input,false);
    await click('返回修改');
    assert.equal(panel.querySelectorAll('.stage-select').length,6);
});

test('U8.2 validation reports identify the offending stage and field without dropping edits',async()=>{
    const issues=[
        ['backend','stages[2].dependencies[0]','CYCLE','存在循环'],
        ['frontend','stages[3].dependencies[0]','UNKNOWN_DEPENDENCY','前置不存在'],
        ['frontend','stages[4].id','DUPLICATE_STAGE','编号重复'],
        ['review','stages[5].scope.allowedChanges[0]','PATH_ESCAPE','越界写入']
    ].map(([stageId,field,code,message])=>({stageId,field,code,message}));
    const {panel,click,button,field,change,requests}=await open({override:()=>({ok:false,issues})});
    await click('编辑计划');
    change(field('title','.stage-basics'),'未保存的修改');
    await click('预览计划');
    assert.match(panel.textContent,/存在循环.*前置不存在.*编号重复.*越界写入/);
    assert.equal(button('确认保存'),undefined);
    assert.equal(field('title','.stage-basics').value,'未保存的修改');
    await click('阶段 5 · frontend · 编号');
    assert.equal(document.activeElement,field('id'));
    assert.equal(field('id').value,'integration');
    assert.equal(requests.length,1);
});

test('U8.2 a stale save preserves the draft and cannot silently overwrite the saved revision',async()=>{
    const {panel,click,button,field,change,requests,saved}=await open({override:action=>action==='stages_save'
        ? {ok:false,issues:[{stageId:null,field:'expectedRevision',code:'STAGE_REVISION_CONFLICT',message:'版本已变化'}]} : null});
    await click('编辑计划');
    change(field('objective'),'留在当前窗口的独立修改');
    await click('预览计划');await click('确认保存');
    assert.match(panel.textContent,/已保留编辑内容.*版本已变化/);
    assert.equal(field('objective').value,'留在当前窗口的独立修改');
    assert.equal(saved().revision,1);
    assert.equal(button('确认保存'),undefined);
    await click('保留修改并另建计划');
    assert.equal(field('id','.stage-basics').value,'');
    assert.equal(field('objective').value,'留在当前窗口的独立修改');
    assert.equal(requests.length,2);
});

test('U8 oversized UTF-8 proposals, revoked edit capability and stale previews cannot write',async()=>{
    const {panel,button,click,field,change,requests,desktop}=await open({saved:null});
    await click('新建计划');
    change(field('id','.stage-basics'),'test');
    change(field('workspace','.stage-basics'),workspace);
    change(field('objective'),'字'.repeat(17000));
    await click('预览计划');
    assert.match(panel.textContent,/48 KiB/);
    assert.equal(requests.length,0);
    const prior=field('objective');
    change(prior,'核对目标');
    await click('预览计划');
    change(prior,'变更');
    await click('确认保存');
    assert.equal(requests.length,1);
    assert.equal(button('确认保存'),undefined);
    await click('预览计划');
    desktop(false);
    await click('确认保存');
    assert.equal(requests.length,2);
});
