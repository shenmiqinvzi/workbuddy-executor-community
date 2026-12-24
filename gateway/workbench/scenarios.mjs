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

function pictures(h, taskId, check, pair) {
    const [before, after] = pair;
    const reason = comparable(check, before, after);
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
            figure.append(h('p', {}, '缺少可核实的截图。'));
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

function scene(h, taskId, check, pair) {
    const title = pair[1]?.title || pair[0]?.title || '未命名场景';
    const evidence = h('div', { class: 'scenario-body' });
    const badge = (stage, index) => {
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
        if (detail.open) evidence.append(...stages.map(assertion).filter(Boolean), pictures(h, taskId, check, pair));
    } }, h('summary', {}, h('strong', {}, title), stages.map(badge)), evidence);
    return detail;
}

function checkSection(h, evidence, check) {
    const warnings = new Set();
    const pairs = new Map();
    if (check.reason) warnings.add(check.reason);
    for (const [index, stage] of stages.entries()) {
        const source = check[stage];
        if (!source || source.stage !== stage || source.attemptId !== (index ? evidence.attemptId : null) ||
            !validStatus(source.status) || !Array.isArray(source.scenarios) || !source.scenarios.length) {
            warnings.add(label[stage] + '采集记录缺失、失效或轮次不符。' + (source?.reason || ''));
            continue;
        }
        if (source.reason) warnings.add(label[stage] + ' · ' + source.reason);
        for (const item of source.scenarios) {
            if (!text(item?.id)) { warnings.add('场景编号缺失。'); continue; }
            const pair = pairs.get(item.id) ?? [null, null];
            if (pair[index]) { warnings.add('存在重复场景编号。'); continue; }
            pair[index] = item;
            pairs.set(item.id, pair);
        }
    }
    const allowed = warnings.size ? { comparable: false } : check;
    return h('section', { class: 'scenario-check' }, h('h4', {}, '检查项 · ', check.checkId),
        [...warnings].map(reason => h('p', { class: 'scenario-warning' }, reason)),
        [...pairs.values()].map(pair => scene(h, evidence.taskId, allowed, pair)));
}

export function renderScenarios(h, detail) {
    const evidence = detail?.scenarioEvidence;
    if (!evidence || !Array.isArray(evidence.checks) || !evidence.checks.length) return null;
    const current = text(evidence.taskId) && !/[\ud800-\udfff]/u.test(evidence.taskId) &&
        detail.taskId === evidence.taskId && text(evidence.attemptId) &&
        (!detail.view || detail.view.attempt?.id === evidence.attemptId);
    return h('section', { class: 'section scenario-evidence', 'aria-label': '页面场景对照' },
        h('div', { class: 'section-title' }, h('h3', {}, '页面场景对照'), h('small', {}, '只读')),
        current ? [
            h('p', { class: 'muted' }, '展开场景，查看前后断言与截图。仅在采集条件一致时比较像素。'),
            evidence.checks.map(check => check && text(check.checkId) ? checkSection(h, evidence, check)
                : h('p', { class: 'scenario-warning' }, '检查编号缺失，无法核对截图。')),
        ] : h('p', { class: 'scenario-warning' }, '任务或轮次与当前记录不符，请刷新后核对。'));
}
