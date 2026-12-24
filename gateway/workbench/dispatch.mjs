import { createCheckEditor } from './check-editor.mjs';
import { createDraftTemplates } from './draft-templates.mjs';
import { mountPlanReference } from './plan-reference.mjs';
import { createProjectMemory, memoryReview } from './memory.mjs';

const route = '/workbench/desktop/command';
const receiptKey = 'workbuddy.desktop.lastRequest';
function el(tag, properties = {}, ...children) {
    const node = document.createElement(tag);
    for (const [name, value] of Object.entries(properties)) {
        if (name.startsWith('on')) node.addEventListener(name.slice(2), value);
        else if (name === 'class') node.className = value;
        else if (name in node) node[name] = value;
        else node.setAttribute(name, value);
    }
    for (const child of children.flat(Infinity)) if (child !== undefined && child !== null) node.append(child instanceof Node ? child : document.createTextNode(String(child)));
    return node;
}
// Review and commit each have a 90 second pipe budget, in addition to
// the five minute native confirmation window and transport overhead.
const confirmedActions = new Set(['dispatch', 'control', 'isolate', 'worktree', 'rework_permission', 'memory', 'stages_save', 'workflow_save', 'feedback_decide']);
export const desktopTimeout = action => confirmedActions.has(action) ? 490000 : 95000;
export async function desktopRequest(action, parameters = {}) {
    const body=JSON.stringify({action,parameters});
    if(new TextEncoder().encode(body).byteLength>65536)throw Object.assign(new Error('任务约定过长，请缩短目标、范围或验收文字。'),{code:'REQUEST_TOO_LARGE'});
    let response, result;
    try {
        response = await fetch(route, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body, signal: AbortSignal.timeout(desktopTimeout(action)) });
        result = await response.json();
    } catch (error) {
        if (error.name !== 'TimeoutError' && error.name !== 'AbortError') throw error;
        const hint = ['worktree','isolate'].includes(action)
            ? '请从「待处理 → 隔离修改」刷新目录和回执。结果未知时不要重复操作。'
            : '请核对当前状态或原回执，避免重复操作。';
        throw Object.assign(new Error('等待桌面响应超时。' + hint), {code:'DESKTOP_TIMEOUT'});
    }
    if (!response.ok || result.ok !== true) throw Object.assign(new Error(result.error?.message || '本地请求未完成，请查询原任务后再处理。'), { code: result.error?.code || 'DESKTOP_UNAVAILABLE' });
    return result.value;
}
export function sourceKey(execution) { return JSON.stringify([execution.executorId, execution.connectionId, execution.providerId]); }
export function rateText(quote) { return quote.pricingVerified && quote.credits !== null ? '观察费率 ' + quote.credits : '费用未知，可能计费'; }
const receiptLabels = { launch_requested: '派工请求已登记', dispatching: '派工请求已发出，等待回执', submitted: '派工已受理', failed: '派工未完成', outcome_unknown: '派工结果尚未明确' };
export function receiptStatusText(state) { return receiptLabels[state] || '请查询原派工请求'; }
export function receiptMessage(receipt) {
    if (receipt.state === 'failed' && receipt.code === 'CAPACITY_OCCUPIED') return '派工被拒绝：执行容量被原任务占用或原任务尚未确认结束。本次请求没有进入等待队列，也不会自动重派。请查看原任务的执行、停止及验收状态，按实际情况处理；确认容量释放后，再重新准备并确认派工。';
    return receipt.message || (receipt.state === 'submitted' ? '受理回执不代表验收结果，请查看任务详情。' : '请求登记不代表原生接单，请保留以下编号。');
}
export function receiptStillPending(state) { return state === 'launch_requested' || state === 'dispatching'; }
export function operationStateLabel(state) { return { reserved: '已预留', effect_started: '已开始生效', succeeded: '已成功', rejected: '已拒绝', outcome_unknown: '结果不明' }[state] || '未知状态'; }
const leaseLabels = { live: '所有者仍在运行，心跳正常', stuck: '所有者进程仍在，但心跳已停止', abandoned: '所有者进程已退出，未见回执', lease_unavailable: '无租约记录' };
export function leaseLabel(dispatch) { return !dispatch ? '无记录' : (leaseLabels[dispatch.settlement] || '无租约记录'); }
export function recoveryConclusionText(conclusion) { return { outcome_unsettled: '效果不可排除：保留原请求与执行容量，由后端按证据判断。', succeeded: '原操作已成功完成。', rejected: '原操作被拒绝，未产生效果。', active: '原操作仍在进行，等待回执。', dispatch_only: '只有派工请求记录，没有原操作记录。' }[conclusion] || '证据不足，请保留原编号。'; }
// The same four questions apply to the original command, its current attempt
// and the later worktree decision. This view never calls a command or grants one.
export function recoveryGuide({ code, title, known, missing, next, blocked }) {
    return el('section', { class:'recovery-guide', 'aria-label':'故障恢复助手', 'data-recovery':code },
        el('h3', {}, title), el('dl', {}, [
            ['已知事实', known], ['待核实', missing], ['下一步', next], ['操作限制', blocked]
        ].map(([label, text]) => el('div', {}, el('dt', {}, label), el('dd', {}, text)))));
}

export function dispatchRecovery(receipt, evidence) {
    const blocked = '原操作可能仍在执行。不要重派、更换会话或释放占用。';
    if (!evidence?.available || evidence.integrity !== 'verified' || evidence.operationId !== receipt.operationId ||
        evidence.taskId !== receipt.taskId || (evidence.dispatch && evidence.dispatch.requestId !== receipt.requestId))
        return { code:'unverified', title:'派工结果待核对', known:'本机保留了原请求编号，尚未确认执行结果。',
            missing:'需要与原任务、原操作及请求编号一致的完整记录。',
            next:'查询原请求或查看恢复证据。记录缺失时请保留现场，核对原任务库。', blocked };
    if (['succeeded','rejected'].includes(evidence.state))
        return { code:'settled', title:'原操作已有结论', known:operationStateLabel(evidence.state),
            missing:'仍需核实原请求回执和任务的最新状态。', next:'查询原请求，查看已保存任务。',
            blocked:'操作回执不能证明原生停止或独立验收通过。' };
    if (evidence.dispatchEnteredAt)
        return { code:'dispatch_unknown', title:'已进入派工，执行结果待确认',
            known:'网关已进入派工阶段，记录时间 ' + evidence.dispatchEnteredAt + '。',
            missing:'原生执行器是否已受理，以及原请求是否已结束。',
            next:'按原操作编号查询回执。恢复连接后，只同步原任务的执行状态。', blocked };
    if (evidence.preparationEnteredAt)
        return { code:'preparation_unknown', title:'准备结果待确认',
            known:'网关已进入准备阶段，记录时间 ' + evidence.preparationEnteredAt + '。当前未见进入派工的记录。',
            missing:'原会话是否已登记、准备是否完成，以及是否实际发出请求。',
            next:'在本机恢复工具核对原操作的会话与准备记录。只观察原操作，不重新准备。', blocked };
    return { code:'phase_unknown', title:'未能确定中断阶段', known:'有原操作记录，尚未见准备或派工时间。',
        missing:'需要核实原操作是否已产生效果。', next:'保留原操作编号，核对请求回执和执行器记录。', blocked };
}
/** Refusals the gateway raises before anything was handed to an executor. They
 * are definite: the terms can be corrected under the same task identity. */
const definiteRefusals = new Set(['DISPATCH_NOT_ENABLED', 'MODEL_UNVERIFIED', 'MODEL_POLICY_BLOCKED', 'MODEL_SELECTION_REQUIRED', 'QUOTE_CHANGED', 'POLICY_CHANGED', 'WORKSPACE_CONFLICT', 'SESSION_REQUIRED', 'SESSION_AMBIGUOUS', 'DRAFT_EXPIRED', 'DRAFT_CHANGED', 'WORKTREE_BINDING', 'WORKTREE_IDENTITY', 'WORKTREE_STALE', 'WORKTREE_PATH', 'WORKTREE_INPUT_MISSING', 'TEMPLATE_PATH', 'TEMPLATE_INPUT_MISSING', 'PLAN_ALREADY_CONSUMED', 'CATALOG_EXPIRED', 'CATALOG_TOO_LARGE', 'BUDGET_EXCEEDED', 'INVALID_REQUEST', 'INVALID_CONTRACT', 'SCOPE_NOT_DECLARED', 'PROJECT_NOT_REGISTERED', 'PROJECT_IDENTITY_CHANGED', 'PROJECT_NOT_FOUND', 'PROJECT_ACCESS_DENIED', 'PROJECT_NOT_DIRECTORY', 'PROJECT_UNREADABLE', 'PROJECT_LINK_UNRESOLVED', 'GATEWAY_UPGRADE_REQUIRED', 'DISPATCH_PREPARATION_FAILED']);
export function isDefiniteRefusal(code) { return definiteRefusals.has(code) || code === 'PREFLIGHT_BLOCKED' || code === 'PREFLIGHT_STALE' || code === 'MEMORY_STALE'; }
/**
 * One confirmation has three possible endings, and the page must not blur them:
 * the user cancelled (nothing sent, the agreement stands), the gateway refused
 * before the hand-off (nothing sent, same identity, correct and re-check), or
 * the hand-off may have happened (identity stays spent, query the original).
 */
