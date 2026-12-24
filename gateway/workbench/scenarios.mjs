const label = { before: '执行前', after: '执行后' };
const stages = ['before', 'after'];
const text = value => typeof value === 'string' && value.trim().length > 0;
const validStatus = value => value === 'passed' || value === 'failed';
const hash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const positive = n => Number.isSafeInteger(n) && n > 0;
const geometry = ['x', 'y', 'width', 'height'];

function validMasks({ masks, viewport }) {
    return Array.isArray(masks) && masks.length <= 16 && masks.every(rect =>
        rect && Number.isSafeInteger(rect.x) && Number.isSafeInteger(rect.y) && rect.x >= 0 && rect.y >= 0 &&
        positive(rect.width) && positive(rect.height) &&
        rect.x + rect.width <= viewport.width && rect.y + rect.height <= viewport.height) &&
        4 * masks.reduce((area, rect) => area + rect.width * rect.height, 0) <= viewport.width * viewport.height;
}

function comparable(check, a, b) {
    if (!a || !b) return '缺少同一场景的前后截图。';
    if (check.comparable !== true || check.reason) return check.reason || '检查条件不同。';
    if (![a, b].every(s => validStatus(s.status) && text(s.title) && text(s.assertion) && text(s.caseId) &&
        text(s.browser) && text(s.dataVersion) && positive(s.bytes) && s.bytes <= 4 * 1024 * 1024 &&
        hash(s.imageId))) return '场景记录不完整。';
    if (a.id !== b.id || a.assertion !== b.assertion || a.caseId !== b.caseId) return '场景或断言不同。';
    if (a.browser !== b.browser || a.dataVersion !== b.dataVersion) return '浏览器或测试数据版本不同。';
    const { width, height } = a.viewport ?? {};
    if (!positive(width) || !positive(height) || width !== b.viewport?.width || height !== b.viewport?.height)
        return '视口尺寸不一致或缺失。';
    if (width * height > 8_388_608 || width > 4096 || height > 4096) return '视口超出像素比较上限。';
    if (!validMasks(a) || !validMasks(b) || a.masks.length !== b.masks.length ||
        a.masks.some((r, i) => !geometry.every(k => r[k] === b.masks[i][k]))) return '遮罩区域不一致或无效。';
    return null;
}

// Work at native resolution. The output canvas reuses the second image's
// pixels, marking changes in magenta and leaving the masked area untouched.
function highlight(canvas, images, { viewport: { width, height }, masks }) {
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    const pixels = image => {
        ctx.clearRect(0, 0, width, height);
        ctx.drawImage(image, 0, 0);
        return ctx.getImageData(0, 0, width, height);
    };
    const before = pixels(images[0]), after = pixels(images[1]);
    const a = new Uint32Array(before.data.buffer), b = new Uint32Array(after.data.buffer);
    const skip = new Uint8Array(width * height);
    for (const rect of masks) {
        for (let y = rect.y; y < rect.y + rect.height; y++) {
            const start = y * width + rect.x;
            skip.fill(1, start, start + rect.width);
        }
    }
    let count = 0, compared = 0, left = width, top = height, right = 0, bottom = 0;
    for (let i = 0; i < skip.length; i++) {
        if (skip[i]) continue;
        compared++;
        if (a[i] === b[i]) continue;
        count++;
        const x = i % width, y = Math.floor(i / width);
        left = Math.min(x, left);
        right = Math.max(x, right);
        top = Math.min(y, top);
        bottom = Math.max(y, bottom);
        const p = 4 * i;
        after.data[p] = 210;
        after.data[p + 1] = 12;
        after.data[p + 2] = 93;
        after.data[p + 3] = 255;
    }
    if (!compared) throw Error('masked');
    const area = masks.length ? '遮罩外' : '';
    if (!count) return area + '像素无差异。';
    ctx.putImageData(after, 0, 0);
    const w = right - left + 1, h = bottom - top + 1;
    ctx.lineWidth = Math.max(2, Math.ceil(width / 400));
    ctx.strokeStyle = '#d20c5d';
    ctx.strokeRect(left - 4, top - 4, w + 8, h + 8);
    return area + count + ' 个像素变化。左上角 (' + left + ', ' + top + ')，范围 ' + w + ' × ' + h + ' 像素。';
}

