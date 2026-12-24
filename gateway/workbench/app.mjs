import { mountMasterView } from './master-view.mjs';
import { readRefreshPages } from './auto-refresh.mjs';
import { HttpSource } from './http-source.mjs';
import { DemoSource, SCENARIOS } from './demo-source.mjs';
import { taskIdFromHash } from './task-link.mjs';
import { mountDesktopDispatch, desktopRequest } from './dispatch.mjs';
import { hasRetestProblem, renderCheckComparisons, renderControlUnavailable, renderDesktopControls, renderReworkDraft, renderReworkPermission } from './controls.mjs';
import { mountWorktrees } from './worktrees.mjs';
import { renderScenarios } from './scenarios.mjs';
import { renderAttention } from './attention.mjs';
import { mountResources } from './resources.mjs';
import { mountStatistics } from './statistics.mjs';
import { mountProductivity } from './productivity.mjs';
import { mountAutomation } from './automation.mjs';
import { STATES, CHECKS, ACTORS, EXECUTOR_LABELS, stateInfo, taskName, workspaceName, executorName, executorKey, executorBreakdown, currentReview, proofs, filterRecords, formatTime, eventName, taskListNavigation, RETRY_MAX_ATTEMPTS, nextRetryDelayMs } from './model.mjs';
const $ = id => document.getElementById(id);
function h(tag, props = {}, ...children) {
    const el = document.createElement(tag);
    for (const [key, value] of Object.entries(props)) {
        if (value === null || value === undefined || value === false)
            continue;
        if (key.startsWith('on'))
            el.addEventListener(key.slice(2).toLowerCase(), value);
        else if (key === 'class')
            el.className = value;
        else if (key === 'value')
            el.value = value;
        else if (key === 'hidden')
            el.hidden = Boolean(value);
        else
            el.setAttribute(key, value === true ? '' : String(value));
    }
    for (const child of children.flat(Infinity))
        if (child !== null && child !== undefined && child !== false)
            el.append(child instanceof Node ? child : document.createTextNode(String(child)));
    return el;
}
const paths = {
    grid: ['M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z'], inbox: ['M4 4h16l2 12v4H2v-4L4 4Z', 'M2 16h6l2 3h4l2-3h6'],
    check: ['m5 12 4 4L19 6'], circle: ['M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0Z', 'm8 12 3 3 5-6'], search: ['M18 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0Z', 'm15 15 5 5'],
    refresh: ['M20 7v5h-5', 'M4 17v-5h5', 'M6 7a7 7 0 0 1 12-2l2 2M4 17l2 2a7 7 0 0 0 12-2'], chevron: ['m9 5 7 7-7 7'], back: ['m14 5-7 7 7 7', 'M7 12h14'],
    folder: ['M3 6h7l2 3h9v11H3V6Z'], file: ['M6 3h8l4 4v14H6V3Z', 'M14 3v5h4M9 12h6M9 16h6'], lock: ['M5 10h14v11H5V10Z', 'M8 10V7a4 4 0 0 1 8 0v3'],
    copy: ['M9 9h11v12H9z', 'M15 9V3H3v12h6'], menu: ['M4 6h16M4 12h16M4 18h16'], mark: ['M9 4H4v12h5M15 8h5v12h-5', 'm8 12 3 3 6-6'],
};
function icon(name, cls = '') { const el = document.createElementNS('http://www.w3.org/2000/svg', 'svg'); el.setAttribute('viewBox', '0 0 24 24'); el.setAttribute('aria-hidden', 'true'); if (cls)
    el.setAttribute('class', cls); for (const d of paths[name] || paths.file) {
    const p = document.createElementNS(el.namespaceURI, 'path');
    p.setAttribute('d', d);
    el.append(p);
} return el; }
const state = { source: new HttpSource(), records: [], selected: null, detail: null, capacity: null, tab: 'overview', filters: { search: '', state: '', executor: '', workspace: '', group: 'all' }, cursor: null, fetchedAt: null, error: null, detailError: null, events: [], eventError: null, eventCursor: 0, eventsLoaded: false, eventsBusy: false, eventMore: false, busy: false, detailBusy: false, health: null, healthError: false, listSerial: 0, detailSerial: 0, tailIds: [], retryTimer: null, retryAttempt: 0, view: 'tasks' };
let listController, detailController, eventController, toastTimer;
let linkedTask = taskIdFromHash(location.hash);
let desktopControlsAvailable = false, worktreesAvailable = false;
const status = record => { const info = stateInfo(record); return h('span', { class: 'status ' + info.tone }, h('span', { class: 'dot' }), info.label); };
function toast(text) { clearTimeout(toastTimer); document.querySelector('.toast')?.remove(); const el = h('div', { class: 'toast', role: 'status' }, text); document.body.append(el); toastTimer = setTimeout(() => el.remove(), 2600); }
const copyButton = value => h('button', { class: 'copy', type: 'button', 'aria-label': '复制标识 ' + value, onclick: async () => { try {
        await navigator.clipboard.writeText(String(value));
        toast('标识已复制');
    }
    catch {
        toast('复制未完成，请选中标识手动复制。');
    } } }, icon('copy'));
