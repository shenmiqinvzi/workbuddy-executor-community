import assert from 'node:assert/strict';
import test from 'node:test';
import { renderScenarios } from '../scenarios.mjs';
import { installMiniDom } from './support/mini-dom.mjs';

function record() {
    const taskId = 'parcel:A ?&', attemptId = 'current';
    const shot = { id: 'error', title: '接口报错', assertion: 'error shows retry guidance', caseId: 'tap:3',
        browser: 'chromium-159', dataVersion: 'parcels-v1', bytes: 200, viewport: {width: 4, height: 3},
        masks: [{x: 0, y: 0, width: 1, height: 1}] };
    const stage = (stage, attemptId, status, image) => ({ stage, status, attemptId, reason: null,
        scenarios: [{ ...structuredClone(shot), status, imageId: image.repeat(64) }] });
    const check = { checkId: 'station', comparable: true, reason: null,
        before: stage('before', null, 'failed', 'a'), after: stage('after', attemptId, 'passed', 'b') };
    return { taskId, view: { attempt: {id: attemptId} }, scenarioEvidence: { taskId, attemptId, checks: [check] } };
}

function mount(detail = record()) {
    const { document } = installMiniDom();
    function h(tag, attrs, ...children) {
        const el = document.createElement(tag);
        for (const [key, value] of Object.entries(attrs)) {
            if (key.startsWith('on')) el.addEventListener(key.slice(2), value);
            else if (key === 'hidden') el.hidden = value;
            else el.setAttribute(key, value);
        }
        el.append(...children.flat(Infinity).filter(item => item != null && item !== false));
        return el;
    }
    const root = renderScenarios(h, detail);
    const toggle = (open = true, index = 0) => {
        const card = root.querySelectorAll('details')[index];
        card.open = open;
        card.dispatch('toggle');
    };
    const images = () => root.querySelectorAll('img');
    const button = mode => root.querySelectorAll('button').find(btn => btn.getAttribute('data-mode') === mode);
    const load = (img, changes = []) => {
        img.naturalWidth = 4;
        img.naturalHeight = 3;
        img.pixels = new Uint8ClampedArray(48);
        for (const index of changes) img.pixels[index * 4] = 100;
        img.dispatch('load');
    };
    return {root, toggle, images, button, load};
}

function fakeCanvas(canvas) {
    let image;
    const ctx = {
        clearRect() {}, drawImage(source) { image = source; },
        getImageData: () => ({data: image.pixels.slice()}),
        putImageData({data}) { ctx.output = data; },
        strokeRect(...coords) { ctx.outline = coords; },
    };
    canvas.getContext = () => ctx;
    return ctx;
}

test('U12.1 assertions open on demand with native summaries and task-bound same-origin image paths', () => {
    assert.equal(renderScenarios(null, {}), null);
    const detail = record(), check = detail.scenarioEvidence.checks[0];
    check.before.scenarios[0].assertion = '<img src="https://untrusted.invalid" onerror="run()">';
    check.after.scenarios[0].assertion = check.before.scenarios[0].assertion;
    const { root, toggle, images, button, load } = mount(detail);
    assert.match(root.textContent, /检查项 · station.*接口报错.*执行前失败.*执行后通过/);
    assert.equal(root.querySelectorAll('summary').length, 1);
    assert.equal(images().length, 0);
    toggle();
    assert.match(root.textContent, /执行前失败断言.*<img src=/);
    assert.equal(root.querySelector('script'), null);
    assert.deepEqual(images().map(img => img.getAttribute('src')), ['a','b'].map(c =>
        '/workbench/v1/panel/scenarios/' + c.repeat(64) + '?taskId=parcel%3AA%20%3F%26'));
    load(images()[1]);
    assert.equal(button('diff'), undefined);
    load(images()[0]);
    assert.equal(button('pair').getAttribute('aria-pressed'), 'true');
    button('overlay').click();
    assert.equal(button('overlay').getAttribute('aria-pressed'), 'true');
    assert.ok(root.querySelector('.scenario-overlay'));
    toggle(false);
    assert.equal(images().length, 0);
    toggle();
    assert.equal(button('diff'), undefined);
    assert.doesNotMatch(root.textContent, /无差异/);
});