function pictures(h, taskId, check, pair, timeouts) {
    const [before, after] = pair;
    const reason = timeouts ? '截图采集超时。' : comparable(check, before, after);
    const note = h('p', { class: 'scenario-result', role: 'status' }, reason ? reason + '仅查看已有截图。' : '正在读取两张截图…');
    const controls = h('div', { class: 'scenario-controls', role: 'group', 'aria-label': '截图显示方式' });
    const canvas = h('canvas', { role: 'img', hidden: true });
    const images = [], loaded = new Set();
    let failed = false, result;
    function unavailable(message) {
        failed = true;
        controls.replaceChildren();
        canvas.hidden = true;
        grid.hidden = false;
        grid.classList.remove('scenario-overlay');
        note.textContent = message;
    }
    function show(mode) {
        if (failed) return;
        const overlay = mode === 'overlay', diff = mode === 'diff';
        if (diff && !result) {
            try { result = highlight(canvas, images, before); }
            catch { unavailable('没有可核对的像素或图像读取失败，请查看原始截图。'); return; }
            canvas.setAttribute('aria-label', '差异高亮。' + result);
        }
        grid.classList.toggle('scenario-overlay', overlay);
        canvas.hidden = !diff;
        grid.hidden = diff;
        for (const btn of controls.querySelectorAll('button'))
            btn.setAttribute('aria-pressed', String(btn.getAttribute('data-mode') === mode));
        note.textContent = diff ? result : overlay ? '执行后截图以 50% 透明度叠加在执行前截图上。'
            : '两张截图已加载。' + (before.masks.length ? '像素比较将忽略 ' + before.masks.length + ' 个遮罩区域。' : '');
    }
    function ready(index) {
        if (failed || reason) return;
        const { width, height } = pair[index].viewport;
        if (images[index].naturalWidth !== width || images[index].naturalHeight !== height) {
            unavailable('截图实际尺寸与记录不同，仅并排显示。');
            return;
        }
        loaded.add(index);
        if (loaded.size !== 2 || controls.children.length) return;
        for (const [mode, title] of [['pair','并排'], ['overlay','叠加'], ['diff','差异高亮']]) {
            controls.append(h('button', { class: 'button', type: 'button', 'data-mode': mode,
                onclick: () => show(mode) }, title));
        }
        show('pair');
    }
    const grid = h('div', { class: 'scenario-pair' }, stages.map((stage, index) => {
        const scenario = pair[index];
        const figure = h('figure', {}, h('figcaption', {}, label[stage]));
        if (!hash(scenario?.imageId)) {
            figure.append(h('p', {}, timeouts?.[index] ? '采集异常 · 截图超时' : '缺少可核实的截图。'));
            return figure;
        }
        const image = images[index] = h('img', {
            alt: label[stage] + ' · ' + scenario.title, decoding: 'async', referrerpolicy: 'no-referrer',
            onload: () => ready(index),
            onerror: () => {
                image.hidden = true;
                figure.append(h('p', {}, '截图缺失或已失效。'));
                unavailable('截图读取失败，请刷新并核对本轮证据。');
            },
        });
        figure.append(image);
        return figure;
    }));
    for (const [index, image] of images.entries()) {
        if (image) image.setAttribute('src', '/workbench/v1/panel/scenarios/' + pair[index].imageId +
            '?taskId=' + encodeURIComponent(taskId));
    }
    return h('div', { class: 'scenario-images' }, controls, note, grid, canvas);
}

function scene(h, taskId, check, pair, timeouts) {
    const title = pair[1]?.title || pair[0]?.title || '未命名场景';
    const evidence = h('div', { class: 'scenario-body' });
    const badge = (stage, index) => {
        if (timeouts?.[index]) return h('span', { class: 'scenario-state', 'data-status': 'checker_error' },
            label[stage] + '采集异常');
        const status = pair[index]?.status;
        return h('span', { class: 'scenario-state', 'data-status': validStatus(status) ? status : 'unknown' },
            label[stage] + (status === 'passed' ? '通过' : status === 'failed' ? '失败' : '缺失'));
    };
    const assertion = (stage, index) => {
        const s = pair[index];
        if (!s) return null;
        const size = s.viewport ? s.viewport.width + ' × ' + s.viewport.height : '视口未知';
        return h('div', { class: 'scenario-assertion' },
            h('strong', {}, label[stage] + (s.status === 'failed' ? '失败断言' : '断言')),
            h('code', {}, s.assertion || '缺失'),
            h('small', {}, [s.browser, size, s.dataVersion].filter(text).join(' · ')));
    };
    const detail = h('details', { class: 'scenario-card', ontoggle: () => {
        // Closing releases large pixel buffers. Reopening reads the current
        // evidence again so a stale or removed file cannot reuse a verdict.
        evidence.replaceChildren();
        if (detail.open) evidence.append(...stages.map(assertion).filter(Boolean), pictures(h, taskId, check, pair, timeouts));
    } }, h('summary', {}, h('strong', {}, title), stages.map(badge)), evidence);
    return detail;
}