function option(value, text) { return h('option', { value }, text); }
function backToList() { document.body.classList.remove('mobile-detail'); requestAnimationFrame(() => { window.scrollTo(0, state.listScrollY ?? 0); document.querySelector('.task-row[aria-current=true]')?.focus({ preventScroll: true }); }); }
let embedPanel = null;
let embedStage = 'idle';
function navEmbed() { return h('button', { class: 'nav-button', type: 'button', 'data-group': 'embed', onclick: () => { if (state.view === 'resources') setView('tasks'); state.filters.group = 'embed'; document.body.classList.remove('mobile-detail'); closeMenu(); render(); } }, icon('lock'), embedPanel?.title ?? '嵌入面板'); }
function loadEmbedFrame() {
    if (embedStage !== 'idle' || !embedPanel) return;
    const frame = $('embed-frame'), note = $('embed-status');
    if (!frame) return;
    embedStage = 'loading';
    if (note) { note.hidden = false; note.className = 'embed-status'; note.textContent = '正在连接' + embedPanel.title + '…'; }
    frame.addEventListener('load', () => { embedStage = 'ready'; if (note) note.hidden = true; }, { once: true });
    frame.src = embedPanel.url;
    setTimeout(() => {
        if (embedStage === 'loading' && note) {
            embedStage = 'failed';
            note.className = 'embed-status embed-status-failed';
            note.textContent = embedPanel.title + '没有载入。请确认 ' + embedPanel.origin + ' 上的服务正在运行。';
        }
    }, 8000);
}
// The gateway decides whether there is an embedded view at all; an install with
// nothing configured gets no extra navigation entry and no framed page.
async function loadEmbedConfig() {
    let panel = null;
    try {
        const response = await fetch('/workbench/v1/embed', { signal: AbortSignal.timeout(5000) });
        const result = await response.json();
        panel = result?.ok === true ? result.value?.panel ?? null : null;
    }
    catch { panel = null; }
    embedPanel = panel && typeof panel.url === 'string' && typeof panel.title === 'string' ? panel : null;
    const views = $('embed-views');
    if (!views) return;
    views.hidden = embedPanel === null;
    if (embedPanel === null) { if (state.filters.group === 'embed') { state.filters.group = 'all'; render(); } return; }
    const heading = $('embed-heading'); if (heading) heading.textContent = embedPanel.title;
    const button = views.querySelector('[data-group="embed"]'); if (button) button.lastChild.textContent = embedPanel.title;
    const frame = $('embed-frame'); if (frame) frame.title = embedPanel.title;
}
function navItem(group, label, glyph, count = false) { return h('button', { class: 'nav-button', type: 'button', 'data-group': group, onclick: () => { if (state.view !== 'tasks') setView('tasks'); state.filters.group = group; state.filters.state = ''; $('state-filter').value = ''; document.body.classList.remove('mobile-detail'); closeMenu(); render(); } }, icon(glyph), label, count ? h('span', { class: 'count', id: 'attention-count' }, '0') : null); }
// 资源页、统计页与任务页是并列视图：切换只改视图标记和 .sheet 上的类，
// 任务侧的状态、筛选与派工面板都保持原样，各视图互不影响。
let resourcesView = null;
let statisticsView = null;
let productivityView = null;
let automationView = null;
let savedIntroText = null;
function navResources() {
    return h('button', { class: 'nav-button', type: 'button', id: 'nav-resources', 'data-view': 'resources', onclick: () => setView(state.view === 'resources' ? 'tasks' : 'resources') }, icon('mark'), '资源', h('span', { class: 'nav-hint' }, '只读'));
}
function navStatistics() {
    return h('button', { class: 'nav-button', type: 'button', id: 'nav-statistics', 'data-view': 'statistics', onclick: () => setView(state.view === 'statistics' ? 'tasks' : 'statistics') }, icon('mark'), '统计', h('span', { class: 'nav-hint' }, '只读'));
}
// 模板、通知与导出预览也只读；保存与投递只在受控桌面壳内发生。
function navProductivity() {
    return h('button', { class: 'nav-button', type: 'button', id: 'nav-productivity', 'data-view': 'productivity', onclick: () => setView(state.view === 'productivity' ? 'tasks' : 'productivity') }, icon('mark'), '模板与交付', h('span', { class: 'nav-hint' }, '只读·保存交桌面壳'));
}
// 自动政策、决定与审计也只读；保存、修订、撤回与派工只在本机命令行发生。
function navAutomation() {
    return h('button', { class: 'nav-button', type: 'button', id: 'nav-automation', 'data-view': 'automation', onclick: () => setView(state.view === 'automation' ? 'tasks' : 'automation') }, icon('mark'), '自动政策', h('span', { class: 'nav-hint' }, '只读'));
}
// 统计视图只做 GET；非 2xx 交给模块显示错误态，页面不自行补数。
async function statisticsFetch(path) {
    const response = await fetch(path, { headers: { accept: 'application/json' } });
    if (!response.ok)
        throw new Error(`HTTP ${response.status}`);
    return response.json();
}
function setView(view) {
    const next = view === 'resources' ? 'resources' : view === 'statistics' ? 'statistics' : view === 'productivity' ? 'productivity' : view === 'automation' ? 'automation' : 'tasks';
    const changing = next !== state.view;
    state.view = next;
    const sheet = $('main');
    if (sheet)
        sheet.classList.toggle('resource-view', next === 'resources');
    const host = $('resources-root');
    if (host)
        host.hidden = next !== 'resources';
    const statsHost = $('statistics-root');
    if (statsHost)
        statsHost.hidden = next !== 'statistics';
    const productivityHost = $('productivity-root');
    if (productivityHost)
        productivityHost.hidden = next !== 'productivity';
    const automationHost = $('automation-root');
    if (automationHost)
        automationHost.hidden = next !== 'automation';
    document.querySelectorAll('.nav-button[data-view]').forEach(el => {
        if (el.dataset.view === next)
            el.setAttribute('aria-current', 'page');
        else
            el.removeAttribute('aria-current');
    });
    const intro = document.querySelector('.page-intro');
    if (next === 'resources') {
        const compose = $('task-compose');
        if (compose && !compose.hidden)
            compose.querySelector('.dispatch-back')?.click();
        closeMenu();
        if (!resourcesView && host)
            resourcesView = mountResources(host);
        if (intro) {
            if (savedIntroText === null)
                savedIntroText = intro.textContent;
            intro.textContent = '网关已存的额度与积分快照；只读，不触发上游探测。';
        }
        resourcesView?.setMode(state.source.kind);
        resourcesView?.setVisible(true);
        if (changing) {
            const title = $('page-title');
            if (title)
                title.textContent = '资源';
            sheet?.focus?.();
        }
    }
    else if (next === 'statistics') {
        const compose = $('task-compose');
        if (compose && !compose.hidden)
            compose.querySelector('.dispatch-back')?.click();
        closeMenu();
        resourcesView?.setVisible(false);
        if (!statisticsView && statsHost)
            statisticsView = mountStatistics({ root: statsHost, fetchJson: statisticsFetch });
        if (intro) {
            if (savedIntroText === null)
                savedIntroText = intro.textContent;
            intro.textContent = '只用已存事实重算的调用、验收、返工与用量；未测量保持空值。';
        }
        statisticsView?.reload();
        if (changing) {
            const title = $('page-title');
            if (title)
                title.textContent = '统计';
            sheet?.focus?.();
        }
    }
    else if (next === 'productivity') {
        const compose = $('task-compose');
        if (compose && !compose.hidden)
            compose.querySelector('.dispatch-back')?.click();
        closeMenu();
        resourcesView?.setVisible(false);
        if (!productivityView && productivityHost)
            productivityView = mountProductivity({
      root: productivityHost,
      fetchJson: statisticsFetch,
      desktop: {
        get available() { return desktopControlsAvailable && state.source.kind === 'live'; },
        request: desktopRequest,
      },
    });
        if (intro) {
            if (savedIntroText === null)
                savedIntroText = intro.textContent;
            intro.textContent = '已存模板的版本、待处理通知与导出预览；保存、通知开关与写盘只在受控桌面壳内进行。';
        }
        productivityView?.reload();
        if (changing) {
            const title = $('page-title');
            if (title)
                title.textContent = '模板与交付';
            sheet?.focus?.();
        }
    }
    else if (next === 'automation') {
        const compose = $('task-compose');
        if (compose && !compose.hidden)
            compose.querySelector('.dispatch-back')?.click();
        closeMenu();
        resourcesView?.setVisible(false);
        if (!automationView && automationHost)
            automationView = mountAutomation({ root: automationHost, fetchJson: statisticsFetch });
        if (intro) {
            if (savedIntroText === null)
                savedIntroText = intro.textContent;
            intro.textContent = '已存自动政策、修订、决定与审计；保存与派工只在本机命令行，页面不能授权任何一次派工。';
        }
        automationView?.reload();
        if (changing) {
            const title = $('page-title');
            if (title)
                title.textContent = '自动政策';
            sheet?.focus?.();
        }
    }
    else {
        resourcesView?.setVisible(false);
        if (intro && savedIntroText !== null) {
            intro.textContent = savedIntroText;
            savedIntroText = null;
        }
    }
    if (changing)
        render();
}
function buildShell() {
    const source = h('select', { class: 'source-select', id: 'data-source', 'aria-label': '数据来源', onchange: e => switchSource(e.target.value) }, option('live', '已保存任务 · 本地网关'), option('demo', '演示数据 · 合成样本'));
    const sidebar = h('aside', { class: 'sidebar', id: 'sidebar', 'aria-label': '工作台导航' }, h('div', { class: 'brand' }, icon('mark', 'brand-mark'), h('div', {}, h('div', { class: 'brand-name' }, 'WorkBuddy'), h('div', { class: 'brand-sub' }, 'Executor workbench'))), h('div', { class: 'scope-label' }, icon('folder'), '本地协作工作区'), h('div', {}, h('div', { class: 'nav-heading' }, '工作台'), h('nav', { class: 'nav' }, navItem('all', '全部任务', 'grid'), navItem('attention', '待处理', 'inbox', true), navItem('accepted', '验收记录', 'circle'))), h('div', {}, h('div', { class: 'nav-heading' }, '资源'), h('nav', { class: 'nav' }, navResources())), h('div', {}, h('div', { class: 'nav-heading' }, '统计'), h('nav', { class: 'nav' }, navStatistics())), h('div', {}, h('div', { class: 'nav-heading' }, '模板与交付'), h('nav', { class: 'nav' }, navProductivity())), h('div', {}, h('div', { class: 'nav-heading' }, '自动政策'), h('nav', { class: 'nav' }, navAutomation())), h('div', { class: 'sidebar-foot' }, h('label', { class: 'source-label', for: 'data-source' }, '数据来源', source), h('div', { class: 'sidebar-views', id: 'embed-views', hidden: true }, h('div', { class: 'nav-heading', id: 'embed-heading' }, '嵌入面板'), h('nav', { class: 'nav' }, navEmbed())), h('div', { class: 'foot-line', id: 'connection-mode' }, icon('lock'), '只读连接'), h('div', { class: 'foot-line', id: 'runtime-label' }, '正在读取网关版本…')));
    const refresh = h('button', { class: 'button', type: 'button', id: 'refresh', onclick: () => refreshTasks(), 'aria-label': '刷新已存快照' }, icon('refresh'), h('span', {}, '刷新快照'));
    const metricLabels = [['', '已加载任务'], ['running', '执行中'], ['needs_review', '待独立验收'], ['accepted', '已验收']];
    const metrics = h('div', { class: 'metrics', 'aria-label': '已加载任务中的状态数量' }, metricLabels.map(([key, label], i) => h('button', { class: 'metric', type: 'button', 'data-state': key, onclick: () => { state.filters.state = key; $('state-filter').value = key; state.filters.group = 'all'; render(); } }, h('span', { class: 'metric-label' }, label), h('span', { class: 'metric-number', id: 'metric-' + i }, '—'))));
    const search = h('label', { class: 'search' }, h('span', { class: 'sr-only' }, '搜索任务、目标或 ID'), icon('search'), h('input', { id: 'search', type: 'search', autocomplete: 'off', placeholder: '搜索任务、目标或 ID', 'aria-label': '搜索任务、目标或 ID', oninput: e => { state.filters.search = e.target.value; render(); } }), h('kbd', {}, '/'));
    const stateFilter = h('select', { class: 'filter', id: 'state-filter', 'aria-label': '筛选任务状态', onchange: e => { state.filters.state = e.target.value; render(); } }, option('', '全部状态'), ...Object.entries(STATES).map(([key, values]) => option(key, values[0])));
    const workspaceFilter = h('select', { class: 'filter', id: 'workspace-filter', 'aria-label': '筛选工作区', onchange: e => { state.filters.workspace = e.target.value; render(); } }, option('', '全部工作区'));
    const executorFilter = h('div', { class: 'executor-filter', id: 'executor-filter', role: 'group', 'aria-label': '按执行器筛选' });
    const sheet = h('main', { class: 'sheet', id: 'main', tabindex: '-1' }, h('header', { class: 'page-heading' }, h('div', {}, h('h1', { id: 'page-title' }, '任务工作台'), h('p', { class: 'page-intro' }, '执行有记录，交付有依据。')), h('div', { class: 'heading-tools' }, h('span', { class: 'source-badge', id: 'source-badge' }, '已保存任务'), refresh)), h('div', { class: 'demo-controls', id: 'demo-controls', hidden: true }, h('span', {}, '合成样本，不代表真实执行'), h('select', { class: 'filter', id: 'demo-scenario', 'aria-label': '演示场景', onchange: e => switchSource('demo', e.target.value) })), metrics, h('div', { class: 'toolbar' }, search, stateFilter, workspaceFilter, executorFilter, h('span', { class: 'filter-label' }, '筛选已加载的记录')), h('div', { id: 'source-notice', 'aria-live': 'polite' }), h('div', { class: 'embed-pane', id: 'embed-pane', hidden: true }, h('div', { class: 'embed-status', id: 'embed-status', role: 'status' }, '正在连接…'), h('iframe', { class: 'embed-frame', id: 'embed-frame', title: '嵌入面板' })), h('div', { class: 'workspace' }, h('section', { class: 'list-pane', 'aria-label': '任务列表' }, h('div', { class: 'list-heading' }, h('span', { id: 'list-count' }, '任务'), h('span', {}, '创建时间从新到旧')), h('div', { class: 'task-list', id: 'task-list' }), h('div', { class: 'list-foot', id: 'list-foot' })), h('section', { class: 'detail', id: 'detail', 'aria-label': '任务详情' })), h('div', { class: 'resources-mount', id: 'resources-root', hidden: true }), h('div', { class: 'resources-mount', id: 'statistics-root', hidden: true }), h('div', { class: 'resources-mount', id: 'productivity-root', hidden: true }), h('div', { class: 'resources-mount', id: 'automation-root', hidden: true }), h('footer', { class: 'page-foot' }, h('span', { id: 'freshness' }, '尚未获取快照'), h('span', {}, '报告收到、停止确认与独立验收，分别记录。')));
    $('app').append(h('div', { class: 'shell' }, sidebar, h('header', { class: 'topbar' }, h('div', { class: 'breadcrumbs' }, h('button', { class: 'menu-button', id: 'menu', type: 'button', 'aria-label': '打开工作台导航', 'aria-controls': 'sidebar', 'aria-expanded': 'false', onclick: toggleMenu }, icon('menu')), h('span', {}, '工作台'), icon('chevron'), h('span', {}, '本地协作')), h('div', { class: 'topbar-meta' }, h('span', { id: 'connection', role: 'status' }, '连接中'), h('span', { class: 'readonly-top', id: 'snapshot-mode' }, icon('lock'), '只读模式'))), sheet), h('button', { class: 'nav-overlay', type: 'button', 'aria-label': '关闭导航', onclick: closeMenu }));
}
function toggleMenu() { const open = document.body.classList.toggle('nav-open'); $('menu').setAttribute('aria-expanded', String(open)); if (open)
    document.querySelector('.nav-button')?.focus(); }
