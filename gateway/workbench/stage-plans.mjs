import { formDefinition, formValues } from './check-editor.mjs';
import { formatTime } from './model.mjs';

const requirements = {report: '只需报告', accepted: '需已验收成果', adopted: '需写回原项目'};
const handoffLevels = {report:'仅核对报告', accepted:'已验收', adopted:'已采纳至原项目'};
const queueStatuses = {
    waiting_dependency:['等待前置阶段','neutral'], waiting_confirmation:['待确认','warning'],
    ready:['已就绪','active'], running:['执行中','active'], needs_review:['待验收','warning'],
    waiting_handoff:['待交接','warning'], waiting_adoption:['待采纳','warning'], completed:['已完成','positive'],
    waiting_cross_review:['等待交叉审查','warning'],
    blocked:['已阻塞','negative'], cancelled:['已取消','neutral'], paused:['已暂停','warning'], reconcile:['待对账','warning']
};
const fieldLabels = {id:'编号', title:'计划名称', objective:'目标', workspace:'项目目录', expectedRevision:'计划版本',
    role:'角色', dependencies:'前置阶段', requirement:'前置条件', inputRefs:'输入引用', allowedChanges:'允许修改',
    permittedMetadata:'元数据范围', deliverables:'预期产物', deliveryConditions:'交付条件', requiredChecks:'必需检查',
    definition:'检查定义', timeoutSeconds:'超时秒数', maxAttempts:'轮次上限', executable:'程序路径',
    cwd:'工作目录', args:'命令参数', inputs:'输入文件'};
const limit = 32;
const maxBytes = 48 * 1024;
const idPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const lines = text => text.split(/\r?\n/).map(value => value.trim()).filter(Boolean);
const textList = values => values.length ? values.join('\n') : '无';
const requirement = key => Object.hasOwn(requirements, key) ? requirements[key] : '条件未知';
const nextId = (items, prefix) => {
    let n = items.length + 1;
    while (items.some(item => item.id === prefix + n)) n++;
    return prefix + n;
};

function el(tag, attrs = {}, ...children) {
    const node = document.createElement(tag);
    for (const [key,value] of Object.entries(attrs)) {
        if (value == null || value === false || key === 'value') continue;
        if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
        else if (key === 'class') node.className = value;
        else if (key === 'disabled' || key === 'hidden') node[key] = value;
        else node.setAttribute(key, String(value));
    }
    for (const child of children.flat()) if (child != null)
        node.append(child instanceof Node ? child : document.createTextNode(String(child)));
    if (attrs.value != null) node.value = String(attrs.value);
    return node;
}
const action = (name, onclick, props = {}) => el('button', {type:'button', class:'master-button', onclick, ...props}, name);
const bar = (...children) => el('div', {class:'stage-actions'}, ...children);
const hint = text => el('p', {class:'master-muted'}, text);
const label = (name, field) => el('label', {class:'stage-field'}, name, field);
function field(name, key, value, write, attrs = {}) {
    return label(name, el(attrs.rows ? 'textarea' : 'input', {
        value, 'data-field':key, autocomplete:'off', ...attrs, oninput:event => write(event.target.value)
    }));
}
function selection(name, values, value, write, attrs = {}) {
    return label(name, el('select', {value, ...attrs, onchange:event => write(event.target.value)},
        values.map(([id,title]) => el('option', {value:id}, title))));
}

function emptyStage(stages) {
    return {id:nextId(stages,'stage-'), role:'', objective:'', dependencies:[], inputRefs:[],
        scope:{allowedChanges:[],permittedMetadata:[]}, deliverables:[], deliveryConditions:[],
        requiredChecks:[{id:'check-1',kind:'semantic',definition:''}], timeoutSeconds:600, maxAttempts:1};
}

