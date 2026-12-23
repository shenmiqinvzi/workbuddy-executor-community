// The gateway's line format remains the only value submitted by either editor.
// Do not parse a shell command line or infer quoting from spaces.
const keys = ['executable', 'args', 'cwd', 'timeoutSeconds', 'inputs'];
const absolute = value => /^(?:[A-Za-z]:[\\/]|\\\\[^\\]+\\[^\\]+|\/)/.test(value);
const text = value => typeof value === 'string' && value.trim() && !/[\0\r\n]/.test(value);
const strings = value => Array.isArray(value) && value.every(item => typeof item === 'string' && !item.includes('\0'));
const lines = value => value === '' ? [] : value.split(/\r?\n/);
const invalid = (index, reason) => { throw Error('第 ' + (index + 1) + ' 项检查' + reason); };

export function readChecks(value) {
    const definitions = lines(value).map(item => item.trim()).filter(Boolean);
    if (!definitions.length) throw Error('请至少添加一项命令检查或人工核对要求。');
    return definitions.map((definition, index) => {
        const id = 'check-' + (index + 1);
        if (!definition.startsWith('{')) return { id, kind: 'semantic', definition };
        let spec;
        try { spec = JSON.parse(definition); }
        catch { invalid(index, '的 JSON 无效。请将完整命令放在同一行。'); }
        if (Object.keys(spec).length !== keys.length || !keys.every(key => Object.hasOwn(spec, key)))
            invalid(index, '应只包含 executable、args、cwd、timeoutSeconds 和 inputs。');
        if (!text(spec.executable) || !absolute(spec.executable)) invalid(index, '的程序需要绝对路径。');
        if (!strings(spec.args)) invalid(index, '的参数需要使用字符串数组。');
        if (!text(spec.cwd) || !absolute(spec.cwd)) invalid(index, '的工作目录需要绝对路径。');
        if (!Number.isInteger(spec.timeoutSeconds) || spec.timeoutSeconds < 1 || spec.timeoutSeconds > 86400)
            invalid(index, '的超时应为 1 到 86400 之间的整数秒。');
        if (!strings(spec.inputs) || !spec.inputs.length || !spec.inputs.every(text))
            invalid(index, '需要至少一个实际读取的输入文件。');
        return { id, kind: 'command', definition };
    });
}

export function checkText(checks) {
    return checks.map(({kind, definition}, index) => {
        if (!text(definition) || readChecks(definition)[0].kind !== kind)
            invalid(index, '的类型或行数与模板不符，请先修正模板。');
        return definition;
    }).join('\n');
}

export function formValues(check) {
    if (check.kind === 'semantic') return { semantic: check.definition };
    const spec = JSON.parse(check.definition);
    // Empty single arguments and embedded newlines cannot round-trip in a line editor.
    if (spec.args.some(arg => /[\r\n]/.test(arg)) || (spec.args.length === 1 && !spec.args[0]))
        throw Error('此命令有换行或单独的空参数。请在高级 JSON 中编辑，以保留原始参数。');
    return { ...spec, args: spec.args.join('\n'), inputs: spec.inputs.join('\n') };
}

export function formDefinition(record) {
    if ('semantic' in record) return record.semantic.trim();
    return JSON.stringify({
        executable: record.executable, args: lines(record.args), cwd: record.cwd,
        timeoutSeconds: Number(record.timeoutSeconds), inputs: lines(record.inputs).filter(file => file.trim()),
    });
}