function closeMenu() { const open = document.body.classList.contains('nav-open'); document.body.classList.remove('nav-open'); $('menu').setAttribute('aria-expanded', 'false'); if (open)
    $('menu').focus(); }
function empty(title, description) { return h('div', { class: 'empty' }, icon('inbox'), h('h3', {}, title), h('p', {}, description)); }
function renderExecutorFilter() {
    const host = $('executor-filter');
    if (!host)
        return;
    const scoped = filterRecords(state.records, { ...state.filters, state: '', executor: '', group: 'all' });
    const items = executorBreakdown(scoped), selected = state.filters.executor;
    if (selected && !items.some(item => item.key === selected))
        items.push({ key: selected, label: EXECUTOR_LABELS[selected] ?? selected, count: 0 });
    host.replaceChildren(h('button', { class: 'chip', type: 'button', 'data-executor': '', 'aria-pressed': String(!selected), onclick: () => { state.filters.executor = ''; render(); } }, '全部执行器'), ...items.map(item => h('button', { class: 'chip', type: 'button', 'data-executor': item.key, 'aria-pressed': String(selected === item.key), 'aria-label': `${item.label}：${item.count} 项`, onclick: () => { state.filters.executor = selected === item.key ? '' : item.key; render(); } }, h('span', { class: 'chip-label' }, item.label), h('span', { class: 'chip-count' }, String(item.count)))));
}
function render(preserveDetail = false) {
    const scoped = filterRecords(state.records, { ...state.filters, state: '', group: 'all' }), visible = filterRecords(state.records, state.filters).reverse();
    const counts = [scoped.length, scoped.filter(r => stateInfo(r).key === 'running').length, scoped.filter(r => stateInfo(r).key === 'needs_review').length, scoped.filter(r => stateInfo(r).key === 'accepted').length];
    counts.forEach((count, i) => $('metric-' + i).replaceChildren(...[!state.fetchedAt ? '—' : count, ...(i === 0 && state.fetchedAt ? [h('small', {}, '项')] : [])]));
    document.querySelectorAll('.metric').forEach(el => el.setAttribute('aria-pressed', String(el.dataset.state === state.filters.state && state.filters.group === 'all')));
    document.querySelectorAll('.nav-button').forEach(el => { if (el.hasAttribute('data-view'))
        return;
    if (state.view === 'tasks' && el.dataset.group === state.filters.group)
        el.setAttribute('aria-current', 'page');
    else
        el.removeAttribute('aria-current'); });
    $('attention-count').textContent = String(filterRecords(scoped, { group: 'attention' }).length);
    trees.showInbox(state.source.kind === 'live' && state.filters.group === 'attention');
    renderExecutorFilter();
    if (!document.querySelector('.sheet.composing')) $('page-title').textContent = state.view === 'resources' ? '资源' : state.filters.group === 'embed' ? (embedPanel?.title ?? '嵌入面板') : (({ all: '任务工作台', attention: '待处理任务', accepted: '验收记录' })[state.filters.group] ?? '任务工作台');
    $('refresh').disabled = state.busy;
    $('source-badge').className = 'source-badge' + (state.source.kind === 'demo' ? ' demo' : '');
    $('source-badge').textContent = state.source.kind === 'demo' ? '演示数据' : '已保存任务';
    $('connection').replaceChildren(h('span', { class: 'dot' }), state.error ? state.fetchedAt ? '连接中断' : '无法读取' : state.busy ? '读取中' : state.source.kind === 'demo' ? '演示模式' : '网关可读');
    $('connection-mode').replaceChildren(icon('lock'), desktopControlsAvailable && state.source.kind === 'live' ? '快照只读 · 操作需确认' : '只读连接');
    $('snapshot-mode').replaceChildren(icon('lock'), desktopControlsAvailable && state.source.kind === 'live' ? '快照只读 · 操作需确认' : '只读模式');
    $('runtime-label').textContent = state.source.kind === 'demo' ? '合成样本 · 不调用执行器' : state.health?.runtime?.packageVersion ? '网关 v' + state.health.runtime.packageVersion : '网关版本未提供';
    $('freshness').textContent = state.fetchedAt ? '上次获取 ' + formatTime(state.fetchedAt) + (state.error ? ' · 旧快照' : state.source.kind === 'live' ? ' · 自动更新' : ' · 手动刷新') : '尚未获取快照';
    const notice = $('source-notice');
    notice.replaceChildren();
    if (state.error)
        notice.append(h('div', { class: 'notice error', role: 'status' }, state.fetchedAt ? '无法读取新的快照，以下保留上次记录，业务状态未被改变。' : '无法读取任务。请确认运行的是支持 panel-1 的本地网关。', h('div', { class: 'small' }, state.error), state.source.kind === 'live' && state.retryAttempt > 0 ? h('div', { class: 'small' }, `将自动重试（第 ${state.retryAttempt} / ${RETRY_MAX_ATTEMPTS} 次尝试已安排）。网络恢复后会立即重新读取。`) : null, h('button', { class: 'text-button', type: 'button', onclick: () => refreshTasks() }, '重试读取')));
    else if (state.healthError)
        notice.append(h('div', { class: 'notice' }, '任务可以读取，网关健康信息暂不可用。原生执行器连接状态未被确认。'));
    $('list-count').textContent = state.fetchedAt ? `${visible.length} 项任务` : '任务记录尚未读取';
    const list = $('task-list');
    list.replaceChildren();
    if (state.busy && !state.fetchedAt)
        for (let i = 0; i < 4; i++)
            list.append(h('div', { class: 'loading-card', 'aria-hidden': 'true' }, h('div', { class: 'skeleton' }), h('div', { class: 'skeleton short' })));
    else if (!visible.length)
        list.append(empty(state.error ? '读取暂不可用' : state.records.length ? '没有匹配的任务' : '还没有任务记录', state.records.length ? '尝试清空搜索或调整筛选条件。' : '现有任务会在这里显示；此面板只读取记录。'));
    else
        visible.forEach(record => list.append(h('button', { class: 'task-row', type: 'button', 'data-task-id': record.taskId, 'aria-current': String(record.taskId === state.selected), onclick: () => selectTask(record.taskId), 'aria-label': taskName(record) + '，' + stateInfo(record).label }, h('div', { class: 'task-row-top' }, h('span', { class: 'task-name' }, taskName(record)), icon('chevron', 'row-arrow')), h('div', { class: 'task-meta' }, h('span', {}, workspaceName(record)), h('span', {}, record.view?.attempt?.number ? `第 ${record.view.attempt.number} 轮` : '轮次未提供')), h('div', { class: 'task-bottom' }, status(record), h('span', { class: 'executor-badge', 'data-executor': executorKey(record) }, executorName(record))))));
    $('list-foot').replaceChildren(h('span', {}, state.fetchedAt ? '已加载 ' + state.records.length + ' 项' + (state.cursor ? ' · 还有更多' : '') : '尚未读取记录'), state.cursor ? h('button', { class: 'text-button', type: 'button', disabled: state.busy, onclick: () => refreshTasks(true) }, '加载更多') : h('span', {}, '只读记录'));
    if (!preserveDetail) renderDetail();
    const embedShowing = state.view === 'tasks' && state.filters.group === 'embed' && embedPanel !== null;
    const embedPane = $('embed-pane');
    if (embedPane) {
        embedPane.hidden = !embedShowing;
        $('main').classList.toggle('embed-view', embedShowing);
        if (embedShowing) loadEmbedFrame();
    }
    document.querySelectorAll('.metrics, .toolbar, .workspace').forEach(el => { if (embedShowing) el.setAttribute('hidden', ''); else el.removeAttribute('hidden'); });
}
function section(title, content, side = null) { return h('section', { class: 'section' }, h('div', { class: 'section-title' }, h('h3', {}, title), side ? h('small', {}, side) : null), content); }
function renderDetail() {
    const el = $('detail');
    const previousFeedback = $('control-feedback');
    const focusedTab = el.contains(document.activeElement) && document.activeElement.getAttribute('role') === 'tab' ? document.activeElement.id : null;
    el.replaceChildren();
    el.setAttribute('aria-busy', String(state.detailBusy));
    if (!state.selected) {
        el.append(empty('选择一项任务', '查看执行、停止与验收的分别记录。'));
        return;
    }
    el.append(h('button', { class: 'back-button', type: 'button', onclick: backToList }, icon('back'), '返回任务列表'));
    if (state.detailBusy && !state.detail) {
        el.append(h('div', { class: 'loading-card', role: 'status' }, '正在读取任务详情…', h('div', { class: 'skeleton' }), h('div', { class: 'skeleton short' })));
        return;
    }
    if (state.detailError)
        el.append(h('div', { class: 'notice error' }, state.detail ? '详情刷新失败，以下为上次详情快照。' : '这项任务的详情暂不可用。', h('div', {}, state.detailError), h('button', { class: 'text-button', type: 'button', onclick: () => selectTask(state.selected, false) }, '重试读取详情')));
    const record = state.detail;
    if (!record)
        return;
    if (!filterRecords(state.records, state.filters).some(r => r.taskId === record.taskId))
        el.append(h('p', { class: 'notice' }, '此任务不在当前筛选结果中，详情保留供对照。'));
    const view = record.view, info = stateInfo(record), number = view.attempt.number ?? '—', limit = view.attempt.limit ?? '—';
    el.append(h('div', { class: 'detail-context' }, icon('folder'), workspaceName(record), ' / ', h('span', { class: 'executor-badge', 'data-executor': executorKey(record) }, executorName(record)), record.presentation.model ? [' / ', h('span', { class: 'model-badge' }, record.presentation.model)] : null, ` / 第 ${number} 轮`), h('div', { class: 'detail-heading' }, h('h2', { id: 'detail-title', tabindex: '-1' }, taskName(record))), h('div', { class: 'detail-status' }, status(record)), h('p', { class: 'detail-description' }, info.description));
    if (record.presentation.blockingReason) el.append(h('p', { class: 'notice' }, '已存提示：', record.presentation.blockingReason));
    if (hasRetestProblem(record)) el.append(h('p', { class: 'notice' }, '已采纳，但复测异常或证据不足。请在“检查与审查”核对原因及证据。'));
    el.append(h('div', { class: 'proofs', 'aria-label': '交付凭证，三个事实分别记录' }, proofs(record).map((proof, i) => h('div', { class: 'proof' }, h('div', { class: 'proof-label' }, icon(['file', 'circle', 'check'][i]), proof.label), h('div', { class: 'proof-value' + (proof.confirmed ? ' confirmed' : '') }, proof.value), h('div', { class: 'proof-detail' }, proof.detail)))));
    const draftCard = state.tab === 'checks' ? renderReworkDraft(record) : null;
    if (state.source.kind === 'live') {
        const refresh = async id => { linkedTask = id; await refreshTasks(); };
        trees.attachTask(el, record.taskId);
        const attention = renderAttention(record, { refresh, desktopAvailable: desktopControlsAvailable && !state.detailError });
        if (attention) el.append(attention);
        if (desktopControlsAvailable && !state.detailError && record.view.revision && record.view.attempt?.id) el.append(renderDesktopControls(record, { refresh, draftCard, previousFeedback }));
        else {
            const unavailable = renderControlUnavailable(record, { desktopAvailable: desktopControlsAvailable, live: !state.detailError, capacity: state.capacity });
            if (unavailable) el.append(unavailable);
            const permission = renderReworkPermission(record);
            if (permission) el.append(permission);
        }
    }
    const tabs = [['overview', '概况'], ['checks', '检查与审查'], ['files', '文件变化'], ['events', '事件历史']];
    el.append(h('div', { class: 'tabs', role: 'tablist', 'aria-label': '任务详情分区' }, tabs.map(([key, label], i) => h('button', { class: 'tab', role: 'tab', id: 'tab-' + key, 'aria-controls': 'detail-panel', 'aria-selected': String(state.tab === key), tabindex: state.tab === key ? '0' : '-1', type: 'button', onclick: () => activateTab(key), onkeydown: event => { if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) {
            event.preventDefault();
            const index = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : (i + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
            activateTab(tabs[index][0]);
            $('tab-' + tabs[index][0]).focus();
        } } }, label))));
    const panel = h('div', { role: 'tabpanel', id: 'detail-panel', 'aria-labelledby': 'tab-' + state.tab });
    if (state.tab === 'overview') {
        panel.append(section('任务目标', h('div', {}, h('p', { class: 'objective' }, record.presentation.objective || '原目标正文未提供。'), h('div', { class: 'scope-tokens' }, record.presentation.allowedChanges?.map(path => h('code', { class: 'scope-token' }, path)) || h('span', { class: 'small muted' }, '允许修改范围未提供')))));
        panel.append(section('本轮记录', h('dl', { class: 'kv' }, [['执行器', executorName(record)], ['原生会话', view.binding?.sessionId || '未绑定会话'], ['执行轮次', `${number} / ${limit}`], ['原约定模型', record.presentation.model || '未提供'], ['快照写入时间', formatTime(view.timing.lastObservedAt)], ['停止记录时间', formatTime(view.timing.nativeStoppedAt)]].map(([label, value]) => h('div', { class: 'kv-item' }, h('dt', {}, label), h('dd', {}, value))))));
        const report = record.presentation.report;
        panel.append(section('执行报告', report ? h('div', {}, h('details', { class: 'report-disclosure', open: true }, h('summary', {}, '执行器原始回报'), h('pre', { class: 'report' }, report.text)), h('p', { class: 'report-caption' }, report.truncated ? '报告超过显示上限，此处仅保留前 64,000 字符。' : '执行器自报与独立检查分开保存；报告中的“通过”不等于最终验收。')) : h('p', { class: 'small muted' }, '尚未提供执行报告。没有报告不等于执行失败。')));
    }
    else if (state.tab === 'checks') {
        if (draftCard) panel.append(draftCard);
        renderChecks(panel, record);
    }
    else if (state.tab === 'files')
        renderFiles(panel, record);
    else
        renderEvents(panel);
    el.append(panel, technical(record));
    if (focusedTab) $(focusedTab)?.focus({ preventScroll: true });
}
function activateTab(tab) { state.tab = tab; renderDetail(); if (tab === 'events' && !state.eventsLoaded && !state.eventsBusy)
    loadEvents(); }
