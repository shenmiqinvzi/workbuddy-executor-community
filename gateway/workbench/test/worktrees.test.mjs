import test from 'node:test';
import assert from 'node:assert/strict';
import { desktopTimeout } from '../dispatch.mjs';
import { treeLabel, filePatches, worktreeDetailPath, mountWorktrees } from '../worktrees.mjs';
import { installMiniDom } from './support/mini-dom.mjs';

test('U5 conflicting, interrupted and occupied worktrees expose only the original decision or its cleanup', async () => {
    const {body, document} = installMiniDom();
    const h = (tag, attrs, ...children) => {
        const node = document.createElement(tag);
        for (const [key,value] of Object.entries(attrs)) {
            if (key === 'onclick') node.addEventListener('click',value);
            else node.setAttribute(key,value);
        }
        node.append(...children.flat(Infinity).filter(value=>value !== false && value != null));
        return node;
    };
    const pane = h('div', {class:'list-pane'});
    pane.prepend = child => pane.children.unshift(child);
    body.append(pane, h('span',{id:'attention-count'}));
    const taskId = 'worktree-1', previewId = 'a'.repeat(64), writes = [];
    const row = { taskId, stage:'open', source:'C:/source', workspace:'C:/tree', taskState:'accepted', previewId,
        diff:'diff', changes:[{file:'src/value.txt',kind:'added'}], canAdopt:false, canDiscard:true,
        conflicts:['src/value.txt'], adoptionBlocker:'WORKTREE_CONFLICT' };
    const api = {kind:'live', read:async path => ({ok:true,value:path.endsWith(taskId) ? row : {items:[row]}})};
    const trees = mountWorktrees({h,source:()=>api,attentionIds:()=>[],canWrite:()=>true,request:async (action,params)=>{
        writes.push({action,params}); throw Error('lost reply');
    }});
    const tick = () => new Promise(resolve=>setImmediate(resolve));
    const id = name => document.getElementById('tree-' + name);
    const refresh = async () => { id('refresh').click(); await tick(); };
    const dialog = body.querySelector('dialog');
    dialog.showModal = () => {dialog.open = true;};
    trees.attachTask(pane,taskId);
    pane.querySelector('.tree-task').click();
    await tick();
    assert.match(dialog.textContent, /隔离修改暂不能采纳.*不能强制覆盖.*src\/value.txt/);
    assert.equal(id('adopt'), null);
    Object.assign(row, {stage:'resolving',conflicts:[],adoptionBlocker:null,canAdopt:true});
    await refresh();
    assert.match(dialog.textContent, /操作结果尚未确认.*不要重复写回/);
    assert.equal(id('adopt'),null);
    row.stage = 'open';
    await refresh();
    assert.equal(writes.length, 0);
    id('adopt').click();
    await tick();
    await refresh();
    assert.equal(id('adopt'),null, 'a manual refresh without a receipt is not a new write grant');
    assert.equal(id('discard'),null);
    assert.doesNotMatch(dialog.textContent, /尚未写回原项目/);
    row.stage = 'cleanup';
    row.receipt = {taskId,previewId,decision:'adopt',cleanupPending:true,cleanupCode:'EBUSY',
        resolvedAt:'2026-12-23T08:00:00.000Z',files:['src/value.txt']};
    await refresh();
    assert.match(dialog.textContent,/隔离目录仍被占用.*已写回原项目.*不会再次应用补丁/);
    assert.equal(id('adopt'),null);
    assert.equal(id('discard'),null);
    id('cleanup').click();
    await tick();
    assert.deepEqual(writes.map(w=>w.params),[{taskId,action:'adopt',previewId},{taskId,action:'cleanup',previewId}]);
    row.receipt.taskId = 'wrong-task';
    await refresh();
    assert.equal(id('cleanup'),null);
    assert.match(dialog.textContent,/操作结果尚未确认/);
});

test('MCP dot identifiers survive browser URL normalization and remain distinct from literal escapes', () => {
    const route = '/workbench/v1/panel/worktrees';
    for (const id of ['.', '..']) {
        const url = new URL(worktreeDetailPath(id), 'http://127.0.0.1');
        assert.equal(url.pathname, route);
        assert.equal(url.searchParams.get('taskId'), id);
    }
    assert.equal(worktreeDetailPath('%2E'), route + '/%252E');
    assert.equal(worktreeDetailPath('a/b'), route + '/a%2Fb');
});

test('allow both pipe calls and the five minute native confirmation without extending ordinary reads', () => {
    for (const action of ['dispatch', 'control', 'isolate', 'worktree'])
        assert.ok(desktopTimeout(action) > 300000 + 2 * 90000, action);
    for (const action of ['status', 'control_status', 'preview', 'control_preview', 'recommend'])
        assert.equal(desktopTimeout(action), 95000, action);
});

test('receipt wins over accepted task and unknown outcomes never imply a retry', () => {
    const row = { stage: 'open', taskState: 'accepted' };
    assert.equal(treeLabel(row), '已验收，待采纳');
    assert.equal(treeLabel({ ...row, canAdopt: false }), '采纳受阻');
    assert.equal(treeLabel({ ...row, stage: 'cleanup', decision: 'adopt' }), '已采纳，待清理');
    assert.equal(treeLabel({ ...row, stage: 'closed', receipt: { decision: 'discard' } }), '已放弃，已清理');
    assert.equal(treeLabel({ ...row, taskState: null }), '尚未派工');
    for (const stage of ['creating', 'resolving']) assert.match(treeLabel({ ...row, stage }), /待核对/);
});

test('match file patches using Git order and preserve the entire patch on ambiguous boundaries', () => {
    const first = 'diff --git a/z b/z\n+<script>diff --git a/b b/b</script>\n';
    const last = 'diff --git a/a b/a\n+diff --git a/z b/z\n';
    const row = { diff: first + last, diffFiles: ['z', 'a'], changes: [{ file: 'a' }, { file: 'z' }] };
    assert.equal(filePatches(row).get('z'), first);
    assert.equal(filePatches(row).get('a'), last);
    assert.equal(filePatches({ ...row, diffFiles: ['a', 'a'] }).size, 0);
    assert.equal(filePatches({ ...row, diff: 'unknown header\n' + row.diff }).size, 0);
});