const stepKinds = { api: '接口断言', capture: '页面截图', schema: '测试库结构' };
const httpCode = value => Number.isInteger(value) && value >= 100 && value <= 599;
const nullable = column => column.nullable ? '可空' : '不可空';
const definition = column => column.type + ' · ' + nullable(column);

function named(items, valid) {
    return Array.isArray(items) && items.length > 0 &&
        items.every(item => text(item?.name) && /^[a-zA-Z_][a-zA-Z0-9_]{0,62}$/.test(item.name) && valid(item)) &&
        new Set(items.map(item => item.name.toLowerCase())).size === items.length;
}

function validObservation(item, status) {
    if (!text(item?.id) || !text(item.title) || !text(item.assertion) || !text(item.caseId) ||
        !positive(item.step) || !validStatus(item.status)) return false;
    if (item.kind === 'capture') return status === 'checker_error' && item.reason === 'timeout' && item.status === 'failed';
    if (!validStatus(status)) return false;
    if (item.kind === 'api') return ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'].includes(item.method) &&
        httpCode(item.expected) && httpCode(item.actual) && (item.status === 'failed' || item.actual === item.expected);
    return item.kind === 'schema' && named(item.tables, table => named(table.columns,
        column => text(column.type) && /^[a-zA-Z]+$/.test(column.type) && typeof column.nullable === 'boolean'));
}

// Compare structure by name, regardless of export order. Never project rows, defaults or SQL.
function schemaChanges(h, before, after) {
    const changes = [];
    const add = (kind, title, name, detail) => changes.push(
        h('li', { class: 'scenario-schema-change', 'data-change': kind },
            h('strong', {}, title), ' ', h('code', {}, name), detail ? ' · ' + detail : null));
    const byName = items => new Map(items.map(item => [item.name, item]));
    const previous = byName(before.tables), current = byName(after.tables);
    for (const [name, table] of previous) {
        const next = current.get(name);
        if (!next) { add('remove', '删除表', name); continue; }
        const left = byName(table.columns), right = byName(next.columns);
        for (const [key, a] of left) {
            const b = right.get(key);
            const field = name + '.' + key;
            if (!b) { add('remove', '删除字段', field, definition(a)); continue; }
            if (a.type !== b.type) add('type', '类型变化', field, a.type + ' → ' + b.type);
            if (a.nullable !== b.nullable) add('nullable', '可空性变化', field, nullable(a) + ' → ' + nullable(b));
        }
        for (const [key, b] of right) if (!left.has(key)) add('add', '新增字段', name + '.' + key, definition(b));
    }
    for (const name of current.keys()) if (!previous.has(name)) add('add', '新增表', name);
    return h('div', { class: 'scenario-change', 'data-kind': 'schema' },
        changes.length ? [h('strong', {}, '结构变化 · ' + changes.length + ' 处'), h('ul', {}, changes)] : '表和字段结构未变化。');
}

function observationStage(h, stage, item) {
    if (!item) return null;
    const capture = item.kind === 'capture';
    const kind = capture ? 'checker_error' : item.status;
    const verdict = capture ? '采集异常 · 截图超时' : kind === 'passed' ? '通过' :
        item.kind === 'api' ? '业务失败' : '结构断言失败';
    let detail;
    if (item.kind === 'api') detail = h('div', {}, item.method + ' · 预期 ' + item.expected + ' · 实际 ' + item.actual);
    if (item.kind === 'schema') {
        const columns = item.tables.reduce((total, table) => total + table.columns.length, 0);
        detail = h('details', { class: 'scenario-schema' },
            h('summary', {}, item.tables.length + ' 张表 · ' + columns + ' 个字段'),
            item.tables.map(table => h('div', {}, h('strong', {}, table.name),
                table.columns.map(column => h('div', {}, h('code', {}, column.name), ' · ', definition(column))))));
    }
    return h('div', { class: 'scenario-stage', 'data-stage': stage, 'data-status': kind },
        h('strong', {}, label[stage] + ' · ' + verdict), detail,
        h('code', { class: 'scenario-step-assertion' }, item.assertion));
}

function observation(h, check, pair, screenshot) {
    const [a, b] = pair, item = b || a;
    let change;
    if (item.kind !== 'capture') {
        const same = check.comparable === true && !check.reason && a && b && a.kind === b.kind &&
            a.caseId === b.caseId && a.assertion === b.assertion && a.step === b.step &&
            a.dataVersion === b.dataVersion;
        if (same && item.kind === 'schema') change = schemaChanges(h, a, b);
        else if (same && a.method === b.method && a.expected === b.expected)
            change = h('div', { class: 'scenario-change', 'data-kind': 'api' },
                '接口状态码 ' + a.actual + ' → ' + b.actual);
        else change = h('p', { class: 'scenario-warning' }, '步骤记录不全或条件不同，仅查看各阶段结果。');
    }
    return h('section', { class: 'scenario-step', 'data-kind': item.kind, 'data-step': item.step },
        h('h5', {}, '步骤 ' + item.step + ' · ' + item.title, h('small', {}, stepKinds[item.kind])),
        h('div', { class: 'scenario-stages' }, stages.map((stage, i) => observationStage(h, stage, pair[i]))),
        change, screenshot);
}