function renderChecks(panel, record) {
    const scenarios = renderScenarios(h,record);
    if (scenarios) panel.append(scenarios);
    const comparison = renderCheckComparisons(record);
    if (comparison) panel.append(comparison);
    const review = currentReview(record);
    if (!review) {
        panel.append(empty('尚无本轮独立审查记录', '保留执行报告的自报来源，不以它代替独立检查。历史已验收状态也不补造 T6 审查。'));
        return;
    }
    const passed = review.checks.filter(c => c.status === 'passed').length;
    panel.append(h('p', { class: 'review-summary' }, `本轮最近一份审查：${passed} / ${review.checks.length} 项通过。`, h('br'), '这是保存的证据快照，未在页面打开时重跑检查。'));
    review.checks.forEach(check => panel.append(h('details', { class: 'check' }, h('summary', {}, h('span', { class: 'check-name' }, icon('chevron'), ({ '$provenance': '执行来源与停止证明', '$scope': '文件范围与原有改动', 'clamp-tests': '原约定测试命令', 'behavior-and-scope': '行为与交付范围' })[check.checkId] || check.checkId), h('span', { class: 'check-actor' }, ACTORS[check.actor] || '未知来源'), h('span', { class: 'check-status ' + (Object.hasOwn(CHECKS, check.status) ? check.status : 'unknown') }, CHECKS[check.status] || '未知')), h('div', { class: 'check-note' }, check.note || '没有检查说明。', h('br'), (ACTORS[check.actor] || '未知来源') + ' · ' + formatTime(check.checkedAt), h('span', { class: 'check-evidence' }, '证据引用：' + (check.evidenceRefs?.join(' · ') || '未提供'))))));
    const attempts = record.attemptModels;
    if (Array.isArray(attempts) && attempts.length) panel.append(h('details', { class: 'review-history' }, h('summary', {}, `逐尝试模型观测（${attempts.length}）`),
        h('p', { class: 'dispatch-hint' }, '每一轮显示的是该轮派工时执行器实际报回的模型，有效期 30 秒。它是按轮记录，不是“会话里读到的模型”。'),
        attempts.map(item => h('article', { class: 'review-record' }, h('div', { class: 'review-record-title' }, h('span', { class: 'mono' }, `第 ${item.attempt} 轮`), h('span', { class: 'muted' }, item.state)),
            item.model
                ? h('p', {}, `${item.model.modelId}${item.model.reasoningEffort ? ` · 推理档位 ${item.model.reasoningEffort}` : ''} · ${item.model.providerId || '未报 provider'} / ${item.model.connectionId || '未报连接'}`, h('br'), `会话 ${item.model.sessionId} · 观测于 ${item.model.observedAt} · 来源 selected`)
                : h('p', {}, '这一轮没有落库的模型观测：界面显示未知，不拿会话里的值或别轮的观测顶替。')))));
    const commands = record.commandChecks;
    if (Array.isArray(commands) && commands.length) panel.append(h('details', { class: 'review-history' }, h('summary', {}, `命令检查记录（${commands.length}）`),
        commands.map(item => h('article', { class: 'review-record' }, h('div', { class: 'review-record-title' }, h('span', { class: 'mono' }, item.checkId), h('span', { class: 'muted' }, item.status || '未定论')),
            h('p', {}, `退出码 ${item.exitCode === null ? '未记录' : item.exitCode} · 清理${item.cleanupConfirmed === true ? '已确认' : item.cleanupConfirmed === false ? '未确认' : '未记录'} · 进程${item.processStarted === true ? '已启动' : item.processStarted === false ? '未启动' : '未记录'} · 输入 ${item.inputCount} 项`),
            h('p', { class: 'dispatch-hint' }, item.evidenceCurrent ? '记录文件与保存时的摘要一致。' : '记录文件已改变或不可读：这不是有效证据。'),
            h('p', { class: 'mono' }, item.reason || '未记录原因')))));
    panel.append(h('details', { class: 'review-history' }, h('summary', {}, `全部审查记录（${record.reviews.length}${record.reviewsTruncated ? '，仅最近 50 份' : ''}）`), record.reviews.slice().reverse().map(r => h('article', { class: 'review-record' }, h('div', { class: 'review-record-title' }, h('span', { class: 'mono' }, r.reviewId), h('span', { class: 'muted' }, formatTime(r.createdAt))), h('p', {}, r.note || '没有补充说明。'), h('p', {}, r.supersedesReviewId ? '更正先前审查：' + r.supersedesReviewId : '独立保存，旧记录保留。'), h('p', { class: 'mono' }, 'basis ' + r.basisRevision + ' → committed ' + r.committedRevision)))));
}
function renderFiles(panel, record) {
    const scope = record.view.workspaceScope;
    if (!scope?.check) {
        panel.append(empty('文件库存未提供', '无法判断文件是否变化；缺失信息不会显示成“没有改动”。'));
        return;
    }
    panel.append(h('p', { class: 'review-summary' }, '已存范围检查：' + (CHECKS[scope.check.status] || '未知') + '。库存包括目录与文件，记录不代表当前文件重新扫描。'));
    if (!scope.check.changes?.length)
        panel.append(h('p', { class: 'small muted' }, '这份库存检查未记录变化。'));
    else
        scope.check.changes.forEach(change => panel.append(h('div', { class: 'file-row' }, icon('file'), h('div', {}, h('div', { class: 'file-name mono' }, change.path), h('div', { class: 'file-category' }, ({ deliverable: '约定交付物', metadata: '许可元数据', unauthorized: '未授权变化，需核查' })[change.category] || '分类未提供')), h('span', { class: 'file-kind' }, ({ added: '新增', modified: '修改', deleted: '删除', renamed: '重命名' })[change.kind] || change.kind))));
    if (scope.changesTruncated)
        panel.append(h('p', { class: 'report-caption' }, '库存变化超过显示上限，以上不是完整清单。'));
}
function renderEvents(panel) {
    if (state.eventError)
        panel.append(h('div', { class: 'notice error' }, '事件读取失败，保留已加载的事件。', h('button', { class: 'text-button', type: 'button', onclick: () => loadEvents() }, '重试读取')));
    if (!state.events.length)
        panel.append(h('p', { class: 'small muted' }, state.eventsBusy ? '正在读取已存事件…' : '尚无可显示的已存事件。'));
    const list = h('ol', { class: 'timeline' });
    state.events.forEach(event => list.append(h('li', { class: 'event' }, h('span', { class: 'event-dot' + (['task_accepted', 'task_closed'].includes(event.type) ? ' positive' : '') }), h('div', {}, h('div', { class: 'event-title' }, eventName(event.type)), h('div', { class: 'event-meta' }, event.attemptId || '轮次未提供'), event.observedAt && event.occurredAt && Date.parse(event.observedAt) - Date.parse(event.occurredAt) > 5000 ? h('div', { class: 'event-meta' }, '稍后观测于 ' + formatTime(event.observedAt)) : null, event.payload && Object.keys(event.payload).length ? h('details', {}, h('summary', {}, '事件记录'), h('pre', {}, JSON.stringify(event.payload, null, 2))) : null), h('time', { class: 'event-time', datetime: event.occurredAt || '' }, formatTime(event.occurredAt)))));
    panel.append(list);
    if (state.eventMore)
        panel.append(h('button', { class: 'text-button', type: 'button', disabled: state.eventsBusy, onclick: () => loadEvents() }, state.eventsBusy ? '正在读取…' : '加载后续事件'));
}
function technical(record) {
    const fields = { taskId: record.taskId, attemptId: record.view.attempt.id, sessionId: record.view.binding.sessionId, revision: record.view.revision, businessState: record.view.businessState, displayState: record.view.displayState, runtimeSource: record.view.binding.runtimeSource, reviewId: currentReview(record)?.reviewId };
    return h('details', { class: 'detail-tech' }, h('summary', {}, '技术标识与原始状态'), h('div', { class: 'technical-list' }, Object.entries(fields).map(([key, value]) => h('div', { class: 'technical-row' }, h('span', { class: 'muted' }, key), h('span', { class: 'mono' }, value ?? '未提供'), value ? copyButton(value) : null))));
}
function updateWorkspaces() {
    const select = $('workspace-filter');
    select.replaceChildren(option('', '全部工作区'), ...[...new Set(state.records.map(workspaceName))].map(name => option(name, name)));
    if ([...select.options].some(o => o.value === state.filters.workspace))
        select.value = state.filters.workspace;
    else {
        state.filters.workspace = '';
        select.value = '';
    }
}
async function refreshTasks(more = false) {
    if (!more) void trees.refresh();
    listController?.abort();
    listController = new AbortController();
    const serial = ++state.listSerial, source = state.source;
    state.busy = true;
    state.error = null;
    render();
    try {
        const [page, health] = await Promise.all([source.list(more ? state.cursor : null, listController.signal), source.health(listController.signal).catch(() => null)]);
        if (serial !== state.listSerial || source !== state.source)
            return;
        const tail = more ? state.records.filter(r => state.tailIds.includes(r.taskId)) : [];
        const prefix = more ? state.records.filter(r => !state.tailIds.includes(r.taskId)) : [];
        state.records = [...new Map([...prefix, ...page.tasks, ...tail].map(r => [r.taskId, r])).values()];
        const prefixIds = new Set([...prefix, ...page.tasks].map(r => r.taskId));
        state.tailIds = tail.filter(r => !prefixIds.has(r.taskId)).map(r => r.taskId);
        state.cursor = page.nextAfterTaskId;
        state.health = health;
        state.healthError = !health;
        state.fetchedAt = new Date().toISOString();
        // A successful read proves the connection again; stop any pending retry.
        if (state.retryTimer) {
            clearTimeout(state.retryTimer);
            state.retryTimer = null;
        }
        state.retryAttempt = 0;
        updateWorkspaces();
        if (!more) {
            const selected = linkedTask ?? (state.records.some(r => r.taskId === state.selected) ? state.selected : state.records.find(r => r.ok && stateInfo(r).key === 'needs_review')?.taskId ?? state.records[0]?.taskId);
            linkedTask = null;
            if (selected)
                selectTask(selected, false);
            else {
                state.selected = null;
                state.detail = null;
            }
        }
    }
    catch (error) {
        if (serial === state.listSerial && error.name !== 'AbortError') {
            state.error = error.message || '连接失败。';
            scheduleAutoRetry();
        }
    }
    finally {
        if (serial === state.listSerial) {
            state.busy = false;
            render();
        }
    }
}
// P0-4 reconnect: after a failed live list read, retry a bounded number of
// times with a deterministic backoff. Any successful read or a manual
// refresh resets the sequence; demo sources never auto-retry.
function scheduleAutoRetry() {
    if (state.source.kind !== 'live' || state.retryAttempt >= RETRY_MAX_ATTEMPTS)
        return;
    clearTimeout(state.retryTimer);
    const delay = nextRetryDelayMs(state.retryAttempt);
    state.retryAttempt += 1;
    state.retryTimer = setTimeout(() => { state.retryTimer = null; if (state.source.kind === 'live' && state.error)
        void refreshTasks(); }, delay);
}
async function selectTask(id, mobile = true) {
    detailController?.abort();
    eventController?.abort();
    detailController = new AbortController();
    const serial = ++state.detailSerial, source = state.source;
    if (state.selected !== id)
        state.detail = null;
    // A stale capacity reading describes another task, so it is dropped with the
    // detail and re-read from the same snapshot as this task.
    state.capacity = null;
    state.selected = id;
    state.detailBusy = true;
    state.detailError = null;
    state.events = [];
    state.eventCursor = 0;
    state.eventsLoaded = false;
    state.eventsBusy = false;
    state.eventError = null;
    state.eventMore = false;
    if (mobile) {
        state.listScrollY = window.scrollY;
        document.body.classList.add('mobile-detail');
    }
    render();
    try {
        const record = await source.task(id, detailController.signal);
        if (serial !== state.detailSerial || source !== state.source)
            return;
        state.detail = record;
        try {
            state.capacity = await source.capacity(detailController.signal);
        }
        catch (error) {
            if (error.name === 'AbortError')
                throw error;
            // No reading is its own fact: the panel says it cannot tell rather
            // than implying the slot is free.
            state.capacity = 'unreadable';
        }
        if (state.tab === 'events')
            loadEvents();
    }
    catch (error) {
        if (serial === state.detailSerial && error.name !== 'AbortError')
            state.detailError = error.message || '读取失败。';
    }
    finally {
        if (serial === state.detailSerial) {
            state.detailBusy = false;
            renderDetail();
            if (mobile && !matchMedia('(max-width:760px)').matches && document.activeElement === document.body)
                document.querySelector('.task-row[aria-current=true]')?.focus({ preventScroll: true });
            if (mobile && matchMedia('(max-width:760px)').matches)
                $('detail-title')?.focus();
        }
    }
}
async function loadEvents() {
    if (!state.detail || state.eventsBusy)
        return;
    eventController?.abort();
    eventController = new AbortController();
    const id = state.selected, serial = state.detailSerial, source = state.source;
    state.eventsBusy = true;
    state.eventError = null;
    renderDetail();
    try {
        const page = await source.events(id, state.eventCursor, eventController.signal);
        if (serial !== state.detailSerial || source !== state.source)
            return;
        state.events = [...new Map([...state.events, ...page.events].map(e => [e.eventId, e])).values()];
        state.eventCursor = page.nextEventId;
        state.eventMore = page.events.length === 100;
        state.eventsLoaded = true;
    }
    catch (error) {
        if (serial === state.detailSerial && error.name !== 'AbortError')
            state.eventError = error.message;
    }
    finally {
        if (serial === state.detailSerial) {
            state.eventsBusy = false;
            renderDetail();
        }
    }
}
async function switchSource(kind, scenario = 'normal') {
    trees.reset();
    listController?.abort();
    detailController?.abort();
    eventController?.abort();
    clearTimeout(state.retryTimer);
    state.retryTimer = null;
    state.retryAttempt = 0;
    state.listSerial++;
    state.detailSerial++;
    state.records = [];
    state.tailIds = [];
    state.detail = null;
    state.selected = null;
    state.cursor = null;
    state.fetchedAt = null;
    state.error = null;
    state.detailError = null;
    state.health = null;
    state.healthError = false;
    state.detailBusy = false;
    state.eventsBusy = false;
    state.filters = { search: '', state: '', executor: '', workspace: '', group: 'all' };
    $('search').value = '';
    $('state-filter').value = '';
    state.tab = 'overview';
    document.body.classList.remove('mobile-detail');
    if (kind === 'demo') {
        state.source = new DemoSource(scenario);
        $('demo-scenario').replaceChildren(...SCENARIOS.map(([key, label]) => option(key, label)));
        $('demo-scenario').value = scenario;
    }
    else
        state.source = new HttpSource();
    $('data-source').value = kind;
    resourcesView?.setMode(kind);
    window.dispatchEvent(new CustomEvent('workbench-sourcechange', { detail: kind }));
    $('demo-controls').hidden = kind !== 'demo';
    updateWorkspaces();
    await refreshTasks();
}

