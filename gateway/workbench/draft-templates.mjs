import { checkText } from './check-editor.mjs';

const list = value => value.split(/\r?\n/).map(item => item.trim()).filter(Boolean);

// Only terms go to the template store. Even after creating an isolated directory,
// the editor holds paths under the source project until the server maps a preview.
export function draftTemplate(name, values, checks) {
    if (!name.trim()) throw Error('请为模板起一个名称。');
    if (!values.workspace.trim()) throw Error('请先指定原项目文件夹。');
    if (!values.title.trim() || !values.objective.trim()) throw Error('请先填写任务名称和目标。');
    return {
        kind: 'manual', name: name.trim(),
        project: {
            workspaceRoot: values.workspace.trim(),
            titleTemplate: values.title, objectiveTemplate: values.objective,
            maxAttempts: Number(values.maxAttempts), timeoutSeconds: Number(values.timeoutSeconds),
            scope: { allowedChanges: list(values.allowedChanges), permittedMetadata: list(values.permittedMetadata) },
            requiredChecks: checks,
        }
    };
}

export function templateValues(project) {
    const scope = items => items.map(item => {
        if (typeof item !== 'string' || /[\r\n]/.test(item)) throw Error('模板范围包含换行，请先修正模板。');
        return item;
    }).join('\n');
    return {
        title: project.titleTemplate, objective: project.objectiveTemplate,
        maxAttempts: String(project.maxAttempts), timeoutSeconds: String(project.timeoutSeconds),
        allowedChanges: scope(project.scope.allowedChanges), permittedMetadata: scope(project.scope.permittedMetadata),
        checks: checkText(project.requiredChecks),
    };
}

export function createDraftTemplates({el, request, controls, checks, current, canUse, apply, active}) {
    const status = el('p', { class:'dispatch-hint', id:'draft-template-status', role:'status' });
    const message = (value, error = false) => {
        status.textContent = value;
        status.classList.toggle('check-error', error);
    };
    const select = el('select', { id:'draft-template-select', onchange: () => { replace.hidden = true; } });
    const name = el('input', { id:'draft-template-name', maxLength:120, placeholder:'例如，前端回归检查', autocomplete:'off', value:active?.name ?? '' });
    const button = (id, label, onclick) => el('button', {type:'button', class:'text-button', id:'draft-template-' + id, onclick}, label);
    const refresh = button('refresh', '刷新模板', () => catalog());
    const load = button('load', '载入为新草稿', () => loadTemplate(false));
    const replace = button('apply', '确认替换当前草稿', () => loadTemplate(true));
    const save = button('save', '另存为新模板', () => saveTemplate(false));
    const update = button('update', '保存为当前模板的新版本', () => saveTemplate(true));
    const field = (label, input) => el('div', {class:'dispatch-field'}, el('label', {htmlFor:input.id}, label), input);
    const host = el('details', { id:'draft-templates', class:'dispatch-advanced draft-templates' },
        el('summary', {}, active ? '项目模板 · ' + active.name : '项目模板（可选）'),
        field('从已有模板开始', select),
        el('div', {class:'check-actions'}, load, refresh, replace),
        status, field('将当前约定存为模板', name),
        el('div', {class:'check-actions'}, save, update),
        el('p',{class:'dispatch-hint'},'仅保存目标、范围、检查、执行预算和原项目路径。请勿写入密钥。每次载入都需重新选择执行器、模型和会话。'));
    let pending = false;
    update.hidden = !active;
    replace.hidden = true;
    load.disabled = true;
    function lock(value) {
        pending = value;
        for (const node of [refresh,save,update,load,replace,select,name]) node.disabled = value;
        if (!value) load.disabled = select.options.length < 2;
    }
    function values() { return Object.fromEntries(Object.entries(controls).map(([key, node]) => [key,node.value])); }
    async function catalog(prefix = '', selected = '') {
        if (!current() || pending) return;
        lock(true); replace.hidden = true; message(prefix + '正在读取项目模板…');
        try {
            const result = await request('productivity_catalog');
            if (!current()) return;
            const choices = result.templates.filter(item => item.kind === 'manual' && !item.archivedAt);
            select.replaceChildren(el('option', {value:''}, choices.length ? '请选择项目模板' : '暂无可用模板'),
                ...choices.map(item => el('option',{value:item.templateId}, item.name + ' · v' + item.templateVersion)));
            if (choices.some(item => item.templateId === selected)) select.value = selected;
            message(prefix + (result.issues?.length ? result.issues.join(' ') : choices.length ?
                '载入前会按当前项目检查路径。' : '填写任务和检查后，可在这里保存第一份模板。'));
        } catch (error) {
            if (current()) {
                select.replaceChildren();
                message(prefix + '模板读取失败，请刷新重试。' + error.message, true);
            }
        } finally { if (current()) lock(false); }
    }
    async function loadTemplate(confirmed) {
        if (pending) return;
        if (!canUse()) return message('请等待当前请求完成，并在已保存任务模式中载入模板。', true);
        const before = values(), workspace = before.workspace.trim(), templateId = select.value;
        if (!workspace || !templateId) return message('请先填写目标项目并选择模板。', true);
        if (!confirmed && (active || ['title','objective','allowedChanges','permittedMetadata','checks','source'].some(key => before[key]) || before.maxAttempts !== '1' || before.timeoutSeconds !== '600')) {
            replace.hidden = false;
            return message('载入会替换当前内容并清除执行选择。已有隔离目录可在「隔离修改」中找回。');
        }
        lock(true); message('正在核对项目路径与检查文件…');
        try {
            const result = await request('productivity_template_load', { templateId, workspace });
            if (!current()) return;
            if (!canUse() || JSON.stringify(before) !== JSON.stringify(values()))
                throw Error('填写内容已变化，请重新载入。');
            const fields = templateValues(result.project);
            apply({templateId, name:result.name}, fields, result.warnings ?? []);
        } catch (error) {
            if (current()) message('未载入，已保留当前草稿。' + error.message, true);
        } finally { if (current()) { replace.hidden = true; lock(false); } }
    }
    async function saveTemplate(version) {
        if (pending || (version && !active)) return;
        if (!canUse()) return message('请等待当前请求完成，并在已保存任务模式中保存模板。', true);
        replace.hidden = true;
        let template;
        try { template = draftTemplate(name.value, values(), checks.validate()); }
        catch (error) { return message(error.message, true); }
        lock(true); message('请在本机窗口核对要保存的内容。');
        try {
            const saved = await request('productivity_template_save', {template, ...(version ? { templateId:active.templateId } : {})});
            if (!current()) return;
            lock(false);
            const item = saved.template;
            await catalog('已保存「' + template.name + '」第 ' + item.templateVersion + ' 版。', item.templateId);
        } catch (error) {
            if (current()) {
                lock(false);
                message(error.code === 'CONFIRMATION_CANCELLED' ? '已取消保存，草稿仍在。' :
                    '未收到保存回执，请先刷新核对版本。' + error.message, true);
            }
        }
    }
    host.addEventListener('toggle', () => { if (host.open) catalog('', active?.templateId); });
    return host;
}