test('U12.1 pixel comparison ignores the clock and reports the native bounding box of only changed pixels', () => {
    const {root, toggle, images, button, load} = mount();
    toggle();
    const canvas = root.querySelector('canvas'), context = fakeCanvas(canvas);
    load(images()[0]);
    load(images()[1], [0, 5, 10]);
    assert.equal(context.output, undefined);
    button('diff').click();
    assert.equal(canvas.hidden, false);
    assert.match(root.textContent, /遮罩外2 个像素变化.*左上角 \(1, 1\).*范围 2 × 2/);
    assert.deepEqual([...context.output.slice(0, 4)], [100,0,0,0]);
    assert.deepEqual([...context.output.slice(20, 24)], [210,12,93,255]);
    assert.ok(context.outline);
    button('pair').click();
    assert.equal(canvas.hidden, true);
    assert.equal(root.querySelector('.scenario-pair').hidden, false);
});

test('U12.1 identical unmasked pixels require two loaded images and a successful comparison', () => {
    const {root, toggle, images, button, load} = mount();
    toggle();
    load(images()[0]);
    load(images()[1], [0]);
    assert.doesNotMatch(root.textContent, /无差异/);
    fakeCanvas(root.querySelector('canvas'));
    button('diff').click();
    assert.match(root.textContent, /遮罩外像素无差异/);
    images()[1].dispatch('error');
    assert.equal(button('diff'), undefined);
    assert.doesNotMatch(root.textContent, /无差异/);
    assert.match(root.textContent, /截图读取失败/);
});

test('U12.2 previous attempts, missing scenes, invalid links and unavailable tests never produce a pixel verdict', () => {
    for (const change of [
        d => { d.taskId = 'another'; },
        d => { d.view.attempt.id = 'obsolete'; },
        d => { d.scenarioEvidence.attemptId = null; },
    ]) {
        const detail = record();
        change(detail);
        const {root, images} = mount(detail);
        assert.match(root.textContent, /任务或轮次/);
        assert.equal(images().length, 0);
    }
    for (const change of [
        c => { c.comparable = false; }, c => { c.before = null; },
        c => { c.after.attemptId = 'obsolete'; }, c => { c.before.attemptId = 'current'; },
        c => { c.after.stage = 'before'; }, c => { c.before.status = 'checker_error'; },
        c => { c.after.scenarios = []; }, c => { c.after.scenarios.push(c.after.scenarios[0]); },
        ...[{id:'other'}, {browser:'chromium-160'}, {assertion:'another'}, {caseId:'tap:2'},
            {dataVersion:'other'}, {viewport:{width:5,height:3}}, {status:'unknown'}, {masks:[]},
            {masks:[{x:4,y:0,width:1,height:1}]}, {imageId:'https://other.invalid/shot.png'}, {imageId:'A'.repeat(64)}]
            .map(fields => c => Object.assign(c.after.scenarios[0], fields)),
    ]) {
        const detail = record();
        change(detail.scenarioEvidence.checks[0]);
        const {root, toggle, images, button, load} = mount(detail);
        toggle();
        for (const image of images()) {
            assert.match(image.getAttribute('src'), /^\/workbench\/v1\/panel\/scenarios\/[ab]{64}\?taskId=/);
            load(image);
        }
        assert.equal(button('diff'), undefined);
        assert.equal(button('overlay'), undefined);
        assert.doesNotMatch(root.textContent, /无差异/);
    }
});

test('U12.2 a failed load, wrong native dimensions or blocked canvas keeps only the available evidence', () => {
    for (const failure of ['load','size','canvas']) {
        const {root, toggle, images, button, load} = mount();
        toggle();
        load(images()[0]);
        const after = images()[1];
        if (failure === 'load') after.dispatch('error');
        if (failure === 'size') {
            after.naturalWidth = 8;
            after.naturalHeight = 6;
            after.dispatch('load');
        }
        if (failure === 'canvas') {
            load(after);
            root.querySelector('canvas').getContext = () => { throw Error('private origin'); };
            button('diff').click();
        }
        assert.equal(button('diff'), undefined);
        assert.equal(root.querySelector('.scenario-pair').hidden, false);
        assert.match(root.textContent, /读取失败|实际尺寸/);
        assert.doesNotMatch(root.textContent, /无差异|private origin/);
    }
});

