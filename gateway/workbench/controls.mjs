import {desktopRequest} from './dispatch.mjs';
import {CHECKS, currentReview, formatTime} from './model.mjs';

const labels={cancel:'请求停止',rework:'提交返工',review:'开始独立审查',accept:'确认验收'};
const messages={requested:'操作已登记，正在启动。',started:'操作已启动，结果待确认；可更新原任务状态。',outcome_unknown:'结果尚未明确。请更新原任务状态，勿重复提交。',rejected:'操作未通过当前状态核验，请刷新后重新核对。'};
const el=(tag,props={},...children)=>{const node=document.createElement(tag);for(const [key,value] of Object.entries(props)){if(key.startsWith('on'))node.addEventListener(key.slice(2),value);else if(key==='class')node.className=value;else if(key==='hidden')node.hidden=Boolean(value);else if(key==='disabled')node.disabled=Boolean(value);else node.setAttribute(key,String(value));}for(const child of children.flat())if(child!==null&&child!==undefined)node.append(child instanceof Node?child:document.createTextNode(String(child)));return node;};

const stageLabels = {...CHECKS, not_run: '未运行'};
const caseLabels = {passed: '通过', failed: '失败', skipped: '跳过'};
const changeLabels = {
    passed: '持续通过', persistent_failure: '持续失败', fixed: '已修复', regression: '新增回归',
    missing: '用例缺失', added: '新增用例', unknown: '无法判定'
};
const label = (labels, key) => Object.hasOwn(labels, key) ? labels[key] : '未知';
const comparisonRows = record => Array.isArray(record?.checkComparisons)
    ? record.checkComparisons.filter(row => typeof row?.checkId === 'string') : [];

function retestProblem(row) {
    if (row.adoption !== 'adopted') return false;
    return row.adopted?.status !== 'passed' || row.postChanges?.comparable !== true ||
        !Array.isArray(row.postChanges.cases) || row.postChanges.cases.some(item => ['regression', 'missing', 'unknown'].includes(item?.change));
}

export function hasRetestProblem(record) {
    return comparisonRows(record).some(retestProblem);
}

function comparisonStage(title, stage, absent) {
    const cell = el('div', {class: 'comparison-stage'}, el('span', {class: 'muted'}, title));
    if (!stage) {
        cell.append(el('strong', {}, absent));
        return cell;
    }
    const format = label({tap: 'TAP', junit: 'JUnit', exit: '仅退出码'}, stage.format);
    const count = stage.format !== 'exit' && stage.total > 0 ? ' · ' + stage.passed + '/' + stage.total : '';
    const exit = stage.exitCode == null ? '无退出码' : '退出码 ' + stage.exitCode;
    cell.append(
        el('strong', {class: stage.status === 'passed' ? 'comparison-ok' : 'comparison-issue'}, label(stageLabels, stage.status) + count),
        el('span', {class: 'muted'}, format + ' · ' + exit),
        el('span', {class: 'muted', title: stage.checkedAt}, formatTime(stage.checkedAt))
    );
    if (stage.reason) cell.append(el('span', {class: 'comparison-issue'}, stage.reason));
    cell.append(el('details', {}, el('summary', {}, '记录与证据'), el('div', {}, '记录 ', stage.id),
        el('div', {}, '证据引用 ', stage.evidenceRef || '未提供'),
        stage.codeVersion ? el('div', {}, '代码版本 ', stage.codeVersion) : null,
        stage.commandHash ? el('div', {}, '命令摘要 ', stage.commandHash) : null));
    return cell;
}

