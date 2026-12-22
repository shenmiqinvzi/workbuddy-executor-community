import { HttpSource } from './http-source.mjs';
import { stateInfo, executorName } from './model.mjs';

function node(tag, className, text) {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (text != null) element.textContent = text;
    return element;
}

export function mountMasterView({ onTask, fetcher = globalThis.fetch.bind(globalThis), source = new HttpSource(), interval = setInterval } = {}) {
    const panel = node('dialog', 'master-overlay');
    panel.setAttribute('aria-label', '协作总览');
    const top = node('header', 'master-top');
    const heading = node('h1', '', '协作总览');
    const closeButton = node('button', 'master-button', '返回工作台');
    closeButton.type = 'button';
    closeButton.onclick = () => panel.close();


    const container = node('div', 'master-body');
    const selectorRow = node('div', 'master-selector');
    const label = node('label', '', '选择主任务');
    label.htmlFor = 'master-select';
    const select = node('select');
    select.id = 'master-select';
    selectorRow.append(label, select);
    const notice = node('p', 'master-notice');
    notice.setAttribute('role', 'status');
    const content = node('div');
    top.append(heading, selectorRow, closeButton);
    container.append(notice, content);
    panel.append(top, container);
    document.body.append(panel);

    let selected = null;
    let entries = [];
    let results = new Map();
    let generation = 0;
    let busy = false;
    let pending = false;
    let signature = '';
    let selectorSignature = '';
    let opener = null;
    let previousOverflow = '';

    // The workbench has document-level shortcuts; keep them outside the modal.
    panel.addEventListener('keydown', event => event.stopPropagation());
    panel.addEventListener('close', () => {
        generation++;
        pending = false;
        document.documentElement.style.overflow = previousOverflow;
        opener?.focus?.();
    });
    select.onchange = () => {
        selected = select.value;
        signature = '';
        render();
        void refresh();
    };

    function render() {
        const options = JSON.stringify(entries.map(({ id, title }) => [id, title]));
        if (options !== selectorSignature) {
            const focused = document.activeElement === select;
            select.replaceChildren();
            for (const entry of entries) {
                const option = node('option', '', entry.title || entry.id);
                option.value = entry.id;
                select.append(option);
            }
            selectorSignature = options;
            if (focused) select.focus();
        }
        select.value = selected || '';
        selectorRow.hidden = entries.length <= 1;
        const master = entries.find(entry => entry.id === selected);
        const currentResults = (master?.subtasks || []).map(sub => results.get(sub.taskId) ?? null);
        const nextSignature = JSON.stringify([master || null, currentResults]);
        if (nextSignature === signature) return;
        signature = nextSignature;
        const activeTask = document.activeElement?.dataset?.taskId;
        content.replaceChildren();
        if (!master) {
            content.append(node('p', 'master-empty', '尚无主任务记录。'));
            return;
        }
        const main = node('article', 'master-card');
        main.append(node('div', 'master-step', 'Codex 主任务'), node('h2', '', master.title || master.id), node('p', 'master-text', master.objective || '暂无任务目标'));
        content.append(main);
        const grid = node('div', 'master-grid');
        const slots = [...(master.subtasks || [])];
        while (slots.length < 2) slots.push(null);
        for (const sub of slots) {
            const card = node('article', 'master-card');
            const result = sub && results.get(sub.taskId);
            const record = result?.record;
            const cardHeader = node('div', 'master-card-header');
            cardHeader.append(node('div', 'master-step', record ? executorName(record) : '执行分工'));
            card.append(cardHeader);
            if (!sub) {
                card.append(node('p', 'master-muted', '尚未关联原任务'));
            } else {
                const info = record ? stateInfo(record) : null;
                const tone = info?.tone || (result?.failed ? 'negative' : 'neutral');
                cardHeader.append(node('div', 'master-status ' + tone, info?.label || (result?.failed ? '原任务读取失败' : '正在读取状态…')));
                card.append(node('p', 'master-task-name', sub.role || sub.taskId));
                if (sub.resultExcerpt) card.append(node('p', 'master-excerpt', '结果（Codex 核对）：' + sub.resultExcerpt));
                const link = node('a', 'master-link', '查看原任务记录 →');
                link.href = '#taskId=' + encodeURIComponent(sub.taskId);
                link.dataset.taskId = sub.taskId;
                link.onclick = event => {
                    event.preventDefault();
                    panel.close();
                    onTask?.(sub.taskId);
                };
                card.append(link);
            }
            grid.append(card);
        }
        content.append(grid);
        const summary = node('article', 'master-card master-summary');
        summary.append(node('div', 'master-step', 'Codex 汇总'), node('p', 'master-text', master.summary || '尚未保存最终汇总'));
        content.append(summary);
        if (activeTask) [...content.querySelectorAll('.master-link')].find(link => link.dataset.taskId === activeTask)?.focus();
    }

    async function refresh() {
        if (!panel.open) return;
        if (busy) { pending = true; return; }
        busy = true;
        const serial = generation;
        try {
            const response = await fetcher('/workbench/v1/master-tasks', { cache: 'no-store', signal: AbortSignal.timeout(10000) });
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            const payload = await response.json();
            if (!Array.isArray(payload.masterTasks)) throw new Error('数据格式不受支持');
            if (serial !== generation || !panel.open) return;
            entries = payload.masterTasks;
            if (!entries.some(entry => entry.id === selected)) selected = entries[0]?.id ?? null;
            const master = entries.find(entry => entry.id === selected);
            const values = await Promise.all((master?.subtasks || []).map(async sub => {
                try { return [sub.taskId, { record: await source.task(sub.taskId) }]; }
                catch { return [sub.taskId, { failed: true }]; }
            }));
            if (serial !== generation || !panel.open) return;
            if (master?.id !== selected) { pending = true; return; }
            const retained = values.some(([id, value]) => value.failed && results.has(id));
            for (const [id, value] of values) {
                if (!value.failed || !results.has(id)) results.set(id, value);
            }
            notice.textContent = values.some(([, value]) => value.failed) ? '部分原任务读取失败。' + (retained ? '已保留上次成功状态。' : '') : '';
            render();
        } catch (error) {
            if (serial === generation && panel.open) notice.textContent = '无法读取主任务：' + error.message + (entries.length ? '；保留上次数据。' : '');
        } finally {
            busy = false;
            if (pending && panel.open) { pending = false; void refresh(); }
        }
    }
    function open() {
        if (panel.open) return;
        opener = document.activeElement;
        previousOverflow = document.documentElement.style.overflow;
        document.documentElement.style.overflow = 'hidden';
        panel.showModal();
        closeButton.focus();
        void refresh();
    }
    interval(() => { if (panel.open && !document.hidden) void refresh(); }, 10000);
    return { open, refresh, panel };
}