// Copy only the proposal fields. A saved plan may also contain history and task bindings.
function copyStage(stage) {
    const strings = values => {
        if (!Array.isArray(values) || values.length > 100 || values.some(value => typeof value !== 'string'))
            throw Error('阶段清单需要使用字符串数组，每项清单最多 100 条。');
        return [...values];
    };
    const {id,role,objective,dependencies,inputRefs,scope,deliverables,requiredChecks,deliveryConditions,timeoutSeconds,maxAttempts} = stage;
    if (![id,role,objective].every(value => typeof value === 'string') || !Number.isInteger(timeoutSeconds) ||
        !Number.isInteger(maxAttempts) || !Array.isArray(dependencies) || dependencies.length > limit ||
        !Array.isArray(requiredChecks) || requiredChecks.length > 100 || !scope)
        throw Error('请核对阶段编号、角色、目标、范围、依赖、检查和预算。');
    return {id,role,objective,timeoutSeconds,maxAttempts,
        dependencies:dependencies.map(({stageId,requirement}) => {
            if (typeof stageId !== 'string' || !Object.hasOwn(requirements,requirement)) throw Error('阶段依赖或交付类型不完整。');
            return {stageId,requirement};
        }), inputRefs:strings(inputRefs),
        scope:{allowedChanges:strings(scope.allowedChanges),permittedMetadata:strings(scope.permittedMetadata)},
        deliverables:strings(deliverables), deliveryConditions:strings(deliveryConditions),
        requiredChecks:requiredChecks.map(({id,kind,definition}) => {
            if (typeof id !== 'string' || !['command','semantic'].includes(kind) || typeof definition !== 'string')
                throw Error('检查需要编号、类型和定义。');
            return {id,kind,definition};
        })};
}

function editCopy(plan, saved) {
    if (!plan || typeof plan.title !== 'string' || typeof plan.objective !== 'string' || !Array.isArray(plan.stages)
        || !plan.stages.length || plan.stages.length > limit) throw Error('计划需要标题、总目标和 1 至 32 个阶段。');
    return {id:saved ? plan.id : '', workspace:saved ? plan.workspace : '', expectedRevision:saved ? plan.revision : null,
        title:plan.title, objective:plan.objective, stages:plan.stages.map(copyStage)};
}

function checkDescription(check) {
    if (check.kind !== 'command') return check.id + ' · 人工核对 · ' + check.definition;
    try {
        const values = formValues(check);
        return [check.id + ' · 命令检查 · ' + values.executable, '工作目录 ' + values.cwd,
            '参数 ' + (values.args || '无'), '输入文件 ' + values.inputs, '超时 ' + values.timeoutSeconds + ' 秒'].join('\n');
    } catch { return check.id + ' · 命令检查 · ' + check.definition; }
}

const pair = (name,value) => el('div', {}, el('dt', {}, name), el('dd', {}, value));

function handoffFor(plan, binding, handoffs) {
    if (!binding || !Array.isArray(handoffs)) return;
    const entry = handoffs.find(item => item?.stageId === binding.stageId && item.draftId === binding.draftId);
    if (!entry || !Number.isSafeInteger(entry.revision) || entry.revision < 1 || entry.revision > plan.revision ||
        typeof entry.level !== 'string' || !Object.hasOwn(handoffLevels,entry.level) ||
        ![entry.taskId,entry.draftId,entry.summary].every(value => typeof value === 'string' && value.trim()) ||
        ![entry.files,entry.unresolved,entry.evidenceRefs].every(list => Array.isArray(list) && list.every(value => typeof value === 'string'))) return;
    return entry;
}

function handoffDetail(entry) {
    return el('section', {class:'stage-handoff'},
        el('h3', {}, '交接摘要'),
        el('p', {class:'master-text'}, entry.summary),
        el('dl', {class:'stage-facts'},
            pair('文件清单',textList(entry.files)), pair('未解决问题',textList(entry.unresolved)),
            pair('交接任务编号',entry.taskId), pair('证据引用',textList(entry.evidenceRefs))),
        hint('记录仅反映当时的核对结果。执行前仍需核对当前输入和前置条件。'));
}

