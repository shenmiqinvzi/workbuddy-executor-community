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

async function open({saved=savedPlan(),desktop=true,override}={}) {
    installMiniDom();
    document.documentElement={style:{overflow:''}};
    const reads=[],requests=[];
    let pending, available=desktop, timer;
    const view=mountMasterView({interval:callback=>{timer=callback;},canEditPlans:()=>available,
        fetcher:async url=>{
            reads.push(url);
            if(url.endsWith('/master-tasks')) return Response.json({masterTasks:[{id:'legacy',title:'旧主任务',subtasks:[]}]});
            if(url.endsWith('/stage-plans')) return Response.json({plans:saved?[{...saved,stageCount:saved.stages.length}]:[]});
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