// Background reads never replace an active form or control operation. The list
// and detail have separate render lifetimes so typing in the detail is safe.
function detailInteractionActive() {
    const detail = $('detail');
    return (detail.contains(document.activeElement) && (document.activeElement.matches('input, textarea, select, [contenteditable=true]')))
        || !!detail.querySelector('details[open], .task-control-feedback:not([hidden]), .task-control-review:not([hidden])')
        || [...detail.querySelectorAll('input, textarea')].some(field => field.value)
        || !!detail.querySelector('.task-controls[data-busy="true"], .task-controls[data-polling="true"]');
}
let backgroundBusy = false;
async function backgroundRefresh() {
    if (backgroundBusy || state.source.kind !== 'live' || state.busy || state.detailBusy || state.eventsBusy || document.hidden || document.querySelector('.sheet.composing')) return;
    if (!trees.isOpen()) void trees.refresh();
    backgroundBusy = true;
    const source = state.source, listSerial = state.listSerial, detailSerial = state.detailSerial, selected = state.selected;
    const controller = new AbortController();
    try {
        const page = await readRefreshPages(source, state.records.length - state.tailIds.length, controller.signal);
        if (source !== state.source || listSerial !== state.listSerial || state.busy) return;
        const listChanged = JSON.stringify(state.records) !== JSON.stringify(page.tasks) || state.cursor !== page.nextAfterTaskId || state.error;
        state.records = page.tasks;
        state.tailIds = page.tailIds;
        state.cursor = page.nextAfterTaskId;
        state.fetchedAt = new Date().toISOString();
        state.error = null;
        clearTimeout(state.retryTimer); state.retryTimer = null; state.retryAttempt = 0;
        if (listChanged) {
            const focusedRow = document.activeElement.closest?.('.task-row');
            const focusedId = focusedRow?.dataset.taskId;
            updateWorkspaces(); render(true);
            if (focusedId && document.activeElement === document.body) [...$('task-list').querySelectorAll('.task-row')].find(row => row.dataset.taskId === focusedId)?.focus({ preventScroll: true });
        }
        else $('freshness').textContent = '上次获取 ' + formatTime(state.fetchedAt) + ' · 自动更新';
        if (!selected && !state.selected && page.tasks.length) {
            await selectTask(page.tasks.find(r => r.ok && stateInfo(r).key === 'needs_review')?.taskId ?? page.tasks[0].taskId, false);
        } else if (selected && selected === state.selected && !detailInteractionActive()) {
            const [record, capacity] = await Promise.all([source.task(selected, controller.signal), source.capacity(controller.signal).catch(() => 'unreadable')]);
            if (source !== state.source || detailSerial !== state.detailSerial || selected !== state.selected || state.detailBusy || detailInteractionActive()) return;
            const changed = JSON.stringify(record) !== JSON.stringify(state.detail) || JSON.stringify(capacity) !== JSON.stringify(state.capacity) || state.detailError;
            state.detail = record; state.capacity = capacity; state.detailError = null;
            if (changed) {
                const active = document.activeElement, buttons = [...$('detail').querySelectorAll('button')], index = buttons.indexOf(active);
                renderDetail();
                if (index >= 0 && document.activeElement === document.body) $('detail').querySelectorAll('button')[index]?.focus({ preventScroll: true });
            }
            if (state.tab === 'events' && state.eventsLoaded && !state.eventsBusy && !detailInteractionActive()) {
                const eventCursor = state.eventCursor;
                const events = await source.events(selected, eventCursor, controller.signal);
                if (source === state.source && detailSerial === state.detailSerial && selected === state.selected && state.eventCursor === eventCursor && !state.eventsBusy && !detailInteractionActive() && events.events.length) {
                    state.events = [...new Map([...state.events, ...events.events].map(e => [e.eventId, e])).values()];
                    state.eventCursor = events.nextEventId; state.eventMore = events.events.length === 100;
                    renderDetail();
                }
            }
        }
    } catch (error) {
        if (source === state.source && listSerial === state.listSerial && error.name !== 'AbortError') {
            state.error = error.message || '连接失败。';
            render(true);
        }
    } finally { backgroundBusy = false; }
}
// A self-scheduling timer avoids overlapping reads and retries even after a
// prolonged outage. Hidden windows resume when visible again.
async function backgroundTick() {
    try { await backgroundRefresh(); } finally { setTimeout(backgroundTick, 5000); }
}
setTimeout(backgroundTick, 5000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) void backgroundRefresh(); });