function stepsRecord() {
    const detail = record(), { before, after } = detail.scenarioEvidence.checks[0];
    const api = { id: 'request', title: '读取包裹', assertion: 'parcel request', caseId: 'tap:1', step: 1,
        kind: 'api', method: 'GET', expected: 200 };
    const schema = { id: 'structure', title: '同步字段', assertion: 'validate schema', caseId: 'tap:2',
        step: 2, kind: 'schema', status: 'passed' };
    const column = (name, type, nullable = false) => ({ name, type, nullable });
    const table = (name, ...columns) => ({ name, columns });
    before.scenarios = [];
    after.scenarios = [];
    before.observations = [
        { ...schema, tables: [
            table('parcels', column('id', 'int'), column('memo', 'text'), column('code', 'int', true)),
            table('archive', column('id', 'int')),
        ] },
        { ...api, status: 'failed', actual: 500 },
    ];
    after.observations = [
        { ...api, status: 'passed', actual: 200 },
        { ...schema, tables: [
            table('notices', column('id', 'int')),
            table('parcels', column('code', 'varchar'), column('id', 'int'), column('eta', 'date', true)),
        ] },
    ];
    return detail;
}

test('U12.2 observations order, past business failure, current pass and structural changes expose only public fields', () => {
    const detail = stepsRecord(), { before, after } = detail.scenarioEvidence.checks[0];
    before.observations[1].response = { body: 'original-response-body', headers: ['private-header'] };
    after.observations[0].response = '<img src="https://invalid.example">';
    after.observations[1].tables[1].rows = ['customer-data'];
    after.observations[1].tables[1].columns[0].default = 'private-value';
    const {root, images} = mount(detail);
    const steps = root.querySelectorAll('.scenario-step');
    assert.deepEqual(steps.map(node => [node.getAttribute('data-step'), node.getAttribute('data-kind')]),
        [['1', 'api'], ['2', 'schema']]);
    const [api, schema] = steps;
    assert.deepEqual(api.querySelectorAll('.scenario-stage').map(stage =>
        [stage.getAttribute('data-stage'), stage.getAttribute('data-status')]), [['before','failed'], ['after','passed']]);
    assert.match(api.textContent, /执行前 · 业务失败.*GET · 预期 200 · 实际 500.*执行后 · 通过.*实际 200/);
    assert.equal(api.querySelector('.scenario-change').textContent, '接口状态码 500 → 200');
    assert.deepEqual(api.querySelectorAll('.scenario-step-assertion').map(node => node.textContent), ['parcel request','parcel request']);
    const changes = schema.querySelectorAll('.scenario-schema-change');
    assert.deepEqual(changes.map(node => node.getAttribute('data-change')).sort(), ['add','add','nullable','remove','remove','type']);
    assert.match(schema.textContent, /结构变化 · 6 处/);
    assert.match(schema.textContent, /新增表 notices/);
    assert.match(schema.textContent, /删除表 archive/);
    assert.match(schema.textContent, /删除字段 parcels\.memo · text · 不可空/);
    assert.match(schema.textContent, /新增字段 parcels\.eta · date · 可空/);
    assert.match(schema.textContent, /类型变化 parcels\.code · int → varchar/);
    assert.match(schema.textContent, /可空性变化 parcels\.code · 可空 → 不可空/);
    assert.equal(images().length, 0);
    assert.equal(root.querySelector('.scenario-warning'), null);
    assert.equal(root.querySelector('.scenario-card'), null);
    assert.doesNotMatch(root.textContent, /截图|original-response-body|private-header|customer-data|private-value|invalid\.example/);
});

test('U12.2 capture timeout has no business verdict and keeps a current screenshot viewable without pixel comparison', () => {
    const detail = record(), check = detail.scenarioEvidence.checks[0];
    const { before, after } = check;
    before.scenarios = [];
    before.status = 'checker_error';
    before.reason = '采集超时 private-output';
    before.observations = [{ kind: 'capture', id: 'error', title: '接口报错', assertion: 'error shows retry guidance',
        caseId: 'tap:3', step: 3, status: 'failed', reason: 'timeout' }];
    after.observations = [];
    check.comparable = false;
    check.reason = 'private-error-detail';
    const {root, toggle, images, button, load} = mount(detail);
    const step = root.querySelector('.scenario-step');
    assert.equal(step.getAttribute('data-kind'), 'capture');
    assert.equal(step.querySelector('.scenario-stage').getAttribute('data-status'), 'checker_error');
    assert.match(step.textContent, /步骤 3.*执行前 · 采集异常 · 截图超时.*执行后通过/);
    assert.equal(images().length, 0);
    toggle();
    assert.equal(images().length, 1);
    assert.match(images()[0].getAttribute('src'), /\/b{64}\?taskId=/);
    load(images()[0]);
    assert.equal(button('diff'), undefined);
    assert.equal(button('overlay'), undefined);
    assert.equal(root.querySelector('.scenario-change'), null);
    assert.doesNotMatch(root.textContent, /失败|缺少|缺失|无差异|private-output|private-error-detail/);
});