function comparisonDelta(delta, from, to) {
    const area = el('div', {class: 'comparison-delta'});
    const comparable = delta?.comparable === true;
    const cases = Array.isArray(delta?.cases) ? delta.cases.filter(item => item?.name != null) : [];
    if (!comparable || delta.reason || !cases.length) {
        const reason = delta?.reason || (comparable ? '仅比较整条命令，无逐项用例记录。' : '对照证据不足。');
        area.append(el('p', {class: comparable ? 'muted' : 'comparison-issue'},
            from + ' → ' + to + (comparable ? ' · ' : ' · 不可比 · '), reason));
    }
    if (cases.length) {
        const status = value => value == null ? '无记录' : label(caseLabels, value);
        const names = new Set(), repeated = new Set();
        for (const item of cases) {
            if (names.has(item.name)) repeated.add(item.name);
            names.add(item.name);
        }
        const rows = cases.map(item => {
            // Keep observations visible when the baseline, runner or environment differs.
            const change = comparable || ['missing', 'added'].includes(item.change) ? item.change : 'unknown';
            const tone = ['fixed', 'passed'].includes(change) ? 'comparison-ok' : change === 'added' ? '' : 'comparison-issue';
            return el('tr', {},
                el('th', {scope: 'row', title: item.id}, item.name, repeated.has(item.name) ? el('small', {}, item.id) : null),
                el('td', {}, status(item.before)), el('td', {}, status(item.after)),
                el('td', {class: tone}, label(changeLabels, change)));
        });
        area.append(el('div', {class: 'comparison-table'}, el('table', {'aria-label': from + '与' + to + '用例对照'},
            el('thead', {}, el('tr', {}, ['用例', from, to, '变化'].map(title => el('th', {scope: 'col'}, title)))),
            el('tbody', {}, rows))));
    }
    return area;
}

function checkedDraft(record) {
    const draft = record?.reworkDraft;
    return draft?.schemaVersion === 1 && ['rework', 'follow_up'].includes(draft.kind) &&
        ['review', 'paused'].includes(draft.status) && Array.isArray(draft.reasons) &&
        typeof draft.feedback === 'string' && draft.feedback.trim() ? draft : null;
}

function sameAttempt(record, source) {
    return !!record.taskId && !!record.view?.attempt?.id && !!record.view.revision &&
        record.taskId === source?.taskId && record.view.attempt.id === source.attemptId &&
        record.view.revision === source.revision;
}

export function renderReworkDraft(record) {
    const draft = checkedDraft(record);
    if (!draft) return null;
    const title = draft.kind === 'follow_up' ? '后续修复草稿' : '返工草稿';
    const paused = draft.status === 'paused';
    const reasons = [...new Set(draft.reasons.filter(reason => typeof reason === 'string' && reason.trim() && !draft.feedback.includes(reason)))];
    const stale = draft.kind === 'rework' && record.view && !sameAttempt(record, draft);
    return el('section', {class: 'section rework-draft', 'aria-label': title},
        el('div', {class: 'section-title'}, el('h3', {}, title), el('small', {}, paused ? '已暂停' : '待人工核对')),
        paused ? el('p', {class: 'comparison-issue'}, '暂停原因 ', reasons.join(' · ') || (draft.reasons.length ? '见下方草稿。' : '未提供。')) : null,
        stale ? el('p', {class: 'muted'}, '无法核对草稿所属的任务、轮次或版本，仅供参考。') : null,
        draft.kind === 'follow_up' ? el('p', {class: 'muted'}, '保留原采纳回执。此草稿仅供后续修复参考。') : null,
        el('pre', {class: 'report'}, draft.feedback));
}

