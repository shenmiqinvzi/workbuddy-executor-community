import test from 'node:test';
import assert from 'node:assert/strict';
import { installMiniDom, MiniElement } from './support/mini-dom.mjs';
import { mountMasterView } from '../master-view.mjs';

MiniElement.prototype.showModal = function () { this.open = true; };
MiniElement.prototype.close = function () { this.open = false; this.dispatch('close'); };
MiniElement.prototype.focus = function () { document.activeElement = this; };
const tick = () => new Promise(resolve => setTimeout(resolve, 0));
const master = (id, taskId) => ({ id, title: id, objective: '目标', subtasks: [{ taskId, role: '执行工作' }], summary: null });
const record = id => ({ ok: true, taskId: id, view: { displayState: 'running', binding: { runtimeSource: 'dsh' } } });

test('总览选择、定时刷新和原任务导航保留真实身份', async () => {
    installMiniDom();
    document.documentElement = { style: { overflow: '' } };
    let timer, openedTask, calls = 0;
    const opener = document.createElement('button');
    document.body.append(opener); opener.focus();
    const view = mountMasterView({
        onTask: id => { openedTask = id; },
        fetcher: async () => { calls++; return { ok: true, json: async () => ({ masterTasks: [master('主一', 'a'), master('主二', 'b')] }) }; },
        source: { task: async id => record(id) },
        interval: fn => { timer = fn; },
    });
    view.open(); await tick();
    assert.equal(view.panel.open, true);
    assert.match(view.panel.textContent, /正在执行/);
    const select = view.panel.querySelector('select');
    select.value = '主二'; select.onchange(); await tick();
    assert.match(view.panel.textContent, /主二/);
    select.focus();
    const oldContent = view.panel.querySelector('.master-grid');
    timer(); await tick();
    assert.equal(view.panel.querySelector('select'), select);
    assert.equal(document.activeElement, select);
    assert.equal(view.panel.querySelector('.master-grid'), oldContent);
    assert.ok(calls >= 3);
    const link = view.panel.querySelector('.master-link');
    link.onclick({ preventDefault() {} });
    assert.equal(openedTask, 'b');
    assert.equal(view.panel.open, false);
    assert.equal(document.activeElement, opener);
    view.open(); await tick();
    assert.equal(select.value, '主二');
    view.panel.close();
});

test('请求重叠时不并发，关闭后的返回不能重绘', async () => {
    installMiniDom();
    document.documentElement = { style: { overflow: '' } };
    let resolveFetch, count = 0;
    const view = mountMasterView({
        fetcher: () => { count++; return new Promise(resolve => { resolveFetch = resolve; }); },
        source: { task: async id => record(id) }, interval: () => {},
    });
    view.open(); void view.refresh();
    assert.equal(count, 1);
    view.panel.close();
    resolveFetch({ ok: true, json: async () => ({ masterTasks: [master('迟到', 'x')] }) });
    await tick();
    assert.doesNotMatch(view.panel.textContent, /迟到/);
    assert.equal(count, 1);
});