export function createCheckEditor({ el, raw, advancedField, workspace }) {
    const rows = el('div', { class: 'check-rows' });
    const problem = el('p', { class: 'dispatch-hint check-error', role: 'alert', hidden: true });
    const report = message => { problem.textContent = message; problem.hidden = !message; };
    const actions = el('div', { class: 'check-actions' },
        el('button', { type: 'button', id: 'check-add-command', class: 'button', onclick: () =>
            add({ executable: '', cwd: workspace(), args: '', timeoutSeconds: 300, inputs: '' }) }, '添加命令检查'),
        el('button', { type: 'button', id: 'check-add-semantic', class: 'text-button', onclick: () => add({semantic:''}) }, '添加人工核对'));
    const button = el('button', { type: 'button', id: 'checks-advanced', class: 'text-button', onclick: toggle });
    const fields = el('div', {}, rows, actions);
    const host = el('div', { class: 'check-editor' },
        el('div', { class: 'check-heading' }, el('strong', {}, '独立验收要求'), button),
        el('p', { class: 'dispatch-hint' }, '命令会在独立审查时实际运行。人工核对只记录要求，需另行给出验收结论。'),
        fields, advancedField, problem);
    let records = [], serial = 0;
    function mode(advanced) {
        fields.hidden = advanced;
        advancedField.hidden = !advanced;
        button.textContent = advanced ? '切换到表单' : '高级 JSON';
    }
    function sync() {
        raw.value = records.map(formDefinition).join('\n');
        report('');
    }
    function draw() {
        rows.replaceChildren(...records.map((record,index) => {
            const command = !('semantic' in record);
            function entry(key, label, properties = {}, hint = '') {
                const id = 'check-item-' + ++serial;
                const input = el(properties.rows ? 'textarea' : 'input', { id, value: String(record[key]), autocomplete: 'off',
                    'data-check-field': key, ...properties,
                    oninput: event => { record[key] = event.target.value; sync(); } });
                return el('div', { class: 'dispatch-field' }, el('label', { htmlFor: id }, label), input,
                    hint && el('p', { class: 'dispatch-hint' }, hint));
            }
            return el('div', { class: 'check-row' },
                el('div', { class: 'check-heading' }, el('strong', {}, (index+1) + (command ? ' · 命令检查' : ' · 人工核对')),
                    el('button', { type: 'button', class: 'text-button', 'aria-label':'移除第 ' + (index+1) + ' 项检查',
                        onclick: () => { records.splice(index,1); sync(); draw(); } }, '移除')),
                command ? [
                    entry('executable', '程序绝对路径', { placeholder: '例如 C:\\Program Files\\nodejs\\node.exe' }),
                    entry('args', '参数（每行一个）', { rows: 2, placeholder: '--test\ntest/example.test.mjs' }, '保留每行内的空格，无需给路径加引号。没有参数可留空。'),
                    el('div', { class: 'check-location' }, entry('cwd', '工作目录', { placeholder: '项目中的绝对路径' }),
                        entry('timeoutSeconds', '超时（秒）', { type: 'number', min: 1, max: 86400 })),
                    entry('inputs', '输入文件（每行一个）', { rows: 2, placeholder: 'test/example.test.mjs' }, '列出命令实际读取的文件。可填写相对工作目录的路径。')
                ] : entry('semantic', '核对要求', { placeholder: '例如，输入不正确时显示原因和处理方法' }));
        }));
    }
    function add(record) {
        records.push(record); sync(); draw();
        rows.lastElementChild?.querySelector('input')?.focus();
    }
    function set(value) {
        raw.value = value;
        report('');
        try {
            records = value.trim() ? readChecks(value).map(formValues) : [];
            mode(false); draw();
        } catch (error) { mode(true); report(error.message); }
    }
    function validate() {
        try {
            if (!fields.hidden) records.forEach((record,index) => {
                if ('semantic' in record && (!record.semantic.trim() || record.semantic.trim().startsWith('{')))
                    invalid(index, '请填写人工核对内容。JSON 命令请使用命令检查。');
            });
            const checks = readChecks(raw.value);
            report(''); return checks;
        } catch (error) {
            report(error.message); problem.scrollIntoView?.({block:'center'}); throw error;
        }
    }
    function toggle() {
        if (fields.hidden) set(raw.value);
        else {
            try { if (records.length || raw.value.trim()) validate(); }
            catch { return; }
            mode(true); raw.focus();
        }
    }
    raw.addEventListener('input', () => report(''));
    set('');
    return { host, set, validate };
}