buildShell();
const trees = mountWorktrees({
    h, source: () => state.source, canWrite: () => worktreesAvailable, request: desktopRequest, onTask: id => selectTask(id),
    attentionIds: () => filterRecords(filterRecords(state.records, { ...state.filters, state: '', group: 'all' }), { group: 'attention' }).map(row => row.taskId),
});
const masterView = mountMasterView({ canEditPlans: () => desktopControlsAvailable && state.source.kind === 'live',
    request: desktopRequest, onTask: async taskId => {
    setView('tasks');
    if (state.source.kind === 'demo') await switchSource('live');
    const hash = 'taskId=' + encodeURIComponent(taskId);
    if (location.hash !== '#' + hash) history.replaceState(null, '', '#' + hash);
    await selectTask(taskId);
} });
const masterNav = h('button', { class: 'nav-button', type: 'button', onclick: () => masterView.open() }, icon('mark'), '协作总览');
document.querySelector('.sidebar .nav')?.prepend(masterNav);
void loadEmbedConfig();
void fetch('/workbench/desktop/capabilities',{method:'GET',signal:AbortSignal.timeout(5000)}).then(response=>response.json()).then(result=>{desktopControlsAvailable=result?.ok===true&&result.value?.controls===true;worktreesAvailable=result?.ok===true&&result.value?.available===true&&result.value?.worktrees===true;if(state.detail)render();}).catch(()=>{});
void mountDesktopDispatch({ onTask: async taskId => { if (state.source.kind === 'demo') await switchSource('live'); linkedTask = taskId; location.hash = 'taskId=' + encodeURIComponent(taskId); await refreshTasks(); }, onResources: () => setView('resources') });
window.addEventListener('hashchange', async () => {
    const taskId = taskIdFromHash(location.hash);
    if (!taskId) return;
    linkedTask = taskId;
    if (state.source.kind === 'demo') await switchSource('live');
    else if (!state.busy) { linkedTask = null; await selectTask(taskId, false); }
});
// P0-4 reconnect UX: when the OS reports connectivity returning, read again
// right away instead of waiting out the backoff timer.
window.addEventListener('online', () => {
    if (state.source.kind !== 'live' || !state.error || state.busy)
        return;
    clearTimeout(state.retryTimer);
    state.retryTimer = null;
    void refreshTasks();
});
document.addEventListener('keydown', e => { if (e.key === '/' && state.view === 'tasks' && !e.ctrlKey && !e.metaKey && !['INPUT', 'SELECT', 'TEXTAREA'].includes(document.activeElement.tagName) && !document.activeElement.isContentEditable) {
    e.preventDefault();
    $('search').focus();
} if (e.key === 'Escape')
    closeMenu(); });
