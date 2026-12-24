const categories = {
    overview: '项目概况', architecture: '架构', convention: '开发约定',
    decision: '技术决策', pitfall: '踩坑记录', verification: '常用验证方案'
};
const states = {candidate: '待批准', approved: '已批准', expired: '已过期', revoked: '已撤销'};
const categoryName = key => Object.hasOwn(categories, key) ? categories[key] : '未分类';

function entryView(el, item) {
    return el('article', {class: 'memory-entry'},
        el('div', {class: 'memory-heading'}, el('strong', {}, categoryName(item.category)),
            Object.hasOwn(states, item.status) ? el('span', {class: 'memory-' + item.status}, states[item.status]) : null),
        el('p', {}, item.summary),
        el('p', {class: 'dispatch-hint'}, '适用路径 ', item.appliesTo, ' · 版本 ', item.version),
        el('p', {class: 'dispatch-hint'}, '来源 ', item.source),
        item.truncated ? el('p', {class: 'memory-warning'}, '摘要已截断，请核对来源。') : null);
}

export function memoryReview(el, memory) {
    if (!memory || !Array.isArray(memory.items)) return null;
    const conflicts = Array.isArray(memory.conflicts) ? memory.conflicts : [];
    return el('section', {class: 'dispatch-review-section', id: 'review-memory'},
        el('h3', {}, '项目记忆 · 引用 ' + memory.items.length + ' 条'),
        el('p', {class: 'dispatch-hint'}, '仅作背景。修改范围和检查命令以本次约定为准。'),
        conflicts.length ? el('div', {class: 'memory-warning'}, el('strong', {}, '与本次要求有冲突'),
            el('ul', {}, conflicts.map(text => el('li', {}, text)))) : null,
        memory.truncated ? el('p', {class: 'memory-warning'}, '引用内容已截断，请核对后再确认。') : null,
        memory.items.map(item => entryView(el, item)),
        memory.digest ? el('details', {class: 'dispatch-advanced'}, el('summary', {}, '引用摘要'),
            el('p', {class: 'technical'}, memory.digest)) : null);
}