const queueId = value => typeof value === 'string' && value.length<=512 && value.trim() && !/[\p{Cc}\p{Cf}\p{Cs}]/u.test(value);
function matchedQueue(plan, queue) {
    if (queue?.revision !== plan.revision || !Array.isArray(queue.stages) || queue.stages.length > limit) return;
    const {control,active} = queue;
    if (control !== undefined && (typeof control?.paused !== 'boolean' ||
        !Number.isSafeInteger(control.version) || control.version < 0)) return;
    if (active != null && ![active.stageId,active.taskId,active.operationId].every(queueId)) return;
    const paused = control?.paused === true;
    const rows = new Map();
    for (const row of queue.stages) {
        const binding = plan.bindings?.find(item => item.stageId === row?.stageId);
        if (!binding || !binding.draftId || binding.draftId !== row.draftId ||
            typeof row.status !== 'string' || !Object.hasOwn(queueStatuses,row.status) ||
            (row.reason !== null && typeof row.reason !== 'string') ||
            (row.taskId !== null && !queueId(row.taskId))) continue;
        if (rows.has(row.stageId)) return;
        const held = paused && (row.status==='waiting_confirmation' || row.status==='ready');
        rows.set(row.stageId,held ? {...row,status:'paused',reason:null} : row);
    }
    if (!rows.size && !active && !paused) return;
    const next = !paused && !active && rows.get(queue.nextStageId);
    const nextIndex = next?.status === 'waiting_confirmation' ? plan.stages.findIndex(stage => stage.id===next.stageId) : -1;
    return {rows,nextIndex,paused,active};
}

function queueHold({rows,active,paused}, taskLink) {
    if (!paused && !active) return null;
    const row = active && rows.get(active.stageId);
    const current = row && row.taskId===active.taskId && (!row.operationId || row.operationId===active.operationId);
    return el('div',{class:'stage-queue-hold'},
        paused ? el('strong',{class:'master-status warning'},'队列已暂停') : null,
        paused ? el('span',{},'后续阶段暂停派工。') : null,
        active ? el('div',{class:'stage-queue-owner'},
            el('strong',{},'原任务仍占用执行名额'),
            el('span',{},(current ? '阶段 ' : '原阶段 ') + active.stageId + (current ? '' : '（未关联当前草稿）')),
            taskLink(active.taskId,'查看原任务 · '+active.taskId+' →'),
            el('span',{},'操作编号 '+active.operationId)) : null,
        active ? el('span',{},'恢复时只同步原任务，不会重复派工。如需终止执行中的任务，请在原执行器中停止并核对结果。') : null);
}

function queueSummary(plan, queue, taskLink) {
    const {rows,nextIndex} = queue;
    const complete = plan.stages.every(stage => rows.has(stage.id));
    const count = (...statuses) => [...rows.values()].filter(row => statuses.includes(row.status)).length;
    const next = plan.stages[nextIndex];
    return el('section',{class:'stage-queue','aria-label':'串行队列'},
        el('strong',{},'串行队列'),
        el('span',{class:'master-muted'},complete
            ? '已完成 ' + count('completed') + ' / ' + plan.stages.length + ' · 待采纳 ' + count('waiting_adoption') +
                ' · 阻塞 ' + count('blocked','reconcile') + ' · 已取消 ' + count('cancelled')
            : '部分阶段状态缺失，请刷新计划。'),
        queueHold(queue,taskLink),
        next ? el('p',{},'下一步待确认 · 第 ' + (nextIndex+1) + ' 阶段 ' + next.role + '（' + next.id + '）') : null);
}

function previousTask(plan, queue, row, taskLink) {
    const prior = row?.previous;
    if (!prior || prior.stageId!==row.stageId || !Number.isSafeInteger(prior.revision) ||
        prior.revision<1 || prior.revision>=plan.revision || !['blocked','cancelled'].includes(prior.status) ||
        !queueId(prior.taskId) || !queueId(prior.operationId)) return null;
    const inUse = item => item?.taskId===prior.taskId || item?.operationId===prior.operationId;
    if (inUse(queue.active) || [...queue.rows.values()].some(inUse)) return null;
    return el('div',{class:'stage-queue-note stage-previous'},
        el('strong',{},'第 '+prior.revision+' 版原任务已关闭'),
        el('span',{},'关闭前状态 · '+queueStatuses[prior.status][0]),
        taskLink(prior.taskId,'查看原任务 · '+prior.taskId+' →'),
        el('span',{},'操作编号 '+prior.operationId));
}