test('U12.2 schema comparison ignores table and column order, preserves separate assertions and remains read only', () => {
    const detail = stepsRecord(), { before, after } = detail.scenarioEvidence.checks[0];
    after.observations[1].tables = structuredClone(before.observations[0].tables).reverse();
    after.observations[1].tables[1].columns.reverse();
    const input = structuredClone(detail);
    const {root} = mount(detail);
    assert.match(root.textContent, /表和字段结构未变化/);
    assert.equal(root.querySelectorAll('.scenario-schema-change').length, 0);
    assert.equal(root.querySelectorAll('.scenario-schema').length, 2);
    assert.deepEqual(detail, input);
});

test('U12.2 task, attempt, command and data drift prevent all comparisons, with no stale results', () => {
    for (const change of [
        c => { c.after.attemptId = 'stale'; }, c => { c.before.attemptId = 'old'; },
        c => { c.comparable = false; }, c => { c.reason = '不同命令'; },
        c => { c.after.dataVersion = 'v2'; }, c => { c.after = null; },
        c => { c.after.observations.forEach(item => { item.step += 2; }); },
        c => { c.after.observations.forEach(item => { item.caseId += '-new'; }); },
        c => { c.after.observations.forEach(item => { item.assertion += ' updated'; }); },
        c => { c.after.observations.forEach(item => { item.dataVersion = 'updated'; }); },
    ]) {
        const detail = stepsRecord(), check = detail.scenarioEvidence.checks[0];
        change(check);
        const {root} = mount(detail);
        assert.ok(root.querySelector('.scenario-warning'));
        assert.equal(root.querySelector('.scenario-change'), null);
        assert.doesNotMatch(root.textContent, /未变化|结构变化|无差异|500 → 200/);
        if (check.after?.attemptId === 'stale') assert.doesNotMatch(root.textContent, /执行后 · 通过|notices/);
    }
    const stale = stepsRecord();
    stale.view.attempt.id = 'other';
    assert.equal(mount(stale).root.querySelector('.scenario-step'), null);
});

test('U12.2 ambiguous steps, invalid values and changed API expectations cannot support a verdict', () => {
    for (const change of [
        rows => { rows[1].step = 1; }, rows => { rows[1].id = rows[0].id; },
        rows => { rows[0].actual = 500; }, rows => { rows[0].method = 'GET private-request'; },
        rows => { rows[0].expected = 999; }, rows => { rows[1].tables[1].columns[0].nullable = 1; },
        rows => { rows[1].tables[1].columns.push(rows[1].tables[1].columns[0]); },
        rows => { rows[1].tables = []; }, rows => { rows[1].tables[0].columns = []; },
    ]) {
        const detail = stepsRecord();
        change(detail.scenarioEvidence.checks[0].after.observations);
        const {root} = mount(detail);
        assert.ok(root.querySelector('.scenario-warning'));
        assert.equal(root.querySelector('.scenario-change'), null);
        assert.doesNotMatch(root.textContent, /private-request/);
    }
    for (const fields of [{method:'POST'}, {actual:201,expected:201}]) {
        const detail = stepsRecord();
        Object.assign(detail.scenarioEvidence.checks[0].after.observations[0], fields);
        const {root} = mount(detail);
        assert.equal(root.querySelector('.scenario-step').querySelector('.scenario-change'), null);
        assert.ok(root.querySelector('.scenario-schema-change'));
    }
});

test('U12.2 matching steps and image evidence coexist and retain on-demand pixel controls', () => {
    const detail = stepsRecord(), imagesOnly = record().scenarioEvidence.checks[0];
    const check = detail.scenarioEvidence.checks[0];
    check.before.scenarios = imagesOnly.before.scenarios;
    check.after.scenarios = imagesOnly.after.scenarios;
    const {root, images, button, load} = mount(detail);
    assert.equal(root.querySelectorAll('.scenario-step').length, 2);
    assert.equal(images().length, 0);
    const card = root.querySelector('.scenario-card');
    card.open = true;
    card.dispatch('toggle');
    assert.equal(images().length, 2);
    for (const image of images()) load(image);
    assert.ok(button('diff'));
    assert.ok(button('overlay'));
    assert.match(root.textContent, /500 → 200/);
});