function checkSection(h, evidence, check) {
    const warnings = new Set();
    const pairs = new Map(), steps = new Map();
    if (check.reason || check.comparable !== true || check.before?.dataVersion !== check.after?.dataVersion)
        warnings.add('检查条件不同或采集未完成，仅查看各阶段记录。');
    for (const [index, stage] of stages.entries()) {
        const source = check[stage];
        const observations = source?.observations === undefined ? [] : source.observations;
        const error = source?.status === 'checker_error';
        if (!source || source.stage !== stage || source.attemptId !== (index ? evidence.attemptId : null) ||
            (!validStatus(source.status) && !error) || !Array.isArray(source.scenarios) || !Array.isArray(observations) ||
            (!observations.length && (!source.scenarios.length || error))) {
            warnings.add(label[stage] + '采集记录缺失、失效或轮次不符。');
            continue;
        }
        if (error || source.reason) warnings.add(label[stage] + '采集异常，无法比较。');
        const ids = new Set(), numbers = new Set();
        for (const item of observations) {
            if (!validObservation(item, source.status) || ids.has(item.id.toLowerCase()) || numbers.has(item.step)) {
                warnings.add(label[stage] + '步骤记录无效或重复。');
                continue;
            }
            ids.add(item.id.toLowerCase());
            numbers.add(item.step);
            const key = JSON.stringify([item.id, item.kind, item.step]);
            const pair = steps.get(key) ?? [null, null];
            pair[index] = item;
            steps.set(key, pair);
        }
        if (error) continue;
        for (const item of source.scenarios) {
            if (!text(item?.id)) { warnings.add('场景编号缺失。'); continue; }
            const pair = pairs.get(item.id) ?? [null, null];
            if (pair[index]) { warnings.add('存在重复场景编号。'); continue; }
            pair[index] = item;
            pairs.set(item.id, pair);
        }
    }
    const allowed = warnings.size ? { comparable: false } : check;
    const stepNumber = pair => (pair[1] || pair[0]).step;
    const observations = [...steps.values()].sort((a, b) => stepNumber(a) - stepNumber(b)).map(pair => {
        const item = pair[1] || pair[0];
        let screenshot;
        if (item.kind === 'capture' && pairs.has(item.id)) {
            screenshot = scene(h, evidence.taskId, allowed, pairs.get(item.id), pair);
            pairs.delete(item.id);
        }
        return observation(h, allowed, pair, screenshot);
    });
    return h('section', { class: 'scenario-check' }, h('h4', {}, '检查项 · ', check.checkId),
        [...warnings].map(reason => h('p', { class: 'scenario-warning' }, reason)),
        observations,
        [...pairs.values()].map(pair => scene(h, evidence.taskId, allowed, pair)));
}

export function renderScenarios(h, detail) {
    const evidence = detail?.scenarioEvidence;
    if (!evidence || !Array.isArray(evidence.checks) || !evidence.checks.length) return null;
    const current = text(evidence.taskId) && !/[\ud800-\udfff]/u.test(evidence.taskId) &&
        detail.taskId === evidence.taskId && text(evidence.attemptId) &&
        (!detail.view || detail.view.attempt?.id === evidence.attemptId);
    const hasSteps = evidence.checks.some(check => stages.some(stage => check?.[stage]?.observations?.length));
    const title = hasSteps ? '场景与步骤对照' : '页面场景对照';
    return h('section', { class: 'section scenario-evidence', 'aria-label': title },
        h('div', { class: 'section-title' }, h('h3', {}, title), h('small', {}, '只读')),
        current ? [
            h('p', { class: 'muted' }, hasSteps ? '按步骤核对断言与采集结果。仅在检查条件一致时对照变化。'
                : '展开场景，查看前后断言与截图。仅在采集条件一致时比较像素。'),
            evidence.checks.map(check => check && text(check.checkId) ? checkSection(h, evidence, check)
                : h('p', { class: 'scenario-warning' }, '检查编号缺失，无法核对场景。')),
        ] : h('p', { class: 'scenario-warning' }, '任务或轮次与当前记录不符，请刷新后核对。'));
}