export function confirmFailure(error, identity) {
    const code = error?.code, message = error?.message;
    if (code === 'CONFIRMATION_CANCELLED') return { tone: 'info', consumed: false, receipt: false, text: '已在本机确认窗口取消，尚未派工。原约定仍然有效，可以再次打开确认或返回修改。' };
    if (code === 'PLAN_ALREADY_CONSUMED') return { tone: 'error', consumed: true, receipt: false, text: `同一份任务约定已在任务 ${identity.taskId} 上派工，不能换一个任务身份重复提交。结果不明时按操作编号 ${identity.operationId} 查询原请求。` };
    if (code === 'DRAFT_EXPIRED' || code === 'CATALOG_EXPIRED') return { tone: 'error', consumed: false, receipt: false, text: `尚未派工。 ${message || '确认已过期'}。请返回修改，刷新来源与费率后重新核对。不会自动换模型、换档位或重试。` };
    if (isDefiniteRefusal(code)) return { tone: 'error', consumed: false, receipt: false, text: `尚未派工：${message || '准备阶段的核验没有通过'}。已保留原任务与操作编号；返回修改后重新核对即可，不会自动换模型、换档位或重试。` };
    return { tone: 'error', consumed: true, receipt: true, text: `无法确认本次派工是否已经开始：${message || '本地连接中断'}。请按操作编号 ${identity.operationId} 查询原回执或恢复证据，不要重复派工。` };
}
const option = (value, text, disabled = false) => el('option', { value, disabled }, text);
const lineValues = value => value.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
const preflightLabels = { ready: '通过', blocked: '阻塞', unknown: '未知', warning: '提示' };
function validReport(report, phase) {
    return report?.phase === phase && typeof report.ready === 'boolean' && Number.isFinite(Date.parse(report.observedAt))
        && Array.isArray(report.checks) && report.checks.length > 0
        && report.checks.every(row => row && Object.hasOwn(preflightLabels, row.status) && typeof row.required === 'boolean'
            && ['message','code','source','next'].every(key => typeof row[key] === 'string'));
}
function preflightReady(report, phase) {
    return validReport(report, phase) && report.readOnly === true && report.ready
        && !report.checks.some(row => row.status === 'blocked' || row.required && row.status !== 'ready');
}
function preflightView(report, phase, current = true) {
    if (!validReport(report, phase)) return el('p', { class: 'check-error' }, '预检结果不完整。请刷新来源后重新核对。');
    const ready = current && preflightReady(report, phase);
    const title = phase === 'prediction' ? '隔离前预测' : '当前目录预检';
    return el('section', { class: 'dispatch-preflight' },
        el('h3', { class: ready ? '' : 'check-error' }, title + (ready ? ' · 可以继续' : ' · 暂时无法继续')),
        !current ? el('p', { class:'check-error' }, '报告与当前项目、模型目录或草稿版本不符。请返回修改并重新核对。') : null,
        el('p', { class:'dispatch-hint' }, new Date(report.observedAt).toLocaleString() + (phase === 'prediction'
            ? ' · 依据原项目预测，创建后还需按隔离目录复核。' : ' · 提交时网关将再次核对。')),
        el('ul', {}, report.checks.map(row => el('li', { class:'preflight-' + row.status },
            el('strong', {}, preflightLabels[row.status] + (row.required ? ' · 必需' : ' · 可选')),
            el('div', {}, row.message,
                row.next ? el('p', {}, row.next) : null,
                el('small', {}, row.source + ' · ' + row.code))))));
}

const recommendationCategories = {
    auto: '自动识别', java_backend: 'Java 后端', frontend: '前端', fix: '修复', review: '审查', research: '资料整理',
};
const sameExecution = (a, b) => Boolean(a && b && sourceKey(a) === sourceKey(b)
    && a.modelId === b.modelId && (a.reasoningEffort ?? null) === (b.reasoningEffort ?? null));
function rankingSummary(ranking) {
    if (!ranking) return null;
    const category = Object.hasOwn(recommendationCategories, ranking.category)
        ? recommendationCategories[ranking.category] : '未确定类型';
    return el('section', { id: 'recommendation-ranking', 'data-used': String(ranking.used), 'aria-label': '同类任务统计', 'aria-live': 'polite' },
        el('strong', {}, category + ' · ' + (ranking.used ? '已参考历史表现排序' : '未使用历史表现排序')),
        el('p', {}, ranking.message),
        el('p', { class: 'dispatch-hint' }, '观察窗口 ', ranking.from, ' 至 ', ranking.to,
            ' · 统计更新时间 ', ranking.generatedAt ?? '未知'),
        ranking.limitations?.length ? el('p', { class: 'dispatch-hint' }, '局限 · ', ranking.limitations.join('、')) : null);
}

function performanceDetails(performance, expand) {
    if (!performance) return null;
    const { valid, firstPass, reworked, medianMs, coverage, excluded, costs, used, message } = performance;
    const duration = Number.isFinite(medianMs) && medianMs >= 0 ? medianMs / 1000 + ' 秒' : '未知';
    const amounts = costs.status === 'known' || costs.status === 'partial'
        ? costs.amounts.map(item => item.amount + ' ' + item.unit).join('、') : '';
    const bill = !amounts ? '历史费用未知' : costs.status === 'partial'
        ? '部分费用 ' + amounts + '，其余未知' : '历史费用 ' + amounts;
    const fraction = (name, n, total) => el('span', {}, name + ' ', el('strong', {}, n + '/' + total));
    return el('details', { class: 'recommendation-performance', open: expand, 'data-used': String(used) },
        el('summary', {}, fraction('有效样本', valid, coverage.total),
            valid ? [fraction('首轮通过', firstPass, valid), fraction('返工', reworked, valid)] : '暂无有效样本',
            ' · ', used ? '参与排序' : '未参与排序'),
        el('p', {}, message),
        el('p', {}, '耗时中位数 ', duration, ' · 时长覆盖 ', valid ? coverage.measured + '/' + valid : '暂无有效样本'),
        el('p', {}, '排除项 · 取消 ', excluded.cancelled, ' · 阻塞 ', excluded.blocked, ' · 检查器异常 ', excluded.checker_error,
            ' · 未完成 ', excluded.unfinished, ' · 未知 ', excluded.unknown),
        el('p', { class: 'recommendation-costs' }, bill, ' · 费用覆盖 ',
            coverage.total ? costs.coveredTasks + '/' + coverage.total + ' 项任务（含排除项）' : '暂无任务',
            ' · 有费用凭据的请求 ', costs.requests, ' 次'));
}