// Resolve the original project only on demand. No item or pending approval is shared across editors.
export function createProjectMemory({el, request, target, canUse, setBusy, changed}) {
    let generation = 0, key = '';
    const button = (text, onclick) => el('button', {type: 'button', class: 'button', onclick}, text);
    const toggle = el('button', {type: 'button', class: 'text-button', id: 'memory-open',
        'aria-controls': 'memory-panel', 'aria-expanded': 'false', onclick: () => {
            if (!canUse() || !sync()) return;
            if (panel.hidden) void load();
            else close();
        }}, '项目记忆');
    const status = el('p', {class: 'dispatch-hint', role: 'status'});
    const content = el('div');
    const panel = el('div', {id: 'memory-panel', hidden: true}, status, content);
    const host = el('section', {class: 'project-memory', hidden: true, 'aria-label': '项目记忆'}, toggle, panel);
    function close() {
        generation++;
        panel.hidden = true;
        content.replaceChildren();
        status.textContent = '';
        toggle.setAttribute('aria-expanded', 'false');
    }
    function sync() {
        const project = target();
        const next = project && /^(?:[A-Za-z]:[\\/]|[\\/]{2}|\/)/.test(project.workspace)
            ? JSON.stringify(project) : '';
        if (next !== key) close();
        key = next;
        host.hidden = !key;
        toggle.disabled = !canUse();
        return !!key;
    }
    const current = token => sync() && token === generation && !panel.hidden;
    async function load(message = '') {
        const token = ++generation, {workspace, projectId, writable} = target();
        panel.hidden = false;
        toggle.setAttribute('aria-expanded', 'true');
        content.replaceChildren();
        status.textContent = '正在读取本机项目记忆…';
        try {
            const list = await request('memory_list', {workspace});
            if (!current(token)) return;
            if (!list?.projectId || (projectId && projectId !== list.projectId) || !list.workspace ||
                !list.revision || typeof list.enabled !== 'boolean' || !Array.isArray(list.entries))
                throw Error('无法核实当前项目的记忆，请重新选择项目。');
            status.textContent = message;
            render(token, workspace, writable, list);
        } catch (error) {
            if (!current(token)) return;
            status.textContent = message + (error.message || '暂时无法读取项目记忆。');
            content.replaceChildren(button('重新读取', () => { if (canUse() && current(token)) void load(); }));
        }
    }
    function render(token, workspace, writable, list) {
        const refresh = button('刷新记忆', () => { if (canUse() && current(token)) void load(); });
        async function change(action, entryId = null, fields = null) {
            if (!writable || !canUse() || !current(token)) return;
            const parameters = {workspace, revision: list.revision, action, entryId,
                category: fields?.category ?? null, summary: fields?.summary ?? null, appliesTo: fields?.appliesTo ?? null};
            setBusy(true);
            let confirming = false;
            try {
                status.textContent = '正在核对项目身份和记忆版本…';
                const preview = await request('memory_preview', parameters);
                if (!current(token)) return;
                if (!preview?.requestId || !preview.digest) throw Error('记忆预览不完整，请刷新记忆。');
                status.textContent = '请在本机窗口核对并确认。';
                confirming = true;
                const result = await request('memory', {requestId: preview.requestId, digest: preview.digest});
                if (!current(token)) return;
                if (result?.ok !== true) throw Error('无法核实记忆操作结果。');
                changed();
                await load(action === 'export' ? '已导出项目记忆。' : '项目记忆已更新。');
            } catch (error) {
                if (!current(token)) return;
                if (error.code === 'CONFIRMATION_CANCELLED') status.textContent = '已取消，项目记忆未更改。';
                else {
                    status.textContent = (error.message || '记忆操作未完成。') + ' 请刷新记忆后核对。';
                    if (confirming) content.replaceChildren(refresh);
                }
            } finally {
                setBusy(false);
            }
        }
        const rows = list.entries.map(item => {
            const card = entryView(el, item);
            const actions = el('div', {class: 'memory-actions'});
            if (writable && list.enabled && (item.status === 'candidate' || item.status === 'approved')) {
                const approving = item.status === 'candidate';
                actions.append(button(approving ? '核对候选' : '编辑', () => {
                    if (!canUse() || !current(token)) return;
                    const editor = entryEditor(el, item, button, fields => change(approving ? 'approve' : 'edit', item.id, fields),
                        () => { editor.remove(); actions.hidden = false; });
                    actions.hidden = true;
                    card.append(editor);
                    editor.querySelector('textarea').focus();
                }));
            }
            if (writable && (item.status === 'approved' || item.status === 'expired'))
                actions.append(button('撤销', () => change('revoke', item.id)));
            if (actions.children.length) card.append(actions);
            return card;
        });
        content.replaceChildren(
            el('div', {class: 'memory-heading'}, el('strong', {}, list.enabled ? '自动引用已启用' : '自动引用已关闭'), refresh),
            el('p', {class: 'dispatch-hint'}, '原项目 ', list.workspace),
            el('p', {}, '候选来自已验收任务。启用后仅引用已批准且仍适用的内容。请勿保存凭据、对话、私有日志或授权记录。'),
            writable ? el('div', {class: 'memory-actions'},
                button(list.enabled ? '关闭记忆' : '启用记忆', () => change(list.enabled ? 'disable' : 'enable')),
                list.enabled && list.entries.some(item => item.status === 'approved')
                    ? button('导出到 .workbuddy/', () => change('export')) : null,
                list.enabled || rows.length ? button('清空记忆', () => change('clear')) : null)
                : el('p', {class: 'dispatch-hint'}, '当前桌面连接为只读，不能变更或导出记忆。'),
            el('p', {class: 'dispatch-hint'}, '默认保存在本机。导出会写入项目，请先在确认窗口核对目标文件和差异。'),
            rows.length ? el('div', {class: 'memory-list'}, rows) : el('p', {}, '此项目暂无记忆条目。'));
    }
    return {host, sync};
}

function entryEditor(el, item, button, save, cancel) {
    const category = el('select', {}, Object.entries(categories).map(([key, name]) => el('option', {value: key}, name)));
    category.value = item.category;
    const summary = el('textarea', {rows: 3, maxLength: 4096, value: item.summary, autocomplete: 'off'});
    const path = el('input', {type: 'text', value: item.appliesTo, autocomplete: 'off',
        onkeydown: event => { if (event.key === 'Enter') event.preventDefault(); }});
    const problem = el('p', {class: 'memory-warning', role: 'status'});
    const field = (label, input) => el('div', {class: 'dispatch-field'}, el('label', {}, label, input));
    return el('div', {class: 'memory-editor'},
        field('类别', category), field('单行摘要（最多 4096 字）', summary), field('项目内文件或目录（. 表示整个项目）', path),
        problem, el('div', {class: 'memory-actions'}, button(item.status === 'candidate' ? '批准条目' : '确认修改', () => {
            const appliesTo = path.value.trim();
            if (!Object.hasOwn(categories, category.value) || !summary.value.trim() || summary.value.length > 4096 ||
                /[\r\n\u2028\u2029]/.test(summary.value)) {
                problem.textContent = '请选择类别，并填写不超过 4096 字的单行摘要。';
                return;
            }
            if (!appliesTo || /^[\\/]/.test(appliesTo) || /[:*?\p{Cc}]/u.test(appliesTo) || appliesTo.split(/[\\/]/).includes('..')) {
                problem.textContent = '请填写项目内相对路径，不能越出项目目录。';
                return;
            }
            problem.textContent = '';
            void save({category: category.value, summary: summary.value.trim(), appliesTo});
        }), button('取消编辑', cancel)));
}
