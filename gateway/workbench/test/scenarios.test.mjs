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