export async function mountDesktopDispatch({ onTask, onResources = null }) {
    const sheet = document.querySelector('.sheet'), heading = document.querySelector('.heading-tools');
    const open = el('button', { type: 'button', class: 'button dispatch-primary', id: 'new-task', disabled: true, title: '在独立桌面应用中准备任务' }, '新建任务');
    heading.prepend(open);
    let activeTemplate = null, checkEditor, memory, submittedObjective;
    let supportsIsolation = false, supportsRefresh = false, isolation = null, originalChecks = '', isolationError = '';
    let preflight = null, rejectedDigest = null;
    let available = false, catalog, draft, busy = false, timer, stage = 'edit', polls = 0, receiptSignature = '', catalogGeneration = 0, catalogLoading = false, editorGeneration = 0;
    /** The chosen remembered identity, the agreement being revised and the one
     * agreement already dispatched. All three survive a catalog refresh so a
     * late response never rewrites a newer decision. */
    let selectedProjectId = null, revising = null, consumedDraftId = null;
    let planReference = null;
    /** The last explanation, whether the desktop host answered the recommendation
     * command at all, whether the user touched the selection, and the digest the
     * explanation was computed from. A host that cannot answer keeps the composer
     * working: the panel degrades to hidden instead of blocking a dispatch. */
    let recommendation = null, recommendationInputs = null, recommendationSupported = null, recommendationGeneration = 0, recommendationTimer = null, selectionTouched = false;
    const recommendationBody = el('div', { id: 'recommendation-body' });
    // This selector deliberately stays out of controls, the editor snapshot and the task contract.
    const recommendationCategory = el('select', { id: 'recommendation-category', onchange: () => {
        if (busy || isDemo() || stage !== 'edit' || panel.hidden) return;
        clearTimeout(recommendationTimer);
        recommendationGeneration++;
        recommendation = recommendationInputs = null;
        recommendationBody.replaceChildren(el('p', { class: 'dispatch-hint', role: 'status' }, '任务类型已更改，请核对新的评估结果。'));
        void refreshRecommendation(null);
    } }, Object.entries(recommendationCategories).map(([value, title]) => option(value, title)));
    const recommendationRefresh = el('button', { class: 'text-button', id: 'recommendation-refresh', type: 'button', onclick: () => refreshRecommendation(null) }, '评估选择');
    const recommendationPanel = el('section', { class: 'dispatch-recommendation', id: 'recommendation', 'aria-label': '推荐与排除原因' },
        el('h3', {}, '推荐与排除原因'),
        el('div', { class: 'dispatch-field recommendation-options' },
            el('label', { htmlFor: recommendationCategory.id }, '任务类型（仅用于推荐）'), recommendationCategory, recommendationRefresh),
        recommendationBody,
        el('p', { class: 'dispatch-hint' }, '只依据本次约定、当前能力快照与已有统计给出解释；不调用模型、不创建轮次，推荐不等于授权。'));
    const panel = el('section', { class: 'dispatch-workflow', id: 'task-compose', hidden: true, 'aria-label': '准备新任务' });
    sheet.querySelector('.page-heading').after(panel);
    const notice = el('div', { class: 'dispatch-notice', role: 'status', 'aria-live': 'polite', hidden: true });
    const steps = el('nav', { class: 'dispatch-steps', 'aria-label': '任务准备进度' });
    const content = el('div');
    panel.append(el('button', { class: 'text-button dispatch-back', type: 'button', onclick: close }, '返回任务记录'), steps, notice, content);
    const controls = {};
    const field = (name, label, node, hint) => {
        node.id = 'compose-' + name; node.name = name; controls[name] = node;
        const description = hint ? el('p', { id: node.id + '-hint', class: 'dispatch-hint' }, hint) : null;
        if (hint) node.setAttribute('aria-describedby', description.id);
        return el('div', { class: 'dispatch-field' }, el('label', { htmlFor: node.id }, label), node, description);
    };
    const showNotice = (message, error = false) => { notice.hidden = !message; notice.classList.toggle('is-error', error); notice.textContent = message || ''; };
    function setStage(next) {
        stage = next; steps.replaceChildren(...[['edit','填写约定'],['review','核对并确认'],['receipt','请求回执']].map(([value,label]) => el('span', { ...(value === next ? { 'aria-current': 'step' } : {}) }, label)));
    }
    function close() {
        if(busy&&!catalogLoading){showNotice('请等待原请求返回。若关闭窗口，重新打开后先查询原派工回执。');return;}
        if(catalogLoading){catalogGeneration++;catalogLoading=false;busy=false;sourceChanged();}
        isolation = null; originalChecks = '';
        editorGeneration++; clearTimeout(timer); planReference?.reset(); panel.hidden = true; sheet.classList.remove('composing');
        document.getElementById('page-title').textContent = '任务工作台';
        document.querySelector('.page-intro').textContent = '执行有记录，交付有依据。';
        open.focus();
    }
    const isDemo=()=>document.getElementById('data-source')?.value==='demo';
    function sourceChanged() {
        recommendationCategory.disabled = busy || isDemo();
        recommendationRefresh.disabled = busy || isDemo();
        open.disabled=busy||!available||isDemo();open.title=!available||isDemo()?'演示和浏览器模式不能派工；请使用桌面应用的已保存任务':'准备任务约定，核对后在本机确认';
        panel.querySelector('.dispatch-back').disabled=busy&&!catalogLoading;
        const preview=document.getElementById('preview-task'),confirm=document.getElementById('confirm-task');
        if(isDemo()&&!panel.hidden&&stage!=='receipt')showNotice('演示模式不支持派工，请切换回已保存任务。');
        else if(notice.textContent==='演示模式不支持派工，请切换回已保存任务。')showNotice('');
        if(preview)updateChoice();
        if(confirm)confirm.disabled=busy||isDemo()||!catalog?.dispatchEnabled||consumedDraftId===draft?.draftId||!reviewReady();
        const revise=document.getElementById('revise-task');
        if(revise)revise.disabled=busy;
    }
    window.addEventListener('workbench-sourcechange', sourceChanged);
    open.addEventListener('click', async () => {
        if (busy) return;
        clearTimeout(timer); panel.hidden = false; sheet.classList.add('composing');
        document.getElementById('page-title').textContent = '新建任务'; document.querySelector('.page-intro').textContent = '先明确约定，再启动执行。';
        isolation = null; originalChecks = '';
        recommendationCategory.value = 'auto';
        activeTemplate = null; selectionTouched = false; draft = null; catalog = null; polls = 0; receiptSignature = ''; selectedProjectId = null; revising = null; consumedDraftId = null; showNotice(''); renderEditor();
        busy=true;sourceChanged();
        const saved = (() => { try { return localStorage.getItem(receiptKey); } catch { return null; } })();
        try {const latest=await desktopRequest('latest');const receipt=latest??(saved&&/^[a-f0-9-]{36}$/.test(saved)?await desktopRequest('status',{requestId:saved}):null);if(receipt){renderReceipt(receipt);return;}}
        catch(error){showNotice('无法核对原派工回执。请恢复连接后查询，不会创建新任务。',true);content.replaceChildren(el('button',{class:'button',type:'button',onclick:()=>open.click()},'重新查询原回执'));return;}
        finally{busy=false;sourceChanged();}
        await loadCatalog(); controls.workspace.focus();
    });
    const isolated = () => controls.mode?.value === 'isolated';
    const supportsPreflight = () => catalog?.supportsPreflight === true;
    function matchesDraft() {
        const binding = draft?.preflight?.binding;
        return !!binding && binding.revision === draft.revision && binding.projectId === draft.projectId
            && binding.capabilityId === catalog.capabilityId && !!binding.directoryFingerprint && !!binding.termsDigest;
    }
    const reviewReady = () => draft?.digest !== rejectedDigest && ((!supportsPreflight() && !draft?.preflight)
        || (preflightReady(draft?.preflight, 'actual') && matchesDraft()));
    function checkParameters() {
        const { checks, allowedChanges, permittedMetadata, sessionId } = intentFromForm();
        return { catalogId: catalog.catalogId, modelKey: selectedChoice()?.key,
            workspace: selectedProjectId ? null : controls.workspace.value.trim(), projectId: selectedProjectId,
            checks, allowedChanges, permittedMetadata, sessionId,
            ...(activeTemplate ? { templateId:activeTemplate.templateId } : {}),
            ...(isolated() && isolation ? { isolationId: isolation.taskId } : {}) };
    }
    const editorSnapshot = () => JSON.stringify(Object.values(controls).map(node => node.value));
    function clearPreflight() {
        preflight = null;
        document.getElementById('preflight-report')?.replaceChildren();
    }
    // Pre-creation reports describe the source only. Never promote one to
    // a dispatch agreement, even when the chosen model and paths still match.
    async function inspectDraft() {
        const predictIsolation = isolated() && !isolation;
        const phase = predictIsolation ? 'prediction' : 'actual';
        const generation = editorGeneration, input = checkParameters(), snapshot = editorSnapshot();
        clearPreflight();
        const report = await desktopRequest('preflight', { ...input, predictIsolation });
        if (generation !== editorGeneration || stage !== 'edit' || panel.hidden || isDemo()
            || snapshot !== editorSnapshot() || JSON.stringify(checkParameters()) !== JSON.stringify(input))
            throw Error('草稿或来源已变化，请重新预检。');
        const output = document.getElementById('preflight-report');
        output.replaceChildren(preflightView(report, phase));
        const ready = preflightReady(report, phase);
        preflight = { phase, snapshot, ready };
        if (!ready) output.scrollIntoView?.({ block:'center' });
        return ready;
    }
    async function runPreflight() {
        if (busy || stage !== 'edit' || panel.hidden || isDemo() || !supportsPreflight() || !selectedChoice()) return;
        busy = true;
        sourceChanged();
        showNotice('正在读取项目和执行器状态…');
        try {
            const ready = await inspectDraft();
            showNotice(ready ? '' : '请按预检提示修正后重新检查。', !ready);
        } catch (error) {
            showNotice(error.message, true);
        } finally {
            busy = false;
            sourceChanged();
        }
    }
    function resetIsolation() {
        clearPreflight();
        if (isolation) showNotice('原隔离目录已保留，可从「待处理 → 隔离修改」找回。');
        isolation = null; isolationError = '';
        revising = null;
        controls.session.value = '';
    }
    function readyIsolation(choice) {
        return !!(isolation && choice && isolation.modelKey === choice.key && isolation.requested === controls.workspace.value.trim()
            && (choice.execution.executorId === 'dsh' ? isolation.sessionId && controls.session.value === isolation.sessionId : !isolation.sessionId));
    }
    function updateIsolation(choice, hasProject) {
        const box = document.getElementById('isolation-controls');
        if (!box) return;
        const enabled = isolated(), button = document.getElementById('prepare-isolation');
        document.getElementById('isolation-guide').hidden = !enabled;
        box.hidden = !enabled;
        if (!enabled) return;
        const dsh = choice?.execution.executorId === 'dsh';
        button.textContent = dsh ? '创建隔离目录和 DSH 空会话' : '创建隔离目录';
        button.hidden = !!isolation || (supportsPreflight() && !(preflight?.phase === 'prediction' && preflight.ready));
        button.disabled = busy || !catalog?.dispatchEnabled || !supportsIsolation || isDemo() || !choice || !!choice.blockedReason || !hasProject || !!isolation;
        const status = document.getElementById('isolation-status');
        if (!isolation) {
            status.textContent = isolationError || (button.hidden ? '请先预测隔离影响。预测不会创建目录或会话。' :
                '选择项目和执行模型后再创建。离开草稿后可从「待处理 → 隔离修改」找回目录。');
            return;
        }
        status.replaceChildren(el('dl', { class: 'dispatch-facts' },
            el('dt', {}, '原项目'), el('dd', {}, isolation.source),
            el('dt', {}, '基线'), el('dd', {}, isolation.base),
            el('dt', {}, '隔离目录'), el('dd', {}, isolation.workspace),
            ...(isolation.sessionId ? [el('dt', {}, '专属会话'), el('dd', {}, isolation.sessionId)] : [])),
            el('p', {}, readyIsolation(choice) ? '尚未派工。离开草稿后可从「隔离修改」找回。' :
                '模型、档位或会话与创建时不符。请恢复原选择并刷新，或从「隔离修改」处理原目录。'));
    }
    async function prepareIsolation() {
        const choice = selectedChoice(), workspace = controls.workspace.value.trim();
        if (!isolated() || isolation || busy || !supportsIsolation || !catalog?.dispatchEnabled || !workspace || isDemo() || !choice || choice.blockedReason) return;
        if (supportsPreflight() && (preflight?.phase !== 'prediction' || !preflight.ready || preflight.snapshot !== editorSnapshot())) return;
        const generation = editorGeneration;
        busy = true;
        sourceChanged();
        showNotice('请在桌面窗口核对项目与基线。此步不会派工。');
        isolationError = '';
        let created = false;
        try {
            const projectId = selectedProjectId;
            const result = await desktopRequest('isolate', { workspace, catalogId: catalog.catalogId, modelKey: choice.key, ...(projectId ? {projectId} : {}) });
            if (generation !== editorGeneration || selectedProjectId !== projectId || !isolated() || workspace !== controls.workspace.value.trim() || isDemo() ||
                !result?.taskId || !result.source || !result.base || !result.workspace || result.workspace === result.source)
                throw Error('当前选择已变化，请从「待处理 → 隔离修改」核对原目录。');
            clearPreflight();
            isolation = { ...result, modelKey: choice.key, requested: workspace };
            created = true;
            showNotice('隔离目录已创建，尚未派工。' + (supportsPreflight() ? '请在新目录中重新预检。' : ''));
        } catch (error) {
            isolationError = error.code === 'CONFIRMATION_CANCELLED' ? '已取消创建，尚未派工。' :
                (error.code ? error.message : '创建结果待核对。请先从「待处理 → 隔离修改」查看目录，未自动重试。');
            showNotice(isolationError, true);
        } finally {
            busy = false;
            sourceChanged();
        }
        if (created && isolation?.sessionId) await loadCatalog();
    }
    function loadTemplate(identity, values, warnings) {
        const project = controls.workspace.value, mode = controls.mode.value, hadTree = !!isolation;
        selectionTouched = false;
        planReference?.reset();
        // The destination belongs to this editor. A template must not downgrade a registered project to a bare path.
        draft = revising = consumedDraftId = isolation = null;
        originalChecks = '';
        activeTemplate = identity;
        renderEditor();
        controls.workspace.value = project;
        controls.mode.value = mode;
        for (const [key,value] of Object.entries(values)) controls[key].value = value;
        checkEditor.set(values.checks);
        updateChoice();
        showNotice(['已从「' + identity.name + '」创建新草稿。请核对目标与范围，重新选择执行来源和模型。',
            hadTree ? '原隔离目录可从「隔离修改」找回。' : '', ...warnings].filter(Boolean).join(' '));
        controls.objective.focus();
    }
    function renderEditor() {
        isolationError = '';
        clearPreflight();
        const editor=++editorGeneration;
        clearTimeout(recommendationTimer);
        recommendationGeneration++;
        setStage('edit');
        recommendation = recommendationInputs = null;
        recommendationBody.replaceChildren(el('p',{class:'dispatch-hint',id:'recommendation-idle'},'填写目标与范围后点「评估选择」，或直接选择执行来源；两者都不会开始派工。'));
        const workspace = field('workspace', '项目文件夹', el('input', { required: true, autocomplete: 'off', placeholder: '已有项目的绝对路径' }), '任务只作用于此目录；原有改动继续受保护。');
        const typedProject = () => { resetIsolation(); selectedProjectId = null; if (controls.project) controls.project.value = ''; updateProjectNotice(); };
        controls.workspace.addEventListener('input', () => { typedProject(); controls.session.value=''; if(catalog&&controls.model.value) updateSessions(); });
        workspace.append(el('button', { type: 'button', class: 'text-button', onclick: async () => { const prior=controls.workspace.value; try { const selected = await desktopRequest('choose_workspace'); if(editor!==editorGeneration||panel.hidden||controls.workspace.value!==prior)return; if (selected.directory) { controls.workspace.value = selected.directory; typedProject(); controls.session.value=''; if(catalog&&controls.model.value) updateSessions(); } } catch (error) { if(editor===editorGeneration&&!panel.hidden)showNotice(error.message, true); } } }, '选择文件夹'));
        const project = field('project', '已登记项目（可选）', el('select', { onchange: () => selectProject(controls.project.value) }), '从已核验的项目身份中选择；直接填写路径同样有效，预览时会重新核验目录身份。');
        const projectNotice = el('p', { id: 'project-notice', class: 'dispatch-hint', role: 'status', hidden: true });
        const source = field('source', '执行来源', el('select', { required: true, onchange: () => { selectionTouched = true; updateModels(); } }), '读取可用目录不会准备或切换模型。');
        const model = field('model', '精确模型', el('select', { required: true, onchange: () => { selectionTouched = true; updateEfforts(); } }));
        const effort = field('effort', '推理档位', el('select', { required: true, onchange: () => { selectionTouched = true; updateChoice(); } }));
        const session = field('session', 'DSH 原会话', el('select', { onchange: updateChoice }), '选择属于本项目、已连接且空闲的会话；不会自动创建或续接其他会话。'); session.id = 'compose-session-field'; session.hidden = true;
        const mode = field('mode', '修改方式', el('select', { onchange: () => {
            resetIsolation();
            if (catalog && controls.model.value) updateSessions();
            updateChoice();
        } }, option('direct', '直接修改'), option('isolated', '在隔离目录试做', !supportsIsolation)));
        controls.mode.value = isolation ? 'isolated' : 'direct';
        const guidance = el('p', { id: 'isolation-guide', class: 'dispatch-hint' },
            '从当前 Git 提交开始。未提交修改、本地依赖和忽略文件不会自动带入。验收后需另行采纳。');
        mode.append(guidance);
        const prepare = el('div', { id: 'isolation-controls', hidden: true },
            el('button', { type: 'button', class: 'button', id: 'prepare-isolation', onclick: prepareIsolation }, '创建隔离目录'),
            el('div', { class: 'dispatch-hint', id: 'isolation-status', role: 'status' }));
        const inspection = el('div', { id:'preflight-controls', hidden:true },
            el('button', { type:'button', class:'button', id:'preflight-task', onclick:runPreflight }, '派工预检'),
            el('p', { class:'dispatch-hint' }, '只读核对项目、检查路径和执行选择，不运行项目命令。'),
            el('div', { id:'preflight-report', role:'status', 'aria-live':'polite' }));
        const advancedField = field('checks', '高级 JSON 或人工核对要求（每行一项）', el('textarea', {rows:5, spellcheck:false,
            placeholder:'核对错误提示\n{"executable":"…","args":[],"cwd":"…","timeoutSeconds":300,"inputs":["test.js"]}'}),
            '每行一条完整命令 JSON 或一句人工核对要求。程序和工作目录均使用绝对路径。');
        checkEditor = createCheckEditor({el, raw:controls.checks, advancedField, workspace:() => controls.workspace.value.trim()});
        const templates = createDraftTemplates({el, request:desktopRequest, controls, checks:checkEditor,
            current:() => editor === editorGeneration && !panel.hidden && stage === 'edit',
            canUse:() => !busy && available && !isDemo(), apply:loadTemplate, active:activeTemplate});
        memory = createProjectMemory({
            el, request: desktopRequest,
            target: () => editor === editorGeneration && !panel.hidden && stage === 'edit' && available && !isDemo() &&
                (!selectedProjectId || selectedProjectId === controls.project.value)
                ? {workspace: isolation?.source ?? controls.workspace.value.trim(), projectId: selectedProjectId,
                    writable: catalog?.dispatchEnabled === true} : null,
            canUse: () => !busy,
            setBusy(value) { busy = value; form.inert = value; sourceChanged(); },
            changed() {
                draft = revising = null;
                clearPreflight();
                showNotice('项目记忆已更新，请重新核对任务约定。');
            }
        });
        const main = el('div', { class: 'dispatch-fields' }, el('fieldset', {}, el('legend', {}, '项目与目标'), workspace, project, projectNotice, memory.host, templates, mode,
            field('title', '任务名称', el('input', { required: true, maxLength: 200, placeholder: '为这次交付起一个明确的名字' })),
            field('objective', '任务目标', el('textarea', { required: true, rows: 4, maxLength: 8000, placeholder: '说明要完成什么，以及完成后应有的行为。' }))),
            el('fieldset', {}, el('legend', {}, '执行选择'), recommendationPanel, el('div', { class: 'dispatch-inline' }, source, model), effort, session,
                el('p', {id:'choice-rate',class:'dispatch-rate',role:'status'},'请选择完整模型'), inspection, prepare,
                el('button', { class: 'text-button', id: 'refresh-models', type: 'button',
                    onclick: event => loadCatalog(event.isTrusted === true && supportsRefresh && catalog?.dispatchEnabled === true && !isDemo()) }, '刷新来源与费率'),
                el('div', { id: 'catalog-notices', class: 'dispatch-hint' })),
            el('fieldset', {}, el('legend', {}, '修改范围与验收'),
                field('allowedChanges', '允许修改的文件或目录（每行一项）', el('textarea', { rows: 3, placeholder: 'src/example.ts\nsrc/components/**' }), '留空表示只读。填写精确文件或 directory/**，不自动扩大范围。'),
                checkEditor.host,
                el('details', { class: 'dispatch-advanced' }, el('summary', {}, '项目元数据范围（可选）'), field('permittedMetadata', '允许修改的元数据（每行一项）', el('textarea', { rows: 2 }), '仅在任务确需修改时声明，不默认授予 .git 写权限。'))));
        const aside = el('aside', { class: 'dispatch-summary', 'aria-label': '费用与执行预算' }, el('h2', {}, '执行预算'),
            el('p', { id: 'compose-rate', class: 'dispatch-rate', 'aria-live': 'polite' }, '请选择完整模型'),
            el('p', { class: 'dispatch-hint' }, '费率是读取时的信息，不代表总费用。未知费率可能计费，执行时限不是费用上限。'),
            field('maxAttempts', '最多执行轮次（含首次）', el('input', { type: 'number', min: 1, value: '1', required: true })),
            field('timeoutSeconds', '执行时限（秒）', el('input', { type: 'number', min: 1, value: '600', required: true })),
            el('p', { class: 'dispatch-hint', id: 'compose-policy' }), el('p', { class: 'dispatch-hint' }, '本页只准备约定。核对后还需在本机确认窗口明确同意，才会派工。'));
        const submit = el('button', { type: 'submit', class: 'button dispatch-primary', id: 'preview-task', disabled: true }, '核对任务约定');
        const form = el('form', { class: 'dispatch-grid', onsubmit: async event => {
            event.preventDefault(); if (busy || !catalog || !selectedChoice() || isDemo()) return;
            if (unavailableChoice(selectedChoice())) {
                showNotice('指定项当前不可用，请等待来源恢复后重新评估，或重新选择。', true);
                return;
            }
            if (isolated() && !readyIsolation(selectedChoice())) { showNotice('请先创建并核对隔离目录，未派工。', true); return; }
            try { checkEditor.validate(); } catch { return; }
            const requestedTree = isolated() ? isolation : null;
            const selection = selectedChoice().key, requestedProject = controls.workspace.value;
            originalChecks = controls.checks.value;
            const generation = editorGeneration, projectId = selectedProjectId, revisingThis = revising;
            const requested = editorSnapshot();
            clearTimeout(recommendationTimer);
            recommendationGeneration++;
            form.inert = true;
            busy = true; sourceChanged(); submit.disabled = true; showNotice('正在核对任务约定…');
            try {
                // An earlier explanation may predate the last edit, including
                // the check editor's conversion to command JSON on submit.
                const parameters = recommendationRequest();
                const inputs = JSON.stringify(parameters);
                if (recommendation && recommendationInputs !== inputs) {
                    const current = await desktopRequest('recommend', parameters);
                    if (generation !== editorGeneration || panel.hidden) return;
                    if (isDemo() || editorSnapshot() !== requested || selectedProjectId !== projectId)
                        throw Error('核对期间草稿或数据来源已变化。请重新核对，尚未派工。');
                    if (!current?.digest || current.catalog?.catalogId !== (catalog.capabilityId ?? catalog.catalogId) ||
                            current.policy?.version !== catalog.policy.version || !current.catalog.fresh ||
                            current.userSelection?.status === 'unavailable')
                        throw Error('来源、模型或政策已变化，请刷新来源与费率后重新核对。尚未派工。');
                    renderRecommendation(current, inputs);
                }
                if (supportsPreflight() && !await inspectDraft()) {
                    showNotice('请按预检提示修正后重新检查。尚未派工。', true);
                    return;
                }
                const result = await desktopRequest('preview', { ...checkParameters(), title: controls.title.value, objective: controls.objective.value,
                    maxAttempts: Number(controls.maxAttempts.value), timeoutSeconds: Number(controls.timeoutSeconds.value),
                    ...(revisingThis ? { draftId: revisingThis.draftId, digest: revisingThis.digest } : {}) });
                // A response for a closed or replaced editor never rewrites what
                // the user is looking at now.
                if (generation !== editorGeneration || panel.hidden) return;
                // The backend keeps task identity only while the draft is alive.
                // A preview that answers with another task or revision restarted
                // the contract, so the page must say that instead of showing the
                // old agreement renumbered.
                const reissued = !!revisingThis && (result.taskId !== revisingThis.taskId || result.revision !== revisingThis.revision + 1);
                if (editorSnapshot() !== requested || projectId !== selectedProjectId) {
                    revising = null;
                    throw Error('核对期间草稿有变化。已保留当前填写的内容，请重新核对。尚未派工。');
                }
                if (isDemo() || selection !== selectedChoice()?.key || requestedProject !== controls.workspace.value ||
                    requestedTree !== isolation || isolated() !== !!requestedTree || (!requestedTree && result.isolation))
                    throw Error('项目、模式或执行选择已变化，请重新核对。未派工。');
                if (isolated() && (result.taskId !== isolation?.taskId || result.workspace.realPath !== isolation.workspace ||
                    result.isolation?.source !== isolation.source || result.isolation?.base !== isolation.base))
                    throw Error('隔离目录与核对结果不符。未派工，请在「隔离修改」核对。');
                submittedObjective = controls.objective.value;
                draft = result; revising = null; renderReview();
                showNotice(reissued ? `原约定已过期，已建立新的任务身份（${revisingThis.taskId} → ${result.taskId}）。请重新核对这份第 ${result.revision} 版约定。` : '');
            } catch (error) {
                if (['DRAFT_CHANGED', 'DRAFT_CONSUMED'].includes(error.code)) revising = null;
                if (error.code === 'DRAFT_EXPIRED' && revisingThis) {
                    revising = null;
                    if (generation === editorGeneration && !panel.hidden) showNotice(requestedTree
                        ? '原约定已过期。请刷新来源与费率，在原隔离目录重新核对任务约定。'
                        : `${revisingThis.taskId} 的约定有效期已过，刷新后再次核对时会建立新的任务身份。`, true);
                    return;
                }
                if (generation === editorGeneration && !panel.hidden) {
                    showNotice(error.message, true); notice.scrollIntoView?.({block:'center'});
                }
            } finally { form.inert = false; busy = false; sourceChanged(); if (stage === 'edit') updateChoice(); }
        } }, main, aside, el('div', { class: 'dispatch-actions' }, el('span', { class: 'dispatch-hint' }, '任务完成后不会自动标记为已验收。'), submit));
        // Form fields, the advanced JSON editor and add/remove buttons all
        // change the snapshot. A stale prediction must never reveal "create".
        const invalidate = () => {
            if (editor !== editorGeneration || stage !== 'edit') return;
            if (document.getElementById('preflight-report')?.children.length) {
                clearPreflight();
                updateChoice();
            }
        };
        for (const node of Object.values(controls)) node.addEventListener('input', invalidate);
        checkEditor.host.addEventListener('input', invalidate);
        checkEditor.host.addEventListener('click', event => { if (event.target.tagName === 'BUTTON') invalidate(); });
        content.replaceChildren(form); resetSelects(); if (catalog) populateCatalog();
    }
    function resetSelects() { for (const [name, label] of [['source','请选择执行来源'],['model','请先选择来源'],['effort','请先选择模型'],['session','请选择已有会话']]) { controls[name].replaceChildren(option('',label)); controls[name].disabled = true; } }
    async function loadCatalog(manualRefresh = false) {
        if (busy) return;
        clearPreflight();
        const generation=++catalogGeneration; busy = true; catalogLoading=true; sourceChanged(); document.getElementById('preview-task').disabled = true;
        const refresh = document.getElementById('refresh-models'); refresh.disabled = true; showNotice('正在读取可用来源与费率…');
        try {
            const result = await desktopRequest(manualRefresh ? 'catalog_refresh' : 'catalog'); if(generation!==catalogGeneration||panel.hidden)return;
            const previous={source:controls.source.value,model:controls.model.value,effort:controls.effort.value,session:controls.session.value,workspace:controls.workspace.value};
            catalog=result;populateCatalog();
            const exists=(control,value)=>value&&[...control.options].some(item=>item.value===value&&!item.disabled);
            let invalid=false;
            if(exists(controls.source,previous.source)){controls.source.value=previous.source;updateModels();
                if(exists(controls.model,previous.model)){controls.model.value=previous.model;updateEfforts();
                    if(exists(controls.effort,previous.effort))controls.effort.value=previous.effort;else if(previous.effort)invalid=true;
                    if(previous.workspace===controls.workspace.value&&exists(controls.session,previous.session))controls.session.value=previous.session;else if(previous.session)invalid=true;
                }else if(previous.model)invalid=true;
            }else if(previous.source)invalid=true;
            updateChoice(); if(invalid)showNotice('先前选择已失效，请检查来源、模型、档位或会话后重新选择。',true);else if(!selectedChoice()?.blockedReason)showNotice('');
        }
        catch {if(generation===catalogGeneration&&!panel.hidden){catalog=null;resetSelects();showNotice('无法读取来源目录，请检查连接后刷新；尚未派工。',true);}}
        finally {if(generation===catalogGeneration){busy = false; catalogLoading=false;sourceChanged(); refresh.disabled = false; updateChoice();}}
    }
    const sourceStates = { online: '可用', disabled: '未启用', unverified: '未核验', unavailable: '不可用', unknown: '状态未知' };
    /** Per-source rows keep a failed or disabled source visible instead of
     * hiding it, so an empty model list is never mistaken for an empty catalog. */
    function sourceRows() {
        if (Array.isArray(catalog.sources) && catalog.sources.length) return catalog.sources.map(row => ({ key: row.sourceId, label: row.label, state: row.state, reason: row.stateReason, disabled: !row.dispatchable }));
        const groups = new Map(catalog.models.map(model => [sourceKey(model.execution), model.execution]));
        return [...groups].map(([key, e]) => ({ key, label: e.executorId === 'workbuddy' ? 'WorkBuddy · 本机原生来源' : `DSH · ${e.providerId} · ${e.connectionId}`, state: 'online', reason: null, disabled: false }));
    }
    function updateProjectNotice(extra = '') {
        memory?.sync();
        const node = document.getElementById('project-notice'); if (!node) return;
        const projects = catalog?.projects ?? [], chosen = projects.find(item => item.projectId === selectedProjectId) ?? null;
        const messages = [...(catalog?.projectIssues ?? [])];
        if (extra) messages.push(extra);
        if (selectedProjectId && !chosen) messages.push('所选项目登记已不可用，请重新选择文件夹后再核对。');
        if (chosen) messages.push(`已核验项目身份：${chosen.displayName}${chosen.state === 'unverified' ? '（旧登记，预览时会重新核验）' : ''}。`);
        node.replaceChildren(...messages.map(message => el('span', {}, message)));
        node.hidden = !messages.length;
    }
    function populateProjects() {
        if (!controls.project) return updateProjectNotice();
        const projects = catalog?.projects ?? [];
        controls.project.replaceChildren(option('', projects.length ? '选择已登记项目' : '尚无可选项目'), ...projects.map(project => option(project.projectId, `${project.displayName} · ${project.state === 'unverified' ? '待核验' : '已核验'}`)));
        controls.project.disabled = !projects.length;
        const lost = !!selectedProjectId && !projects.some(project => project.projectId === selectedProjectId);
        controls.project.value = lost ? '' : selectedProjectId ?? '';
        updateProjectNotice(lost ? '先前选择的项目登记已不可用，请重新选择。' : '');
    }
    function selectProject(projectId) {
        const project = (catalog?.projects ?? []).find(item => item.projectId === projectId) ?? null;
        selectedProjectId = project ? project.projectId : null;
        if (project && controls.workspace.value !== project.realPath) {
            resetIsolation(); controls.workspace.value = project.realPath; controls.session.value = '';
            if (catalog && controls.model.value) updateSessions();
        }
        updateProjectNotice(); updateChoice();
    }
    function populateCatalog() {
        const rows = sourceRows();
        controls.source.replaceChildren(option('', '请选择执行来源'), ...rows.map(row => option(row.key, `${row.label} · ${sourceStates[row.state] ?? '状态未知'}`, row.disabled)));
        controls.source.disabled = !rows.some(row => !row.disabled);
        controls.maxAttempts.max = catalog.policy.maxAttempts; controls.timeoutSeconds.max = catalog.policy.maxTimeoutSeconds;
        document.getElementById('compose-policy').textContent = `当前上限：${catalog.policy.maxAttempts} 轮、${catalog.policy.maxTimeoutSeconds} 秒。原任务的期限不会因重连延长。`;
        document.getElementById('catalog-notices').replaceChildren(...catalog.errors.map(message => el('p', {}, message)),
            ...rows.filter(row => row.state !== 'online' || row.disabled).map(row => el('p', {}, `${row.label}：${row.reason || sourceStates[row.state] || '状态未知'}${row.disabled ? '；当前不可选择' : ''}`)),
            ...(!catalog.models.length ? [el('p', {}, '当前没有可选模型，请检查执行器连接后刷新。')] : []));
        if (!catalog.dispatchEnabled) document.getElementById('catalog-notices').append(el('p', {}, '当前安装仅支持查看和准备任务，派工需先完成网关部署核验。'));
        populateProjects();
    }
    function updateModels() {
        showNotice('');
        controls.model.replaceChildren(option('','请选择精确模型'));
        const models = [...new Set(catalog.models.filter(m=>sourceKey(m.execution)===controls.source.value).map(m=>m.execution.modelId))];
        controls.model.append(...models.map(model=>option(model,model))); controls.model.disabled = !models.length;
        updateEfforts();
    }
    function updateEfforts() {
        showNotice('');
        controls.effort.replaceChildren(option('','请选择推理档位'));
        const models = catalog.models.filter(m=>sourceKey(m.execution)===controls.source.value&&m.execution.modelId===controls.model.value);
        controls.effort.append(...models.map(model=>option(model.execution.reasoningEffort??'__none__',model.execution.reasoningEffort??'未提供'))); controls.effort.disabled = !models.length;
        updateSessions();
    }
    function updateSessions() {
        const models = catalog.models.filter(m=>sourceKey(m.execution)===controls.source.value&&m.execution.modelId===controls.model.value);
        const executor = models[0]?.execution.executorId;
        if (isolated()) {
            controls.session.disabled = true;
            document.getElementById('compose-session-field').hidden = true;
            document.getElementById('session-notice')?.remove();
            const id = isolation?.sessionId;
            const matches = catalog.sessions.filter(item => id && item.sessionId === id && item.hostId === models[0]?.execution.connectionId);
            const one = matches.length === 1 && matches[0];
            const normalize = value => String(value ?? '').replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase();
            const verified = one && one.running !== true && normalize(one.workspace) === normalize(isolation.workspace)
                && one.attached && one.busy === false && (!one.availability || one.availability === 'idle');
            controls.session.replaceChildren(option('', '使用隔离目录专属会话'), ...(verified ? [option(id,id)] : []));
            controls.session.value = verified ? id : '';
            updateChoice();
            return;
        }
        const sessions = catalog.sessions.filter(s=>s.hostId===models[0]?.execution.connectionId);
        const project=controls.workspace.value.trim().replace(/[\\/]+$/,'').replaceAll('\\','/').toLowerCase();
        controls.session.replaceChildren(option('','请选择已有会话'),...sessions.map(s=>{const same=project&&s.workspace.replace(/[\\/]+$/,'').replaceAll('\\','/').toLowerCase()===project;const duplicate=sessions.filter(item=>item.sessionId===s.sessionId).length!==1;const state=s.availability??(!s.attached?'disconnected':s.busy?'busy':'idle');const label=duplicate?'身份不唯一':state==='disconnected'?'未连接':state==='busy'?'忙碌':state==='unknown'?'状态未知':same?'当前项目，空闲':project?'目录不同，预览时核验':'请先填写项目';return option(s.sessionId,`${s.sessionId} · ${label}`,duplicate||state!=='idle');}));
        document.getElementById('session-notice')?.remove();
        if(executor==='dsh'&&!sessions.length) document.getElementById('catalog-notices').append(el('p',{id:'session-notice'},'当前宿主没有可选择的会话，请在原应用检查当前项目后刷新。'));
        else if(executor==='dsh'&&project&&!sessions.some(s=>s.workspace.replace(/[\\/]+$/,'').replaceAll('\\','/').toLowerCase()===project)) document.getElementById('catalog-notices').append(el('p',{id:'session-notice'},'没有与输入路径直接一致的会话；请核对项目。目录别名会在预览时核验。'));
        controls.session.disabled = executor !== 'dsh'; document.getElementById('compose-session-field').hidden = executor !== 'dsh'; updateChoice();
    }
    function selectedChoice() { return catalog?.models.find(m=>sourceKey(m.execution)===controls.source.value&&m.execution.modelId===controls.model.value&&(m.execution.reasoningEffort??'__none__')===controls.effort.value); }
    function updateChoice() {
        if(stage !== 'edit')return;
        memory?.sync();
        const choice = selectedChoice(), rate = choice ? rateText(choice) : '请选择完整模型';
        // A different source, model or effort is a different agreement: the
        // original was quoted for another selection, so it is not revised.
        if (revising) {
            const original = revising.execution;
            if (!choice || choice.execution.modelId !== original.modelId || (choice.execution.reasoningEffort ?? null) !== (original.reasoningEffort ?? null) || sourceKey(choice.execution) !== sourceKey(original)) revising = null;
        }
        document.getElementById('compose-rate').textContent = rate; document.getElementById('choice-rate').textContent = rate;
        const hasProject = selectedProjectId ? controls.project.value === selectedProjectId : !!controls.workspace.value.trim();
        const inspection = document.getElementById('preflight-controls'), inspect = document.getElementById('preflight-task');
        if (preflight && (preflight.snapshot !== editorSnapshot() || isDemo())) clearPreflight();
        if (inspection) {
            inspection.hidden = !supportsPreflight();
            inspect.textContent = isolated() && !isolation ? '预测隔离影响' : '派工预检';
            inspect.disabled = busy || isDemo() || !choice || !hasProject || !supportsPreflight();
        }
        updateIsolation(choice, hasProject);
        controls.mode.disabled = busy;
        updatePreviewAction();
        if (choice?.blockedReason) showNotice(choice.blockedReason,true);
        scheduleRecommendation();
    }
    function unavailableChoice(choice) {
        return recommendation?.userSelection?.status === 'unavailable'
            && sameExecution(choice?.execution, recommendation.userSelection.selection);
    }
    function updatePreviewAction() {
        const submit = document.getElementById('preview-task');
        if (!submit || stage !== 'edit') return;
        const choice = selectedChoice();
        const hasProject = selectedProjectId ? controls.project.value === selectedProjectId : !!controls.workspace.value.trim();
        const canPreview = choice && !choice.blockedReason && !unavailableChoice(choice) && hasProject
            && (!isolated() || readyIsolation(choice)) && (choice.execution.executorId !== 'dsh' || controls.session.value);
        submit.disabled = busy || isDemo() || !canPreview;
        submit.textContent = revising ? `核对第 ${revising.revision + 1} 版` : '核对任务约定';
    }
    const isUnsupportedRecommendation = error => /unsupported desktop (command|action)/i.test(String(error?.message || ''));
    const effortSuffix = execution => execution.reasoningEffort ? ` · ${execution.reasoningEffort}` : '';
    const resourceLabel = status => ({ fresh: '资源引用新鲜', stale: '资源引用已过期', unavailable: '无可用资源引用', unverified_claim: '声明关联未被核实' }[status] || '无可用资源引用');
    const candidateText = item => `${item.sourceLabel} / ${item.selection.modelId}${effortSuffix(item.selection)} · ${item.cost.label} · ${resourceLabel(item.resources.status)}`;
    /** Missing resource facts stay missing: no quality score, no remaining
     * credits and no balance is invented for a candidate that lacks them. */
    const resourceDetail = item => {
        const resources = item.resources || {};
        const freshness = { fresh: '新鲜', stale: '已过期', unavailable: '不可用' }[resources.quotaFreshness] || '新鲜度未知';
        const quota = resources.quotaRemaining === null || resources.quotaRemaining === undefined ? '剩余额度未知' : `剩余额度 ${resources.quotaRemaining}（${freshness}）`;
        const balance = resources.creditBalance === null || resources.creditBalance === undefined ? '余额未知' : `余额 ${resources.creditBalance}`;
        const limits = Array.isArray(resources.limitations) && resources.limitations.length ? `；${resources.limitations.slice(0, 2).join('、')}` : '';
        return `${quota} · ${balance}${limits}`;
    };
    const costText = item => item.cost.known ? (item.cost.zero ? '已核实零费率' : '费率已知，按实际计费') : '费用未知，可能计费';
    /** The intent and the explicit selection are read from the fields exactly as
     * the user typed them; the panel never invents a scope or a preference. */
    function intentFromForm() {
        const choice = selectedChoice();
        return { title: controls.title.value.trim(), objective: controls.objective.value.trim(),
            allowedChanges: lineValues(controls.allowedChanges.value), permittedMetadata: lineValues(controls.permittedMetadata.value), checks: lineValues(controls.checks.value),
            maxAttempts: Number(controls.maxAttempts.value) || 1, timeoutSeconds: Number(controls.timeoutSeconds.value) || 600,
            sessionId: choice && choice.execution.executorId === 'dsh' && controls.session.value ? controls.session.value : null };
    }
    function constraintsFromForm() { const choice = selectedChoice(); return selectionTouched && choice ? { selection: choice.execution } : {}; }
    function recommendationRequest() {
        const intent = intentFromForm(), category = recommendationCategory.value;
        if (category !== 'auto' && Object.hasOwn(recommendationCategories, category)) intent.category = category;
        return { intent, constraints: constraintsFromForm() };
    }
    async function readStatisticsSample() {
        try { const response = await fetch('/workbench/v1/statistics?limit=20', { signal: AbortSignal.timeout(15000) }); if (!response.ok) return null; const doc = await response.json(); return doc && doc.schemaVersion ? doc : null; } catch { return null; }
    }
    async function readResourceReference(execution) {
        const query = new URLSearchParams({ executorId: execution.executorId, connectionId: execution.connectionId, providerId: execution.providerId, modelId: execution.modelId });
        if (execution.reasoningEffort) query.set('reasoningEffort', execution.reasoningEffort);
        try { const response = await fetch('/workbench/v1/resources/plan-reference?' + query, { signal: AbortSignal.timeout(15000) }); if (!response.ok) return null; const doc = await response.json(); return doc && doc.schemaVersion ? doc : null; } catch { return null; }
    }
    function renderRecommendation(result, inputs) {
        recommendationPanel.hidden = false;
        const recommended = result.recommended;
        const head = result.decision === 'direct' ? '建议直接处理' : result.decision === 'wait' ? '暂不派工' : '建议交给执行器';
        const reasons = recommended ? recommended.reasons.map(item => el('li', {}, item.message)) : [el('li', {}, result.decisionReason.message)];
        const visible = result.candidates.slice(0, 8);
        const specified = result.userSelection?.status === 'available' ? result.userSelection.selection : null;
        // The desktop response may already cap the list. Never infer the chosen
        // provider or reasoning level from a similarly named candidate.
        const selectedOutside = recommended?.performance && sameExecution(specified, recommended.selection)
            && !visible.some(item => sameExecution(item.selection, specified));
        const candidates = visible.map((item, index) => el('li', item.performance ? { class: 'with-performance' } : {},
            el('span', {}, `${candidateText(item)} · ${item.reasons.slice(0, 2).map(reason => reason.message).join('；')}`),
            el('span', { class: 'technical' }, `${costText(item)} · ${resourceDetail(item)}`),
            el('button', { class: 'text-button', type: 'button', onclick: () => {
                if (recommendation === result && !busy && stage === 'edit' && !panel.hidden) applySelection(item.selection);
            } }, '采用此候选'),
            performanceDetails(item.performance, specified ? sameExecution(item.selection, specified) : index === 0)));
        const requires = Array.isArray(result.authorization?.requires) ? result.authorization.requires : [];
        const cap = result.constraints?.hardCostCap;
        recommendationBody.replaceChildren(...[
            el('p', { class: 'dispatch-rate', id: 'recommendation-decision' }, recommended ? `${head} · ${candidateText(recommended)}` : `${head} · ${result.decisionReason.message}`),
            el('ul', { class: 'dispatch-hint', id: 'recommendation-why' }, reasons, el('li', {}, `判定编号：${[result.decisionReason.code, ...result.decisionReason.codes].join('、')}`)),
            result.userSelection?.status === 'unavailable' ? el('p', { class: 'dispatch-hint is-error', id: 'recommendation-unavailable' },
                '指定项当前不可用，请等待来源恢复或重新选择。系统不会自动替换。') : null,
            rankingSummary(result.history.ranking),
            selectedOutside ? el('section', { id: 'recommendation-specified', 'aria-label': '指定项的历史表现' },
                el('strong', {}, '指定项 · ', candidateText(recommended)), performanceDetails(recommended.performance, true)) : null,
            el('ul', { class: 'dispatch-recommendation-list', id: 'recommendation-candidates' }, candidates),
            el('p', { class: 'dispatch-hint', id: 'recommendation-authority' }, `建议不授予派工权：仍需${requires.map(item => ({ preview: '预览', confirmation: '本机确认' }[item] || item)).join('与') || '人工确认'}；这里不会建立执行轮次（记录的执行轮次：${result.attempt === null ? '无' : '有'}，原生派工：${result.nativeAttempt === 'none' ? '未发生' : result.nativeAttempt}）。`),
            result.decision === 'direct' ? el('p', { class: 'dispatch-hint', id: 'recommendation-direct' }, '建议直接处理：这类任务在本机完成更快，若仍要派工，需自己选择执行器并核对约定。') : null,
            cap && (cap.status === 'unsupported' || cap.requested) ? el('p', { class: 'dispatch-hint is-error', id: 'recommendation-cost-cap' }, `费用上限：${cap.status === 'unsupported' ? '不支持硬性花费上限' : '未生效'}${cap.message ? `（${cap.message}）` : ''}${cap.requested ? `；请求值 ${cap.requested} 只作为说明` : ''}。`) : null,
            result.excluded.length ? el('p', { class: 'dispatch-hint', id: 'recommendation-excluded' }, `排除 ${result.excluded.length} 项：${result.excluded.slice(0, 3).map(item => `${item.sourceLabel}/${item.selection.modelId}：${item.message}`).join('；')}`) : null,
            el('ul', { class: 'dispatch-hint', id: 'recommendation-missing' }, result.missing.map(item => el('li', {}, `${item.severity === 'blocks' ? '阻断' : '局限'} · ${item.message}`))),
            el('p', { class: 'dispatch-hint', id: 'recommendation-history' }, result.history.status === 'unavailable'
                ? `历史统计：不可用（${result.history.code}）；样本量与时间窗未知，不据此推断质量。`
                : `历史统计：${result.history.status === 'partial' ? '仅部分覆盖' : '可用'} · 样本 ${result.history.sampleSize ?? '未知'} 项 · 时间窗 ${result.history.window ? `${result.history.window.from ?? '未限定'} 至 ${result.history.window.to ?? '现在'}` : '未知'}`),
            el('p', { class: 'dispatch-hint', id: 'recommendation-limitations' }, `局限：${result.limitations.join('、')}`),
            result.drift && result.drift.codes.length ? el('p', { class: 'dispatch-hint is-error', id: 'recommendation-drift' }, `与上次评估不同：${result.drift.message}`) : null,
            el('p', { class: 'technical', id: 'recommendation-digest' }, `评估 ${result.digest.slice(0, 16)} · 快照 ${result.catalog.catalogId || '未知'}${result.catalog.fresh ? '' : '（已过期）'}`)
        ].filter(Boolean));
        recommendation = result;
        recommendationInputs = inputs;
        updatePreviewAction();
    }
    function applySelection(execution) {
        selectionTouched = true;
        controls.source.value = sourceKey(execution); updateModels();
        controls.model.value = execution.modelId; updateEfforts();
        controls.effort.value = execution.reasoningEffort ?? '__none__';
        updateChoice();
        showNotice(`已改用 ${execution.modelId}${effortSuffix(execution)}；仍需核对约定并在本机确认，推荐本身不授权。`);
    }
    /**
     * One explanation per snapshot: the catalog answer, the statistics window and
     * the documented resource references are read, then the same pure evaluator
     * runs again with them attached. A host without the command hides the panel
     * and leaves the existing composer untouched.
     */
    async function refreshRecommendation(previous) {
        if (busy || recommendationSupported === false || !available || isDemo() || stage !== 'edit' || panel.hidden) return;
        clearTimeout(recommendationTimer);
        const generation = ++recommendationGeneration;
        const parameters = recommendationRequest();
        const inputs = JSON.stringify(parameters);
        if (previous) parameters.previous = previous;
        const stale = () => generation !== recommendationGeneration || panel.hidden || isDemo() || stage !== 'edit';
        const statistics = await readStatisticsSample();
        if (stale()) return;
        if (statistics) parameters.statistics = statistics;
        let result;
        try { result = await desktopRequest('recommend', parameters); }
        catch (error) {
            if (stale()) return;
            if (isUnsupportedRecommendation(error)) { recommendationSupported = false; recommendationPanel.hidden = true; return; }
            showNotice(`推荐未能生成：${error.message}`, true);
            return;
        }
        if (stale()) return;
        // A host that answers with nothing has not implemented the command; the
        // panel disappears instead of reporting an empty evaluation.
        if (!result || !Array.isArray(result.candidates)) { recommendationSupported = false; recommendationPanel.hidden = true; return; }
        const documents = [];
        for (const item of result.candidates.slice(0, 5)) {
            const doc = await readResourceReference(item.selection);
            if (stale()) return;
            if (doc) documents.push(doc);
        }
        if (documents.length) {
            try {
                const refined = await desktopRequest('recommend', { ...parameters, resources: documents });
                if (generation === recommendationGeneration) result = refined;
            } catch { /* the first answer stands; resources stay named as missing */ }
        }
        if (stale()) return;
        renderRecommendation(result, inputs);
    }
    function scheduleRecommendation() {
        if (busy || recommendationSupported === false || !available || isDemo() || stage !== 'edit') return;
        clearTimeout(recommendationTimer);
        recommendationTimer = setTimeout(() => { void refreshRecommendation(null); }, 400);
    }
    function renderReview() {
        setStage('review');
        const c = draft.contract, e = c.execution;
        const list = (title, values, empty) => el('section', { class: 'dispatch-review-section' }, el('h3',{},title), values.length?el('ul',{},values.map(value=>el('li',{},value))):el('p',{class:'dispatch-hint'},empty));
        const grid = el('div',{class:'dispatch-grid'},el('div',{class:'dispatch-review'},el('h2',{},c.title),el('p',{class:'dispatch-objective'},draft.originalObjective ?? (draft.memory ? submittedObjective : c.objective)),
            memoryReview(el, draft.memory),
            el('p',{class:'dispatch-hint',id:'revision-note'},`第 ${draft.revision} 版任务约定 · 确认时会重新核验项目身份、费率与政策；失败会明确提示，不会静默替换。`),
            supportsPreflight() || draft.preflight ? preflightView(draft.preflight, 'actual', matchesDraft()) : null,
            ...(Array.isArray(draft.warnings)&&draft.warnings.length?[el('section',{class:'dispatch-review-section',id:'review-warnings'},el('h3',{},'正文与允许范围不一致'),el('ul',{},draft.warnings.map(warning=>el('li',{},warning.message))),el('p',{class:'dispatch-hint'},'这些提示不会扩大范围：写在正文里的路径不构成写权限，需要改动请在允许修改范围里显式填写。'))]:[]),
            el('dl',{class:'dispatch-facts'},...(draft.isolation ? [el('dt',{},'原项目'),el('dd',{},draft.isolation.source),el('dt',{},'基线'),el('dd',{},draft.isolation.base)] : []),el('dt',{},draft.isolation ? '隔离目录' : '项目'),el('dd',{},draft.workspace.realPath),el('dt',{},'执行来源'),el('dd',{},`${e.executorId} / ${e.connectionId} / ${e.providerId}`),el('dt',{},'精确模型'),el('dd',{},e.modelId),el('dt',{},'推理档位'),el('dd',{},e.reasoningEffort??'未提供'),...(draft.sessionId?[el('dt',{},'原会话'),el('dd',{},draft.sessionId)]:[])),
            list('允许修改范围',c.scope.allowedChanges,'只读，不授予文件写权限。'),list('允许的元数据',c.scope.permittedMetadata,'无额外元数据写权限。'),list('独立验收要求',c.requiredChecks.map(check=>check.kind==='command'?`【命令·审查时真实执行】${check.definition}`:`【语义·人工核对】${check.definition}`),''),
            el('details', {class:'dispatch-advanced'},el('summary',{},'任务标识'),el('p',{class:'technical'},draft.taskId),el('p',{class:'technical'},draft.operationId),el('p',{class:'technical'},draft.digest))),el('div',{class:'dispatch-resource-slot',id:'plan-resource-slot'}),
            el('aside',{class:'dispatch-summary'},el('h2',{},'确认前核对'),el('p',{class:'dispatch-rate'},rateText(draft.quote)),el('p',{},`最多 ${c.maxAttempts} 轮 · 时限 ${c.timeoutSeconds} 秒`),el('p',{class:'dispatch-hint'},'时限不是费用上限。费率为读取时的信息，未知费率可能产生费用。'),el('p',{class:'dispatch-hint'},'将在本机确认窗口显示完整约定。勾选同意并确认后才开始派工。'),el('p',{class:'dispatch-hint'},`本约定有效至 ${new Date(draft.expiresAt).toLocaleTimeString()}`)),
            el('div',{class:'dispatch-actions'},el('button',{class:'button',id:'revise-task',type:'button',onclick:()=>{
                if (busy || stage !== 'review' || !draft) return;
                const previous=draft;draft=null;planReference?.reset();renderEditor();
                if(catalog)populateProjects();
                for(const name of ['title','maxAttempts','timeoutSeconds'])controls[name].value=String(previous.contract[name]);
                controls.objective.value = previous.originalObjective ?? (previous.memory ? submittedObjective : previous.contract.objective);
                controls.workspace.value=previous.isolation?.source ?? previous.workspace.realPath;controls.allowedChanges.value=previous.contract.scope.allowedChanges.join('\n');controls.permittedMetadata.value=previous.contract.scope.permittedMetadata.join('\n');controls.checks.value=previous.isolation ? originalChecks : previous.contract.requiredChecks.map(c=>c.definition).join('\n');
                checkEditor.set(controls.checks.value);
                controls.source.value=sourceKey(previous.contract.execution);updateModels();controls.model.value=previous.contract.execution.modelId;updateEfforts();controls.effort.value=previous.contract.execution.reasoningEffort??'__none__';controls.session.value=previous.sessionId??'';updateChoice();
                // The task identity and its revision chain survive going back:
                // the next review is the same task, quoted again for its new scope.
                const stillValid=Date.parse(previous.expiresAt)>Date.now();
                if (!stillValid) {
                    revising = null;
                    showNotice(previous.isolation
                        ? '原约定已过期。请刷新来源与费率，重新核对原隔离任务。无需再次创建目录。'
                        : '原约定已过期：再次核对会建立新的任务身份。请先刷新来源与费率。');
                    return;
                }
                revising={taskId:previous.taskId,draftId:previous.draftId,digest:previous.digest,revision:previous.revision,execution:previous.contract.execution};
                const submit=document.getElementById('preview-task');if(submit)submit.textContent=`核对第 ${previous.revision+1} 版`;
                showNotice(`已保留原任务身份；再次核对会生成第 ${previous.revision+1} 版，确认前会重新核验费率与政策。`);
            }},'返回修改'),el('button',{class:'button dispatch-primary',id:'confirm-task',type:'button',disabled:!catalog.dispatchEnabled||!reviewReady()||consumedDraftId===draft.draftId,onclick:confirm},'打开派工确认')));
        content.replaceChildren(grid); content.querySelector('h2').setAttribute('tabindex','-1');content.querySelector('h2').focus();
        const slot=document.getElementById('plan-resource-slot');
        if(slot){
            if(!planReference)planReference=mountPlanReference(slot,{onOpenResources:onResources?()=>{if(!busy){close();onResources();}}:null});
            else slot.append(planReference.element);
            planReference.setExecution({executorId:e.executorId,connectionId:e.connectionId,providerId:e.providerId,modelId:e.modelId,reasoningEffort:e.reasoningEffort??null},draft.draftId+':'+draft.digest);
        }
        if(!catalog.dispatchEnabled)showNotice('当前安装仅支持查看和准备任务，尚未启用派工。');
    }
    async function confirm() {
        if (busy || !draft || stage !== 'review' || panel.hidden || !catalog?.dispatchEnabled || !reviewReady() || isDemo()) return;
        const reviewed = draft;
        const {draftId, digest, taskId, operationId} = reviewed;
        if (consumedDraftId === draftId) {
            showNotice(`本方案已提交派工，不能再次确认。结果不明时请按操作编号 ${operationId} 查询原回执，不会重复派工。`, true);
            return;
        }
        // Lock the reviewed agreement before the first asynchronous read. The
        // model check and the native confirmation must refer to that same draft.
        busy = true;
        sourceChanged();
        try {
            if (recommendation) {
                showNotice('正在重新核对能力快照与政策，尚未派工。');
                try {
                    const check = await desktopRequest('recommend', {
                        ...recommendationRequest(),
                        previous: { digest:recommendation.digest, catalogId:recommendation.catalog.catalogId,
                            policyVersion:recommendation.policy.version, selection:recommendation.recommended?.selection ?? null }
                    });
                    if (check.userSelection?.status === 'unavailable') {
                        showNotice('指定项当前不可用，请等待来源恢复或返回修改后重新选择。尚未派工。', true);
                        return;
                    }
                    if (check.drift?.blockedForDispatch) {
                        showNotice(`能力快照或政策已变化（${check.drift.codes.join('、')}）；请返回修改后重新核对，不会按旧解释派工。`, true);
                        return;
                    }
                } catch (error) {
                    if (isUnsupportedRecommendation(error)) {
                        recommendationSupported = false;
                        recommendationPanel.hidden = true;
                    } else {
                        showNotice('未能重新核对推荐，尚未派工。请检查连接后重试。', true);
                        return;
                    }
                }
            }
            if (draft !== reviewed || stage !== 'review' || panel.hidden || !catalog?.dispatchEnabled || isDemo()) {
                showNotice('当前任务或数据来源已变化，请返回核对。尚未派工。', true);
                return;
            }
            showNotice('请在本机确认窗口核对，尚未派工。');
            try { localStorage.setItem(receiptKey, draftId); } catch {}
            const receipt = await desktopRequest('dispatch', {draftId, digest});
            consumedDraftId = draftId;
            renderReceipt(receipt);
            showNotice('');
        } catch (error) {
            const outcome = confirmFailure(error, {taskId, operationId});
            if (error.code === 'MEMORY_STALE') {
                rejectedDigest = digest;
                const label = content.querySelector('#review-memory')?.querySelector('h3');
                if (label) {
                    label.classList.add('check-error');
                    label.textContent = '项目记忆已失效 · 请返回修改并重新核对';
                }
            } else if (error.code === 'PREFLIGHT_STALE' || error.code === 'PREFLIGHT_BLOCKED') {
                rejectedDigest = digest;
                const label = content.querySelector('.dispatch-preflight')?.querySelector('h3');
                if (label) {
                    label.classList.add('check-error');
                    label.textContent = '预检已失效 · 请返回修改并重新核对';
                }
            }
            if (!outcome.consumed) { try { localStorage.removeItem(receiptKey); } catch {} }
            if (outcome.consumed) consumedDraftId = draftId;
            if (outcome.receipt) renderReceipt({requestId:draftId, taskId, operationId, state:'outcome_unknown', message:outcome.text});
            else showNotice(outcome.text, outcome.tone === 'error');
        } finally {
            busy = false;
            sourceChanged();
        }
    }
    function renderReceipt(receipt) {
        setStage('receipt');clearTimeout(timer);
        document.getElementById('page-title').textContent='派工回执';document.querySelector('.page-intro').textContent='按原任务编号查询，连接恢复后继续核对。';
        open.textContent='派工回执';
        const signature=JSON.stringify(receipt),unchanged=receiptSignature===signature;receiptSignature=signature;
        if(!unchanged)content.replaceChildren(el('div',{class:'dispatch-receipt'},el('h2',{tabIndex:-1,role:'status'},receiptStatusText(receipt.state)),el('p',{},receiptMessage(receipt)),
            el('dl',{class:'dispatch-facts'},el('dt',{},'任务编号'),el('dd',{class:'technical'},receipt.taskId),el('dt',{},'操作编号'),el('dd',{class:'technical'},receipt.operationId)),
            ...(receipt.state==='failed'&&receipt.retryable?[el('section',{'aria-label':'尚未派工的失败'},
                el('h3',{},'尚未派工，可修正后重新核对'),
                el('p',{},'这次核验在交给执行器之前就结束了：没有轮次、没有提示词、没有占用执行容量。'),
                el('p',{},'原任务与操作编号保持不变；修正后重新核对会生成新一版约定，不会自动换模型或换档位。'),
                ...(draft&&draft.draftId===receipt.requestId?[el('div',{class:'dispatch-actions'},el('button',{type:'button',class:'button',onclick:()=>renderReview()},'回到约定核对'))]:[]))]:[]),
            el('div',{class:'dispatch-actions'},el('button',{type:'button',class:'button',onclick:()=>queryReceipt(receipt.requestId)},'查询原请求'),
                ...(receipt.state==='submitted'?[el('button',{type:'button',class:'button',onclick:async event=>{event.currentTarget.disabled=true;showNotice('正在观察原执行状态，不会派工或改变模型…');try{await desktopRequest('observe',{requestId:receipt.requestId});close();await onTask(receipt.taskId);}catch(error){showNotice(error.message,true);}finally{event.target.disabled=false;}}},'更新执行状态')]:[]),
                el('button',{type:'button',class:'button dispatch-primary',onclick:async()=>{close();await onTask(receipt.taskId);}},'查看已保存任务')),
            ...(receipt.state==='outcome_unknown' || receiptStillPending(receipt.state) ? [receiptRecovery(receipt)] : []),
            el('p',{class:'dispatch-hint'},'连接中断不会自动重派。报告收到不代表原生停止或独立验收通过。'),
            ...(['submitted','failed'].includes(receipt.state)?[el('button',{class:'text-button',type:'button',onclick:async()=>{try{localStorage.removeItem(receiptKey);}catch{}document.getElementById('page-title').textContent='新建任务';document.querySelector('.page-intro').textContent='先明确约定，再启动执行。';open.textContent='新建任务';receiptSignature='';polls=0;activeTemplate=null;selectionTouched=false;isolation=null;selectedProjectId=null;revising=null;originalChecks='';renderEditor();showNotice('新派工仍须满足原任务的共享容量与停止规则。');await loadCatalog();}},'准备另一项任务')]:[])));
        if(receiptStillPending(receipt.state)){if(polls++<45)timer=setTimeout(()=>queryReceipt(receipt.requestId),2000);else showNotice('已停止自动刷新，结果仍未知。没有回执不等于没有副作用：请按操作编号核对恢复证据，不要重复派工。',true);}
    }
    function receiptRecovery(receipt) {
        const root = el('section', {'aria-label':'结果不明时的处理'});
        const status = el('div', {role:'status'});
        if (receipt.state === 'outcome_unknown') status.append(recoveryGuide(dispatchRecovery(receipt)));
        root.append(status);
        if (!receipt.operationId) return root;
        const button = el('button', {type:'button', class:'button', onclick:async () => {
            if (button.disabled) return;
            button.disabled = true;
            try {
                const evidence = await desktopRequest('recovery_show', {identity:receipt.operationId});
                const diagnosis = dispatchRecovery(receipt, evidence);
                status.replaceChildren(recoveryGuide(diagnosis));
                if (diagnosis.code !== 'unverified') status.append(recoveryFacts(evidence));
                else status.append(el('p', {class:'notice'}, '未找到可核对的原操作证据，请检查任务库与编号。'));
            } catch (error) {
                status.replaceChildren(recoveryGuide(dispatchRecovery(receipt)), el('p', {class:'notice'}, error.message));
            } finally { button.disabled = false; }
        }}, '查看恢复证据');
        root.append(button);
        return root;
    }
    function recoveryFacts(evidence) {
        const rows=[['原操作状态',evidence?.state?operationStateLabel(evidence.state):'无操作记录'],
            ['是否进入准备',evidence?.preparationEnteredAt?'已进入':'无记录'],
            ['是否进入派工',evidence?.dispatchEnteredAt?'已进入':'无记录'],
            ['派工请求状态',evidence?.dispatch?receiptStatusText(evidence.dispatch.state):'无记录'],
            ['派工租约',leaseLabel(evidence?.dispatch)],
            ['执行容量',evidence?.capacityHoldsOperation?'仍由原任务占用':'未见原操作的占用记录'],
            ['结论',recoveryConclusionText(evidence?.conclusion)]];
        const list=el('dl',{class:'dispatch-facts'});
        for(const [term,value] of rows)list.append(el('dt',{},term),el('dd',{},value));
        return list;
    }
    async function queryReceipt(requestId) {
        if(panel.hidden)return;
        try {const receipt=await desktopRequest('status',{requestId});if(receipt)renderReceipt(receipt);else showNotice('尚无已受理的原请求记录。请核对原任务与操作编号，不会自动派工。',true);}
        catch(error){showNotice(error.message,true);}
    }
    try {
        const response=await fetch('/workbench/desktop/capabilities',{method:'GET',signal:AbortSignal.timeout(5000)});
        const result=await response.json();available=response.ok&&result.ok===true&&result.value?.available===true;
        supportsIsolation = available && result.value.worktrees === true;
        supportsRefresh = available && result.value.catalogRefresh === true;
        if(available){const badge=document.querySelector('.readonly-top');if(badge)badge.lastChild.textContent='任务记录只读';}
    }catch{available=false;}
    sourceChanged();
}