// Diagnostic snapshots stay separate from the current review and desktop permissions.
export function renderCheckComparisons(record) {
    const rows = comparisonRows(record);
    if (!rows.length) return null;
    const hasFollowUpDraft = checkedDraft(record)?.kind === 'follow_up';
    const adoption = {not_applicable: '不适用', pending: '待采纳', adopted: '已采纳', discarded: '已丢弃'};
    return el('section', {class: 'section check-comparisons', 'aria-label': '三阶段检查对照'},
        el('div', {class: 'section-title'}, el('h3', {}, '三阶段检查对照'), el('small', {}, '只读')),
        el('p', {class: 'muted'}, '仅用于诊断。必需项以本轮修改后的独立检查为准。'),
        rows.map(row => {
            const adopted = row.adoption === 'adopted';
            const problem = retestProblem(row);
            const absent = adopted ? '缺少复测记录' : label(adoption, row.adoption);
            return el('article', {class: 'comparison-check'},
                el('h4', {}, '检查 ', row.checkId, adopted ? el('span', {class: problem ? 'comparison-issue' : ''},
                    problem ? '已采纳 · 复测异常或证据不足' : '已采纳') : null),
                el('div', {class: 'comparison-stages'},
                    comparisonStage('修改前', row.before, '缺少基线'),
                    comparisonStage('修改后', row.after, '缺少本轮记录'),
                    comparisonStage('采纳后', adopted ? row.adopted : null, absent)),
                comparisonDelta(row.changes, '修改前', '修改后'),
                adopted ? comparisonDelta(row.postChanges, '修改后', '采纳后') : null,
                row.followUp && !hasFollowUpDraft ? el('p', {class: 'comparison-follow-up'}, el('strong', {}, '后续建议 '), row.followUp) : null);
        }));
}

export function controlCandidates(record) {
    const view=record?.view, attempt=view?.attempt, review=currentReview(record), state=view?.businessState;
    if(!view?.revision||!attempt?.id)return [];
    const result=[];
    if(['queued','working'].includes(state)&&view.remoteStopped!==true)result.push('cancel');
    if (view.runOrphaned || view.displayState === 'waiting_stop' || view.displayState === 'expired' ||
        record.presentation?.blockingReason === 'journal_unreadable' ||
        view.remoteStopped === true && view.timing && !Number.isFinite(Date.parse(view.timing.nativeStoppedAt))) return [];
    if(['needs_review','blocked'].includes(state)&&view.remoteStopped===true&&Number.isInteger(attempt.number)&&Number.isInteger(attempt.limit)&&attempt.number<attempt.limit)result.push('rework');
    if(state==='needs_review'&&view.remoteStopped===true&&(!review||review.committedRevision!==view.revision||review.checks?.some(check=>check.status!=='passed'||check.actor==='worker')))result.push('review');
    if(state==='needs_review'&&view.remoteStopped===true&&review?.committedRevision===view.revision&&review?.checks?.length&&review.checks.every(check=>check.status==='passed'&&check.actor!=='worker'&&(!check.attemptId||check.attemptId===attempt.id)))result.push('accept');
    return result;
}

const stateLabels={queued:'排队中',working:'执行中',needs_review:'待审查',blocked:'受阻',submitted:'已提交',succeeded:'已完成',failed:'失败',cancelled:'已取消',accepted:'已验收'};
const stateLabel=state=>stateLabels[state]||(state?String(state):'未知状态');

/** The capacity slot is a separate read resource, so a missing reading is its
 * own fact: it is reported as unknown, never as a free slot. */
function capacityNote(capacity,taskId){
    if(capacity==='unreadable')return{code:'capacity_unknown',text:'无法读取执行容量记录，因此不能据此判断能否开始新的执行；这不等于容量空闲。'};
    if(!capacity||typeof capacity!=='object')return null;
    const occupant=capacity.occupied;
    if(!occupant||occupant.taskId===taskId)return null;
    return{code:'capacity_occupied_other',text:`执行容量同一时间只允许一项任务，当前由任务 ${occupant.taskId} 占用；这不表示本条任务仍在运行。`};
}

/** A review that exists but cannot carry an acceptance is a different fact
 * from a missing review, and both differ from a review of an older revision.
 * The text names which one it is; nothing is inferred from an absent record. */