function blockedSources(plan, queue, row) {
    if (!['blocked','waiting_dependency'].includes(row?.status) || !Array.isArray(row.blockedBy) ||
        !row.blockedBy.length || row.blockedBy.length>limit) return null;
    const ancestors = new Set();
    function visit(id) {
        if (ancestors.has(id)) return;
        ancestors.add(id);
        const stage = plan.stages.find(item=>item.id===id);
        for (const edge of stage?.dependencies ?? []) visit(edge.stageId);
    }
    visit(row.stageId);
    ancestors.delete(row.stageId);
    const sources = plan.stages.filter(stage=>ancestors.has(stage.id) && row.blockedBy.includes(stage.id) &&
        ['blocked','cancelled','reconcile'].includes(queue.rows.get(stage.id)?.status));
    return sources.length ? el('div',{class:'stage-blockers'},el('strong',{},'阻塞来源'),
        sources.map(stage=>el('span',{},stage.role+'（'+stage.id+'）'))) : null;
}

function detail(plan, handoffs, queue, taskLink) {
    return el('section', {class:'stage-detail'},
        el('article', {class:'master-card'}, el('div', {class:'master-step'}, plan.id + ' · 第 ' + plan.revision + ' 版 · ' + plan.stages.length + ' 个阶段'),
            el('h2', {}, plan.title), el('p', {class:'master-text'}, plan.objective),
            hint('项目目录 ' + plan.workspace), hint('项目编号 ' + plan.projectId + (plan.updatedAt ? ' · 更新于 ' + formatTime(plan.updatedAt) : '')),
            queue ? queueSummary(plan,queue,taskLink) : null),
        plan.stages.map((stage,index) => {
            const binding = plan.bindings?.find(item => item.stageId === stage.id);
            const entry = handoffFor(plan,binding,handoffs);
            const row = queue?.rows.get(stage.id);
            const [status,tone] = row ? queueStatuses[row.status] : [];
            const reconcile = row?.status==='reconcile' && queueId(row.operationId);
            const blockers = blockedSources(plan,queue,row);
            const previous = previousTask(plan,queue,row,taskLink);
            return el('details', {class:'master-card stage-detail-row'},
                el('summary', {'aria-current':queue?.nextIndex===index ? 'step' : null}, (index+1) + ' · ' + stage.role + '（' + stage.id + '）',
                    row ? el('span', {class:'master-status stage-queue-status '+tone},status) : null,
                    el('span', {class:'master-muted'}, stage.dependencies.length + ' 个前置 · ' + stage.requiredChecks.length + ' 项检查'),
                    entry ? el('span', {class:'master-status'}, '第 ' + entry.revision + ' 版交接 · ' + handoffLevels[entry.level]) : null),
                row?.reason || row?.taskId || reconcile || blockers ? el('div',{class:'stage-queue-note'},
                    row.reason ? el('span',{},row.reason) : null,
                    reconcile ? el('span',{},'操作编号 '+row.operationId) : null,
                    row.taskId ? taskLink(row.taskId,'查看原任务 · '+row.taskId+' →') : null, blockers) : null,
                previous,
                el('p', {class:'master-text'}, stage.objective),
                entry ? handoffDetail(entry) : null,
                el('dl', {class:'stage-facts'},
                    pair('前置条件', textList(stage.dependencies.map(ref => ref.stageId + ' · ' + requirement(ref.requirement)))),
                    pair('输入引用',textList(stage.inputRefs)), pair('允许修改',textList(stage.scope.allowedChanges)),
                    pair('允许修改的元数据',textList(stage.scope.permittedMetadata)), pair('产物',textList(stage.deliverables)),
                    pair('交付条件',textList(stage.deliveryConditions)), pair('必需检查',textList(stage.requiredChecks.map(checkDescription))),
                    pair('预算',stage.timeoutSeconds + ' 秒 · 最多 ' + stage.maxAttempts + ' 轮'),
                    binding ? pair('草稿编号',binding.draftId) : null,
                    binding && !row?.taskId && (!entry || binding.taskId && binding.taskId !== entry.taskId)
                        ? pair(previous ? '当前草稿任务' : '实际任务',binding.taskId || '尚未关联') : null));
        }));
}