// P0-4 keyboard navigation over the visible task list, and Escape to leave
// the mobile detail back to the list. Plain keys only when no text field and
// no modifier is involved, so typing and shortcuts keep their meaning.
document.addEventListener('keydown', e => {
    if (e.ctrlKey || e.metaKey || e.altKey)
        return;
    const active = document.activeElement;
    if (['INPUT', 'SELECT', 'TEXTAREA'].includes(active?.tagName) || active?.isContentEditable)
        return;
    if (e.key === 'Escape' && document.body.classList.contains('mobile-detail') && matchMedia('(max-width:760px)').matches) {
        e.preventDefault();
        backToList();
        return;
    }
    const steps = { ArrowDown: 1, ArrowUp: -1 };
    if (!(e.key in steps) && e.key !== 'Home' && e.key !== 'End')
        return;
    const target = e.target instanceof Element ? e.target.closest('.task-list') : null;
    if (!target)
        return;
    e.preventDefault();
    const visible = filterRecords(state.records, state.filters).reverse();
    const nextId = e.key === 'Home' ? visible[0]?.taskId ?? null : e.key === 'End' ? visible.at(-1)?.taskId ?? null : taskListNavigation(visible, state.selected, steps[e.key]);
    if (!nextId)
        return;
    selectTask(nextId, false);
    requestAnimationFrame(() => { const row = document.querySelector(`.task-row[data-task-id="${CSS.escape(nextId)}"]`); row?.focus({ preventScroll: false }); row?.scrollIntoView({ block: 'nearest' }); });
});
// WebView2 hands the initial focus to the first tabbable node, and Chromium
// then treats that programmatic focus as keyboard-visible: a focused skip
// link paints its banner across the page top before anyone touched a key.
// Only a real Tab marks the session as keyboard-navigated, which is the one
// case where the banner should appear.
document.addEventListener('keydown', (event) => {
    if (event.key === 'Tab')
        document.documentElement.classList.add('keyboard-nav');
}, true);
if (!linkedTask && new URL(location.href).searchParams.get('demo') === '1')
    switchSource('demo');
else
    refreshTasks();