function reviewBlockText(record){
    const view=record?.view,review=currentReview(record);
    if(!review)return '本轮没有针对当前版本的独立审查记录；执行报告的自报不能代替它，因此没有可确认的验收。';
    if(review.committedRevision&&view?.revision&&review.committedRevision!==view.revision)return `最近一次审查基于版本 ${review.committedRevision}，当前记录为版本 ${view.revision}；需要针对当前版本重新审查后才能确认验收。`;
    const checks=Array.isArray(review.checks)?review.checks:[];
    if(!checks.length)return '本轮审查没有保存任何检查项，因此不能作为验收依据。';
    const selfReported=checks.filter(check=>check.actor==='worker');
    if(selfReported.length)return `本轮审查的检查项由执行器自报（${selfReported.map(check=>check.checkId).join('、')}），不能算作独立检查。`;
    const failed=checks.filter(check=>check.status!=='passed');
    if(failed.length)return `本轮审查有未通过项：${failed.map(check=>`${check.checkId}（${CHECKS[check.status]||check.status}）`).join('、')}；修正后需要重新审查。`;
    return '本轮审查不满足确认验收的条件，请核对检查项与执行身份。';
}
/** Why there is nothing to click. Every reason names evidence that is already
 * recorded; an absent record never becomes a guess about the original task. */
export function unavailableReasons(record,{desktopAvailable=true,live=true,capacity=null}={}) {
    const view=record?.view, reasons=[];
    if(!desktopAvailable)reasons.push({code:'desktop_unavailable',text:'当前在只读面板中查看，桌面应用内的操作入口不可用；这里只用于核对已保存的证据。'});
    if(!live)reasons.push({code:'not_live',text:'当前显示的是缓存快照，不能据此提交操作。'});
    if(!view?.attempt?.id)reasons.push({code:'attempt_missing',text:'这项任务没有可核对的执行轮次（缺少 attemptId），因此没有操作基准。'});
    if(view?.revision==null)reasons.push({code:'revision_missing',text:'记录缺少版本号，无法核对操作是否针对当前版本。'});
    if(reasons.length||!view)return reasons;
    if(controlCandidates(record).length)return [];
    const capacityReason=capacityNote(capacity,record?.taskId);
    if(capacityReason)reasons.push(capacityReason);
    const state=view.businessState;
    if(['needs_review','blocked'].includes(state)&&view.remoteStopped!==true)reasons.push({code:'native_stop_unconfirmed',text:`当前状态为「${stateLabel(state)}」，但尚未确认原生停止；返工、独立审查与验收要等停止确认后才能提交。`});
    else if(['queued','working'].includes(state))reasons.push({code:'already_stopped',text:'原生停止已确认，因此没有可提交的停止请求；刷新执行状态以核对结果。'});
    else if(state==='needs_review')reasons.push({code:'review_incomplete',text:reviewBlockText(record)});
    else reasons.push({code:'state_not_actionable',text:`当前状态为「${stateLabel(state)}」，没有可提交的停止、返工、审查或验收操作。`});
    return reasons;
}

export function renderControlUnavailable(record,options={}) {
    const reasons=unavailableReasons(record,options);
    if(!reasons.length)return null;
    const root=el('section',{class:'task-controls task-controls-unavailable','aria-label':'任务操作不可用原因'});
    root.append(el('h3',{},'任务操作'),el('p',{class:'task-controls-note'},'当前没有可点的操作。以下只陈述已记录的证据，不做推测：'));
    for(const reason of reasons)root.append(el('p',{class:'task-controls-note','data-reason':reason.code},reason.text));
    return root;
}

const permissionStates = {
    off: '已关闭', active: '已授权', revoked: '已撤销', expired: '已过期',
    exhausted: '次数已用完', paused: '已暂停', unavailable: '不可用'
};