function dependencyEditor(draft, stage, redraw) {
    const dependencies = stage.dependencies;
    const options = draft.stages.filter(other => other !== stage && other.id).map(other => [other.id, other.id + ' · ' + other.role]);
    const unused = options.find(([id]) => !dependencies.some(ref => ref.stageId === id));
    const sync = () => { stage.inputRefs = dependencies.map(ref => ref.stageId); redraw('dependency'); };
    return el('fieldset', {}, el('legend', {}, '前置条件与输入'),
        dependencies.map((ref,index) => {
            const entries = options.some(([id]) => id === ref.stageId) ? options : [[ref.stageId,ref.stageId+'（未知前置）'],...options];
            return el('div', {class:'stage-row'},
                selection('前置阶段',entries,ref.stageId,value => { ref.stageId=value; sync(); }, {'data-field':'dependencies'}),
                selection('要求',Object.entries(requirements),ref.requirement,value => { ref.requirement=value; },{'data-field':'requirement'}),
                action('移除',()=>{ dependencies.splice(index,1); sync(); }, {'aria-label':'移除前置阶段 '+ref.stageId}));
        }),
        bar(action('添加前置阶段',()=>{ if (unused) { dependencies.push({stageId:unused[0],requirement:'report'}); sync(); } },
            {disabled:!unused || dependencies.length >= limit}),
            hint('输入引用随前置阶段更新 · ' + (stage.inputRefs.join('、') || '无'))));
}

function checksEditor(draft, stage, redraw) {
    const checks = stage.requiredChecks;
    function add(kind) {
        if (checks.length >= limit) return;
        const definition = kind === 'semantic' ? '' : formDefinition({executable:'',cwd:draft.workspace,args:'',inputs:'',timeoutSeconds:300});
        checks.push({id:nextId(checks,'check-'),kind,definition});
        redraw('check');
    }
    return el('fieldset', {}, el('legend', {}, '必需检查'),
        checks.map((check,index) => {
            const command = check.kind === 'command';
            const row = el('div', {class:'stage-check'}, bar(
                field((command?'命令检查':'人工核对')+'编号','requiredChecks',check.id,value=>{check.id=value;}),
                action('删除检查',()=>{checks.splice(index,1); redraw();},{'aria-label':'删除检查 '+check.id})));
            if (!command) row.append(field('核对要求','definition',check.definition,value=>{check.definition=value;},{rows:2}));
            else {
                try {
                    const values = formValues(check);
                    const edit = (name,key,attrs) => field(name,key,values[key],value => {
                        values[key]=value;
                        check.definition=formDefinition(values);
                    },attrs);
                    row.append(edit('程序绝对路径','executable'), edit('工作目录','cwd'),
                        el('div', {class:'stage-fields'},edit('参数（每行一个）','args',{rows:2}),edit('输入文件（每行一个）','inputs',{rows:2})),
                        edit('命令超时秒数','timeoutSeconds',{type:'number',min:1,max:86400}));
                } catch {
                    row.append(hint('此命令无法在表单中完整还原。可保留原定义，也可删除后重新添加。'), el('pre', {},check.definition));
                }
            }
            return row;
        }), bar(action('添加人工核对',()=>add('semantic'),{disabled:checks.length>=limit}),
            action('添加命令检查',()=>add('command'),{disabled:checks.length>=limit})));
}

function stageEditor(draft,index,select) {
    const {stages} = draft, stage = stages[index];
    const redraw = focus => select(index,focus);
    const move = offset => {
        stages.splice(index,1);
        stages.splice(index+offset,0,stage);
        select(index+offset);
    };
    const list = (name,key,parent=stage) => field(name,key,parent[key].join('\n'),text=>{parent[key]=lines(text);},{rows:2});
    const stageButtons = stages.map((item,i) => action((i+1)+' · '+(item.role||item.id||'未命名阶段'),()=>select(i),
        {'aria-current':i===index?'step':null, class:'master-button stage-select'}));
    let previousId = stage.id;
    function updateHeading() {
        stageButtons[index].textContent = (index+1)+' · '+(stage.role||stage.id||'未命名阶段');
    }
    function rename(id) {
        stage.id = id;
        if (idPattern.test(id) && previousId && !stages.some(item=>item!==stage && [id,previousId].includes(item.id))) {
            for (const item of stages) {
                for (const ref of item.dependencies) if (ref.stageId===previousId) ref.stageId=id;
                item.inputRefs=item.inputRefs.map(ref=>ref===previousId?id:ref);
            }
            previousId = id;
        }
        updateHeading();
    }
    const nav=el('nav', {class:'stage-index','aria-label':'编辑阶段'},
        stageButtons,action('添加阶段',()=>{if(stages.length<limit){stages.push(emptyStage(stages));select(stages.length-1);}},
            {disabled:stages.length>=limit}));
    const form = el('section', {class:'master-card stage-form'},
        bar(el('h3', {tabindex:-1},'阶段 '+(index+1)+' / '+stages.length),
            action('上移',()=>move(-1),{disabled:index===0}),action('下移',()=>move(1),{disabled:index===stages.length-1}),
            action('删除阶段',()=>{stages.splice(index,1);select(Math.min(index,stages.length-1));},{disabled:stages.length===1})),
        el('div', {class:'stage-fields'},
            field('阶段编号','id',stage.id,rename,{maxlength:64,pattern:idPattern.source}),
            field('角色','role',stage.role,value=>{stage.role=value;updateHeading();})),
        field('阶段目标','objective',stage.objective,value=>{stage.objective=value;},{rows:2}),
        dependencyEditor(draft,stage,redraw),
        el('fieldset', {},el('legend', {},'范围与交付'),hint('每行一项。留空修改范围表示只读。'),
            el('div', {class:'stage-fields'},list('允许修改','allowedChanges',stage.scope),list('允许修改的元数据','permittedMetadata',stage.scope),
                list('预期产物','deliverables'),list('交付条件','deliveryConditions'))),
        checksEditor(draft,stage,redraw),
        el('div', {class:'stage-fields'},field('超时秒数','timeoutSeconds',stage.timeoutSeconds,v=>{stage.timeoutSeconds=Number(v);},{type:'number',min:1,max:86400}),
            field('轮次上限','maxAttempts',stage.maxAttempts,v=>{stage.maxAttempts=Number(v);},{type:'number',min:1,max:3})));
    return el('div', {class:'stage-layout'},nav,form);
}