// The browser and stale desktop views receive only the facts already in task detail.
export function renderReworkPermission(record) {
    const permission = record?.reworkPermission;
    if (!permission) return null;
    const {state, remaining, maxRounds, expiresAt, reason, rate, lastOperationId} = permission;
    const count = Number.isInteger(remaining) && Number.isInteger(maxRounds) && maxRounds > 0
        ? '许可剩余 ' + remaining + ' / ' + maxRounds + ' 次' : null;
    return el('section', {class: 'rework-permission', 'aria-label': '自动返工许可'},
        el('h3', {}, '自动返工许可', el('span', {class: state === 'active' ? 'comparison-ok' : 'muted'}, label(permissionStates, state))),
        el('p', {}, '默认关闭。授权后，桌面端新提交的独立审查失败时，可在原任务和会话中自动续派。不会自动发起检查、采纳或验收。'),
        el('div', {class: 'permission-facts'},
            count ? el('span', {}, count) : null,
            expiresAt ? el('span', {title: expiresAt}, '到期时间 ', formatTime(expiresAt)) : null,
            el('span', {}, '费率 ', rate || '未知，可能产生费用')),
        reason ? el('p', {class: 'comparison-issue'}, reason) : null,
        lastOperationId ? el('p', {class: 'muted'}, '最近操作号 ', lastOperationId) : null);
}

function attachPermissionEditor(card, record, {refresh, setBusy}) {
    const {taskId, view, reworkPermission: permission} = record;
    const binding = {taskId, attemptId: view.attempt.id, revision: view.revision};
    const {state, permissionId} = permission;
    const grant = ['off','revoked','expired','exhausted'].includes(state) && controlCandidates(record).includes('rework');
    const revoke = ['active','paused'].includes(state) && typeof permissionId === 'string' && permissionId.trim();
    if (!grant && !revoke) return;
    const limit = Math.min(10, view.attempt.limit - view.attempt.number);
    const field = max => el('input', {type: 'number', min: 1, max, step: 1, placeholder: '1 至 ' + max});
    const rounds = grant ? field(limit) : null;
    const minutes = grant ? field(1440) : null;
    const button = el('button', {class: 'button task-control-button', type: 'button', onclick: () => void submitPermission()},
        grant ? '授权自动返工' : '撤销自动返工许可');
    const message = el('p', {class: 'task-controls-status', role: 'status'});
    card.append(el('div', {class: 'permission-actions'},
        grant ? el('label', {}, '最多返工次数', rounds) : null,
        grant ? el('label', {}, '有效分钟', minutes) : null,
        button), message);
    let locked = false;
    function current() {
        return sameAttempt(record, binding) && record.reworkPermission === permission &&
            permission.state === state && permission.permissionId === permissionId &&
            (!grant || controlCandidates(record).includes('rework'));
    }
    function update(busy, canRework) {
        button.disabled = busy || locked || !current() || (grant && !canRework);
        if (grant) rounds.disabled = minutes.disabled = button.disabled;
    }
    function integer(input, max) {
        const value = Number(input.value);
        return /^\d+$/.test(input.value) && value >= 1 && value <= max ? value : null;
    }
    async function submitPermission() {
        if (!card.isConnected || button.disabled || !current()) return;
        const count = grant ? integer(rounds, limit) : null;
        const duration = grant ? integer(minutes, 1440) : null;
        if (grant && (!count || !duration)) {
            message.textContent = '请输入整数，返工次数为 1 至 ' + limit + '，有效分钟为 1 至 1440。';
            (count ? minutes : rounds).focus();
            return;
        }
        setBusy(true);
        message.textContent = '正在核对当前任务和许可…';
        let confirming = false;
        try {
            const preview = await desktopRequest('rework_permission_preview', {
                ...binding, decision: grant ? 'grant' : 'revoke', permissionId: grant ? null : permissionId,
                rounds: count, minutes: duration
            });
            if (!card.isConnected) return;
            if (!current() || typeof preview?.requestId !== 'string' || !preview.requestId ||
                typeof preview.digest !== 'string' || !preview.digest) {
                message.textContent = '无法核对许可预览，请刷新任务详情。';
                return;
            }
            message.textContent = '请在本机窗口确认许可变更。';
            confirming = true;
            await desktopRequest('rework_permission', {requestId: preview.requestId, digest: preview.digest});
            locked = true;
            message.textContent = '许可已更新，正在刷新任务详情。';
            await refresh(taskId);
        } catch (error) {
            if (locked) message.textContent = '许可已更新，但详情刷新失败。请重新读取任务。';
            else if (error.code === 'CONFIRMATION_CANCELLED') message.textContent = '已取消，许可未改变。';
            else {
                locked = confirming;
                message.textContent = (error.message || '许可操作未完成。') + ' 请刷新任务核对许可状态。';
            }
        } finally {
            if (card.isConnected) setBusy(false);
        }
    }
    update(false, false);
    return update;
}

/** The host remains authoritative; these are candidate controls, not grants. */
export function renderDesktopControls(record,{refresh,draftCard=null,previousFeedback=null}) {
    const view=record.view, taskId=record.taskId, attemptId=view.attempt.id, revision=view.revision;
    const candidates=controlCandidates(record), review=currentReview(record);
    const root=el('section',{class:'task-controls','aria-label':'任务操作'});
    const heading=el('h3',{},'任务操作');
    const note=el('p',{class:'task-controls-note'},'操作前会再次核对当前轮次和任务状态。');
    const status=el('p',{class:'task-controls-status',role:'status','aria-live':'polite'});
    const actions=el('div',{class:'task-control-actions'});
    const feedback=el('textarea',{id:'control-feedback',rows:'3',maxlength:'4000',placeholder:'说明需要修正的问题和验收标准'});
    const feedbackSubmit=el('button',{class:'button dispatch-primary task-control-submit',type:'button',onclick:()=>void submit('rework')},'核对返工');
    const feedbackPanel=el('div',{class:'task-control-feedback',hidden:true},el('label',{for:'control-feedback'},'返工要求'),feedback,feedbackSubmit);
    // The detail view is rebuilt when changing tabs. Never move edits to a different task, round or revision.
    Object.assign(feedback.dataset, {taskId, attemptId, revision});
    if (candidates.includes('rework') && previousFeedback?.value && sameAttempt(record, previousFeedback.dataset)) {
        feedback.value = previousFeedback.value;
        feedbackPanel.hidden = false;
    }
    const reviewPanel=el('div',{class:'task-control-review',hidden:true}),reviewNote=el('textarea',{id:'control-review-note',rows:'3',maxlength:'4000',placeholder:'说明你实际检查的内容与结果'}),reviewFiles=el('textarea',{id:'control-review-files',rows:'3',placeholder:'例如 src/example.js，每行一个项目内文件'}),requirementsList=el('div',{class:'task-control-requirements'});
    const reviewSubmit=el('button',{class:'button dispatch-primary task-control-submit',type:'button',onclick:()=>void submit('review')},'核对独立审查');
    reviewPanel.append(el('p',{class:'task-controls-note'},'请先在项目中阅读实际交付文件并完成必要检查，再逐项记录真实判断。原约定中的命令会在确认后运行。'),requirementsList,el('label',{for:'control-review-files'},'已检查文件（每行一个）'),reviewFiles,el('label',{for:'control-review-note'},'独立检查说明'),reviewNote,reviewSubmit);
    const buttons=new Map();let busy=false,receipts=[],requirements=[],observeButton;
    let receiptsReady = false, fillDraft, updatePermission;
    const draft = checkedDraft(record);
    function matchesDraft() {
        return draft && draft === checkedDraft(record) && draft.kind === 'rework' && draft.status === 'review' &&
            sameAttempt(record, draft) && sameAttempt(record, feedback.dataset) &&
            draft.feedback.length <= Number(feedback.getAttribute('maxlength')) && controlCandidates(record).includes('rework');
    }
    function updateDraftButton() {
        if (!fillDraft) return;
        fillDraft.hidden = !receiptsReady || !matchesDraft() || buttons.get('rework')?.disabled !== false;
        fillDraft.disabled = fillDraft.hidden || feedback.value.length > 0;
        fillDraft.title = feedback.value ? '已保留编辑内容，清空返工要求后可填入草稿。' : '填入后可编辑，仍需手动核对。';
    }
    function setBusy(value) {
        busy = value;
        root.dataset.busy = String(value);
        for (const [kind,button] of buttons) {
            button.disabled = value || receipts.some(r => r.kind === kind && r.state !== 'rejected' &&
                (kind !== 'review' || r.state !== 'succeeded' || r.revision === revision));
        }
        feedback.disabled = value;
        feedbackSubmit.disabled = value || Boolean(buttons.get('rework')?.disabled);
        reviewSubmit.disabled = value || Boolean(buttons.get('review')?.disabled);
        reviewPanel.querySelectorAll('textarea,select').forEach(control => control.disabled = value);
        if (observeButton) observeButton.disabled = value;
        updateDraftButton();
        updatePermission?.(value, receiptsReady && buttons.get('rework')?.disabled === false);
    }
    function describe(receipt) {
        if(receipt.state==='succeeded')return receipt.kind==='cancel'?(view.remoteStopped===true?'原生停止已确认。':'停止请求已提交，更新执行状态以确认原生停止。'):receipt.kind==='rework'?'返工请求已提交，请更新执行状态。':receipt.kind==='review'?'独立审查已保存，请查看检查结果。':'验收操作已提交，请刷新任务查看结果。';
        return receipt.message||messages[receipt.state]||'操作状态待核查。';
    }
    async function loadReceipts() {
        try {
            // A readable command can still answer with nothing (an older host, or a
            // record whose control journal was pruned). That is "no receipt yet", not
            // a crash: keep an empty list so the buttons stay usable.
            const list=await desktopRequest('control_list',{taskId,attemptId});
            receipts=Array.isArray(list)?list:[];
            if(!root.isConnected)return;
            receiptsReady=true;
            setBusy(busy);
            if(receipts.length)status.textContent=describe(receipts[0]);
        }
        catch(error){if(root.isConnected)status.textContent=error.message||'回执暂不可用，请稍后刷新。';}
    }
    async function observe() {
        if(busy)return;
        setBusy(true);status.textContent='正在更新原任务状态…';
        try {await desktopRequest('control_observe',{taskId,attemptId});await refresh(taskId);}
        catch(error){status.textContent=error.message||'状态更新失败，请稍后重试。';}
        finally {if(root.isConnected)setBusy(false);}
    }
    async function poll(requestId) {
        root.dataset.polling='true';
        try {
        for(let count=0;count<30&&root.isConnected;count++) {
            await new Promise(resolve=>setTimeout(resolve,2000));if(!root.isConnected)return;
            try {const receipt=await desktopRequest('control_status',{requestId});if(!receipt)throw Error('原回执暂不可用。');status.textContent=describe(receipt);if(!['requested','started'].includes(receipt.state)){await loadReceipts();if(receipt.state==='succeeded')await refresh(taskId);return;}}
            catch(error){status.textContent=error.message||'回执暂不可用，请稍后查询。';return;}
        }
        if(root.isConnected)status.textContent='操作仍在处理中。可稍后更新原任务状态。';
        } finally { root.dataset.polling='false'; }
    }
    async function submit(kind) {
        if(busy)return;
        if(kind==='rework'&&!feedback.value.trim()){feedback.focus();status.textContent='请填写具体返工要求。';return;}
        if(kind==='review'&&!reviewNote.value.trim()){reviewNote.focus();status.textContent='请填写实际独立检查说明。';return;}
        const inspectionFiles=kind==='review'?reviewFiles.value.split(/\r?\n/).map(line=>line.trim()).filter(Boolean):null;
        const semanticChecks=kind==='review'?[...requirementsList.querySelectorAll('select')].map(select=>({checkId:select.dataset.checkId,status:select.value})):null;
        if(kind==='review'&&semanticChecks.some(check=>!check.status)){status.textContent='请逐项选择真实的验收结果。';return;}
        if(kind==='review'&&semanticChecks.length&&!inspectionFiles.length){reviewFiles.focus();status.textContent='请填写实际检查的项目文件。';return;}
        setBusy(true);status.textContent='正在核对当前任务…';
        try {
            const preview=await desktopRequest('control_preview',{kind,taskId,attemptId,revision,feedback:kind==='rework'?feedback.value.trim():kind==='review'?reviewNote.value.trim():null,reviewId:kind==='accept'?review.reviewId:null,inspectionFiles,semanticChecks});
            const receipt=await desktopRequest('control',{requestId:preview.draft.requestId,digest:preview.digest});
            status.textContent=describe(receipt);await loadReceipts();if(['requested','started'].includes(receipt.state))void poll(receipt.requestId);
        } catch(error){status.textContent=error.code==='CONFIRMATION_CANCELLED'?'操作已取消，任务没有改变。':error.message||'操作未完成，请查询原任务。';}
        finally {if(root.isConnected)setBusy(false);}
    }
    async function prepareReview() {
        if(busy)return;setBusy(true);status.textContent='正在读取原验收要求…';
        try {
            const snapshot=await desktopRequest('control_requirements',{taskId,attemptId,revision});requirements=snapshot.requirements;
            requirementsList.replaceChildren();
            for(const check of requirements){
                const row=el('div',{class:'task-control-requirement'},el('p',{},check.definition));
                if(check.kind==='semantic'){
                    const select=el('select',{'aria-label':'验收结果：'+check.definition},el('option',{value:''},'请选择实际结果'),el('option',{value:'passed'},'通过'),el('option',{value:'failed'},'未通过'),el('option',{value:'unknown'},'无法判断'));
                    select.dataset.checkId=check.id;row.append(select);
                }else row.append(el('p',{class:'task-controls-note'},'确认后执行此原约定命令。'));
                requirementsList.append(row);
            }
            reviewPanel.hidden=false;feedbackPanel.hidden=true;status.textContent='请完成独立检查后填写结果。';reviewNote.focus();
        }catch(error){status.textContent=error.message||'无法读取原验收要求，请刷新任务。';}
        finally{if(root.isConnected)setBusy(false);}
    }
    for(const kind of candidates){
        const button=el('button',{class:'button task-control-button',type:'button',onclick:()=>{if(kind==='rework'&&feedbackPanel.hidden){feedbackPanel.hidden=false;reviewPanel.hidden=true;feedback.focus();return;}if(kind==='review'&&reviewPanel.hidden){void prepareReview();return;}void submit(kind);}},labels[kind]);
        buttons.set(kind,button);actions.append(button);
    }
    if (draftCard && buttons.has('rework') && matchesDraft()) {
        fillDraft = el('button', {type: 'button', class: 'button task-control-button', hidden: true, disabled: true, onclick: () => {
            updateDraftButton();
            if (!root.isConnected || !draftCard.isConnected || fillDraft.disabled) return;
            feedback.value = draft.feedback;
            feedbackPanel.hidden = false;
            reviewPanel.hidden = true;
            updateDraftButton();
            feedback.focus();
            status.textContent = '已填入返工要求，可继续编辑。尚未提交。';
        }}, '填入返工草稿');
        feedback.addEventListener('input', updateDraftButton);
        draftCard.append(fillDraft);
    }
    if(view.remoteStopped!==true){observeButton=el('button',{class:'text-button task-control-observe',type:'button',onclick:()=>void observe()},'更新执行状态');actions.append(observeButton);}
    root.append(heading,note,actions,feedbackPanel,reviewPanel,status);
    const permission = renderReworkPermission(record);
    if (permission) {
        root.append(permission);
        updatePermission = attachPermissionEditor(permission, record, {refresh, setBusy});
    }
    queueMicrotask(()=>{if(root.isConnected)void loadReceipts();});
    return root;
}