export function createStagePlans({fetcher, request, canEditPlans, visible, taskLink}) {
    const body=el('div');
    const notice=el('div', {class:'master-notice',role:'status',tabindex:-1});
    const host=el('section', {class:'master-body stage-plans','aria-label':'阶段计划'},
        hint('展开阶段可查看分工、交付条件和历史交接记录。预览和保存均不准备模型、不派工。'),notice,body);
    let plans=[], selected={plan:null}, draft=null, preview=null, index=0, serial=0, busy=false;
    const allowed = () => visible() && canEditPlans() && typeof request==='function';
    const current = token => visible() && token===serial;
    const start = message => {
        busy=true; body.inert=true; notice.textContent=message;
        host.setAttribute('aria-busy','true');
        return ++serial;
    };
    function finish(message='') {
        busy=false; body.inert=false; host.setAttribute('aria-busy','false');
        notice.replaceChildren();
        if (message) notice.textContent=message;
    }
    async function get(id) {
        const response=await fetcher('/workbench/v1/stage-plans'+(id?'?id='+encodeURIComponent(id):''),
            {cache:'no-store',signal:AbortSignal.timeout(10000)});
        if (!response.ok) throw Error('HTTP '+response.status);
        return response.json();
    }
    async function load(id) {
        if (busy || !visible()) return;
        const token=start('正在读取阶段计划…');
        body.replaceChildren();
        selected={plan:selected.plan};
        try {
            if (!id) {
                const result=await get();
                if (!current(token)) return;
                if (!Array.isArray(result?.plans)) throw Error('计划目录格式不完整。');
                plans=result.plans;
                id=plans.find(row=>row.id===selected.plan?.id)?.id || plans[0]?.id;
            }
            const {plan, handoffs, queue, queueUnavailable}=id ? await get(id) : {plan:null};
            if (!current(token)) return;
            if (id && (plan?.id!==id || !Number.isInteger(plan.revision) || plan.revision<1))
                throw Error('计划编号或版本不符。');
            if (plan) editCopy(plan,true);
            selected={plan,handoffs,queue:plan && matchedQueue(plan,queue)};
            finish(queueUnavailable ? '无法核对串行队列。已保留阶段计划，请查原任务。' : '');
            browse(selected.queue);
        } catch(error) {
            if (!current(token)) return;
            finish('无法读取阶段计划。'+error.message+(selected.plan?' 已保留上次读取的版本。':''));
            browse();
        }
    }
    function begin(input) {
        if (busy || !allowed()) return;
        index=0; draft=input; preview=null; finish();
        edit();
    }
    async function importProposal(file) {
        if (!file || busy || !allowed()) return;
        const token=start('正在读取本机提案…');
        try {
            if (file.size>maxBytes) throw Error('提案文件不能超过 48 KiB。');
            const data=JSON.parse(await file.text());
            if (!current(token)) return;
            if (!allowed()) return finish('当前连接只读。');
            if (!data || Object.keys(data).some(key=>!['title','objective','stages'].includes(key)))
                throw Error('本地提案仅接受 title、objective 和 stages 三个字段。');
            const input=editCopy(data,false);
            finish();
            begin(input);
            notice.textContent='已载入提案。请重新指定计划编号和项目目录。';
        } catch(error) {
            if (current(token)) finish(error instanceof SyntaxError?'请使用有效的 JSON 提案文件。':error.message);
        }
    }
    function browse(queue) {
        const {plan,handoffs}=selected;
        const chooser=plans.length ? selection('选择阶段计划',plans.map(row=>[row.id,
            row.title+' · 第 '+row.revision+' 版 · '+row.stageCount+' 阶段']),plan?.id||'',id=>void load(id)) : null;
        const tools=bar(chooser,action('刷新计划',()=>void load()));
        if (allowed()) {
            const file=el('input',{type:'file',accept:'.json,application/json',hidden:true,'aria-label':'本机阶段提案',
                onchange:()=>{const first=file.files?.[0];file.value='';void importProposal(first);}});
            tools.append(action('新建计划',()=>begin(editCopy({title:'',objective:'',stages:[emptyStage([])]},false))),
                file,action('导入本机提案',()=>file.click()));
            if (plan) tools.append(action('编辑计划',()=>begin(editCopy(plan,true))));
        }
        body.replaceChildren(tools,plan?detail(plan,handoffs,queue,taskLink):hint('尚无阶段计划。'));
    }
    function edit(focus = true) {
        const fixed=draft.expectedRevision!==null;
        const area=el('div');
        const select=(i,where)=>{
            index=i;
            area.replaceChildren(stageEditor(draft,index,select));
            const added=where==='check' ? [...area.querySelectorAll('.stage-check')].at(-1)?.querySelector('input')
                : where==='dependency' ? [...area.querySelectorAll('.stage-row')].at(-1)?.querySelector('select') : null;
            (added || area.querySelector('h3'))?.focus();
        };
        const plan=el('section', {class:'master-card stage-form stage-basics'},
            el('h2', {},fixed?'编辑第 '+draft.expectedRevision+' 版':'新建阶段计划'),
            el('div', {class:'stage-fields'},
                field('计划编号','id',draft.id,v=>{draft.id=v;},{readonly:fixed,maxlength:64,pattern:idPattern.source}),
                field('计划名称','title',draft.title,v=>{draft.title=v;})),
            field('项目绝对路径','workspace',draft.workspace,v=>{draft.workspace=v;},{readonly:fixed}),
            field('总目标','objective',draft.objective,v=>{draft.objective=v;},{rows:2}));
        const tools=bar(action('预览计划',()=>void submit(false),{class:'master-button stage-primary'}),
            action('放弃编辑',()=>{
                if (busy) return;
                draft=null; preview=null; finish();
                if (selected.queue) void load(selected.plan.id);
                else browse();
            }),
            hint('编号以字母或数字开头，最多 64 位，可含点、横线和下划线。'));
        area.append(stageEditor(draft,index,select));
        body.replaceChildren(plan,tools,area);
        if (focus) plan.querySelectorAll('input')[fixed?1:0]?.focus();
    }
    function problems(issues) {
        preview=null;
        edit(false);
        const rows=issues.map(issue=>{
            const position=/^stages\[(\d+)\]/.exec(issue.field);
            const i=position && draft.stages[Number(position[1])] ? Number(position[1]) : draft.stages.findIndex(item=>item.id===issue.stageId);
            const where=i>=0?'阶段 '+(i+1)+' · '+(issue.stageId||'编号待核对'):'计划';
            const parts=String(issue.field).replace(/\[\d+\]/g,'').split('.').reverse();
            const key=parts.find(part=>Object.hasOwn(fieldLabels,part));
            const caption=where+' · '+(key ? fieldLabels[key] : '阶段设置');
            const locate=()=>{
                if(i>=0) { index=i; edit(false); }
                const group=body.querySelector(i>=0?'.stage-layout':'.stage-basics');
                const row=/(requiredChecks|dependencies)\[(\d+)\]/.exec(issue.field);
                const sub=row && group.querySelectorAll(row[1]==='dependencies'?'.stage-row':'.stage-check')[Number(row[2])];
                const fields=['input','textarea','select'].flatMap(tag=>[...(sub||group).querySelectorAll(tag)]);
                const target=parts.map(part=>fields.find(node=>node.getAttribute('data-field')===part)).find(Boolean) || group.querySelector('h3');
                target?.focus();
            };
            const link=i>=0 || ['id','title','objective','workspace'].includes(key);
            return el('li',{},link?action(caption,locate):caption, ' ',issue.message,' ',
                el('small',{},issue.field,' · ',issue.code));
        });
        notice.replaceChildren(el('strong',{},'计划未保存，已保留编辑内容。'),el('ul',{},rows));
        if (issues.some(issue=>issue.code==='STAGE_REVISION_CONFLICT')) notice.append(action('保留修改并另建计划',()=>{
            if (!busy && allowed()) begin(editCopy(draft,false));
        }));
        notice.focus();
    }
    async function submit(save) {
        if (busy || !draft || !allowed() || (save && !preview)) return;
        const input=save ? {requestId:preview.requestId,digest:preview.digest} : structuredClone(draft);
        const snapshot=JSON.stringify(draft);
        if (!save && (!idPattern.test(input.id) || !/^(?:[A-Za-z]:[\\/]|[\\/]{2}|\/)/.test(input.workspace))) {
            notice.textContent='请填写有效的计划编号和项目绝对路径。';
            notice.focus();
            return;
        }
        if (!save && new TextEncoder().encode(snapshot).length>maxBytes) {
            notice.textContent='计划超过 48 KiB，请精简阶段内容后重新预览。';
            notice.focus();
            return;
        }
        if (save && preview.snapshot!==snapshot) {
            preview=null;
            edit();
            notice.textContent='草稿内容已变化，请重新预览。';
            return;
        }
        const token=start(save?'请在本机窗口确认保存。':'正在核对阶段与交付条件…');
        try {
            const result=await request(save?'stages_save':'stages_preview',input);
            if (!current(token)) return;
            finish();
            if (!allowed()) { preview=null; browse(); notice.textContent='当前连接只读。'; return; }
            if (result?.ok===false && Array.isArray(result.issues)) return problems(result.issues);
            const plan=result?.plan;
            if (result?.ok!==true || plan?.id!==draft.id || plan.revision!==(draft.expectedRevision??0)+1 ||
                (!save && (typeof result.requestId!=='string' || !result.requestId || typeof result.digest!=='string' ||
                    !result.digest || snapshot!==JSON.stringify(draft)))) throw Error('草稿内容、计划编号或版本不符，请重新核对。');
            editCopy(plan,true);
            if (save) {
                selected={plan};
                plans=[{...plan,stageCount:plan.stages.length}, ...plans.filter(row=>row.id!==plan.id)];
                draft=preview=null;
                browse();
                notice.textContent='已保存第 '+plan.revision+' 版，未派工。';
            } else {
                preview={requestId:result.requestId,digest:result.digest,snapshot};
                const back=action('返回修改',()=>{ if (!busy && allowed()) {preview=null;edit();} });
                body.replaceChildren(bar(el('h2',{},'计划预览'),back,
                    action('确认保存',()=>void submit(true),{class:'master-button stage-primary'})),detail(plan));
                back.focus();
            }
        } catch(error) {
            if (!current(token)) return;
            preview=null;
            finish(error.code==='CONFIRMATION_CANCELLED'?'已取消保存，编辑内容仍在。':error.message+' 请核对已保存版本，编辑内容仍在。');
            if (allowed()) edit(false);
            else browse();
        }
    }
    function open() {
        if (draft && allowed()) edit();
        else void load();
    }
    function suspend() {
        serial++;
        preview=null;
        finish();
        body.replaceChildren();
    }
    return {host,open,suspend};
}
